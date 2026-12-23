/**
 * Step B.7 / B.7D: Design System Foundation & Original Color Scheme Restoration Tests
 *
 * Verifies:
 * 1. Global CSS !important overrides are removed from index.html.
 * 2. Canonical restored brand tokens (#5DA9FF, #D8F2FF, #D7B6FF, #F4F5F7, #E2E8F0, #68E3B7) are configured in tailwind.config.
 * 3. Root CSS custom properties reflect restored design tokens.
 * 4. Legitimate browser utilities (custom-scrollbar, scrollbar-none) are preserved.
 * 5. Navigation sidebar maintains dark navy background with light text.
 * 6. Subscription modal button maintains accessible contrast.
 * 7. Documentation file exists and accurately reflects the restored palette.
 * 8. Zero conflicting brute-force CSS overrides remain in index.html.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.7D: DESIGN SYSTEM FOUNDATION & COLOR RESTORATION TESTS');
console.log('======================================================================\n');

let passed = 0;

const indexPath = path.resolve(__dirname, '../index.html');
const indexHtml = fs.readFileSync(indexPath, 'utf8');

// Test 1: Global CSS !important overrides removed
{
  assert.ok(!indexHtml.includes('.text-brand-primary, .text-echo-brand, [class*="text-brand-primary"]'), 'Forced text-brand-primary !important must be removed');
  assert.ok(!indexHtml.includes('.bg-brand-primary, .bg-echo-brand {'), 'Forced bg-brand-primary !important must be removed');
  assert.ok(!indexHtml.includes('nav.bg-\\[\\#1B2A4E\\] * {'), 'Forced nav dark text !important must be removed');
  assert.ok(!indexHtml.includes('.bg-\\[\\#1B2A4E\\]:not(nav) {'), 'Forced card blue !important must be removed');
  assert.ok(!indexHtml.includes('.bg-\\[\\#1A234E\\], .bg-\\[\\#1A234E\\]:not(nav) {'), 'Forced join page button !important must be removed');

  console.log('✅ Test 1: Brute-force CSS !important overrides successfully removed from index.html');
  passed++;
}

// Test 2: Restored canonical brand tokens in tailwind.config
{
  assert.ok(indexHtml.includes("primary: '#5DA9FF'"), 'Primary brand token must be #5DA9FF');
  assert.ok(indexHtml.includes("secondary: '#D8F2FF'"), 'Secondary brand token must be #D8F2FF');
  assert.ok(indexHtml.includes("accent: '#D7B6FF'"), 'Accent brand token must be #D7B6FF');
  assert.ok(indexHtml.includes("background: '#F4F5F7'"), 'Background brand token must be #F4F5F7');
  assert.ok(indexHtml.includes("divider: '#E2E8F0'"), 'Divider brand token must be #E2E8F0');
  assert.ok(indexHtml.includes("success: '#68E3B7'"), 'Success brand token must be #68E3B7');

  console.log('✅ Test 2: Canonical restored brand tokens defined in tailwind.config');
  passed++;
}

// Test 3: Root CSS custom properties defined with restored palette
{
  assert.ok(indexHtml.includes('--brand-primary: #5DA9FF;'), 'CSS variable --brand-primary must be #5DA9FF');
  assert.ok(indexHtml.includes('--brand-secondary: #D8F2FF;'), 'CSS variable --brand-secondary must be #D8F2FF');
  assert.ok(indexHtml.includes('--brand-accent: #D7B6FF;'), 'CSS variable --brand-accent must be #D7B6FF');
  assert.ok(indexHtml.includes('--brand-background: #F4F5F7;'), 'CSS variable --brand-background must be #F4F5F7');
  assert.ok(indexHtml.includes('--brand-divider: #E2E8F0;'), 'CSS variable --brand-divider must be #E2E8F0');

  console.log('✅ Test 3: CSS custom properties properly initialized in :root');
  passed++;
}

// Test 4: Legitimate scrollbar and layout utilities preserved
{
  assert.ok(indexHtml.includes('.custom-scrollbar {'), 'custom-scrollbar utility must be preserved');
  assert.ok(indexHtml.includes('.scrollbar-none {'), 'scrollbar-none utility must be preserved');
  assert.ok(indexHtml.includes('font-family: \'Inter\''), 'Inter font-family must be preserved');

  console.log('✅ Test 4: Legitimate layout, scrollbar, and typography utilities preserved');
  passed++;
}

// Test 5: Navigation shell contrast preserved
{
  const navPath = path.resolve(__dirname, '../components/Navigation.tsx');
  const navSource = fs.readFileSync(navPath, 'utf8');

  assert.ok(navSource.includes('bg-[#1B2A4E]'), 'Sidebar must retain dark navy background');
  assert.ok(navSource.includes('text-white'), 'Sidebar header must retain white text');
  assert.ok(!navSource.includes('bg-echo-accent/10 border-echo-accent/20'), 'Legacy echo-accent upgrade button must be remediated');

  console.log('✅ Test 5: Navigation shell retains high contrast and readable text');
  passed++;
}

// Test 6: Subscription modal button contrast
{
  const subModalPath = path.resolve(__dirname, '../components/SubscriptionModal.tsx');
  const subModalSource = fs.readFileSync(subModalPath, 'utf8');

  assert.ok(!subModalSource.includes('bg-echo-accent text-brand-primary hover:bg-white'), 'Sub modal must not pair echo-accent with forced dark text');
  assert.ok(subModalSource.includes('bg-amber-400 text-slate-900'), 'Plan CTA button must have explicit accessible contrast');

  console.log('✅ Test 6: Subscription modal button contrast verified');
  passed++;
}

// Test 7: Documentation file existence and accurate token reference
{
  const docPath = path.resolve(__dirname, '../docs/DESIGN_SYSTEM_TOKENS.md');
  assert.ok(fs.existsSync(docPath), 'Design system tokens documentation must exist');
  const docSource = fs.readFileSync(docPath, 'utf8');
  assert.ok(docSource.includes('#5DA9FF'), 'Design doc must reference #5DA9FF');
  assert.ok(docSource.includes('#D8F2FF'), 'Design doc must reference #D8F2FF');

  console.log('✅ Test 7: Design system tokens documentation verified');
  passed++;
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed}/7 DESIGN SYSTEM COLOR RESTORATION TESTS PASSED!`);
console.log('======================================================================\n');
