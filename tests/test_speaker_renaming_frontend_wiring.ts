import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { resolveSpeakerDisplayName, getRecordingDiarizationKeys, validateAndBuildSpeakerMapUpdate } from '../lib/speakerMapping.ts';

test('Speaker Renaming Frontend Wiring Verification Suite', async (t) => {
  await t.test('1. SpeakerIdentityEditor contracts', () => {
    const editorSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/SpeakerIdentityEditor.tsx'), 'utf8');
    
    // Props contract
    assert(editorSrc.includes('focusedSpeakerKey?: string | null;'), 'Must accept focusedSpeakerKey optional prop');
    assert(editorSrc.includes('onFocusedSpeakerCleared?: () => void;'), 'Must accept onFocusedSpeakerCleared optional callback prop');
    
    // Focus management & refs
    assert(editorSrc.includes('inputRefs = useRef<Record<string, HTMLInputElement | null>>({});'), 'Must maintain inputRefs for speaker inputs');
    assert(editorSrc.includes('inputRefs.current[focusedSpeakerKey]'), 'Must look up input by focusedSpeakerKey');
    assert(editorSrc.includes('.scrollIntoView('), 'Must scroll input into view on focus request');
    assert(editorSrc.includes('.focus()'), 'Must focus target input element');
    
    // Enter key save affordance
    assert(editorSrc.includes("if (e.key === 'Enter')"), 'Must listen for Enter key');
    assert(editorSrc.includes('void handleSave()'), 'Must trigger handleSave on Enter');
    
    // Blur callback
    assert(editorSrc.includes('onFocusedSpeakerCleared?.()'), 'Must notify parent on blur when clearing focus');
    
    // Highlight styling
    assert(editorSrc.includes('isTargetFocused ?'), 'Must visually distinguish target focused speaker');
  });

  await t.test('2. AudioToTextView inline click-to-edit and state synchronization', () => {
    const audioViewSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/AudioToTextView.tsx'), 'utf8');
    
    // State management
    assert(audioViewSrc.includes('const [focusedSpeakerKey, setFocusedSpeakerKey] = useState<string | null>(null);'), 'Must declare focusedSpeakerKey state');
    
    // Editor props
    assert(audioViewSrc.includes('focusedSpeakerKey={focusedSpeakerKey}'), 'Must pass focusedSpeakerKey to SpeakerIdentityEditor');
    assert(audioViewSrc.includes('onFocusedSpeakerCleared={() => setFocusedSpeakerKey(null)}'), 'Must pass onFocusedSpeakerCleared callback to SpeakerIdentityEditor');
    
    // Inline click-to-edit on transcript segment speaker label
    assert(audioViewSrc.includes('onClick={() => setFocusedSpeakerKey(seg.speaker)}'), 'Speaker badge must set focusedSpeakerKey on click');
    assert(audioViewSrc.includes('resolveSpeakerDisplayName(item.speakerMap, seg.speaker)'), 'Transcript segments must display resolved speaker names');
    assert(audioViewSrc.includes('disabled={!checkPermission(item, \'edit\') || authStatus === AuthStatus.GUEST}'), 'Clicking speaker must be disabled for guests or read-only users');
  });

  await t.test('3. HistoryDashboard inline click-to-edit and state synchronization fix', () => {
    const historySrc = fs.readFileSync(path.resolve(process.cwd(), 'components/HistoryDashboard.tsx'), 'utf8');
    
    // State management
    assert(historySrc.includes('const [focusedSpeakerKey, setFocusedSpeakerKey] = useState<string | null>(null);'), 'Must declare focusedSpeakerKey state');
    
    // Editor props and fix for logged-in users
    assert(historySrc.includes('focusedSpeakerKey={focusedSpeakerKey}'), 'Must pass focusedSpeakerKey to SpeakerIdentityEditor');
    assert(historySrc.includes('onFocusedSpeakerCleared={() => setFocusedSpeakerKey(null)}'), 'Must pass onFocusedSpeakerCleared callback to SpeakerIdentityEditor');
    
    // Verify bug fix: onUpdateAudio must NOT be gated behind authStatus === AuthStatus.GUEST
    assert(!historySrc.includes('if (authStatus === AuthStatus.GUEST) {\n                                onUpdateAudio'), 'onUpdateAudio must not be restricted to guest users');
    assert(/onSpeakerMapUpdated=\{\(nextSpeakerMap\)\s*=>\s*\{\s*onUpdateAudio\(\{\s*\.\.\.item,\s*speakerMap:\s*nextSpeakerMap\s*\}\);\s*\}\}/.test(historySrc), 'onUpdateAudio must be called for all users to update optimistic state');

    // Inline click-to-edit on transcript segment speaker label
    assert(historySrc.includes('onClick={() => setFocusedSpeakerKey(seg.speaker)}'), 'History speaker badge must set focusedSpeakerKey on click');
    assert(historySrc.includes('resolveSpeakerDisplayName(item.speakerMap, seg.speaker)'), 'History segments must display resolved speaker names');
  });

  await t.test('4. CollaborationDashboard and DecisionIntelligence speaker resolution', () => {
    const collabSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/CollaborationDashboard.tsx'), 'utf8');
    const decisionSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/DecisionIntelligence.tsx'), 'utf8');
    
    assert(collabSrc.includes("import { resolveSpeakerDisplayName } from '../lib/speakerMapping';"), 'CollaborationDashboard must import resolveSpeakerDisplayName');
    assert(collabSrc.includes('resolveSpeakerDisplayName(r.speakerMap, s.speaker)'), 'CollaborationDashboard must resolve speaker display name in synthesis transcript');
    
    assert(decisionSrc.includes("import { resolveSpeakerDisplayName } from '../lib/speakerMapping';"), 'DecisionIntelligence must import resolveSpeakerDisplayName');
    assert(decisionSrc.includes('resolveSpeakerDisplayName(record.speakerMap, s.speaker)'), 'DecisionIntelligence must resolve speaker display name in transcript input text');
  });

  await t.test('5. Pure logic contract: immutable diarization keys & meeting-local resolution', () => {
    const diarizationKeys = getRecordingDiarizationKeys({
      transcript: [
        { speaker: 'Speaker 1' },
        { speaker: 'Speaker 2' }
      ]
    });
    assert.deepEqual(diarizationKeys, ['Speaker 1', 'Speaker 2'], 'Diarization keys must be extracted from transcript');

    const speakerMap = { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' };
    assert.equal(resolveSpeakerDisplayName(speakerMap, 'Speaker 1'), 'Alice');
    assert.equal(resolveSpeakerDisplayName(speakerMap, 'Speaker 2'), 'Bob');
    assert.equal(resolveSpeakerDisplayName(speakerMap, 'Speaker 3'), 'Speaker 3'); // Unmapped fallback
    assert.equal(resolveSpeakerDisplayName(null, 'Speaker 1'), 'Speaker 1'); // Null map fallback

    // Validation prevents prototype pollution & duplicate names
    const validated = validateAndBuildSpeakerMapUpdate({
      existingSpeakerMap: speakerMap,
      allowedKeys: diarizationKeys,
      updates: { 'Speaker 1': 'Charlie' }
    });
    assert.equal(validated.nextSpeakerMap['Speaker 1'], 'Charlie');
    assert.equal(validated.nextSpeakerMap['Speaker 2'], 'Bob');
  });
});
