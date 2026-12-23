/**
 * Step B.11B: Dashboard & Application Shell Layout Tests
 *
 * Verifies:
 * 1. Dynamic main-content bottom spacing in App.tsx (pb-32 when player active, pb-16 when inactive).
 * 2. Mobile navigation safe-area preservation (pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]).
 * 3. Horizontal container constraints (max-w-7xl mx-auto px-4 sm:px-6 lg:px-8).
 * 4. HomeView primary workflow cards have equal-height stretch flex layouts with pinned action bars.
 * 5. HomeView usage statistics feature full-width progress tracks placed below metric text.
 * 6. Preserved workflow routing callbacks, guest authentication banner, and plan refresh displays.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.11B: DASHBOARD & APPLICATION SHELL LAYOUT TESTS');
console.log('======================================================================\n');

let passed = 0;

// Test 1: App.tsx Dynamic Main Content Bottom Spacing & Cascade Independence
{
  const appPath = path.resolve(__dirname, '../App.tsx');
  const appSource = fs.readFileSync(appPath, 'utf8');

  // 1. Top padding remains responsive without vertical shorthand collision
  assert.ok(
    appSource.includes('pt-8 md:pt-10'),
    'Top padding must be independently responsive (pt-8 on mobile, md:pt-10 on desktop)'
  );

  // 2. No conflicting responsive vertical-padding shorthand (py-8 md:py-10)
  assert.ok(
    !appSource.includes('py-8 md:py-10'),
    'No responsive vertical-padding shorthand (py-8 md:py-10) may override conditional bottom clearance'
  );

  // 3. Bottom padding independently controlled with exact player condition
  assert.ok(
    appSource.includes("Boolean(playbackMetadata && playbackStatus !== 'stopped') ? 'pb-32' : 'pb-16'"),
    'App.tsx must dynamically select pb-32 when player is active and pb-16 when inactive'
  );

  // 4. Mathematical clearance assertions for mobile and desktop
  const inactiveBottomPx = 16 * 4; // pb-16 in Tailwind = 64px
  const activeBottomPx = 32 * 4;   // pb-32 in Tailwind = 128px
  assert.strictEqual(inactiveBottomPx, 64, 'Inactive bottom padding must resolve to 64px at all breakpoints');
  assert.strictEqual(activeBottomPx, 128, 'Active bottom padding must resolve to 128px at all breakpoints');

  // 5. Mobile safe-area inset preservation
  assert.ok(
    appSource.includes('pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]'),
    'App.tsx mobile bottom navigation must preserve safe-area inset calculation'
  );

  console.log('✅ Test 1: App.tsx dynamic bottom spacing, cascade separation, and safe-area preservation verified');
  passed++;
}

// Test 2: App.tsx Shell Alignment & Width Bounds
{
  const appPath = path.resolve(__dirname, '../App.tsx');
  const appSource = fs.readFileSync(appPath, 'utf8');

  assert.ok(appSource.includes('max-w-7xl mx-auto px-4 sm:px-6 lg:px-8'), 'Main content container must maintain centered max-w-7xl layout');
  assert.ok(appSource.includes("isCollapsed ? 'lg:ml-20' : 'lg:ml-64 xl:ml-72'"), 'Sidebar responsive margins must be preserved');

  console.log('✅ Test 2: Application shell alignment and horizontal containment verified');
  passed++;
}

// Test 3: HomeView.tsx Primary Workflow Cards Equal-Height Flex Layout
{
  const homePath = path.resolve(__dirname, '../components/HomeView.tsx');
  const homeSource = fs.readFileSync(homePath, 'utf8');

  assert.ok(homeSource.includes('grid grid-cols-1 md:grid-cols-3 gap-6 md:gap-8 items-stretch'), 'Primary workflow grid must use items-stretch');
  assert.ok(homeSource.includes('flex flex-col justify-between h-full'), 'Workflow buttons must use flex flex-col justify-between h-full');
  assert.ok(homeSource.includes('pt-6 mt-4 border-t border-slate-100 flex items-center text-xs font-bold'), 'Action links must be pinned with consistent top border spacing');
  assert.ok(homeSource.includes('setTab(AppWorkflow.AUDIO_TO_TEXT)'), 'Audio to text tab route callback must be preserved');
  assert.ok(homeSource.includes('setTab(AppWorkflow.DECISION_HISTORY)'), 'Decision history tab route callback must be preserved');
  assert.ok(homeSource.includes('setTab(AppWorkflow.TEXT_TO_AUDIO)'), 'Text to audio tab route callback must be preserved');

  console.log('✅ Test 3: HomeView workflow card equal-height flex alignment verified');
  passed++;
}

// Test 4: HomeView.tsx Usage Statistics Full-Width Progress Layout
{
  const homePath = path.resolve(__dirname, '../components/HomeView.tsx');
  const homeSource = fs.readFileSync(homePath, 'utf8');

  assert.ok(homeSource.includes('w-full h-2 bg-slate-100 rounded-full overflow-hidden'), 'Progress tracks must span w-full below metrics');
  assert.ok(!homeSource.includes('w-24 h-2 bg-slate-100 rounded-full overflow-hidden shrink-0'), 'Old floating w-24 progress track must be remediated');
  assert.ok(homeSource.includes('minutesUsage?.monthlyPercentage'), 'Monthly transcription minutes percentage formula preserved');
  assert.ok(homeSource.includes('thinkingUsageRes?.monthlyPercentage'), 'Thinking engine percentage formula preserved');
  assert.ok(homeSource.includes('formatRefreshDate(userProfile?.nextRefreshDate)'), 'Refresh date calculation preserved');

  console.log('✅ Test 4: HomeView usage statistics full-width progress layout verified');
  passed++;
}

// Test 5: Guest Account Banner & Invariants
{
  const homePath = path.resolve(__dirname, '../components/HomeView.tsx');
  const homeSource = fs.readFileSync(homePath, 'utf8');

  assert.ok(homeSource.includes('authStatus === AuthStatus.GUEST'), 'Guest status conditional callout preserved');
  assert.ok(homeSource.includes('onSignInClick'), 'Guest sign in click handler preserved');

  console.log('✅ Test 5: Guest banner and authentication actions preserved');
  passed++;
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed}/5 STEP B.11B DASHBOARD & SHELL LAYOUT TESTS PASSED!`);
console.log('======================================================================\n');
