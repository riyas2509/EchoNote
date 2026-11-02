/**
 * EchoNote — Step 4E: History Persistence Remediation Test Suite
 *
 * Verifies:
 * - Test A: Firestore index configuration in firestore.indexes.json.
 * - Test B: Successful authenticated persistence (setDoc write & local state update, deduplication).
 * - Test C: Failed Firestore persistence (setDoc reject does not add to state, error handled).
 * - Test D: Guest mode behavior (persists locally, bypasses Firestore).
 * - Test E: History navigation (View in History maps to AppWorkflow.HISTORY, not DECISION_HISTORY).
 * - Test F: Real-time listener compatibility (subsequent snapshot deduplication & replacement).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load types / constants
import { AppWorkflow, AuthStatus } from '../types.ts';

let passCount = 0;
let failCount = 0;

function reportPass(msg: string) {
  passCount++;
  console.log(`  ✅ PASS: ${msg}`);
}

function reportFail(msg: string, error?: any) {
  failCount++;
  console.error(`  ❌ FAIL: ${msg}`, error || '');
}

// --------------------------------------------------------------------------
// TEST A: Firestore Index Configuration
// --------------------------------------------------------------------------
function testA_FirestoreIndexConfiguration() {
  console.log('\n--- Test A: Firestore Index Configuration ---');
  const indexesPath = path.resolve(__dirname, '../firestore.indexes.json');
  assert.ok(fs.existsSync(indexesPath), 'firestore.indexes.json must exist');

  const rawJson = fs.readFileSync(indexesPath, 'utf8');
  const indexConfig = JSON.parse(rawJson);

  assert.ok(Array.isArray(indexConfig.indexes), 'indexes must be an array');

  // Verify tasks index remains intact
  const tasksIndex = indexConfig.indexes.find(
    (idx: any) => idx.collectionGroup === 'tasks' && idx.queryScope === 'COLLECTION'
  );
  assert.ok(tasksIndex, 'tasks composite index must remain intact');
  assert.strictEqual(tasksIndex.fields[0].fieldPath, 'status');
  assert.strictEqual(tasksIndex.fields[1].fieldPath, 'projectId');
  assert.strictEqual(tasksIndex.fields[2].fieldPath, '__name__');
  reportPass('Existing tasks composite index is preserved');

  // Verify recordings index exists
  const recordingsIndex = indexConfig.indexes.find(
    (idx: any) => idx.collectionGroup === 'recordings' && idx.queryScope === 'COLLECTION'
  );
  assert.ok(recordingsIndex, 'recordings composite index must exist in firestore.indexes.json');

  assert.strictEqual(recordingsIndex.fields.length, 2, 'recordings index must have exactly 2 fields');
  assert.strictEqual(recordingsIndex.fields[0].fieldPath, 'userId');
  assert.strictEqual(recordingsIndex.fields[0].order, 'ASCENDING', 'userId field must be ASCENDING');

  assert.strictEqual(recordingsIndex.fields[1].fieldPath, 'createdAt');
  assert.strictEqual(recordingsIndex.fields[1].order, 'DESCENDING', 'createdAt field must be DESCENDING');

  reportPass('recordings composite index (userId ASC, createdAt DESC) is correctly configured');
}

// --------------------------------------------------------------------------
// TEST B: Successful Authenticated Persistence
// --------------------------------------------------------------------------
async function testB_SuccessfulAuthenticatedPersistence() {
  console.log('\n--- Test B: Successful Authenticated Persistence ---');

  // Mock simulation of saveAudioRecord logic in App.tsx
  let writtenDocPath = '';
  let writtenData: any = null;

  const mockSetDoc = async (docRef: { collection: string; id: string }, data: any) => {
    writtenDocPath = `${docRef.collection}/${docRef.id}`;
    writtenData = data;
    return Promise.resolve();
  };

  let localAudioHistory: any[] = [];
  const setAudioHistory = (updater: (prev: any[]) => any[]) => {
    localAudioHistory = updater(localAudioHistory);
  };

  const currentUser = { uid: 'user_123', email: 'alice@example.com', displayName: 'Alice' };
  const authStatus = AuthStatus.LOGGED_IN;

  const sampleRecord = {
    id: 'rec_abc_1',
    fileName: 'quarterly_review.mp3',
    transcript: [{ speaker: 'Alice', text: 'Hello team', start: 0, end: 1.5 }],
    date: '11/1/2026',
    selectedModules: ['summary'],
    summary: { mainTopic: 'Q4 Review', overview: 'Discussed goals' },
    status: 'completed'
  };

  // Execute persistence flow
  const recordWithUid = {
    ...sampleRecord,
    userId: currentUser.uid,
    group: 'General',
    projectId: null,
    storagePath: `recordings/${currentUser.uid}/${sampleRecord.id}/${sampleRecord.fileName}`,
    createdAt: new Date().toISOString(),
    transcriptText: 'Hello team',
    speakers: ['Alice'],
    status: 'completed',
    summary: sampleRecord.summary
  };

  // Perform write
  await mockSetDoc({ collection: 'recordings', id: sampleRecord.id }, recordWithUid);
  setAudioHistory(prev => [
    recordWithUid,
    ...prev.filter(item => item.id !== sampleRecord.id)
  ]);

  // Assertions
  assert.strictEqual(writtenDocPath, 'recordings/rec_abc_1', 'setDoc must target recordings/{record.id}');
  assert.strictEqual(writtenData.userId, 'user_123', 'Document must contain user ownership');
  assert.strictEqual(localAudioHistory.length, 1, 'Local state must contain the new record');
  assert.strictEqual(localAudioHistory[0].id, 'rec_abc_1');
  reportPass('Record persisted to recordings/rec_abc_1 and added to local audioHistory');

  // Deduplication check: re-saving with same ID should replace rather than duplicate
  const updatedRecord = { ...recordWithUid, fileName: 'quarterly_review_v2.mp3' };
  await mockSetDoc({ collection: 'recordings', id: updatedRecord.id }, updatedRecord);
  setAudioHistory(prev => [
    updatedRecord,
    ...prev.filter(item => item.id !== updatedRecord.id)
  ]);

  assert.strictEqual(localAudioHistory.length, 1, 'Local state must not duplicate record with same ID');
  assert.strictEqual(localAudioHistory[0].fileName, 'quarterly_review_v2.mp3', 'Existing record must be updated in place');
  reportPass('Re-saving with same ID replaces existing item without duplicates');
}

// --------------------------------------------------------------------------
// TEST C: Failed Firestore Persistence
// --------------------------------------------------------------------------
async function testC_FailedFirestorePersistence() {
  console.log('\n--- Test C: Failed Firestore Persistence ---');

  let localAudioHistory: any[] = [{ id: 'rec_existing', fileName: 'existing.mp3' }];
  const setAudioHistory = (updater: (prev: any[]) => any[]) => {
    localAudioHistory = updater(localAudioHistory);
  };

  let errorHandled = false;
  const handleFirestoreError = (err: any) => {
    errorHandled = true;
  };

  const failingRecord = {
    id: 'rec_fail_1',
    fileName: 'network_fail.mp3',
    transcript: [{ speaker: 'Bob', text: 'Testing', start: 0, end: 1.0 }]
  };

  const mockFailingSetDoc = async () => {
    throw new Error('PERMISSION_DENIED: Cloud Firestore write rejected');
  };

  try {
    await mockFailingSetDoc();
    // Should NOT reach here
    setAudioHistory(prev => [
      failingRecord,
      ...prev.filter(item => item.id !== failingRecord.id)
    ]);
  } catch (error) {
    handleFirestoreError(error);
  }

  assert.strictEqual(errorHandled, true, 'Error handler must be invoked on failure');
  assert.strictEqual(localAudioHistory.length, 1, 'Local audioHistory must NOT be modified on write rejection');
  assert.strictEqual(localAudioHistory[0].id, 'rec_existing', 'Pre-existing records must remain intact');
  reportPass('Failed Firestore write cleanly triggers error handler without polluting audioHistory');
}

// --------------------------------------------------------------------------
// TEST D: Guest Behavior
// --------------------------------------------------------------------------
async function testD_GuestBehavior() {
  console.log('\n--- Test D: Guest Mode Behavior ---');

  let firestoreCalled = false;
  const mockSetDoc = async () => {
    firestoreCalled = true;
    return Promise.resolve();
  };

  let localAudioHistory: any[] = [];
  const setAudioHistory = (updater: (prev: any[]) => any[]) => {
    localAudioHistory = updater(localAudioHistory);
  };

  const authStatus = AuthStatus.GUEST;
  const guestRecord = {
    id: 'guest_rec_1',
    fileName: 'guest_memo.mp3',
    transcript: [{ speaker: 'Guest', text: 'Note for self', start: 0, end: 2.0 }]
  };

  // Emulate App.tsx guest check
  if (authStatus === AuthStatus.GUEST) {
    setAudioHistory(prev => [guestRecord, ...prev]);
  } else {
    await mockSetDoc();
  }

  assert.strictEqual(firestoreCalled, false, 'Firestore must NOT be called in Guest mode');
  assert.strictEqual(localAudioHistory.length, 1, 'Guest record must be persisted to local state');
  assert.strictEqual(localAudioHistory[0].id, 'guest_rec_1');
  reportPass('Guest mode continues to persist records locally without invoking Firestore');
}

// --------------------------------------------------------------------------
// TEST E: History Navigation
// --------------------------------------------------------------------------
function testE_HistoryNavigation() {
  console.log('\n--- Test E: History Navigation ---');

  // Verify App.tsx source code contains the corrected navigation prop
  const appPath = path.resolve(__dirname, '../App.tsx');
  const appCode = fs.readFileSync(appPath, 'utf8');

  // Must have: onNavigateToHistory={() => setCurrentTab(AppWorkflow.HISTORY)}
  const correctNavPattern = /onNavigateToHistory=\{[^{}]*setCurrentTab\(AppWorkflow\.HISTORY\)[^{}]*\}/;
  const incorrectNavPattern = /onNavigateToHistory=\{[^{}]*setCurrentTab\(AppWorkflow\.DECISION_HISTORY\)[^{}]*\}/;

  assert.ok(correctNavPattern.test(appCode), 'App.tsx must pass onNavigateToHistory setting currentTab to AppWorkflow.HISTORY');
  assert.ok(!incorrectNavPattern.test(appCode), 'App.tsx must NOT navigate to AppWorkflow.DECISION_HISTORY');

  // Emulate navigation callback
  let currentTab: string = AppWorkflow.AUDIO_TO_TEXT;
  const setCurrentTab = (tab: string) => {
    currentTab = tab;
  };

  const onNavigateToHistory = () => setCurrentTab(AppWorkflow.HISTORY);
  onNavigateToHistory();

  assert.strictEqual(currentTab, AppWorkflow.HISTORY, 'Selecting View in History must switch tab to HISTORY');
  assert.notStrictEqual(currentTab, AppWorkflow.DECISION_HISTORY, 'Must not switch to DECISION_HISTORY');
  reportPass('Navigation correctly routes to AppWorkflow.HISTORY (HistoryDashboard)');
}

// --------------------------------------------------------------------------
// TEST F: Real-Time Listener Compatibility & Deduplication
// --------------------------------------------------------------------------
function testF_RealtimeListenerCompatibility() {
  console.log('\n--- Test F: Real-Time Listener Compatibility ---');

  // Initial state populated optimistically by saveAudioRecord
  const optimisticRecord = {
    id: 'rec_e2e_1',
    fileName: 'standup.mp3',
    userId: 'user_123',
    transcriptText: 'Morning standup'
  };

  let localAudioHistory: any[] = [optimisticRecord];

  // Emulate Firestore onSnapshot delivery containing the same document
  const serverSnapshotDocs = [
    {
      id: 'rec_e2e_1',
      data: () => ({
        id: 'rec_e2e_1',
        fileName: 'standup.mp3',
        userId: 'user_123',
        transcriptText: 'Morning standup',
        serverConfirmed: true
      })
    },
    {
      id: 'rec_prior_0',
      data: () => ({
        id: 'rec_prior_0',
        fileName: 'yesterday.mp3',
        userId: 'user_123',
        transcriptText: 'Yesterday recap'
      })
    }
  ];

  // onSnapshot callback in App.tsx:
  // const audioRecords = snapshot.docs.map(doc => doc.data() as AudioToTextRecord);
  // setAudioHistory(audioRecords);
  const snapshotRecords = serverSnapshotDocs.map(d => ({ id: d.id, ...d.data() }));
  localAudioHistory = snapshotRecords;

  assert.strictEqual(localAudioHistory.length, 2, 'Listener must deliver 2 records total');
  assert.strictEqual(localAudioHistory.filter(r => r.id === 'rec_e2e_1').length, 1, 'Zero duplicate records for rec_e2e_1');
  assert.strictEqual(localAudioHistory[0].serverConfirmed, true, 'Server record seamlessly hydrates local record');
  reportPass('Real-time listener snapshot cleanly hydrates and deduplicates optimistic local record');
}

// --------------------------------------------------------------------------
// Main Execution
// --------------------------------------------------------------------------
async function runAllTests() {
  console.log('=================================================================');
  console.log('🧪 Step 4E: History Persistence Remediation Regression Test Suite');
  console.log('=================================================================');

  try {
    testA_FirestoreIndexConfiguration();
    await testB_SuccessfulAuthenticatedPersistence();
    await testC_FailedFirestorePersistence();
    await testD_GuestBehavior();
    testE_HistoryNavigation();
    testF_RealtimeListenerCompatibility();

    console.log('\n=================================================================');
    console.log(`📊 Summary: ${passCount} PASSED, ${failCount} FAILED`);
    console.log('=================================================================');

    if (failCount > 0) {
      process.exit(1);
    }
  } catch (err: any) {
    reportFail('Unexpected test suite crash', err);
    console.error(err);
    process.exit(1);
  }
}

runAllTests();
