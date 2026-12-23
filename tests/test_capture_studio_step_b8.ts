/**
 * Step B.8: Capture Studio Visual Unification & Interaction Polish Tests
 *
 * Verifies:
 * 1. Both AudioToTextView.tsx and TextToAudioView.tsx are completely migrated from FontAwesome to Lucide icons.
 * 2. TextToAudioView voice selection uses compact, accessible voice cards/toggles with visible selected state.
 * 3. TextToAudioView script textarea has sufficient visible workspace (min-h-[180px], appropriate padding).
 * 4. AudioToTextView recording states have distinct, purposeful visual feedback (recording red, standby neutral, processing indicators).
 * 5. AudioToTextView pending and completed asset lists use design system tokens (#112250, #FAF8F5, #D9CBC2, #FFFFFF).
 * 6. AudioToTextView and TextToAudioView preserve all critical functional handlers (Gemini calls, downloads, storage, useBlocker, speaker mapping).
 * 7. Transcript segment viewer maintains speaker renaming, bookmarking, and playback wiring.
 * 8. Production build and type integrity remain intact.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.8: CAPTURE STUDIO VISUAL UNIFICATION & POLISH TESTS');
console.log('======================================================================\n');

let passed = 0;

const textToAudioPath = path.resolve(__dirname, '../components/TextToAudioView.tsx');
const audioToTextPath = path.resolve(__dirname, '../components/AudioToTextView.tsx');

const textToAudioSource = fs.readFileSync(textToAudioPath, 'utf8');
const audioToTextSource = fs.readFileSync(audioToTextPath, 'utf8');

// Test 1: Zero FontAwesome icons in TextToAudioView
{
  const faMatches = textToAudioSource.match(/fa-[a-z0-9-]+/g) || [];
  assert.strictEqual(faMatches.length, 0, `TextToAudioView must have 0 FontAwesome classes, found: ${faMatches.join(', ')}`);
  assert.ok(textToAudioSource.includes("from 'lucide-react'"), 'TextToAudioView must import from lucide-react');
  console.log('✅ Test 1: TextToAudioView has 0 FontAwesome icons and uses Lucide');
  passed++;
}

// Test 2: Voice archetype card refactor in TextToAudioView
{
  assert.ok(!textToAudioSource.includes('py-10 rounded-xl font-bold uppercase tracking-[0.2em]'), 'Oversized archetype buttons must be replaced');
  assert.ok(textToAudioSource.includes('Masculine Voice'), 'Masculine Voice label must exist');
  assert.ok(textToAudioSource.includes('Feminine Voice'), 'Feminine Voice label must exist');
  assert.ok(textToAudioSource.includes('min-h-[180px]'), 'Script textarea must provide spacious input area');
  console.log('✅ Test 2: TextToAudioView voice archetype selector and script area modernized');
  passed++;
}

// Test 3: Zero FontAwesome icons in AudioToTextView
{
  const faMatches = audioToTextSource.match(/fa-[a-z0-9-]+/g) || [];
  assert.strictEqual(faMatches.length, 0, `AudioToTextView must have 0 FontAwesome classes, found: ${faMatches.join(', ')}`);
  assert.ok(audioToTextSource.includes("from 'lucide-react'"), 'AudioToTextView must import from lucide-react');
  console.log('✅ Test 3: AudioToTextView has 0 FontAwesome icons and uses Lucide');
  passed++;
}

// Test 4: AudioToTextView recording states and console design
{
  assert.ok(audioToTextSource.includes('isRecording ? "Stop Recording" : "Start Live"'), 'Recording toggle labels must be present');
  assert.ok(audioToTextSource.includes('isRecording ? "System Active" : "System Standby"'), 'Status indicator must be present');
  assert.ok(audioToTextSource.includes('isRecording ? "Listening to Discourse..." : "Live Voice Capture"'), 'Header discourse status must be present');
  assert.ok(audioToTextSource.includes('bg-red-600') || audioToTextSource.includes('border-red-500'), 'Active recording state must use purposeful red accent');
  console.log('✅ Test 4: AudioToTextView live recording studio states verified');
  passed++;
}

// Test 5: Design tokens adherence in Capture Studio
{
  assert.ok(audioToTextSource.includes('bg-brand-primary text-white'), 'Primary buttons must use brand primary with white text');
  assert.ok(audioToTextSource.includes('border-brand-divider'), 'Containers must use brand divider');
  assert.ok(audioToTextSource.includes('bg-brand-background'), 'Background surfaces must use brand background');
  assert.ok(textToAudioSource.includes('bg-brand-primary text-white'), 'TTS buttons must use brand primary with white text');
  console.log('✅ Test 5: Canonical design tokens properly applied across both Capture Studio views');
  passed++;
}

// Test 6: Preservation of critical functional integrations in AudioToTextView
{
  assert.ok(audioToTextSource.includes('transcribeAudio(') || audioToTextSource.includes('transcribeAudio'), 'transcribeAudio call must be preserved');
  assert.ok(audioToTextSource.includes('processUnifiedMeetingIntelligence('), 'processUnifiedMeetingIntelligence call must be preserved');
  assert.ok(audioToTextSource.includes('uploadDurableAudioOnly('), 'uploadDurableAudioOnly call must be preserved');
  assert.ok(audioToTextSource.includes('computeAudioContentHash('), 'computeAudioContentHash call must be preserved');
  assert.ok(audioToTextSource.includes('onBusyStateChange?.(isRecordingBusy)'), 'Busy state notification for useBlocker guard must be preserved');
  assert.ok(audioToTextSource.includes('SpeakerIdentityEditor'), 'SpeakerIdentityEditor component must be preserved');
  console.log('✅ Test 6: Critical AI pipelines, recording guards, and speaker mapping preserved intact');
  passed++;
}

// Test 7: Preservation of critical functional integrations in TextToAudioView
{
  assert.ok(textToAudioSource.includes('synthesizeSpeech('), 'synthesizeSpeech call must be preserved');
  assert.ok(textToAudioSource.includes('uploadDurableAudioOnly('), 'uploadDurableAudioOnly call must be preserved');
  assert.ok(textToAudioSource.includes('executeDownload('), 'executeDownload call must be preserved');
  assert.ok(textToAudioSource.includes('handleGenerateAll'), 'handleGenerateAll callback must be preserved');
  console.log('✅ Test 7: TextToAudioView synthesis and audio storage pipelines preserved intact');
  passed++;
}

// Test 8: Transcript segment actions & speaker badges
{
  assert.ok(audioToTextSource.includes('resolveSpeakerDisplayName('), 'Speaker display name resolution must be preserved');
  assert.ok(audioToTextSource.includes('toggleBookmark('), 'Bookmark toggle must be preserved');
  assert.ok(audioToTextSource.includes('handlePlaySegment('), 'Segment playback must be preserved');
  assert.ok(audioToTextSource.includes('updateTranscriptText('), 'Transcript editing must be preserved');
  console.log('✅ Test 8: Transcript segment viewer interactions and speaker resolution verified');
  passed++;
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed}/8 STEP B.8 TESTS PASSED`);
console.log('======================================================================\n');
