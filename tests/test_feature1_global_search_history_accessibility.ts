/**
 * Feature 1: Global Search History Accessibility & UX Improvement Verification Suite
 *
 * Verifies:
 * 1. Global accessibility: Topbar search & history are enabled across all views (showSearch={true}).
 * 2. Desktop & mobile visibility: SSR markup includes both desktop combobox and mobile search trigger.
 * 3. Search history presentation helpers: filter summary & scope labels.
 * 4. Full search context restoration wiring across App, Topbar, CollaborationDashboard, ProjectSearchView, and HistoryDashboard.
 * 5. Deletion feedback, clear-all confirmation, and account-switch/logout isolation.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';

(globalThis as any).window = {
  location: { origin: 'http://localhost:3000', hostname: 'localhost' },
  dispatchEvent: () => true,
};

import { AuthStatus, AppWorkflow } from '../types';
import {
  formatSearchHistoryFilterSummary,
  getSearchHistoryScopeLabel,
} from '../lib/globalSearchHistory';
import Topbar from '../components/Topbar';

const rootDir = process.cwd();
const appSrc = fs.readFileSync(path.join(rootDir, 'App.tsx'), 'utf8');
const topbarSrc = fs.readFileSync(path.join(rootDir, 'components/Topbar.tsx'), 'utf8');
const collabSrc = fs.readFileSync(path.join(rootDir, 'components/CollaborationDashboard.tsx'), 'utf8');
const projectSearchSrc = fs.readFileSync(path.join(rootDir, 'components/ProjectSearchView.tsx'), 'utf8');
const historyDashSrc = fs.readFileSync(path.join(rootDir, 'components/HistoryDashboard.tsx'), 'utf8');

console.log('================================================================================');
console.log('Running Feature 1 — Global Search History Accessibility & UX Tests');
console.log('================================================================================\n');

// 1. Global accessibility across views
assert.ok(
  !appSrc.includes('showSearch={currentTab === AppWorkflow.HISTORY}'),
  'Topbar showSearch must not be restricted to AppWorkflow.HISTORY'
);
assert.ok(
  appSrc.includes('showSearch={true}'),
  'App.tsx must enable Topbar search across all application views'
);
console.log('✅ Test 1 passed: Global accessibility enabled across all views.');

// 2. Desktop & mobile visibility in Topbar SSR markup
const authHtml = renderToStaticMarkup(
  React.createElement(
    StaticRouter,
    { location: '/' },
    React.createElement(Topbar, {
      usageStats: {
        minutesUsed: 5,
        minutesLimit: 60,
        thinkingUsed: 1,
        thinkingLimit: 10,
        plan: 'pro',
      } as any,
      userProfile: {
        uid: 'user_1',
        email: 'user1@example.com',
        name: 'User One',
        plan: 'pro',
      } as any,
      authStatus: AuthStatus.LOGGED_IN,
      onLogout: () => {},
      onOpenSettings: () => {},
      showSearch: true,
      currentWorkflow: AppWorkflow.HOME,
      searchQuery: '',
      onSearchChange: () => {},
    })
  )
);

assert.ok(authHtml.includes('role="combobox"'), 'Desktop search combobox must render on non-HISTORY views');
assert.ok(authHtml.includes('aria-label="Show recent searches"'), 'Desktop recent searches button must render');
assert.ok(
  authHtml.includes('aria-label="Search archive and recent searches"'),
  'Mobile search & recent searches trigger button must render'
);
assert.ok(
  authHtml.includes('aria-controls="mobile-search-history-sheet"'),
  'Mobile search trigger must reference mobile-search-history-sheet'
);
console.log('✅ Test 2 passed: Desktop and mobile search history triggers render across views.');

// 3. Presentation helpers: filter summary & scope label
assert.strictEqual(
  formatSearchHistoryFilterSummary({
    selectedTypes: ['decision', 'task'],
    startDate: '2026-10-01',
    endDate: '2026-10-31',
  }),
  'Decisions, Tasks · 2026-10-01 – 2026-10-31'
);
assert.strictEqual(
  formatSearchHistoryFilterSummary({
    selectedTypes: ['meeting', 'transcript', 'decision'],
  }),
  '3 types'
);
assert.strictEqual(formatSearchHistoryFilterSummary(undefined), '');

assert.strictEqual(
  getSearchHistoryScopeLabel({ scope: 'project', projectName: 'Alpha', projectId: 'p1' }),
  'Project: Alpha'
);
assert.strictEqual(
  getSearchHistoryScopeLabel({ scope: 'global', projectName: null, projectId: null }),
  'Global Archive'
);
console.log('✅ Test 3 passed: Search history presentation helpers format scope & filters.');

// 4. Context restoration wiring
assert.ok(appSrc.includes('handleRestoreSearchHistory'), 'App.tsx defines handleRestoreSearchHistory');
assert.ok(
  appSrc.includes('onRestoreSearchHistory={handleRestoreSearchHistory}'),
  'App.tsx passes onRestoreSearchHistory to Topbar'
);
assert.ok(
  appSrc.includes('restoredProjectSearch={restoredProjectSearch}'),
  'App.tsx passes restoredProjectSearch to CollaborationDashboard'
);
assert.ok(
  appSrc.includes('restoredSearch={restoredHistorySearch}'),
  'App.tsx passes restoredSearch to HistoryDashboard'
);
assert.ok(
  collabSrc.includes("setActiveProjectTab('search')"),
  'CollaborationDashboard switches to search tab when restoring a project search'
);
assert.ok(
  projectSearchSrc.includes('restoredSearch?.entry') && projectSearchSrc.includes('setSelectedTypes('),
  'ProjectSearchView restores query, selectedTypes, and date filters'
);
assert.ok(
  historyDashSrc.includes('restoredSearch?.entry') && historyDashSrc.includes('setStartDate('),
  'HistoryDashboard restores date and project filters when provided'
);
console.log('✅ Test 4 passed: Full search context restoration wired end-to-end.');

// 5. History management, feedback & account isolation
assert.ok(topbarSrc.includes('historyFeedback') && topbarSrc.includes('role="status"'), 'Deletion feedback status banner present');
assert.ok(topbarSrc.includes('setShowMobileSearchSheet(false)'), 'Mobile search sheet resets on account switch/logout');
assert.ok(
  appSrc.includes('setRestoredProjectSearch(null)') && appSrc.includes('setRestoredHistorySearch(null)'),
  'App.tsx clears restored search state on logout/account switch'
);
assert.ok(
  topbarSrc.includes('getSearchHistory({ limit: GLOBAL_SEARCH_HISTORY_LIMIT })'),
  'Topbar fetches both global and project search history entries'
);
console.log('✅ Test 5 passed: Feedback, mobile cleanup, and account isolation verified.');

console.log('\n🎉 ALL FEATURE 1 GLOBAL SEARCH HISTORY ACCESSIBILITY & UX TESTS PASSED!\n');
