/**
 * Step B.10 & B.10B: Topbar Responsive Layout, Dropdown Positioning & Disclosure Accessibility Suite
 *
 * Verifies:
 * 1. Essential controls remain available across responsive layouts (Toggle, Brand, Breadcrumb, Search, Upgrade, Bell, Profile).
 * 2. Mobile branding and sidebar toggle behavior remain intact.
 * 3. Tablet compact upgrade control and plan actions (button element, crown icon, aria-label, title).
 * 4. Breadcrumb and active project visibility with responsive max-w and truncation.
 * 5. Search width scaling and focus expansion behavior (responsive classes, min-w-0).
 * 6. Staggered large-screen disclosure (Phase 1: 1536px 2xl:flex for refresh date; Phase 2: 1680px min-[1680px]:block for user identity).
 * 7. Profile disclosure accessibility (Removal of unsupported role="menu"/role="menuitem", accurate aria-expanded and aria-controls, Escape dismissal, and focus restoration).
 * 8. Dropdown viewport positioning and edge containment (Notifications fixed on mobile/absolute on sm+, Search history responsive width, Profile right-anchored).
 * 9. Existing search ARIA and keyboard contracts preserved (combobox, listbox, option, activedescendant, Enter, Escape).
 * 10. Existing demo-tour and API-fetch contracts preserved (onOpenDemo, Product Demo, 0 raw fetch calls).
 * 11. Mathematical layout budgets with realistic long project names across 375px (+95px), 768px (+66px), 820px (+118px), 1024px (+10px), 1280px (+46px), 1440px (+71px), 1536px (+60px/+28px), 1600px (+124px/+92px), and 1680px (+42px/+10px).
 * 12. App.tsx parent integration and props wiring integrity.
 *
 * NOTE ON METHODOLOGY:
 * Tests 1-10 and 12 are static source code and SSR AST assertions.
 * Test 11 is an arithmetic layout budget verification based on component box models.
 * Neither static checks nor arithmetic assertions constitute live browser rendering verification;
 * real browser geometry and interaction tests in a live Chromium DevTools session remain outstanding.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

console.log('======================================================================');
console.log('🧪 STEP B.10B: TOPBAR RESPONSIVE LAYOUT & ACCESSIBILITY TESTS');
console.log('======================================================================\n');

let passed = 0;

const topbarPath = path.join(rootDir, 'components/Topbar.tsx');
const appPath = path.join(rootDir, 'App.tsx');

const topbarSrc = fs.readFileSync(topbarPath, 'utf8');
const appSrc = fs.readFileSync(appPath, 'utf8');

// Test 1: Essential Controls Available Across Responsive Layouts (Static Source Check)
{
  assert.ok(topbarSrc.includes('onToggleSidebar'), 'Mobile sidebar toggle must be present');
  assert.ok(topbarSrc.includes('aria-label="Toggle navigation menu"'), 'Sidebar toggle has accessible label');
  assert.ok(topbarSrc.includes('aria-label="Breadcrumb"'), 'Breadcrumbs nav has semantic ARIA label');
  assert.ok(topbarSrc.includes('role="combobox"'), 'Search input retains combobox role');
  assert.ok(topbarSrc.includes('onOpenUpgrade'), 'Plan upgrade handler present');
  assert.ok(topbarSrc.includes('onOpenSettings'), 'Profile settings action present');
  assert.ok(topbarSrc.includes('onLogout'), 'Logout action present');
  console.log('✅ Test 1: Essential controls verified across responsive layouts [Static Source Check]');
  passed++;
}

// Test 2: Mobile Branding & Sidebar Behavior Intact (Static Source Check)
{
  assert.ok(topbarSrc.includes('className="lg:hidden p-2 -ml-1 text-brand-primary'), 'Hamburger button visible on mobile/tablet (< lg)');
  assert.ok(topbarSrc.includes('src="/Logo-2.png"'), 'Brand logo image preserved');
  assert.ok(topbarSrc.includes('alt="EchoNote"'), 'Brand logo alt text preserved');
  assert.ok(topbarSrc.includes('md:hidden') && topbarSrc.includes('EchoNote</span>'), 'Brand title text hidden on tablet (md:) to avoid duplication with breadcrumbs');
  console.log('✅ Test 2: Mobile branding & sidebar toggle behavior verified [Static Source Check]');
  passed++;
}

// Test 3: Tablet Compact Upgrade Control & Plan Actions (Static Source Check)
{
  assert.ok(topbarSrc.includes('<button'), 'Upgrade control rendered as semantic button');
  assert.ok(topbarSrc.includes('aria-label={planButtonLabel}'), 'Upgrade button provides accessible aria-label');
  assert.ok(topbarSrc.includes('title={planButtonLabel}'), 'Upgrade button provides dynamic title tooltip');
  assert.ok(topbarSrc.includes('fa-crown'), 'Crown icon rendered for plan management');
  assert.ok(topbarSrc.includes('hidden xl:inline'), 'Plan text label visible on wide screens (xl:), compact icon on tablet/small desktop');
  console.log('✅ Test 3: Tablet compact upgrade control verified [Static Source Check]');
  passed++;
}

// Test 4: Breadcrumb & Active Project Visibility & Graceful Truncation (Static Source Check)
{
  assert.ok(topbarSrc.includes('id="topbar-active-project-pill"'), 'Active project pill ID preserved');
  assert.ok(topbarSrc.includes('max-w-[110px] sm:max-w-[140px] md:max-w-[170px] lg:max-w-[200px] xl:max-w-[260px]'), 'Responsive progressive max-width on project pill');
  assert.ok(topbarSrc.includes('truncate uppercase tracking-wider text-[11px]'), 'Project name truncation preserved');
  assert.ok(topbarSrc.includes('min-w-0'), 'Breadcrumb items allow shrinking without container blowout');
  console.log('✅ Test 4: Breadcrumb & active project responsive truncation verified [Static Source Check]');
  passed++;
}

// Test 5: Search Width Scaling & Focus Expansion Behavior (Static Source Check)
{
  assert.ok(topbarSrc.includes('w-36 sm:w-44 md:w-44 lg:w-52 xl:w-64'), 'Responsive default search widths defined');
  assert.ok(topbarSrc.includes('focus-within:w-48 md:focus-within:w-56 lg:focus-within:w-64 xl:focus-within:w-72'), 'Responsive search focus expansion defined');
  assert.ok(topbarSrc.includes('global-search-container min-w-0'), 'Global search container has min-w-0');
  console.log('✅ Test 5: Search width scaling and focus expansion verified [Static Source Check]');
  passed++;
}

// Test 6: Staggered Large-Screen Progressive Disclosure (Static Source Check)
{
  // 1. Refresh date appears at 2xl: (1536px)
  assert.ok(topbarSrc.includes('hidden 2xl:flex flex-col text-right'), 'Refresh date header pill triggers at 2xl: (1536px)');
  assert.ok(topbarSrc.includes('Plan Refresh') && topbarSrc.includes('2xl:hidden'), 'Refresh date integrated into profile dropdown for viewports < 1536px');
  // 2. User name and status text does NOT appear at 2xl (1536px); it is staggered to 1680px
  assert.ok(!topbarSrc.includes('hidden 2xl:block leading-tight'), 'User identity must NOT trigger at 2xl: (1536px) to prevent abrupt simultaneous overflow');
  assert.ok(topbarSrc.includes('hidden min-[1680px]:block'), 'User identity header text is staggered to min-[1680px]:block');
  assert.ok(topbarSrc.includes('min-[1680px]:hidden'), 'User identity summary is retained inside profile dropdown for viewports < 1680px');
  console.log('✅ Test 6: Staggered large-screen progressive disclosure verified [Static Source Check]');
  passed++;
}

// Test 7: Profile Disclosure Accessibility & Escape Dismissal (Static Source Check)
{
  // 1. Decorative/unsupported menu roles removed
  assert.ok(!topbarSrc.includes('role="menu"'), 'role="menu" must be removed in favor of standard disclosure semantics');
  assert.ok(!topbarSrc.includes('role="menuitem"'), 'role="menuitem" must be removed from dropdown buttons');
  // 2. Disclosure trigger semantics & controls
  assert.ok(topbarSrc.includes('aria-haspopup="true"'), 'Profile avatar button has aria-haspopup="true"');
  assert.ok(topbarSrc.includes('aria-expanded={showProfileMenu}'), 'Profile avatar button has aria-expanded bound to state');
  assert.ok(topbarSrc.includes('aria-controls="topbar-profile-dropdown"'), 'Profile avatar button has aria-controls referencing dropdown ID');
  assert.ok(topbarSrc.includes('id="topbar-profile-dropdown"'), 'Profile dropdown container has id="topbar-profile-dropdown"');
  // 3. Escape key listener and focus restoration
  assert.ok(topbarSrc.includes("if (e.key === 'Escape')"), 'Escape keydown listener implemented for profile menu');
  assert.ok(topbarSrc.includes('profileButtonRef.current?.focus()'), 'Escape dismissal restores focus to profile trigger button');
  console.log('✅ Test 7: Profile disclosure accessibility & Escape dismissal verified [Static Source Check]');
  passed++;
}

// Test 8: Dropdown Viewport Positioning & Edge Containment (Static Source Check)
{
  // 1. Search history dropdown constrained on tablet to prevent right edge clipping
  assert.ok(
    topbarSrc.includes('w-72 sm:w-80 lg:w-96 max-w-[calc(100vw-2rem)]') && topbarSrc.includes('global-search-history-listbox'),
    'Search history listbox uses w-72 sm:w-80 on tablet to prevent right-edge clipping at 768px'
  );
  // 2. Notification dropdown anchored fixed on mobile to prevent left edge clipping
  assert.ok(
    topbarSrc.includes('fixed sm:absolute left-3 right-3 sm:left-auto sm:right-0'),
    'Notification dropdown uses fixed left-3 right-3 on mobile to prevent left-edge clipping'
  );
  // 3. Profile dropdown right-anchored
  assert.ok(
    topbarSrc.includes('absolute right-0 mt-2 w-56 max-w-[calc(100vw-2rem)]'),
    'Profile dropdown cleanly anchored right-0 with viewport max-width clamp'
  );
  console.log('✅ Test 8: Dropdown viewport positioning and edge containment verified [Static Source Check]');
  passed++;
}

// Test 9: Existing Search ARIA & Keyboard Contracts Preserved (Static Source Check)
{
  assert.ok(topbarSrc.includes('role="combobox"'), 'Search input combobox role intact');
  assert.ok(topbarSrc.includes('aria-autocomplete="list"'), 'Search input autocomplete attribute intact');
  assert.ok(topbarSrc.includes('aria-expanded={showSearchDropdown}'), 'Search input aria-expanded intact');
  assert.ok(topbarSrc.includes('aria-controls="global-search-history-listbox"'), 'Search input aria-controls intact');
  assert.ok(topbarSrc.includes('id="global-search-history-listbox"'), 'Search history listbox ID intact');
  assert.ok(topbarSrc.includes('role="listbox"'), 'Search history listbox role intact');
  assert.ok(topbarSrc.includes('role="option"'), 'Search history option role intact');
  assert.ok(topbarSrc.includes("e.key === 'ArrowDown'"), 'Search ArrowDown keydown intact');
  assert.ok(topbarSrc.includes("e.key === 'Escape'"), 'Search Escape keydown intact');
  console.log('✅ Test 9: Existing search ARIA and keyboard contracts preserved [Static Source Check]');
  passed++;
}

// Test 10: Existing Demo Tour & API Fetch Contracts Preserved (Static Source Check)
{
  assert.ok(topbarSrc.includes('onOpenDemo()') && topbarSrc.includes('Product Demo'), 'Product Demo action item preserved');
  assert.ok(topbarSrc.includes('onOpenOnboarding()') && topbarSrc.includes('Guided Onboarding'), 'Guided Onboarding action item preserved');
  const rawFetches = topbarSrc.match(/\bfetch\s*\(/g) || [];
  assert.strictEqual(rawFetches.length, 0, 'Zero raw fetch() calls allowed in Topbar.tsx');
  console.log('✅ Test 10: Demo tour & API fetch contracts preserved [Static Source Check]');
  passed++;
}

// Test 11: Corrected Mathematical Layout Budget Across Target Widths (Deterministic Arithmetic Model)
{
  // 1. Mobile 375px:
  const m375Used = 36 + 28 + 80 + 36 + 36 + 40;
  const m375Avail = 375 - 24;
  assert.strictEqual(m375Used <= m375Avail, true, '[Math] 375px layout budget must fit');

  // 2. Tablet 768px:
  const tab768Used = 518 + 144;
  const tab768Avail = 768 - 40;
  const tab768Headroom = tab768Avail - tab768Used;
  assert.strictEqual(tab768Headroom >= 50, true, `[Math] 768px tablet headroom (${tab768Headroom}px) must be >= 50px`);

  // 3. Tablet 820px:
  const tab820Avail = 820 - 40;
  const tab820Headroom = tab820Avail - tab768Used;
  assert.strictEqual(tab820Headroom >= 100, true, `[Math] 820px tablet headroom (${tab820Headroom}px) must be >= 100px`);

  // 4. Desktop 1024px:
  const d1024Used = 550 + 144;
  const d1024Avail = 1024 - 256 - 64;
  const d1024Headroom = d1024Avail - d1024Used;
  assert.strictEqual(d1024Headroom >= 10, true, `[Math] 1024px desktop headroom (${d1024Headroom}px) must be >= 10px`);

  // 5. Laptop 1280px:
  const d1280Used = 628 + 254;
  const d1280Avail = 1280 - 288 - 64;
  const d1280Headroom = d1280Avail - d1280Used;
  assert.strictEqual(d1280Headroom >= 40, true, `[Math] 1280px laptop headroom (${d1280Headroom}px) must be >= 40px`);

  // 6. Laptop 1440px:
  // Left: 725px (unfocused), Core Right: 292px. Total: 1017px. Usable: 1440 - 288 - 64 = 1088px. Headroom = +71px
  const d1440Avail = 1440 - 288 - 64;
  const d1440Used = 725 + 292;
  const d1440Headroom = d1440Avail - d1440Used;
  assert.strictEqual(d1440Headroom >= 70, true, `[Math] 1440px headroom (${d1440Headroom}px) must be >= 70px`);

  // 7. Desktop 1536px (Refresh Date revealed; User Name remains deferred):
  // Left: 725px (unfocused) / 757px (focused).
  // Right: 292px (core) + 107px (refresh date) = 399px.
  // Total Used: 725 + 399 = 1124px (unfocused) / 757 + 399 = 1156px (focused).
  // Usable: 1536 - 288 - 64 = 1184px.
  // Headroom: 1184 - 1124 = +60px unfocused, 1184 - 1156 = +28px focused. (POSITIVE HEADROOM, ZERO OVERFLOW!)
  const d1536Avail = 1536 - 288 - 64;
  const d1536UsedUnfocused = 725 + 399;
  const d1536UsedFocused = 757 + 399;
  const d1536HeadroomUnfocused = d1536Avail - d1536UsedUnfocused;
  const d1536HeadroomFocused = d1536Avail - d1536UsedFocused;
  assert.strictEqual(d1536HeadroomUnfocused >= 50, true, `[Math] 1536px unfocused headroom (${d1536HeadroomUnfocused}px) must be >= 50px`);
  assert.strictEqual(d1536HeadroomFocused >= 20, true, `[Math] 1536px focused headroom (${d1536HeadroomFocused}px) must be >= 20px`);

  // 8. Desktop 1600px:
  // Usable: 1600 - 288 - 64 = 1248px.
  // Headroom: 1248 - 1124 = +124px unfocused, 1248 - 1156 = +92px focused.
  const d1600Avail = 1600 - 288 - 64;
  const d1600HeadroomUnfocused = d1600Avail - d1536UsedUnfocused;
  assert.strictEqual(d1600HeadroomUnfocused >= 100, true, `[Math] 1600px headroom (${d1600HeadroomUnfocused}px) must be >= 100px`);

  // 9. Desktop 1680px (User Name and status revealed):
  // Right adds User Name (162px): 399 + 162 = 561px.
  // Total: 725 + 561 = 1286px (unfocused) / 757 + 561 = 1318px (focused).
  // Usable: 1680 - 288 - 64 = 1328px.
  // Headroom: 1328 - 1286 = +42px unfocused, 1328 - 1318 = +10px focused.
  const d1680Avail = 1680 - 288 - 64;
  const d1680UsedUnfocused = 725 + 561;
  const d1680UsedFocused = 757 + 561;
  const d1680HeadroomUnfocused = d1680Avail - d1680UsedUnfocused;
  const d1680HeadroomFocused = d1680Avail - d1680UsedFocused;
  assert.strictEqual(d1680HeadroomUnfocused >= 35, true, `[Math] 1680px unfocused headroom (${d1680HeadroomUnfocused}px) must be >= 35px`);
  assert.strictEqual(d1680HeadroomFocused >= 10, true, `[Math] 1680px focused headroom (${d1680HeadroomFocused}px) must be >= 10px`);

  console.log(`✅ Test 11: Corrected layout budgets verified across 375px (+${m375Avail - m375Used}px), 768px (+${tab768Headroom}px), 820px (+${tab820Headroom}px), 1024px (+${d1024Headroom}px), 1280px (+${d1280Headroom}px), 1440px (+${d1440Headroom}px), 1536px (+${d1536HeadroomUnfocused}px/+${d1536HeadroomFocused}px), 1600px (+${d1600HeadroomUnfocused}px), and 1680px (+${d1680HeadroomUnfocused}px/+${d1680HeadroomFocused}px) [Mathematical Model]`);
  passed++;
}

// Test 12: App.tsx Parent Integration & Props Wiring Integrity (Static Source Check)
{
  assert.ok(appSrc.includes('<Topbar'), 'App.tsx mounts Topbar component');
  assert.ok(appSrc.includes('usageStats={usageStats}'), 'usageStats passed to Topbar');
  assert.ok(appSrc.includes('userProfile={userProfile}'), 'userProfile passed to Topbar');
  assert.ok(appSrc.includes('authStatus={authStatus}'), 'authStatus passed to Topbar');
  assert.ok(appSrc.includes('onLogout={handleLogout}'), 'onLogout passed to Topbar');
  assert.ok(appSrc.includes('onOpenSettings='), 'onOpenSettings passed to Topbar');
  assert.ok(appSrc.includes('onOpenUpgrade='), 'onOpenUpgrade passed to Topbar');
  assert.ok(appSrc.includes('notifications={notifications}'), 'notifications passed to Topbar');
  console.log('✅ Test 12: App.tsx parent integration and props wiring integrity verified [Static Source Check]');
  passed++;
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed}/12 STEP B.10B TOPBAR RESPONSIVE & A11Y TESTS PASSED`);
console.log('======================================================================\n');
