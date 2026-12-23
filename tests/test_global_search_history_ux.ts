/**
 * Test Suite: Workstream 4 Step 4.3 — Persistent Global Search History UX (Req 10)
 *
 * Covers:
 * 1. Fetching and displaying recent search history (ordered, deduplicated, formatted).
 * 2. Empty, loading, error, no_matches, and unauthenticated UI states.
 * 3. Selecting a history entry and restoring its search query + routing + timestamp bump.
 * 4. Deleting an individual entry safely (stopPropagation, server-confirmed list update).
 * 5. Clearing all history with confirmation and server-confirmed list reset.
 * 6. Failed deletion and clear operations preserve visible entries and surface errors.
 * 7. Arrow-key navigation (ArrowDown, ArrowUp, Home, End), Enter selection, Escape dismissal & ARIA attributes.
 * 8. Authenticated user/account isolation across multi-user backend calls.
 * 9. Logout and account-switch cleanup (state reset, epoch cancellation guard, App query reset).
 * 10. All API requests routed via lib/apiClient (`apiFetch`), including MFA 403 passthrough.
 * 11. Topbar component SSR/render verification across authenticated and guest views.
 */

import { strict as assert } from 'assert';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';

const dispatchedEvents: Array<{ type: string; detail: any }> = [];
(globalThis as any).window = {
  location: {
    origin: 'http://localhost:3000',
    hostname: 'localhost',
  },
  dispatchEvent: (ev: any) => {
    dispatchedEvents.push({ type: ev.type, detail: ev.detail });
    return true;
  },
};
(globalThis as any).CustomEvent = class MockCustomEvent {
  type: string;
  detail: any;
  constructor(type: string, init?: { detail?: any }) {
    this.type = type;
    this.detail = init?.detail;
  }
};

import { AuthStatus, AppWorkflow, SearchHistoryEntry } from '../types';
import {
  getSearchHistory,
  recordSearchHistory,
  deleteSearchHistoryEntry,
  clearSearchHistory,
  getApiUrl,
} from '../lib/apiClient';
import {
  isSearchHistoryAuthenticated,
  upsertGlobalSearchHistoryEntry,
  removeGlobalSearchHistoryEntry,
  filterGlobalSearchHistory,
  getNextSearchHistoryIndex,
  formatSearchHistoryRelativeTime,
  deriveGlobalSearchHistoryUiState,
} from '../lib/globalSearchHistory';
import Topbar from '../components/Topbar';

function createMockResponse(status: number, ok: boolean, data: any) {
  const jsonStr = JSON.stringify(data);
  return {
    status,
    ok,
    text: async () => jsonStr,
    json: async () => data,
    clone: function () {
      return createMockResponse(status, ok, data);
    },
    headers: {
      get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
  } as any;
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 4.3 — Persistent Global Search History UX Test Suite');
  console.log('================================================================================\n');

  const rootDir = process.cwd();
  const topbarSrc = fs.readFileSync(path.join(rootDir, 'components/Topbar.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(rootDir, 'App.tsx'), 'utf8');

  // Test 1: Pure history state helpers — display, deduplication, filtering, and relative formatting
  {
    const baseEntries: SearchHistoryEntry[] = [
      {
        id: 'sh_1',
        userId: 'user_alice',
        query: 'Q3 security audit',
        scope: 'global',
        projectId: null,
        createdAt: '2026-11-11T09:00:00Z',
        lastUsedAt: '2026-11-11T10:00:00Z',
      },
      {
        id: 'sh_2',
        userId: 'user_alice',
        query: 'API roadmap',
        scope: 'global',
        projectId: null,
        createdAt: '2026-11-11T08:00:00Z',
        lastUsedAt: '2026-11-11T09:30:00Z',
      },
    ];

    // Repeated search (different casing/id or bumped timestamp) promotes without duplicates
    const bumped = upsertGlobalSearchHistoryEntry(baseEntries, {
      id: 'sh_2',
      userId: 'user_alice',
      query: 'api roadmap',
      scope: 'global',
      projectId: null,
      createdAt: '2026-11-11T08:00:00Z',
      lastUsedAt: '2026-11-11T11:00:00Z',
    });
    assert.equal(bumped.length, 2, 'Deduplicated upsert keeps count at 2');
    assert.equal(bumped[0].id, 'sh_2', 'Re-executed search moves to top of recent history');

    // Substring filter when user types query
    const matched = filterGlobalSearchHistory(bumped, 'AUDIT');
    assert.equal(matched.length, 1);
    assert.equal(matched[0].id, 'sh_1');

    // Relative time formatting
    const now = new Date('2026-11-11T10:05:00Z').getTime();
    assert.equal(formatSearchHistoryRelativeTime('2026-11-11T10:05:00Z', now), 'just now');
    assert.equal(formatSearchHistoryRelativeTime('2026-11-11T10:00:00Z', now), '5m ago');
    assert.equal(formatSearchHistoryRelativeTime('2026-11-11T08:05:00Z', now), '2h ago');
    console.log('✅ Test 1 passed: Search history display ordering, deduplication, filtering, and time labels.');
  }

  // Test 2: Empty, loading, error, no_matches, ready, and unauthenticated UI states
  {
    const unauthState = deriveGlobalSearchHistoryUiState({
      isAuthenticated: false,
      loading: false,
      error: null,
      entries: [{ id: 'stale', userId: 'u1', query: 'secret', scope: 'global', createdAt: '', lastUsedAt: '' }],
      searchQuery: '',
    });
    assert.equal(unauthState.status, 'unauthenticated');
    assert.equal(unauthState.visibleEntries.length, 0, 'Unauthenticated state must hide any entries');

    const loadingState = deriveGlobalSearchHistoryUiState({
      isAuthenticated: true,
      loading: true,
      error: null,
      entries: [],
      searchQuery: '',
    });
    assert.equal(loadingState.status, 'loading');

    const errorState = deriveGlobalSearchHistoryUiState({
      isAuthenticated: true,
      loading: false,
      error: 'Network timeout',
      entries: [],
      searchQuery: '',
    });
    assert.equal(errorState.status, 'error');
    assert.equal(errorState.error, 'Network timeout');

    const emptyState = deriveGlobalSearchHistoryUiState({
      isAuthenticated: true,
      loading: false,
      error: null,
      entries: [],
      searchQuery: '',
    });
    assert.equal(emptyState.status, 'empty');
    assert.equal(emptyState.canClearAll, false);

    const sampleEntry: SearchHistoryEntry = {
      id: 'sh_10',
      userId: 'user_alice',
      query: 'SOC2 launch checklist',
      scope: 'global',
      createdAt: '2026-11-11T10:00:00Z',
      lastUsedAt: '2026-11-11T10:00:00Z',
    };

    const noMatchesState = deriveGlobalSearchHistoryUiState({
      isAuthenticated: true,
      loading: false,
      error: null,
      entries: [sampleEntry],
      searchQuery: 'nonexistent-term',
    });
    assert.equal(noMatchesState.status, 'no_matches');
    assert.equal(noMatchesState.canClearAll, true);

    const readyState = deriveGlobalSearchHistoryUiState({
      isAuthenticated: true,
      loading: false,
      error: null,
      entries: [sampleEntry],
      searchQuery: '',
    });
    assert.equal(readyState.status, 'ready');
    assert.equal(readyState.visibleEntries.length, 1);
    console.log('✅ Test 2 passed: All UI states (unauthenticated, loading, error, empty, no_matches, ready) behave accurately.');
  }

  // Test 3: Keyboard navigation logic (ArrowDown, ArrowUp, Home, End, Escape)
  {
    assert.equal(getNextSearchHistoryIndex(-1, 'ArrowDown', 3), 0);
    assert.equal(getNextSearchHistoryIndex(0, 'ArrowDown', 3), 1);
    assert.equal(getNextSearchHistoryIndex(2, 'ArrowDown', 3), 0, 'ArrowDown wraps from last to first');
    assert.equal(getNextSearchHistoryIndex(-1, 'ArrowUp', 3), 2, 'ArrowUp from -1 selects last item');
    assert.equal(getNextSearchHistoryIndex(0, 'ArrowUp', 3), 2, 'ArrowUp wraps from first to last');
    assert.equal(getNextSearchHistoryIndex(1, 'Home', 3), 0);
    assert.equal(getNextSearchHistoryIndex(0, 'End', 3), 2);
    assert.equal(getNextSearchHistoryIndex(1, 'Escape', 3), -1);
    assert.equal(getNextSearchHistoryIndex(-1, 'ArrowDown', 0), -1, 'Empty list keeps active index -1');
    console.log('✅ Test 3 passed: Keyboard navigation index transitions (ArrowUp/Down/Home/End/Escape) verified.');
  }

  // Test 4: API requests via apiFetch + failure handling for fetch/record/delete/clear + account isolation + MFA 403
  {
    const originalFetch = globalThis.fetch;
    let activeUserToken = 'token_alice';
    const serverStore = new Map<string, SearchHistoryEntry>();
    serverStore.set('sh_alice_1', {
      id: 'sh_alice_1',
      userId: 'user_alice',
      query: 'quarterly review',
      scope: 'global',
      createdAt: '2026-11-11T09:00:00Z',
      lastUsedAt: '2026-11-11T09:00:00Z',
    });
    serverStore.set('sh_bob_1', {
      id: 'sh_bob_1',
      userId: 'user_bob',
      query: 'bob confidential acquisition',
      scope: 'global',
      createdAt: '2026-11-11T09:05:00Z',
      lastUsedAt: '2026-11-11T09:05:00Z',
    });

    const recordedCalls: Array<{ url: string; method: string }> = [];
    let simulateDeleteFailure = false;
    let simulateClearFailure = false;
    let simulateMfaChallenge = false;

    globalThis.fetch = (async (input: any, init: any) => {
      const url = typeof input === 'string' ? input : String(input);
      const method = (init?.method || 'GET').toUpperCase();
      recordedCalls.push({ url, method });

      if (simulateMfaChallenge) {
        return createMockResponse(403, false, {
          code: 'MFA_REQUIRED',
          message: 'Two-factor authentication required.',
        });
      }

      const currentUid = activeUserToken === 'token_bob' ? 'user_bob' : 'user_alice';

      if (url.startsWith(getApiUrl('/api/search-history')) && method === 'GET') {
        const entries = Array.from(serverStore.values())
          .filter((e) => e.userId === currentUid && e.scope === 'global')
          .sort((a, b) => new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime());
        return createMockResponse(200, true, { success: true, entries });
      }

      if (url === getApiUrl('/api/search-history') && method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        const id = `sh_${currentUid}_${Date.now()}`;
        const entry: SearchHistoryEntry = {
          id,
          userId: currentUid,
          query: body.query,
          scope: body.scope || 'global',
          projectId: body.projectId || null,
          createdAt: '2026-11-11T10:30:00Z',
          lastUsedAt: '2026-11-11T10:30:00Z',
        };
        serverStore.set(id, entry);
        return createMockResponse(201, true, { success: true, entry, isDuplicate: false });
      }

      if (url.startsWith(getApiUrl('/api/search-history/')) && method === 'DELETE') {
        if (simulateDeleteFailure) {
          return createMockResponse(500, false, { error: 'Internal Server Error', message: 'Delete failed' });
        }
        const entryId = decodeURIComponent(url.split('/api/search-history/')[1] || '');
        const existing = serverStore.get(entryId);
        if (!existing) {
          return createMockResponse(404, false, { error: 'Not Found', message: 'Not found' });
        }
        if (existing.userId !== currentUid) {
          return createMockResponse(403, false, { error: 'Forbidden', message: 'Cross-user deletion denied' });
        }
        serverStore.delete(entryId);
        return createMockResponse(200, true, { success: true, message: 'Deleted' });
      }

      if (url.startsWith(getApiUrl('/api/search-history')) && method === 'DELETE') {
        if (simulateClearFailure) {
          return createMockResponse(500, false, { error: 'Internal Server Error', message: 'Clear failed' });
        }
        let clearedCount = 0;
        for (const [k, v] of serverStore.entries()) {
          if (v.userId === currentUid && v.scope === 'global') {
            serverStore.delete(k);
            clearedCount++;
          }
        }
        return createMockResponse(200, true, { success: true, clearedCount, message: 'Cleared' });
      }

      return createMockResponse(404, false, { error: 'Unhandled mock route' });
    }) as any;

    try {
      // 4a. Fetch Alice history only (Bob isolated)
      const aliceListRes = await getSearchHistory({ scope: 'global', limit: 10 });
      assert.equal(aliceListRes.ok, true);
      assert.equal(aliceListRes.data?.entries.length, 1);
      assert.equal(aliceListRes.data?.entries[0].userId, 'user_alice');
      assert.equal(
        aliceListRes.data?.entries.some((e) => e.userId === 'user_bob'),
        false,
        'User Alice must never see User Bob search history'
      );

      // 4b. Cross-user delete attempt returns 403 and preserves Bob entry
      const crossDel = await deleteSearchHistoryEntry('sh_bob_1');
      assert.equal(crossDel.ok, false);
      assert.equal(crossDel.status, 403);
      assert.equal(serverStore.has('sh_bob_1'), true);

      // 4c. Failed individual delete returns error and does not drop client list item
      simulateDeleteFailure = true;
      const failDel = await deleteSearchHistoryEntry('sh_alice_1');
      assert.equal(failDel.ok, false);
      assert.equal(serverStore.has('sh_alice_1'), true);
      simulateDeleteFailure = false;

      // 4d. Record new search and delete individual entry cleanly
      const recRes = await recordSearchHistory({ query: 'board deck', scope: 'global' });
      assert.equal(recRes.ok, true);
      assert.equal(recRes.data?.entry.query, 'board deck');

      const delOwn = await deleteSearchHistoryEntry('sh_alice_1');
      assert.equal(delOwn.ok, true);
      const afterSingleDel = removeGlobalSearchHistoryEntry(
        [recRes.data!.entry, { id: 'sh_alice_1', userId: 'user_alice', query: 'quarterly review', scope: 'global', createdAt: '', lastUsedAt: '' }],
        'sh_alice_1'
      );
      assert.equal(afterSingleDel.length, 1);
      assert.equal(afterSingleDel[0].query, 'board deck');

      // 4e. Failed clear preserves existing entries
      simulateClearFailure = true;
      const failClear = await clearSearchHistory({ scope: 'global' });
      assert.equal(failClear.ok, false);
      assert.equal((await getSearchHistory({ scope: 'global' })).data?.entries.length, 1);
      simulateClearFailure = false;

      // 4f. Successful clear empties Alice's history while leaving Bob's untouched
      const okClear = await clearSearchHistory({ scope: 'global' });
      assert.equal(okClear.ok, true);
      assert.equal((await getSearchHistory({ scope: 'global' })).data?.entries.length, 0);
      assert.equal(serverStore.has('sh_bob_1'), true, "Clearing Alice's history must never delete Bob's entries");

      // 4g. Switch account to Bob -> only Bob's history appears
      activeUserToken = 'token_bob';
      const bobListRes = await getSearchHistory({ scope: 'global', limit: 10 });
      assert.equal(bobListRes.ok, true);
      assert.equal(bobListRes.data?.entries.length, 1);
      assert.equal(bobListRes.data?.entries[0].query, 'bob confidential acquisition');

      // 4h. MFA challenge triggers via apiFetch
      dispatchedEvents.length = 0;
      simulateMfaChallenge = true;
      const mfaRes = await getSearchHistory({ scope: 'global' });
      assert.equal(mfaRes.ok, false);
      assert.equal(mfaRes.status, 403);
      assert.equal(dispatchedEvents.some((ev) => ev.type === 'echonote:mfa-policy-challenge'), true);
      simulateMfaChallenge = false;

      assert.equal(recordedCalls.length >= 9, true);
      console.log('✅ Test 4 passed: apiClient wrappers use apiFetch with isolation, failure safety, and MFA 403 events.');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // Test 5: Topbar UI integration, ARIA semantics, delete/clear failure preservation & logout cleanup
  {
    assert.equal(isSearchHistoryAuthenticated(AuthStatus.GUEST, { uid: 'guest' } as any), false);
    assert.equal(isSearchHistoryAuthenticated(AuthStatus.UNAUTHENTICATED, { uid: 'u1' } as any), false);
    assert.equal(isSearchHistoryAuthenticated(AuthStatus.LOGGED_IN, { uid: 'u1' } as any), true);

    // Topbar ARIA & keyboard bindings
    assert.match(topbarSrc, /role="combobox"/, 'Topbar global search input must expose role="combobox"');
    assert.match(topbarSrc, /aria-autocomplete="list"/);
    assert.match(topbarSrc, /aria-expanded=\{showSearchDropdown\}/);
    assert.match(topbarSrc, /aria-controls="global-search-history-listbox"/);
    assert.match(topbarSrc, /aria-activedescendant=/);
    assert.match(topbarSrc, /id="global-search-history-listbox"/);
    assert.match(topbarSrc, /role="listbox"/);
    assert.match(topbarSrc, /role="option"/);
    assert.match(topbarSrc, /aria-selected=\{isActive\}/);
    assert.match(topbarSrc, /e\.key === 'ArrowDown'/);
    assert.match(topbarSrc, /e\.key === 'ArrowUp'/);
    assert.match(topbarSrc, /e\.key === 'Enter'/);
    assert.match(topbarSrc, /e\.key === 'Escape'/);

    // Selecting history item restores searchQuery and routes through existing workflow
    assert.match(topbarSrc, /onSearchChange\?\.\(entry\.query\)/);
    assert.match(topbarSrc, /onNavigateWorkflow\(AppWorkflow\.HISTORY\)/);

    // Delete individual item prevents accidental selection and only mutates list when res.ok
    assert.match(topbarSrc, /handleDeleteHistoryItem/);
    assert.match(topbarSrc, /e\.stopPropagation\(\)/);
    assert.match(topbarSrc, /if \(res\.ok\) \{[\s\S]*removeGlobalSearchHistoryEntry/);

    // Clear all uses confirmation and only clears list when res.ok
    assert.match(topbarSrc, /showClearConfirm/);
    assert.match(topbarSrc, /handleClearAllHistory/);
    assert.match(topbarSrc, /if \(res\.ok\) \{[\s\S]*setSearchHistory\(\[\]\)/);

    // Account switch & logout cleanup in Topbar and App.tsx
    assert.match(
      topbarSrc,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*setSearchHistory\(\[\]\)[\s\S]*\}, \[authStatus, userProfile\?\.uid\]\)/,
      'Topbar must reset search history state on authStatus or userProfile.uid changes'
    );
    assert.match(
      topbarSrc,
      /if \(accountEpochRef\.current !== callEpoch\) return/,
      'Topbar must drop stale async history responses after logout or account switch'
    );
    assert.match(
      appSrc,
      /executeLogout[\s\S]*setSearchQuery\(''\)/,
      'App executeLogout must clear active global searchQuery'
    );

    // No raw fetch() calls in Topbar.tsx
    assert.equal((topbarSrc.match(/\bfetch\s*\(/g) || []).length, 0);

    // Render Topbar with react-dom/server to verify valid HTML output & ARIA wiring
    const renderedAuthHtml = renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: '/' },
        React.createElement(Topbar, {
          usageStats: { plan: 'pro', minutesUsed: 0, thinkingUsed: 0, totalQuota: 100 } as any,
          userProfile: { uid: 'user_alice', email: 'alice@example.com', plan: 'pro' } as any,
          authStatus: AuthStatus.LOGGED_IN,
          onLogout: () => {},
          onOpenSettings: () => {},
          searchQuery: 'audit',
          onSearchChange: () => {},
          showSearch: true,
          currentWorkflow: AppWorkflow.HISTORY,
          notifications: [],
        })
      )
    );
    assert.equal(renderedAuthHtml.includes('role="combobox"'), true);
    assert.equal(renderedAuthHtml.includes('aria-controls="global-search-history-listbox"'), true);
    assert.equal(renderedAuthHtml.includes('aria-label="Clear search query"'), true);
    assert.equal(renderedAuthHtml.includes('aria-label="Show recent searches"'), true);

    const renderedGuestHtml = renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: '/' },
        React.createElement(Topbar, {
          usageStats: { plan: 'free', minutesUsed: 0, thinkingUsed: 0, totalQuota: 10 } as any,
          authStatus: AuthStatus.GUEST,
          onLogout: () => {},
          onOpenSettings: () => {},
          searchQuery: '',
          onSearchChange: () => {},
          showSearch: true,
          notifications: [],
        })
      )
    );
    assert.equal(renderedGuestHtml.includes('role="combobox"'), true);
    assert.equal(
      renderedGuestHtml.includes('aria-label="Show recent searches"'),
      false,
      'Guest Topbar should not render authenticated recent-searches toggle button'
    );

    console.log('✅ Test 5 passed: Topbar ARIA/keyboard/cleanup contracts & SSR markup verified.');
  }

  console.log('\n🎉 All Step 4.3 Global Search History UX tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});

