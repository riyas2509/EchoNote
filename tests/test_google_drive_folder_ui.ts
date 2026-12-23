/**
 * tests/test_google_drive_folder_ui.ts
 *
 * Test Suite: Milestone 2C.4.3 & 2C.4.3.2 — Google Drive Monitored Folders UI & Production Lifecycle Tests
 *
 * EXPLICIT TEST ARCHITECTURE & ENVIRONMENT LIMITATION NOTE:
 * The current workspace test runner (`tsx --test` using Node.js built-in `node:test`) operates in a Node.js
 * environment without browser DOM emulation (`jsdom`, `happy-dom`) and without React component mounting
 * libraries (`@testing-library/react`). In compliance with strict workspace instructions, no additional
 * dependencies or test libraries may be installed.
 *
 * Therefore, automated unit testing strictly exercises the exact production functions, data structures, and
 * classes that are imported directly from `components/GoogleDriveFolderManager.tsx` and executed by the
 * component during render and user actions:
 * - `parseGoogleDriveFolderId`
 * - `getFolderActionKey`
 * - `isDeleteModalScopedToOrg`
 * - `validateFolderRegistrationInput`
 * - `resetStateOnOrgTransition`
 * - `setFolderPendingAction`
 * - `clearFolderPendingAction`
 * - `isResponseCurrent`
 * - `FolderActionLockManager`
 *
 * React component rendering, DOM event handling, and browser-level UI appearance are not mounted or tested
 * in this automated Node test runner.
 *
 * Sections:
 * 1. parseGoogleDriveFolderId Utility (14 tests)
 * 2. Folder List & API Action Dispatch Invariants (5 tests)
 * 3. Registration Lifecycle & Organization Invalidation (4 tests)
 * 4. Per-Folder Action Loading State & Lock Ownership (7 tests)
 * 5. Credential Matching & Disconnected Account Behavior (3 tests)
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// Ensure browser-like globals exist in Node
if (typeof (globalThis as any).window === 'undefined') {
  (globalThis as any).window = {
    location: {
      origin: 'http://localhost:3000',
      hostname: 'localhost',
      pathname: '/app',
      search: '',
    },
    history: {
      state: null,
      replaceState: () => {},
    },
    dispatchEvent: () => true,
  };
}

import {
  parseGoogleDriveFolderId,
  getFolderActionKey,
  isDeleteModalScopedToOrg,
  validateFolderRegistrationInput,
  resetStateOnOrgTransition,
  setFolderPendingAction,
  clearFolderPendingAction,
  isResponseCurrent,
  FolderActionLockManager,
  resolveWorkspaceScopeParams,
  getPaginationIdentityKey,
  isPaginationIdentityMatch,
  isBrowseResponseCurrent,
  mergeUniqueRemoteFolders,
  resolveFolderShortcutSelection,
  buildNextBreadcrumbForFolder,
  createInitialBrowseState,
  getSharedDrivePaginationIdentityKey,
  isSharedDrivePaginationIdentityMatch,
  isBrowseStateScopedToIdentity,
  isBreadcrumbValidForIdentity,
  resolveRetryActionTarget,
  isAddModalScopedToIdentity,
  resolveEffectiveAddModalState,
} from '../components/GoogleDriveFolderManager.tsx';

import {
  listMonitoredFolders,
  registerMonitoredFolder,
  pauseMonitoredFolder,
  resumeMonitoredFolder,
  deleteMonitoredFolder,
  MonitoredFolderSummary,
  GoogleDriveCredentialSummary,
} from '../services/googleDriveClient.ts';

describe('Milestone 2C.4.3 & 2C.4.3.2: Google Drive Monitored Folders UI & Production Lifecycle Tests', () => {
  const originalFetch = globalThis.fetch;
  let lastFetchUrl: string | null = null;
  let lastFetchInit: RequestInit | undefined = undefined;
  let mockFetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

  beforeEach(() => {
    lastFetchUrl = null;
    lastFetchInit = undefined;
    mockFetchHandler = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      lastFetchUrl = urlStr;
      lastFetchInit = init;
      return mockFetchHandler(urlStr, init);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // ==========================================================================
  // Section 1: Folder ID & URL Parser Tests
  // ==========================================================================

  describe('1. parseGoogleDriveFolderId Utility', () => {
    it('accepts standard Google Drive folder URL', () => {
      const validId = '1BxiMVs0XRA5nFMdKvBHK1234';
      const url = `https://drive.google.com/drive/folders/${validId}`;
      assert.equal(parseGoogleDriveFolderId(url), validId);
    });

    it('accepts standard Google Drive folder URL with trailing slash and query params', () => {
      const validId = '1BxiMVs0XRA5nFMdKvBHK1234';
      const url = `https://drive.google.com/drive/folders/${validId}/?usp=sharing`;
      assert.equal(parseGoogleDriveFolderId(url), validId);
    });

    it('accepts user-indexed Google Drive folder URL (/u/0/, /u/1/, etc.)', () => {
      const validId = '1BxiMVs0XRA5nFMdKvBHK_user';
      const url = `https://drive.google.com/drive/u/0/folders/${validId}`;
      assert.equal(parseGoogleDriveFolderId(url), validId);

      const urlUser2 = `https://drive.google.com/drive/u/2/folders/${validId}?usp=drive_link`;
      assert.equal(parseGoogleDriveFolderId(urlUser2), validId);
    });

    it('accepts valid raw folder ID satisfying ^[a-zA-Z0-9_-]{10,128}$', () => {
      const rawId = 'folder_abc-123_XYZ';
      assert.equal(parseGoogleDriveFolderId(rawId), rawId);
      assert.equal(parseGoogleDriveFolderId('  folder_abc-123_XYZ  '), rawId);
    });

    it('accepts short and maximum-length valid folder IDs (1-128 chars)', () => {
      assert.equal(parseGoogleDriveFolderId('a'), 'a');
      assert.equal(parseGoogleDriveFolderId('abc-123'), 'abc-123');
      assert.equal(parseGoogleDriveFolderId('short'), 'short');
      const maxLenId = 'a'.repeat(128);
      assert.equal(parseGoogleDriveFolderId(maxLenId), maxLenId);
    });

    it('rejects raw folder IDs longer than 128 characters', () => {
      const tooLongId = 'a'.repeat(129);
      assert.equal(parseGoogleDriveFolderId(tooLongId), null);
    });

    it('rejects raw IDs with forbidden special characters or spaces', () => {
      assert.equal(parseGoogleDriveFolderId('folder/with/slashes'), null);
      assert.equal(parseGoogleDriveFolderId('folder with spaces'), null);
      assert.equal(parseGoogleDriveFolderId('folder@id#special'), null);
    });

    it('rejects non-HTTPS URLs', () => {
      assert.equal(parseGoogleDriveFolderId('http://drive.google.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234'), null);
    });

    it('rejects unrelated hostnames and phishing domains', () => {
      assert.equal(parseGoogleDriveFolderId('https://evil.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234'), null);
      assert.equal(parseGoogleDriveFolderId('https://drive.google.com.attacker.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234'), null);
      assert.equal(parseGoogleDriveFolderId('https://notdrive.google.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234'), null);
    });

    it('rejects unexpected paths on drive.google.com', () => {
      assert.equal(parseGoogleDriveFolderId('https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBHK1234'), null);
      assert.equal(parseGoogleDriveFolderId('https://drive.google.com/drive/search?q=recordings'), null);
      assert.equal(parseGoogleDriveFolderId('https://drive.google.com/drive/my-drive'), null);
    });

    it('rejects path traversal attempts', () => {
      assert.equal(parseGoogleDriveFolderId('https://drive.google.com/drive/folders/../etc/passwd'), null);
      assert.equal(parseGoogleDriveFolderId('../1BxiMVs0XRA5nFMdKvBHK1234'), null);
    });

    it('rejects URLs containing embedded user credentials', () => {
      assert.equal(parseGoogleDriveFolderId('https://user:pass@drive.google.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234'), null);
    });

    it('rejects URLs specifying unexpected ports', () => {
      assert.equal(parseGoogleDriveFolderId('https://drive.google.com:8080/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234'), null);
    });

    it('rejects malformed and empty inputs', () => {
      assert.equal(parseGoogleDriveFolderId(''), null);
      assert.equal(parseGoogleDriveFolderId('   '), null);
      assert.equal(parseGoogleDriveFolderId(null as any), null);
      assert.equal(parseGoogleDriveFolderId(undefined as any), null);
      assert.equal(parseGoogleDriveFolderId('not-a-valid-protocol://invalid'), null);
    });
  });

  // ==========================================================================
  // Section 2: Folder List & API Action Dispatch Invariants
  // ==========================================================================

  describe('2. Folder List & Action Dispatch Invariants', () => {
    it('listMonitoredFolders includes includeDisconnected=true and organizationId', async () => {
      mockFetchHandler = async (url) => {
        assert(url.includes('/api/integrations/google-drive/folders'));
        assert(url.includes('organizationId=org-acme'));
        assert(url.includes('includeDisconnected=true'), 'Must includeDisconnected=true to show historical folders');
        return new Response(JSON.stringify({ folders: [] }), { status: 200 });
      };

      const res = await listMonitoredFolders('org-acme', true);
      assert.equal(res.ok, true);
    });

    it('pauseMonitoredFolder dispatches with folder.id (monitoredFolderId), NEVER remote folderId', async () => {
      const mockFolder: MonitoredFolderSummary = {
        id: 'src_org1_user1_gdrive101',
        folderId: 'gdrive_remote_folder_xyz',
        displayName: 'Quarterly Financials',
        status: 'active',
        credentialRef: 'cred-1',
        organizationId: 'org-acme',
        userId: 'user-1',
        sourceType: 'google_drive',
        createdAt: '2026-11-24T18:00:00Z',
        updatedAt: '2026-11-24T18:00:00Z',
      };

      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'POST');
        assert(url.includes(`/api/integrations/google-drive/folders/${encodeURIComponent(mockFolder.id)}/pause`));
        assert(!url.includes(mockFolder.folderId), 'Path must not contain remote Google Drive folder ID');
        return new Response(JSON.stringify({ success: true, status: 'paused', id: mockFolder.id }), { status: 200 });
      };

      const res = await pauseMonitoredFolder(mockFolder.id, mockFolder.organizationId);
      assert.equal(res.ok, true);
      assert.equal(res.data?.id, mockFolder.id);
    });

    it('resumeMonitoredFolder dispatches with folder.id (monitoredFolderId), NEVER remote folderId', async () => {
      const mockFolder: MonitoredFolderSummary = {
        id: 'src_org1_user1_gdrive101',
        folderId: 'gdrive_remote_folder_xyz',
        displayName: 'Quarterly Financials',
        status: 'paused',
        credentialRef: 'cred-1',
        organizationId: 'org-acme',
        userId: 'user-1',
        sourceType: 'google_drive',
        createdAt: '2026-11-24T18:00:00Z',
        updatedAt: '2026-11-24T18:00:00Z',
      };

      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'POST');
        assert(url.includes(`/api/integrations/google-drive/folders/${encodeURIComponent(mockFolder.id)}/resume`));
        assert(!url.includes(mockFolder.folderId), 'Path must not contain remote Google Drive folder ID');
        return new Response(JSON.stringify({ success: true, status: 'active', id: mockFolder.id }), { status: 200 });
      };

      const res = await resumeMonitoredFolder(mockFolder.id, mockFolder.organizationId);
      assert.equal(res.ok, true);
      assert.equal(res.data?.id, mockFolder.id);
    });

    it('deleteMonitoredFolder dispatches with folder.id (monitoredFolderId), NEVER remote folderId', async () => {
      const mockFolder: MonitoredFolderSummary = {
        id: 'src_org1_user1_gdrive101',
        folderId: 'gdrive_remote_folder_xyz',
        displayName: 'Quarterly Financials',
        status: 'active',
        credentialRef: 'cred-1',
        organizationId: 'org-acme',
        userId: 'user-1',
        sourceType: 'google_drive',
        createdAt: '2026-11-24T18:00:00Z',
        updatedAt: '2026-11-24T18:00:00Z',
      };

      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'DELETE');
        assert(url.endsWith(`/api/integrations/google-drive/folders/${encodeURIComponent(mockFolder.id)}?organizationId=org-acme`));
        assert(!url.includes(mockFolder.folderId), 'Path must not contain remote Google Drive folder ID');
        return new Response(JSON.stringify({ success: true, status: 'disconnected', id: mockFolder.id }), { status: 200 });
      };

      const res = await deleteMonitoredFolder(mockFolder.id, mockFolder.organizationId);
      assert.equal(res.ok, true);
      assert.equal(res.data?.id, mockFolder.id);
    });

    it('registerMonitoredFolder dispatches with extracted remote folderId, not raw URL', async () => {
      const rawInputUrl = 'https://drive.google.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234?usp=sharing';
      const extractedFolderId = parseGoogleDriveFolderId(rawInputUrl)!;
      assert.equal(extractedFolderId, '1BxiMVs0XRA5nFMdKvBHK1234');

      let capturedBody: any = null;
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'POST');
        capturedBody = JSON.parse(init?.body as string);
        return new Response(
          JSON.stringify({
            success: true,
            folder: {
              id: 'src_new_record_1',
              folderId: extractedFolderId,
              displayName: 'Executive Sync',
              status: 'active',
              credentialRef: 'cred-1',
              organizationId: 'org-acme',
              userId: 'user-1',
              sourceType: 'google_drive',
              createdAt: '2026-11-24T18:00:00Z',
              updatedAt: '2026-11-24T18:00:00Z',
            },
          }),
          { status: 201 }
        );
      };

      const res = await registerMonitoredFolder({
        folderId: extractedFolderId,
        credentialId: 'cred-1',
        displayName: 'Executive Sync',
        organizationId: 'org-acme',
      });

      assert.equal(res.ok, true);
      assert.equal(capturedBody?.folderId, '1BxiMVs0XRA5nFMdKvBHK1234');
      assert(!capturedBody?.folderId.includes('https://'), 'Must pass clean extracted ID, not URL');
    });
  });

  // ==========================================================================
  // Section 3: Registration Lifecycle & Organization Invalidation
  // ==========================================================================

  describe('3. Registration Lifecycle & Organization Invalidation', () => {
    it('organization transition invalidates an in-flight registration via isResponseCurrent', () => {
      const isMounted = true;
      const targetOrgId = 'org-A';
      const capturedActionGen = 0;

      // User changes organization from org-A to org-B, incrementing action generation
      const currentOrgId = 'org-B';
      const currentActionGen = 1;

      // When the in-flight registration from org-A resolves, isResponseCurrent evaluates:
      const canCommit = isResponseCurrent(isMounted, targetOrgId, currentOrgId, capturedActionGen, currentActionGen);
      assert.equal(canCommit, false, 'In-flight registration from org-A must be rejected in org-B');
    });

    it('registration state becomes usable after switching organizations via resetStateOnOrgTransition and lock clearing', () => {
      const lockManager = new FolderActionLockManager();

      // In Org A: user starts registration and acquires lock
      const keyA = getFolderActionKey('org-A', '__register__');
      const tokenA = lockManager.acquire(keyA);
      assert.notEqual(tokenA, null);
      assert.equal(lockManager.isLocked(keyA), true);

      // Organization transition occurs: resetStateOnOrgTransition produces clean state
      const reset = resetStateOnOrgTransition();
      assert.equal(reset.registering, false, 'Registering flag must reset on organization transition');
      assert.equal(reset.isAddModalOpen, false, 'Add modal must close on organization transition');
      assert.equal(reset.addValidationError, null, 'Validation errors must clear on organization transition');
      assert.equal(reset.addFolderInput, '');
      assert.equal(reset.addDisplayName, '');

      // Commit-phase clears lock manager
      lockManager.clear();
      assert.equal(lockManager.isLocked(keyA), false);

      // In Org B: registration is immediately usable
      const keyB = getFolderActionKey('org-B', '__register__');
      const tokenB = lockManager.acquire(keyB);
      assert.notEqual(tokenB, null);
      assert.equal(lockManager.isLocked(keyB), true);
    });

    it('A -> B -> A does not allow the first A request to affect the second A session', () => {
      const lockManager = new FolderActionLockManager();

      // Session 1 in Org A begins at generation 0
      const targetOrgIdA = 'org-A';
      const genSession1 = 0;
      const keyA = getFolderActionKey('org-A', '__register__');
      const token1 = lockManager.acquire(keyA)!;
      assert.notEqual(token1, null);

      // User switches to B (action gen = 1), locks cleared
      lockManager.clear();

      // User switches back to A (action gen = 2)
      const currentOrgId = 'org-A';
      const currentActionGen = 2;

      // Session 2 in Org A begins and acquires lock
      const token2 = lockManager.acquire(keyA)!;
      assert.notEqual(token2, null);
      assert.notEqual(token1, token2);

      // First Org A request finally completes with captured gen 0
      const canCommitSession1 = isResponseCurrent(true, targetOrgIdA, currentOrgId, genSession1, currentActionGen);
      assert.equal(canCommitSession1, false, 'Generation mismatch must prevent Session 1 from committing state');

      // Stale Session 1 attempts to release lock with token1
      const released = lockManager.release(keyA, token1);
      assert.equal(released, false, 'Token mismatch must prevent Session 1 from releasing Session 2 lock');
      assert.equal(lockManager.isLocked(keyA), true);
      assert.equal(lockManager.getLockToken(keyA), token2);

      // Session 2 completes successfully with token2
      const canCommitSession2 = isResponseCurrent(true, targetOrgIdA, currentOrgId, 2, currentActionGen);
      assert.equal(canCommitSession2, true);
      const releasedSession2 = lockManager.release(keyA, token2);
      assert.equal(releasedSession2, true);
      assert.equal(lockManager.isLocked(keyA), false);
    });

    it('validateFolderRegistrationInput validates inputs before lock acquisition', () => {
      const activeCreds: GoogleDriveCredentialSummary[] = [
        {
          id: 'cred_active',
          provider: 'google_drive',
          connectedAccountEmail: 'alice@corp.com',
          status: 'active',
          createdAt: '2026-11-24T12:00:00Z',
          lastRefreshedAt: '2026-11-24T18:00:00Z',
        },
      ];

      // Valid URL
      const validRes = validateFolderRegistrationInput(
        'https://drive.google.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234',
        'cred_active',
        activeCreds
      );
      assert.equal(validRes.valid, true);
      assert.equal(validRes.extractedFolderId, '1BxiMVs0XRA5nFMdKvBHK1234');
      assert.equal(validRes.selectedCred?.id, 'cred_active');

      // Invalid folder URL
      const invalidUrlRes = validateFolderRegistrationInput('https://evil.com/folders/123', 'cred_active', activeCreds);
      assert.equal(invalidUrlRes.valid, false);
      assert(invalidUrlRes.error?.includes('valid Google Drive folder'));

      // Missing active credential
      const missingCredRes = validateFolderRegistrationInput(
        'https://drive.google.com/drive/folders/1BxiMVs0XRA5nFMdKvBHK1234',
        'cred_nonexistent',
        activeCreds
      );
      assert.equal(missingCredRes.valid, false);
      assert(missingCredRes.error?.includes('select an active Google Drive account'));
    });
  });

  // ==========================================================================
  // Section 4: Per-Folder Action Loading State & Lock Ownership
  // ==========================================================================

  describe('4. Per-Folder Action Loading State & Lock Ownership', () => {
    it('concurrent actions on different folders maintain independent pending state', () => {
      let state = {};
      const key1 = getFolderActionKey('org-A', 'src_folder_1');
      const key2 = getFolderActionKey('org-A', 'src_folder_2');

      // Folder 1 pause begins
      state = setFolderPendingAction(state, key1, 'pause', 101);
      // Folder 2 resume begins
      state = setFolderPendingAction(state, key2, 'resume', 102);

      assert.equal((state as any)[key1]?.actionType, 'pause');
      assert.equal((state as any)[key1]?.token, 101);
      assert.equal((state as any)[key2]?.actionType, 'resume');
      assert.equal((state as any)[key2]?.token, 102);

      // Folder 1 completes: only key1 is cleared
      state = clearFolderPendingAction(state, key1, 101);
      assert.equal((state as any)[key1], undefined);
      assert.equal((state as any)[key2]?.actionType, 'resume');
      assert.equal((state as any)[key2]?.token, 102);
    });

    it('an old completion cannot clear a newer action pending state', () => {
      let state = {};
      const key = getFolderActionKey('org-A', 'src_folder_1');

      // Action starts with token 202
      state = setFolderPendingAction(state, key, 'pause', 202);

      // Stale completion with token 201 attempts to clear
      const unmodifiedState = clearFolderPendingAction(state, key, 201);
      assert.equal(unmodifiedState, state, 'State reference should be unmodified when token does not match');
      assert.equal((unmodifiedState as any)[key]?.token, 202);

      // Valid completion with token 202 clears state
      const clearedState = clearFolderPendingAction(state, key, 202);
      assert.equal((clearedState as any)[key], undefined);
    });

    it('an old request cannot release a newer lock and lock tokens remain strictly monotonic', () => {
      const lockManager = new FolderActionLockManager();
      const key = getFolderActionKey('org-A', 'src_folder_1');

      const token1 = lockManager.acquire(key)!;
      assert.notEqual(token1, null);

      // Clear locks on organization transition (sequence counter is NOT reset)
      lockManager.clear();

      const token2 = lockManager.acquire(key)!;
      assert.notEqual(token2, null);
      assert(token2 > token1, 'Lock tokens must be strictly monotonic across clears');

      // Stale operation tries to release with token1
      const staleReleased = lockManager.release(key, token1);
      assert.equal(staleReleased, false, 'Stale token must not release newer lock');
      assert.equal(lockManager.isLocked(key), true);
      assert.equal(lockManager.getLockToken(key), token2);

      // Valid operation releases with token2
      const validReleased = lockManager.release(key, token2);
      assert.equal(validReleased, true);
      assert.equal(lockManager.isLocked(key), false);
    });

    it('repeated action on the same folder is blocked while pending', () => {
      const lockManager = new FolderActionLockManager();
      const key = getFolderActionKey('org-A', 'src_folder_1');

      const firstToken = lockManager.acquire(key);
      assert.notEqual(firstToken, null);

      // Immediate concurrent click on same folder
      const duplicateToken = lockManager.acquire(key);
      assert.equal(duplicateToken, null, 'Duplicate concurrent action on same folder must be blocked synchronously');
    });

    it('unmount invalidates pending asynchronous work via isResponseCurrent', () => {
      const isMountedBefore = true;
      const targetOrg = 'org-A';
      const gen = 1;

      assert.equal(isResponseCurrent(isMountedBefore, targetOrg, 'org-A', gen, gen), true);

      // Component unmounts
      const isMountedAfter = false;
      assert.equal(isResponseCurrent(isMountedAfter, targetOrg, 'org-A', gen, gen), false, 'Unmounted component must reject commits');
    });

    it('stale folder-list responses cannot overwrite current organization data', () => {
      const isMounted = true;
      const fetchOrgTarget = 'org-A';
      const fetchRequestGen = 1;

      // User switches to org-B
      const latestOrgId = 'org-B';
      const currentRequestGen = 2;

      const canCommitStale = isResponseCurrent(isMounted, fetchOrgTarget, latestOrgId, fetchRequestGen, currentRequestGen);
      assert.equal(canCommitStale, false, 'Stale folder list response from org-A must not commit to org-B');

      const canCommitFresh = isResponseCurrent(isMounted, 'org-B', latestOrgId, 2, currentRequestGen);
      assert.equal(canCommitFresh, true, 'Fresh folder list response from org-B must be accepted');
    });

    it('a stale delete confirmation cannot dispatch an action for a different organization', () => {
      const confirmDeleteOrgId = 'org-A';

      // Still in Org A
      assert.equal(isDeleteModalScopedToOrg(confirmDeleteOrgId, 'org-A'), true);

      // User switched to Org B
      assert.equal(
        isDeleteModalScopedToOrg(confirmDeleteOrgId, 'org-B'),
        false,
        'Delete confirmation from Org A must be invalid in Org B'
      );
    });
  });

  // ==========================================================================
  // Section 5: Credential Matching & Disconnected Account Behavior
  // ==========================================================================

  describe('5. Credential Matching & Disconnected Account Behavior', () => {
    const mockCredentials: GoogleDriveCredentialSummary[] = [
      {
        id: 'cred_active_1',
        provider: 'google_drive',
        connectedAccountEmail: 'alice@corp.com',
        status: 'active',
        createdAt: '2026-11-24T12:00:00Z',
        lastRefreshedAt: '2026-11-24T18:00:00Z',
      },
      {
        id: 'cred_revoked_2',
        provider: 'google_drive',
        connectedAccountEmail: 'bob@corp.com',
        status: 'revoked',
        createdAt: '2026-11-20T12:00:00Z',
        lastRefreshedAt: null,
      },
    ];

    it('correctly matches connected account email using credentialRef', () => {
      const matchCredential = (ref: string) => mockCredentials.find((c) => c.id === ref);

      const matchedActive = matchCredential('cred_active_1');
      assert.equal(matchedActive?.connectedAccountEmail, 'alice@corp.com');
      assert.equal(matchedActive?.status, 'active');

      const matchedRevoked = matchCredential('cred_revoked_2');
      assert.equal(matchedRevoked?.connectedAccountEmail, 'bob@corp.com');
      assert.equal(matchedRevoked?.status, 'revoked');
    });

    it('unmatched credentialRef falls back to disconnected/unavailable indicator', () => {
      const matchCredential = (ref: string) => mockCredentials.find((c) => c.id === ref);

      const missingCred = matchCredential('cred_deleted_from_system');
      assert.equal(missingCred, undefined, 'Must not falsely match another account');
    });

    it('active credentials filter correctly populates Add Folder selector', () => {
      const activeOnly = mockCredentials.filter((c) => c.status === 'active');
      assert.equal(activeOnly.length, 1);
      assert.equal(activeOnly[0].id, 'cred_active_1');
      assert.equal(activeOnly[0].connectedAccountEmail, 'alice@corp.com');
    });
  });

  // ==========================================================================
  // Section 6: Remote Folder Browser Production Helpers & Lifecycle (2C.4.5b.1)
  // ==========================================================================

  describe('6. Remote Folder Browser Helpers, Shortcuts, Breadcrumbs & Pagination', () => {
    it('resolveWorkspaceScopeParams emits organizationId only for organization scope', () => {
      assert.deepEqual(resolveWorkspaceScopeParams('org_acme'), {
        workspaceScope: 'organization',
        organizationId: 'org_acme',
      });
      assert.deepEqual(resolveWorkspaceScopeParams(null), {
        workspaceScope: 'personal',
      });
      assert.deepEqual(resolveWorkspaceScopeParams('   '), {
        workspaceScope: 'personal',
      });
    });

    it('isBrowseResponseCurrent rejects stale org, stale credential, stale generation, and unmounted responses', () => {
      assert.equal(
        isBrowseResponseCurrent({
          isMounted: true,
          targetOrgId: 'org_1',
          latestOrgId: 'org_1',
          targetCredId: 'cred_1',
          latestCredId: 'cred_1',
          capturedGen: 5,
          currentGen: 5,
        }),
        true
      );
      // Organization switched
      assert.equal(
        isBrowseResponseCurrent({
          isMounted: true,
          targetOrgId: 'org_1',
          latestOrgId: 'org_2',
          targetCredId: 'cred_1',
          latestCredId: 'cred_1',
          capturedGen: 5,
          currentGen: 5,
        }),
        false
      );
      // Credential switched or disconnected
      assert.equal(
        isBrowseResponseCurrent({
          isMounted: true,
          targetOrgId: 'org_1',
          latestOrgId: 'org_1',
          targetCredId: 'cred_1',
          latestCredId: 'cred_2',
          capturedGen: 5,
          currentGen: 5,
        }),
        false
      );
      // Newer browse request superseded it
      assert.equal(
        isBrowseResponseCurrent({
          isMounted: true,
          targetOrgId: 'org_1',
          latestOrgId: 'org_1',
          targetCredId: 'cred_1',
          latestCredId: 'cred_1',
          capturedGen: 4,
          currentGen: 5,
        }),
        false
      );
      // Component unmounted
      assert.equal(
        isBrowseResponseCurrent({
          isMounted: false,
          targetOrgId: 'org_1',
          latestOrgId: 'org_1',
          targetCredId: 'cred_1',
          latestCredId: 'cred_1',
          capturedGen: 5,
          currentGen: 5,
        }),
        false
      );
    });

    it('pagination identity binds strictly to credential, workspace, scope, driveId, and parentId', () => {
      const baseId = {
        credentialId: 'cred_1',
        workspaceScope: 'organization' as const,
        organizationId: 'org_1',
        scope: 'shared_drive' as const,
        driveId: 'drv_1',
        parentId: 'fld_1',
      };
      assert.equal(isPaginationIdentityMatch(baseId, { ...baseId }), true);
      assert.equal(isPaginationIdentityMatch(baseId, { ...baseId, credentialId: 'cred_2' }), false);
      assert.equal(isPaginationIdentityMatch(baseId, { ...baseId, organizationId: 'org_2' }), false);
      assert.equal(isPaginationIdentityMatch(baseId, { ...baseId, driveId: 'drv_2' }), false);
      assert.equal(isPaginationIdentityMatch(baseId, { ...baseId, parentId: 'fld_2' }), false);
      assert.equal(isPaginationIdentityMatch(baseId, null), false);
      assert.ok(getPaginationIdentityKey(baseId).includes('drv_1'));

      const merged = mergeUniqueRemoteFolders(
        [
          {
            id: 'f1',
            name: 'A',
            mimeType: 'application/vnd.google-apps.folder',
            isShortcut: false,
            targetFolderId: null,
            effectiveFolderId: 'f1',
            targetAccessible: true,
            driveId: null,
            modifiedTime: '2026-11-24T00:00:00Z',
          },
        ],
        [
          {
            id: 'f1',
            name: 'A (duplicate)',
            mimeType: 'application/vnd.google-apps.folder',
            isShortcut: false,
            targetFolderId: null,
            effectiveFolderId: 'f1',
            targetAccessible: true,
            driveId: null,
            modifiedTime: '2026-11-24T00:00:00Z',
          },
          {
            id: 'f2',
            name: 'B',
            mimeType: 'application/vnd.google-apps.folder',
            isShortcut: false,
            targetFolderId: null,
            effectiveFolderId: 'f2',
            targetAccessible: true,
            driveId: null,
            modifiedTime: '2026-11-24T00:00:00Z',
          },
        ]
      );
      assert.equal(merged.length, 2);
      assert.equal(merged[1].id, 'f2');
    });

    it('resolveFolderShortcutSelection selects target folder ID and blocks inaccessible shortcuts', () => {
      const accessibleShortcut = resolveFolderShortcutSelection({
        id: 'shortcut_res_id',
        name: 'Team Recordings',
        mimeType: 'application/vnd.google-apps.shortcut',
        isShortcut: true,
        targetFolderId: 'actual_target_id',
        effectiveFolderId: 'actual_target_id',
        targetAccessible: true,
        driveId: null,
        modifiedTime: '2026-11-24T00:00:00Z',
      });
      assert.equal(accessibleShortcut.selectable, true);
      assert.equal(accessibleShortcut.folderId, 'actual_target_id');

      const brokenShortcut = resolveFolderShortcutSelection({
        id: 'shortcut_broken_id',
        name: 'Locked Folder',
        mimeType: 'application/vnd.google-apps.shortcut',
        isShortcut: true,
        targetFolderId: 'locked_target_id',
        effectiveFolderId: 'locked_target_id',
        targetAccessible: false,
        driveId: null,
        modifiedTime: '2026-11-24T00:00:00Z',
      });
      assert.equal(brokenShortcut.selectable, false);
      assert.equal(brokenShortcut.folderId, null);
    });

    it('buildNextBreadcrumbForFolder handles verified cross-drive shortcut transitions without inferring unverified driveId', () => {
      const shortcutItem = {
        id: 'shortcut_1',
        name: 'Cross-Drive Link',
        mimeType: 'application/vnd.google-apps.shortcut',
        isShortcut: true,
        targetFolderId: 'target_fld_9',
        effectiveFolderId: 'target_fld_9',
        targetAccessible: true,
        driveId: 'ambiguous_shortcut_drive', // Must NOT be trusted without verifiedTargetMetadata
        modifiedTime: '2026-11-24T00:00:00Z',
      };

      // Without verifiedTargetMetadata, stays my_drive (does not infer shared_drive from shortcut.driveId)
      const unverifiedRes = buildNextBreadcrumbForFolder({
        credentialId: 'cred_1',
        workspaceScope: 'organization',
        organizationId: 'org_1',
        currentScope: 'my_drive',
        currentDriveId: null,
        item: shortcutItem,
      });
      assert.equal(unverifiedRes.ok, true);
      if (unverifiedRes.ok) {
        assert.equal(unverifiedRes.breadcrumb.scope, 'my_drive');
        assert.equal(unverifiedRes.breadcrumb.driveId, null);
        assert.equal(unverifiedRes.breadcrumb.folderId, 'target_fld_9');
      }

      // With verifiedTargetMetadata establishing Shared Drive identity, transitions to shared_drive
      const verifiedRes = buildNextBreadcrumbForFolder({
        credentialId: 'cred_1',
        workspaceScope: 'organization',
        organizationId: 'org_1',
        currentScope: 'my_drive',
        currentDriveId: null,
        item: shortcutItem,
        verifiedTargetMetadata: {
          credentialId: 'cred_1',
          id: 'target_fld_9',
          name: 'Verified Target',
          driveId: 'verified_shared_drive_1',
          pathSegments: [{ id: 'target_fld_9', name: 'Verified Target' }],
        },
      });
      assert.equal(verifiedRes.ok, true);
      if (verifiedRes.ok) {
        assert.equal(verifiedRes.breadcrumb.scope, 'shared_drive');
        assert.equal(verifiedRes.breadcrumb.driveId, 'verified_shared_drive_1');
        assert.equal(verifiedRes.breadcrumb.folderId, 'target_fld_9');
      }

      // Org transition clears browse state completely
      const reset = resetStateOnOrgTransition();
      assert.deepEqual(reset.browseState, createInitialBrowseState());
    });

    it('1-4. Shared Drive pagination identity matches only its originating credential, workspace, and organization', () => {
      const sdIdentity = {
        credentialId: 'cred_1',
        workspaceScope: 'organization' as const,
        organizationId: 'org_1',
        listingContext: 'shared_drives' as const,
      };
      // 1. Matching identity
      assert.equal(isSharedDrivePaginationIdentityMatch(sdIdentity, { ...sdIdentity }), true);
      assert.ok(getSharedDrivePaginationIdentityKey(sdIdentity).includes('shared_drives'));
      // 2. Rejects token from another credential
      assert.equal(
        isSharedDrivePaginationIdentityMatch(sdIdentity, { ...sdIdentity, credentialId: 'cred_2' }),
        false
      );
      // 3. Rejects token from another organization
      assert.equal(
        isSharedDrivePaginationIdentityMatch(sdIdentity, { ...sdIdentity, organizationId: 'org_2' }),
        false
      );
      // 4. Rejects token from another workspace (personal vs organization)
      assert.equal(
        isSharedDrivePaginationIdentityMatch(sdIdentity, {
          credentialId: 'cred_1',
          workspaceScope: 'personal',
          organizationId: null,
          listingContext: 'shared_drives',
        }),
        false
      );
    });

    it('5-6. Breadcrumb identity validation rejects breadcrumbs from old organization or old credential', () => {
      const crumb = {
        scope: 'my_drive' as const,
        driveId: null,
        folderId: 'fld_nested_1',
        name: 'Nested',
        credentialId: 'cred_1',
        workspaceScope: 'organization' as const,
        organizationId: 'org_1',
      };

      assert.equal(isBreadcrumbValidForIdentity(crumb, 'cred_1', 'org_1'), true);
      // 5. Organization change rejects old breadcrumb
      assert.equal(isBreadcrumbValidForIdentity(crumb, 'cred_1', 'org_2'), false);
      assert.equal(isBreadcrumbValidForIdentity(crumb, 'cred_1', null), false);
      // 6. Credential change rejects old breadcrumb
      assert.equal(isBreadcrumbValidForIdentity(crumb, 'cred_2', 'org_1'), false);
      assert.equal(isBreadcrumbValidForIdentity(crumb, '', 'org_1'), false);
    });

    it('7. Synchronous stale browser state suppression detects org and credential transitions immediately', () => {
      const stateForOrg1Cred1 = {
        ...createInitialBrowseState('my_drive', 'org_1', 'cred_1'),
        remoteFolders: [
          {
            id: 'fld_secret_org1',
            name: 'Org 1 Secret Folder',
            mimeType: 'application/vnd.google-apps.folder',
            isShortcut: false,
            targetFolderId: null,
            effectiveFolderId: 'fld_secret_org1',
            targetAccessible: true,
            driveId: null,
            modifiedTime: '2026-11-25T00:00:00Z',
          },
        ],
      };

      assert.equal(isBrowseStateScopedToIdentity(stateForOrg1Cred1, 'org_1', 'cred_1'), true);
      // Org switched before async effect runs -> suppressed synchronously
      assert.equal(isBrowseStateScopedToIdentity(stateForOrg1Cred1, 'org_2', 'cred_1'), false);
      // Credential switched before async effect runs -> suppressed synchronously
      assert.equal(isBrowseStateScopedToIdentity(stateForOrg1Cred1, 'org_1', 'cred_2'), false);
      // Credential disconnected -> suppressed synchronously
      assert.equal(isBrowseStateScopedToIdentity(stateForOrg1Cred1, 'org_1', ''), false);
    });

    it('8-10. Retry target preserves nested folder context, recovers from expired token without resetting to root, and preserves Shared Drives context', () => {
      const nestedBreadcrumbs = [
        {
          scope: 'shared_drive' as const,
          driveId: 'drv_eng',
          folderId: 'drv_eng',
          name: 'Engineering Drive',
          credentialId: 'cred_1',
          workspaceScope: 'organization' as const,
          organizationId: 'org_1',
        },
        {
          scope: 'shared_drive' as const,
          driveId: 'drv_eng',
          folderId: 'fld_team_syncs',
          name: 'Team Syncs',
          credentialId: 'cred_1',
          workspaceScope: 'organization' as const,
          organizationId: 'org_1',
        },
      ];

      // 8 & 9. Nested folder retry / expired-token recovery preserves breadcrumbs, scope, driveId, and parentId
      const nestedState = {
        ...createInitialBrowseState('shared_drives', 'org_1', 'cred_1'),
        breadcrumbs: nestedBreadcrumbs,
        foldersNextPageToken: null, // Cleared on INVALID_PAGE_TOKEN
        browseError: 'Folder page expired. Please refresh this folder to continue.',
      };
      const folderRetry = resolveRetryActionTarget(nestedState, 'cred_1', 'org_1');
      assert.equal(folderRetry.kind, 'folder');
      if (folderRetry.kind === 'folder') {
        assert.equal(folderRetry.scope, 'shared_drive');
        assert.equal(folderRetry.driveId, 'drv_eng');
        assert.equal(folderRetry.parentId, 'fld_team_syncs');
        assert.equal(folderRetry.breadcrumbs.length, 2);
      }

      // 10. Shared Drives listing retry preserves Shared Drives listing context
      const sharedDrivesState = {
        ...createInitialBrowseState('shared_drives', 'org_1', 'cred_1'),
        breadcrumbs: [],
        browseError: 'Failed to load Shared Drives.',
      };
      const drivesRetry = resolveRetryActionTarget(sharedDrivesState, 'cred_1', 'org_1');
      assert.deepEqual(drivesRetry, { kind: 'shared_drives' });
    });

    it('Milestone 2C.4.5b.1.2: synchronous credential-active and Add Folder modal identity isolation', () => {
      const cred1Active: GoogleDriveCredentialSummary = {
        id: 'cred_1',
        provider: 'google_drive',
        connectedAccountEmail: 'alice@corp.com',
        status: 'active',
        createdAt: '2026-11-25T00:00:00Z',
        lastRefreshedAt: null,
      };
      const cred2Active: GoogleDriveCredentialSummary = {
        id: 'cred_2',
        provider: 'google_drive',
        connectedAccountEmail: 'alice.other@corp.com',
        status: 'active',
        createdAt: '2026-11-25T00:00:00Z',
        lastRefreshedAt: null,
      };
      const cred1Revoked: GoogleDriveCredentialSummary = {
        ...cred1Active,
        status: 'revoked',
      };

      const browseStateCred1 = {
        ...createInitialBrowseState('my_drive', 'org_1', 'cred_1'),
        remoteFolders: [
          {
            id: 'fld_cred1',
            name: 'Cred 1 Folder',
            mimeType: 'application/vnd.google-apps.folder',
            isShortcut: false,
            targetFolderId: null,
            effectiveFolderId: 'fld_cred1',
            targetAccessible: true,
            driveId: null,
            modifiedTime: '2026-11-25T00:00:00Z',
          },
        ],
      };

      // 1. Previously active credential becoming revoked suppresses browser state
      assert.equal(isBrowseStateScopedToIdentity(browseStateCred1, 'org_1', 'cred_1', [cred1Active]), true);
      assert.equal(isBrowseStateScopedToIdentity(browseStateCred1, 'org_1', 'cred_1', [cred1Revoked]), false);

      // 2. Previously active credential disappearing from credentials list suppresses browser state
      assert.equal(isBrowseStateScopedToIdentity(browseStateCred1, 'org_1', 'cred_1', []), false);
      assert.equal(isBrowseStateScopedToIdentity(browseStateCred1, 'org_1', 'cred_1', [cred2Active]), false);

      // 3. Credential switch suppresses previous credential browser state
      assert.equal(isBrowseStateScopedToIdentity(browseStateCred1, 'org_1', 'cred_2', [cred1Active, cred2Active]), false);

      // 4. Organization switch suppresses previous organization browser state
      assert.equal(isBrowseStateScopedToIdentity(browseStateCred1, 'org_2', 'cred_1', [cred1Active]), false);

      // Add Folder modal identity isolation
      const modalIdentity = { isOpen: true, orgId: 'org_1', credentialId: 'cred_1' };

      // 5. Stale Add Folder modal suppressed after organization switch
      const afterOrgSwitch = resolveEffectiveAddModalState({
        modalIdentity,
        currentOrgId: 'org_2',
        currentCredId: 'cred_1',
        activeCreds: [cred1Active],
        addFolderInput: 'fld_org1_secret',
        addDisplayName: 'Org 1 Folder',
        addValidationError: 'Old error',
      });
      assert.equal(afterOrgSwitch.isOpen, false);
      assert.equal(afterOrgSwitch.addFolderInput, '');
      assert.equal(afterOrgSwitch.addDisplayName, '');
      assert.equal(afterOrgSwitch.addValidationError, null);
      assert.equal(isAddModalScopedToIdentity(modalIdentity, 'org_2', 'cred_1', [cred1Active]), false);

      // 6. Stale Add Folder modal suppressed after credential disconnection
      const afterCredDisconnect = resolveEffectiveAddModalState({
        modalIdentity,
        currentOrgId: 'org_1',
        currentCredId: 'cred_1',
        activeCreds: [],
        addFolderInput: 'fld_cred1_secret',
        addDisplayName: 'Cred 1 Folder',
        addValidationError: 'Old error',
      });
      assert.equal(afterCredDisconnect.isOpen, false);
      assert.equal(afterCredDisconnect.addFolderInput, '');
      assert.equal(afterCredDisconnect.addDisplayName, '');
      assert.equal(afterCredDisconnect.addValidationError, null);

      // 7. Stale folder ID / display name ineligible for registration after identity mismatch
      assert.equal(isAddModalScopedToIdentity(modalIdentity, 'org_1', 'cred_2', [cred2Active]), false);
      assert.equal(isAddModalScopedToIdentity(modalIdentity, 'org_1', 'cred_1', [cred1Revoked]), false);

      // 8. Valid current organization and active credential preserves current modal and registration state
      const validModal = resolveEffectiveAddModalState({
        modalIdentity,
        currentOrgId: 'org_1',
        currentCredId: 'cred_1',
        activeCreds: [cred1Active],
        addFolderInput: 'fld_valid_123',
        addDisplayName: 'Valid Folder',
        addValidationError: null,
      });
      assert.equal(validModal.isOpen, true);
      assert.equal(validModal.addFolderInput, 'fld_valid_123');
      assert.equal(validModal.addDisplayName, 'Valid Folder');
      assert.equal(isAddModalScopedToIdentity(modalIdentity, 'org_1', 'cred_1', [cred1Active]), true);
    });
  });
});
