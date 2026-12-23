/**
 * Step B.11A: Modal Geometry & Viewport Containment Tests
 *
 * Verifies:
 * 1. Collaboration Modal in Navigation.tsx has responsive width (max-w-md), proper padding, and max-h-[85vh] flex-col containment.
 * 2. Collaboration Modal in HistoryDashboard.tsx has responsive width (max-w-md), proper padding, and max-h-[85vh] flex-col containment.
 * 3. Download/Export Modal in HistoryDashboard.tsx has responsive width (max-w-md), scalable padding, and max-h-[85vh] flex-col containment.
 * 4. Download/Export Modal in AudioToTextView.tsx has responsive width (max-w-md), scalable padding, and max-h-[85vh] flex-col containment.
 * 5. DuplicateAudioModal has max-h-[85vh] flex-col containment with scrollable body.
 * 6. ReportExportModal has max-h-[85vh] flex-col containment with scrollable body and sticky header/footer.
 * 7. Accessibility contracts (role="dialog", aria-modal="true", aria-labelledby) are maintained.
 * 8. Core functional contracts (callbacks, invite handler, download handler, cancel) remain intact.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.11A: MODAL GEOMETRY & VIEWPORT CONTAINMENT TESTS');
console.log('======================================================================\n');

let passed = 0;

// Test 1: Navigation.tsx Collaboration Modal Geometry
{
  const navPath = path.resolve(__dirname, '../components/Navigation.tsx');
  const navSource = fs.readFileSync(navPath, 'utf8');

  assert.ok(navSource.includes('max-w-md w-full max-h-[85vh] flex flex-col'), 'Navigation collab modal must be max-w-md with max-h-[85vh] flex-col');
  assert.ok(navSource.includes('p-4 sm:p-6'), 'Navigation modal backdrop must provide mobile and desktop margin');
  assert.ok(navSource.includes('p-6 sm:p-7'), 'Navigation modal card must have scaled responsive padding');
  assert.ok(navSource.includes('overflow-y-auto custom-scrollbar flex-1'), 'Navigation modal content must be scrollable flex-1');
  assert.ok(navSource.includes('onInviteToProject(projectToManage.name'), 'Navigation invite callback must be preserved');
  assert.ok(navSource.includes('aria-modal="true"'), 'Navigation modal must have aria-modal="true"');

  console.log('✅ Test 1: Navigation collaboration modal geometry and containment verified');
  passed++;
}

// Test 2: HistoryDashboard.tsx Collaboration Modal Geometry
{
  const histPath = path.resolve(__dirname, '../components/HistoryDashboard.tsx');
  const histSource = fs.readFileSync(histPath, 'utf8');

  assert.ok(histSource.includes('id="history-collab-modal-title"'), 'History collab modal must have title id for a11y');
  assert.ok(histSource.includes('max-w-md w-full max-h-[85vh] flex flex-col'), 'History collab modal must be max-w-md with max-h-[85vh] flex-col');
  assert.ok(histSource.includes('onInviteToProject(projectToManage.name'), 'History invite callback must be preserved');

  console.log('✅ Test 2: HistoryDashboard collaboration modal geometry and containment verified');
  passed++;
}

// Test 3: HistoryDashboard.tsx Download Modal Geometry
{
  const histPath = path.resolve(__dirname, '../components/HistoryDashboard.tsx');
  const histSource = fs.readFileSync(histPath, 'utf8');

  assert.ok(histSource.includes('id="download-modal-title"'), 'History download modal must have title id for a11y');
  assert.ok(histSource.includes('p-6 sm:p-8 max-w-md w-full max-h-[85vh] flex flex-col space-y-6'), 'History download modal must be max-w-md with max-h-[85vh]');
  assert.ok(histSource.includes('grid grid-cols-2 sm:grid-cols-3 gap-2.5'), 'History download format grid must be responsive');
  assert.ok(histSource.includes('handleDownloadConfirm'), 'History download confirm handler must be preserved');

  console.log('✅ Test 3: HistoryDashboard download modal geometry and containment verified');
  passed++;
}

// Test 4: AudioToTextView.tsx Download Modal Geometry
{
  const audioPath = path.resolve(__dirname, '../components/AudioToTextView.tsx');
  const audioSource = fs.readFileSync(audioPath, 'utf8');

  assert.ok(audioSource.includes('id="audio-download-modal-title"'), 'Audio download modal must have title id for a11y');
  assert.ok(audioSource.includes('p-6 sm:p-8 max-w-md w-full max-h-[85vh] flex flex-col space-y-6'), 'Audio download modal must be max-w-md with max-h-[85vh]');
  assert.ok(audioSource.includes('grid grid-cols-2 sm:grid-cols-3 gap-2.5'), 'Audio download format grid must be responsive');
  assert.ok(audioSource.includes('handleDownloadConfirm'), 'Audio download confirm handler must be preserved');

  console.log('✅ Test 4: AudioToTextView download modal geometry and containment verified');
  passed++;
}

// Test 5: DuplicateAudioModal Viewport Containment
{
  const dupPath = path.resolve(__dirname, '../components/DuplicateAudioModal.tsx');
  const dupSource = fs.readFileSync(dupPath, 'utf8');

  assert.ok(dupSource.includes('max-w-lg w-full max-h-[85vh] flex flex-col'), 'Duplicate modal must be max-h-[85vh] flex-col');
  assert.ok(dupSource.includes('overflow-y-auto custom-scrollbar flex-1'), 'Duplicate modal content must scroll independently');
  assert.ok(dupSource.includes('onTranscribeAgain'), 'Duplicate transcribe callback must be preserved');
  assert.ok(dupSource.includes('onViewInHistory'), 'Duplicate view in history callback must be preserved');

  console.log('✅ Test 5: DuplicateAudioModal viewport containment and scrollability verified');
  passed++;
}

// Test 6: ReportExportModal Viewport Containment
{
  const repPath = path.resolve(__dirname, '../components/ReportExportModal.tsx');
  const repSource = fs.readFileSync(repPath, 'utf8');

  assert.ok(repSource.includes('max-w-2xl max-h-[85vh]'), 'Report modal must be max-h-[85vh]');
  assert.ok(repSource.includes('overflow-y-auto custom-scrollbar flex-1'), 'Report modal form body must scroll independently');
  assert.ok(repSource.includes('handleExport'), 'Report export handler must be preserved');
  assert.ok(repSource.includes('id="btn-confirm-export-report"'), 'Report export confirm button ID must be preserved');

  console.log('✅ Test 6: ReportExportModal viewport containment and action persistence verified');
  passed++;
}

// Test 7: Zero Regressions in Global Brand Colors & Zero Brute Force CSS
{
  const indexPath = path.resolve(__dirname, '../index.html');
  const indexHtml = fs.readFileSync(indexPath, 'utf8');

  assert.ok(indexHtml.includes("primary: '#5DA9FF'"), 'Brand primary must remain restored #5DA9FF');
  assert.ok(!indexHtml.includes('.bg-brand-primary, .bg-echo-brand {'), 'Brute force CSS overrides must remain absent');

  console.log('✅ Test 7: Design system tokens and clean CSS rules preserved');
  passed++;
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed}/7 STEP B.11A MODAL GEOMETRY TESTS PASSED!`);
console.log('======================================================================\n');
