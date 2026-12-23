/**
 * Step B.11C: Capture Studio & Synthesis Layout Refinement Tests
 *
 * Verifies:
 * 1. Completed recording rows in AudioToTextView use responsive wrapping on tablet/desktop viewports (flex-col xl:flex-row).
 * 2. Secondary action controls (comments, download assets, collaboration) are grouped cohesively in a responsive flex cluster.
 * 3. Card padding in AudioToTextView scales responsively (p-6 sm:p-8 lg:p-10) instead of excessive static p-10.
 * 4. TextToAudioView script cards use responsive padding (p-6 sm:p-8 lg:p-10).
 * 5. TextToAudioView voice archetype selector and project dropdown are aligned on a cohesive responsive grid (sm:grid-cols-2).
 * 6. TextToAudioView download modal adheres to standardized modal geometry (max-w-md w-full max-h-[85vh]).
 * 7. Preservation of recording controls, live discourse indicators, and stream lifecycles in AudioToTextView.
 * 8. Preservation of translation and multi-language strategy selectors in AudioToTextView.
 * 9. Preservation of speech synthesis pipeline, audio upload, and batch processing logic in TextToAudioView.
 * 10. Canonical brand token usage and design system consistency across both components.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.11C: CAPTURE STUDIO & SYNTHESIS LAYOUT REFINEMENT TESTS');
console.log('======================================================================\n');

let passed = 0;

const audioToTextPath = path.resolve(__dirname, '../components/AudioToTextView.tsx');
const textToAudioPath = path.resolve(__dirname, '../components/TextToAudioView.tsx');

const audioToTextSource = fs.readFileSync(audioToTextPath, 'utf8');
const textToAudioSource = fs.readFileSync(textToAudioPath, 'utf8');

// Test 1: Completed recording item row responsive wrapping in AudioToTextView
{
  assert.ok(
    audioToTextSource.includes('flex flex-col xl:flex-row xl:items-center justify-between gap-6 mb-8 pb-6 border-b border-brand-divider/20'),
    'Completed recording header must wrap to column on screens <1280px (xl) and row on desktop'
  );
  console.log('✅ Test 1: Completed recording item row responsive wrapping verified');
  passed++;
}

// Test 2: Secondary action controls grouped cohesively in AudioToTextView
{
  assert.ok(
    audioToTextSource.includes('flex flex-wrap items-center gap-2.5 sm:gap-3 shrink-0'),
    'Action button cluster must use flex-wrap with proportional responsive gap'
  );
  assert.ok(
    audioToTextSource.includes('flex items-center gap-1.5 p-1 bg-slate-50 rounded-xl border border-slate-200/80'),
    'Secondary action controls (comments, downloads, collab) must be housed in a unified grouped sub-container'
  );
  console.log('✅ Test 2: Cohesive grouping of secondary action controls verified');
  passed++;
}

// Test 3: AudioToTextView responsive card padding
{
  assert.ok(
    audioToTextSource.includes('p-6 sm:p-8 lg:p-10'),
    'AudioToTextView completed items container must scale padding across mobile, tablet, and desktop (p-6 sm:p-8 lg:p-10)'
  );
  console.log('✅ Test 3: AudioToTextView responsive card padding verified');
  passed++;
}

// Test 4: TextToAudioView responsive script card padding
{
  assert.ok(
    textToAudioSource.includes('p-6 sm:p-8 lg:p-10'),
    'TextToAudioView script cards must use responsive padding (p-6 sm:p-8 lg:p-10)'
  );
  console.log('✅ Test 4: TextToAudioView responsive script card padding verified');
  passed++;
}

// Test 5: TextToAudioView voice archetype and project dropdown grid alignment
{
  assert.ok(
    textToAudioSource.includes('grid grid-cols-1 sm:grid-cols-2 gap-4'),
    'Step 1 voice selection must use a responsive 2-column grid'
  );
  assert.ok(
    textToAudioSource.includes('grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 pt-4 border-t border-brand-divider/20'),
    'Step 2 and Step 3 must align on matching 2-column responsive grid'
  );
  assert.ok(
    textToAudioSource.includes('Step 2: Assign Project'),
    'Step 2 must provide explicit uppercase section header matching Step 1 and Step 3'
  );
  console.log('✅ Test 5: Voice archetype and project dropdown grid alignment verified');
  passed++;
}

// Test 6: TextToAudioView download modal standardization
{
  assert.ok(
    textToAudioSource.includes('max-w-md w-full max-h-[85vh] flex flex-col'),
    'TextToAudioView download modal must adhere to application-wide standardized modal geometry'
  );
  assert.ok(
    textToAudioSource.includes('p-6 sm:p-8'),
    'TextToAudioView download modal must use responsive inner padding'
  );
  console.log('✅ Test 6: TextToAudioView download modal geometry verified');
  passed++;
}

// Test 7: Preservation of recording controls, live indicators, and stream lifecycles
{
  assert.ok(
    audioToTextSource.includes('isRecording ? "Stop Recording" : "Start Live"'),
    'Recording toggle labels must be intact'
  );
  assert.ok(
    audioToTextSource.includes('isRecording ? "Listening to Discourse..." : "Live Voice Capture"'),
    'Header discourse status must be intact'
  );
  assert.ok(
    audioToTextSource.includes('onBusyStateChange?.(isRecordingBusy)'),
    'Busy state guard notification must be preserved'
  );
  assert.ok(
    audioToTextSource.includes('computeAudioContentHash('),
    'Audio content hash computation must be preserved'
  );
  console.log('✅ Test 7: Recording controls and stream lifecycles preserved');
  passed++;
}

// Test 8: Preservation of translation and multi-language strategy selectors
{
  assert.ok(
    audioToTextSource.includes("liveLanguage === 'original'"),
    'Original language transcription option must be intact'
  );
  assert.ok(
    audioToTextSource.includes("liveLanguage === 'english'"),
    'English translation option must be intact'
  );
  assert.ok(
    audioToTextSource.includes("fileStrategies[item.id] === 'original'"),
    'File upload original language option must be intact'
  );
  assert.ok(
    audioToTextSource.includes("fileStrategies[item.id] === 'english'"),
    'File upload translation option must be intact'
  );
  console.log('✅ Test 8: Translation and language strategy controls preserved');
  passed++;
}

// Test 9: Preservation of speech synthesis, audio upload, and batch processing
{
  assert.ok(
    textToAudioSource.includes('synthesizeSpeech('),
    'synthesizeSpeech API integration must be preserved'
  );
  assert.ok(
    textToAudioSource.includes('uploadDurableAudioOnly('),
    'uploadDurableAudioOnly integration must be preserved'
  );
  assert.ok(
    textToAudioSource.includes('handleGenerateAll'),
    'Batch narrative synthesis callback must be preserved'
  );
  assert.ok(
    textToAudioSource.includes('executeDownload('),
    'Download service execution must be preserved'
  );
  console.log('✅ Test 9: Speech synthesis and batch generation pipeline preserved');
  passed++;
}

// Test 10: Canonical brand tokens and design system consistency
{
  assert.ok(
    audioToTextSource.includes('bg-brand-primary') && audioToTextSource.includes('border-brand-divider'),
    'AudioToTextView must utilize canonical brand tokens'
  );
  assert.ok(
    textToAudioSource.includes('bg-brand-primary') && textToAudioSource.includes('border-brand-divider'),
    'TextToAudioView must utilize canonical brand tokens'
  );
  console.log('✅ Test 10: Canonical brand tokens and design system consistency verified');
  passed++;
}

console.log('\n----------------------------------------------------------------------');
console.log(`🎉 All ${passed}/10 Step B.11C assertions PASSED.`);
console.log('----------------------------------------------------------------------\n');
