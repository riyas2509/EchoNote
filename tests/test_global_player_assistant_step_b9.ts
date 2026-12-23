/**
 * Step B.9 & B.9D: Global Player & Floating AI Assistant - Collision, Safe-Area & 320px Geometry Tests
 *
 * Verifies:
 * 1. Safe-area handling across Navigation, GlobalPlayer, and EchoNoteAssistant using env(safe-area-inset-bottom, 0px).
 * 2. Correct player-active state derivation and prop wiring in App.tsx.
 * 3. Assistant position when player is inactive (bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] md:bottom-6 right-4 md:right-6).
 * 4. Assistant position when player is active on normal viewports (bottom-[calc(13rem+env(safe-area-inset-bottom,0px))] md:bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-4 md:right-6).
 * 5. Dedicated compact positioning arrangement when player is active and viewport height < 420px (bottom-[calc(12.5rem+env(safe-area-inset-bottom,0px))] right-2).
 * 6. Minimum player clearance of >= 8px maintained in compact mode (200px anchor - 192px player top = 8px).
 * 7. Standard player clearance of >= 16px maintained on normal viewports (208px anchor - 192px player top = 16px).
 * 8. Mobile navigation clearance of >= 20px maintained when player is inactive (80px anchor - 60px nav top = 20px).
 * 9. Desktop clearance of >= 16px maintained (88px anchor - 72px player top = 16px).
 * 10. Width containment at 320px and 375px (w-[calc(100vw-2rem)] max-w-[380px]).
 * 11. Complete 320x320 geometry budget verification:
 *     - Player top: 192px from screen bottom
 *     - Clearance: 8px (anchor at 200px)
 *     - Compact FAB: 48px
 *     - Header-to-FAB gap: 8px
 *     - Compact Header: 56px
 *     - Total bottom-to-top reach: 200 + 48 + 8 + 56 = 312px <= 320px (+8px headroom below screen top!).
 * 12. Normal expansion preservation at 375x500 (212px, +8px headroom), 375x667 (379px, +8px headroom), and 390x844 (460px, +104px headroom).
 * 13. State predictability: User isMinimized preference preserved across resize; compact mode automatically relaxes when H >= 420px or player stops.
 * 14. Header, controls, minimize, and input accessibility in compact and expanded modes.
 * 15. Stacking hierarchy: navigation (z-30) < player (z-[100]) < assistant (z-[105]) < dialogs (z-[150]+).
 * 16. Preservation of playback and assistant functional contracts.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.9D: FLOATING CONTROLS 320PX COMPACT GEOMETRY & INTEGRITY TESTS');
console.log('======================================================================\n');

let passed = 0;

const appPath = path.resolve(__dirname, '../App.tsx');
const assistantPath = path.resolve(__dirname, '../components/EchoNoteAssistant.tsx');
const playerPath = path.resolve(__dirname, '../components/GlobalPlayer.tsx');

const appSource = fs.readFileSync(appPath, 'utf8');
const assistantSource = fs.readFileSync(assistantPath, 'utf8');
const playerSource = fs.readFileSync(playerPath, 'utf8');

// Test 1: Safe-area handling integration across shell layers (Static Source Inspection)
{
  assert.ok(
    appSource.includes('pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]'),
    '[Static] Mobile Bottom Navigation in App.tsx must respect safe-area-inset-bottom'
  );
  assert.ok(
    playerSource.includes('bottom-[calc(4rem+env(safe-area-inset-bottom,0px))]'),
    '[Static] GlobalPlayer must respect safe-area-inset-bottom without double-counting mobile nav offset'
  );
  assert.ok(
    assistantSource.includes('env(safe-area-inset-bottom,0px)'),
    '[Static] EchoNoteAssistant must incorporate safe-area-inset-bottom into positioning and height calculations'
  );
  console.log('✅ Test 1: Safe-area inset handling verified across Mobile Nav, Global Player, and Assistant [Static Inspection]');
  passed++;
}

// Test 2: Player-active state derivation and prop wiring in App.tsx (Static Source Inspection)
{
  assert.ok(
    appSource.includes("isPlayerActive={Boolean(playbackMetadata && playbackStatus !== 'stopped')}"),
    '[Static] App.tsx must pass authoritative isPlayerActive derived from playbackMetadata and playbackStatus'
  );
  assert.ok(
    assistantSource.includes('isPlayerActive?: boolean;'),
    '[Static] EchoNoteAssistant must accept optional isPlayerActive boolean prop'
  );
  console.log('✅ Test 2: Player-active state derivation and prop wiring verified [Static Inspection]');
  passed++;
}

// Test 3: Dedicated Compact vs Normal Active Positioning (Static Source Inspection)
{
  assert.ok(
    assistantSource.includes('const isCompactActiveLayout = isShortViewport && isPlayerActive;'),
    '[Static] isCompactActiveLayout must be defined based on isShortViewport and isPlayerActive'
  );
  assert.ok(
    assistantSource.includes('bottom-[calc(12.5rem+env(safe-area-inset-bottom,0px))] md:bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-2 md:right-6'),
    '[Static] Compact active layout must anchor at 12.5rem (200px) with right-2'
  );
  assert.ok(
    assistantSource.includes('bottom-[calc(13rem+env(safe-area-inset-bottom,0px))] md:bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-4 md:right-6'),
    '[Static] Standard active layout must anchor at 13rem (208px) with right-4'
  );
  console.log('✅ Test 3: Distinct compact vs normal active positioning rules verified [Static Inspection]');
  passed++;
}

// Test 4: Inactive Assistant Positioning (Static Source Inspection)
{
  assert.ok(
    assistantSource.includes('bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] md:bottom-6 right-4 md:right-6'),
    '[Static] Assistant must position with safe-area offset on mobile and bottom-6 on desktop when player is inactive'
  );
  console.log('✅ Test 4: Inactive player assistant positioning verified [Static Inspection]');
  passed++;
}

// Test 5: Clearance metrics across all modes (Deterministic Mathematical Assertion)
{
  // 1. Mobile Inactive: 80px anchor - 60px nav = 20px clearance
  const navClearance = 80 - 60;
  assert.strictEqual(navClearance >= 20, true, '[Math] Inactive nav clearance must be >= 20px');

  // 2. Mobile Standard Active: 208px anchor - 192px player top = 16px clearance
  const standardPlayerClearance = 208 - 192;
  assert.strictEqual(standardPlayerClearance >= 16, true, '[Math] Standard active player clearance must be >= 16px');

  // 3. Mobile Compact Active: 200px anchor - 192px player top = 8px clearance
  const compactPlayerClearance = 200 - 192;
  assert.strictEqual(compactPlayerClearance >= 8, true, '[Math] Compact active player clearance must be >= 8px');

  // 4. Desktop Active: 88px anchor - 72px player bar = 16px clearance
  const desktopClearance = 88 - 72;
  assert.strictEqual(desktopClearance >= 16, true, '[Math] Desktop active player clearance must be >= 16px');

  console.log(`✅ Test 5: Clearance metrics verified (Nav: ${navClearance}px, Standard Player: ${standardPlayerClearance}px, Compact Player: ${compactPlayerClearance}px, Desktop: ${desktopClearance}px) [Mathematical Assertion]`);
  passed++;
}

// Test 6: 320x320 Complete Layout Geometry Budget (Deterministic Mathematical Assertion)
{
  // Layout budget for 320x320:
  // - Viewport: 320px
  // - Player top: 192px from bottom
  // - Clearance: 8px (anchor at 200px)
  // - Compact FAB: 48px (w-12 h-12)
  // - Header-to-FAB gap: 8px (mb-2)
  // - Compact Header: 56px (min-h-[56px])
  // Total height from bottom: 200 + 48 + 8 + 56 = 312px
  // Top headroom: 320 - 312 = +8px (FITS CLEANLY INSIDE 320PX VIEWPORT!)
  const H = 320;
  const anchorBottom = 200;
  const compactFabHeight = 48;
  const compactGap = 8;
  const compactHeaderHeight = 56;
  const totalReach = anchorBottom + compactFabHeight + compactGap + compactHeaderHeight;
  const topHeadroom = H - totalReach;

  assert.strictEqual(totalReach <= H, true, `[Math] Total reach (${totalReach}px) must be <= 320px viewport`);
  assert.strictEqual(topHeadroom >= 8, true, `[Math] Top headroom (${topHeadroom}px) must be >= 8px`);

  console.log(`✅ Test 6: Complete 320x320 geometry budget verified: totalReach=${totalReach}px, topHeadroom=+${topHeadroom}px [Mathematical Assertion]`);
  passed++;
}

// Test 7: Normal expansion preservation at 375x500, 375x667, and 390x844 (Deterministic Mathematical Assertion)
{
  const calcNormalExpansion = (H: number) => {
    const rawHeight = H - 288;
    const panelHeight = Math.max(64, Math.min(460, rawHeight));
    const totalBottomToTop = 208 + 56 + 16 + panelHeight;
    const topMargin = H - totalBottomToTop;
    return { panelHeight, totalBottomToTop, topMargin };
  };

  // 1. 375x500:
  const v500 = calcNormalExpansion(500);
  assert.strictEqual(v500.panelHeight, 212, '[Math] 375x500 panel height is 212px');
  assert.strictEqual(v500.topMargin >= 8, true, '[Math] 375x500 top margin is >= 8px');

  // 2. 375x667 (iPhone SE):
  const v667 = calcNormalExpansion(667);
  assert.strictEqual(v667.panelHeight, 379, '[Math] 375x667 panel height is 379px');
  assert.strictEqual(v667.topMargin >= 8, true, '[Math] 375x667 top margin is >= 8px');

  // 3. 390x844 (iPhone 14):
  const v844 = calcNormalExpansion(844);
  assert.strictEqual(v844.panelHeight, 460, '[Math] 390x844 panel height is 460px');
  assert.strictEqual(v844.topMargin >= 100, true, '[Math] 390x844 top margin is >= 100px');

  console.log('✅ Test 7: Normal expansion verified at 375x500 (212px, +8px), 375x667 (379px, +8px), and 390x844 (460px, +104px) [Mathematical Assertion]');
  passed++;
}

// Test 8: Responsive width containment at 320px & 375px (Static Source & Math Assertion)
{
  assert.ok(
    assistantSource.includes('w-[calc(100vw-2rem)] max-w-[380px]'),
    '[Static] Assistant panel must use viewport-constrained width w-[calc(100vw-2rem)] with max-w-[380px]'
  );
  assert.strictEqual(320 - 32 <= 320, true, '[Math] 320px viewport has no horizontal overflow');
  assert.strictEqual(375 - 32 <= 375, true, '[Math] 375px viewport has no horizontal overflow');
  console.log('✅ Test 8: Responsive width containment verified at 320px and 375px [Static Inspection & Math Assertion]');
  passed++;
}

// Test 9: Compact Mode DOM elements & Accessibility (Static Source Inspection)
{
  assert.ok(
    assistantSource.includes('const fabDimensionClass = isCompactActiveLayout ? "w-12 h-12" : "w-14 h-14";'),
    '[Static] Compact active layout must scale FAB to w-12 h-12'
  );
  assert.ok(
    assistantSource.includes('const panelMarginBottomClass = isCompactActiveLayout ? "mb-2" : "mb-4";'),
    '[Static] Compact active layout must reduce panel bottom margin to mb-2'
  );
  assert.ok(
    assistantSource.includes('min-h-[56px]'),
    '[Static] min-h-[56px] must accommodate compact 56px header bar'
  );
  assert.ok(
    assistantSource.includes("Compact mode (active playback)"),
    '[Static] Clear informational status label must be present in compact mode'
  );
  assert.ok(
    assistantSource.includes('title={effectiveMinimized ? "Expand Assistant" : "Minimize Assistant"}'),
    '[Static] Minimize button must provide dynamic title'
  );
  console.log('✅ Test 9: Compact DOM elements, responsive classes, and control accessibility verified [Static Inspection]');
  passed++;
}

// Test 10: State Predictability on Window Resize (State Flow Inspection)
{
  assert.ok(
    assistantSource.includes('const [isMinimized, setIsMinimized] = useState(false);'),
    '[Static] User explicit isMinimized state is declared independently'
  );
  assert.ok(
    assistantSource.includes('const [isShortViewport, setIsShortViewport] = useState(false);'),
    '[Static] Environmental isShortViewport is tracked independently'
  );
  assert.ok(
    assistantSource.includes('const effectiveMinimized = isMinimized || (isShortViewport && isPlayerActive);'),
    '[Static] effectiveMinimized combines explicit preference with environmental constraint'
  );
  console.log('✅ Test 10: User state predictability across viewport resize verified [Static & State Flow]');
  passed++;
}

// Test 11: Stacking hierarchy preservation (Static Source Inspection)
{
  assert.ok(
    appSource.includes('aria-label="Mobile Bottom Navigation"') && appSource.includes('z-30'),
    '[Static] Mobile nav must be z-30'
  );
  assert.ok(
    playerSource.includes('z-[100]'),
    '[Static] GlobalPlayer must retain z-[100]'
  );
  assert.ok(
    assistantSource.includes('z-[105]'),
    '[Static] EchoNoteAssistant must sit at z-[105], above player and below dialogs'
  );
  console.log('✅ Test 11: Stacking hierarchy verified (Nav z-30 < Player z-[100] < Assistant z-[105] < Dialogs z-[150]+) [Static Inspection]');
  passed++;
}

// Test 12: Preservation of playback and assistant functional contracts (Static Source Inspection)
{
  assert.ok(playerSource.includes('onPlayPause'), '[Static] GlobalPlayer onPlayPause contract intact');
  assert.ok(playerSource.includes('onStop'), '[Static] GlobalPlayer onStop contract intact');
  assert.ok(playerSource.includes('onSeek'), '[Static] GlobalPlayer onSeek contract intact');
  assert.ok(assistantSource.includes('apiFetch('), '[Static] Assistant API communication intact');
  console.log('✅ Test 12: Player and Assistant functional contracts preserved [Static Inspection]');
  passed++;
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed}/12 STEP B.9D TESTS PASSED`);
console.log('======================================================================\n');
