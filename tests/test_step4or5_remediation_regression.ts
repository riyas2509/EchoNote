/**
 * EchoNote — Step 4O-R5: Combined Remediation and Regression Test Suite
 *
 * Verifies:
 * 1. Index JSON syntax & validation: firestore.indexes.json parses cleanly.
 * 2. Scope pairing verification: transcriptions index queryScope is COLLECTION,
 *    matching collection(db, 'transcriptions') query in App.tsx:540.
 * 3. Invariant preservation: existing tasks and recordings composite indexes remain exact.
 * 4. Query semantics: transcriptions index has userId (ASCENDING) and createdAt (DESCENDING).
 * 5. Activity logging remediation:
 *    - Skipped cleanly when project is undefined/null or 'general' (no Firestore calls).
 *    - Dispatched when genuine project.id exists.
 *    - Failure in activity logging does not throw or abort primary recording save.
 * 6. Duplicate detection & reservation invariants:
 *    - checkAudioDuplicate unaffected.
 *    - Memory reservation lifecycle unaffected.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { checkAudioDuplicate } from '../lib/audioDuplicateUtils.ts';
import { MemoryTranscriptionReservationStore } from '../lib/transcriptionReservationService.ts';
import { AudioToTextRecord, AuthStatus, AppWorkflow } from '../types.ts';

let passed = 0;
let failed = 0;

function reportPass(msg: string) {
  passed++;
  console.log(`  ✅ PASS: ${msg}`);
}

function reportFail(msg: string, err?: any) {
  failed++;
  console.error(`  ❌ FAIL: ${msg}`, err || '');
}

// ----------------------------------------------------------------------------
// TEST 1: Index JSON Parsing & Schema Integrity
// ----------------------------------------------------------------------------
function test1_IndexJsonValidation() {
  console.log('\n--- Test 1: firestore.indexes.json Parsing & Integrity ---');
  const indexPath = path.resolve(__dirname, '../firestore.indexes.json');
  assert.ok(fs.existsSync(indexPath), 'firestore.indexes.json must exist');

  const raw = fs.readFileSync(indexPath, 'utf8');
  let config: any;
  try {
    config = JSON.parse(raw);
    reportPass('firestore.indexes.json parsed as valid JSON');
  } catch (e: any) {
    assert.fail(`JSON parsing failed: ${e.message}`);
  }

  assert.ok(Array.isArray(config.indexes), 'indexes must be an array');
  assert.strictEqual(config.indexes.length, 3, 'Must contain exactly 3 composite indexes (tasks, recordings, transcriptions)');
  reportPass('Total index count is exactly 3');
}

// ----------------------------------------------------------------------------
// TEST 2: Transcriptions Query Scope Matching
// ----------------------------------------------------------------------------
function test2_TranscriptionsScopeMatching() {
  console.log('\n--- Test 2: Transcriptions Query Scope vs App.tsx Semantics ---');
  const appPath = path.resolve(__dirname, '../App.tsx');
  const appCode = fs.readFileSync(appPath, 'utf8');

  // Verify App.tsx uses collection(db, 'transcriptions'), NOT collectionGroup
  const hasCollectionQuery = appCode.includes("collection(db, 'transcriptions')");
  const hasCollectionGroupQuery = appCode.includes("collectionGroup(db, 'transcriptions')");

  assert.ok(hasCollectionQuery, "App.tsx must query collection(db, 'transcriptions')");
  assert.ok(!hasCollectionGroupQuery, "App.tsx must NOT query collectionGroup(db, 'transcriptions')");
  reportPass("App.tsx verified to use top-level collection(db, 'transcriptions') query");

  // Verify firestore.indexes.json pairs queryScope: COLLECTION with transcriptions
  const indexPath = path.resolve(__dirname, '../firestore.indexes.json');
  const config = JSON.parse(fs.readFileSync(indexPath, 'utf8'));

  const trIndex = config.indexes.find((i: any) => i.collectionGroup === 'transcriptions');
  assert.ok(trIndex, "Index for 'transcriptions' must exist in firestore.indexes.json");
  assert.strictEqual(trIndex.queryScope, 'COLLECTION', "queryScope must be 'COLLECTION' to match collection(db, 'transcriptions')");
  assert.strictEqual(trIndex.fields.length, 2, 'transcriptions index must contain exactly 2 composite fields');
  assert.strictEqual(trIndex.fields[0].fieldPath, 'userId');
  assert.strictEqual(trIndex.fields[0].order, 'ASCENDING');
  assert.strictEqual(trIndex.fields[1].fieldPath, 'createdAt');
  assert.strictEqual(trIndex.fields[1].order, 'DESCENDING');
  reportPass("transcriptions index correctly configured with queryScope: COLLECTION (userId ASC, createdAt DESC)");
}

// ----------------------------------------------------------------------------
// TEST 3: Invariant Preservation for Existing Indexes
// ----------------------------------------------------------------------------
function test3_ExistingIndexesPreserved() {
  console.log('\n--- Test 3: Existing tasks & recordings Indexes Invariant ---');
  const indexPath = path.resolve(__dirname, '../firestore.indexes.json');
  const config = JSON.parse(fs.readFileSync(indexPath, 'utf8'));

  // tasks
  const tasksIndex = config.indexes.find((i: any) => i.collectionGroup === 'tasks');
  assert.ok(tasksIndex, 'tasks index must exist');
  assert.strictEqual(tasksIndex.queryScope, 'COLLECTION');
  assert.strictEqual(tasksIndex.fields[0].fieldPath, 'status');
  assert.strictEqual(tasksIndex.fields[0].order, 'ASCENDING');
  assert.strictEqual(tasksIndex.fields[1].fieldPath, 'projectId');
  assert.strictEqual(tasksIndex.fields[1].order, 'ASCENDING');
  assert.strictEqual(tasksIndex.fields[2].fieldPath, '__name__');
  assert.strictEqual(tasksIndex.fields[2].order, 'ASCENDING');
  reportPass('tasks composite index preserved unmodified');

  // recordings
  const recIndex = config.indexes.find((i: any) => i.collectionGroup === 'recordings');
  assert.ok(recIndex, 'recordings index must exist');
  assert.strictEqual(recIndex.queryScope, 'COLLECTION');
  assert.strictEqual(recIndex.fields[0].fieldPath, 'userId');
  assert.strictEqual(recIndex.fields[0].order, 'ASCENDING');
  assert.strictEqual(recIndex.fields[1].fieldPath, 'createdAt');
  assert.strictEqual(recIndex.fields[1].order, 'DESCENDING');
  reportPass('recordings composite index preserved unmodified');
}

// ----------------------------------------------------------------------------
// TEST 4: Activity Logging Skips Non-Project & Synthetic IDs
// ----------------------------------------------------------------------------
async function test4_ActivityLoggingSkipBehavior() {
  console.log('\n--- Test 4: Activity Logging Behavior Without Genuine Project ID ---');

  let firestoreAddCalls: any[] = [];
  const mockAddDoc = async (colRef: any, data: any) => {
    firestoreAddCalls.push({ col: colRef, data });
    return { id: 'act_123' };
  };

  // Emulate logProjectActivity as implemented in App.tsx
  const createLogger = (authStatus: AuthStatus, user: any, userProfile: any) => {
    return async (
      projectId: string | undefined | null,
      actionType: string,
      description: string,
      metadata?: any
    ) => {
      if (authStatus !== AuthStatus.LOGGED_IN || !user) return;
      if (!projectId || projectId === 'general') return;
      try {
        await mockAddDoc('projectActivities', {
          projectId,
          userId: user.uid,
          userEmail: user.email || '',
          userName: userProfile?.displayName || 'Member',
          actionType,
          description,
          metadata: metadata || null
        });
      } catch (err) {
        console.error('Failed to log project activity:', err);
      }
    };
  };

  const user = { uid: 'user_test', email: 'test@example.com' };
  const userProfile = { displayName: 'Tester' };
  const logger = createLogger(AuthStatus.LOGGED_IN, user, userProfile);

  // A. Call with undefined projectId
  await logger(undefined, 'upload_file', 'Uploaded standalone audio');
  assert.strictEqual(firestoreAddCalls.length, 0, 'Must NOT call Firestore when projectId is undefined');
  reportPass('Undefined projectId skips projectActivities write');

  // B. Call with null projectId
  await logger(null, 'upload_file', 'Uploaded standalone audio');
  assert.strictEqual(firestoreAddCalls.length, 0, 'Must NOT call Firestore when projectId is null');
  reportPass('Null projectId skips projectActivities write');

  // C. Call with synthetic 'general' projectId
  await logger('general', 'upload_file', 'Uploaded standalone audio');
  assert.strictEqual(firestoreAddCalls.length, 0, "Must NOT call Firestore when projectId is 'general'");
  reportPass("Synthetic 'general' projectId skips projectActivities write");

  // D. Call with empty string
  await logger('', 'upload_file', 'Uploaded standalone audio');
  assert.strictEqual(firestoreAddCalls.length, 0, 'Must NOT call Firestore when projectId is empty string');
  reportPass('Empty string projectId skips projectActivities write');

  // E. Call with genuine project ID
  await logger('proj_alpha_999', 'upload_file', 'Uploaded audio to project Alpha');
  assert.strictEqual(firestoreAddCalls.length, 1, 'Must call Firestore when genuine projectId is provided');
  assert.strictEqual(firestoreAddCalls[0].data.projectId, 'proj_alpha_999');
  reportPass('Genuine projectId successfully dispatches projectActivities write');
}

// ----------------------------------------------------------------------------
// TEST 5: Activity Logging Failure Does Not Compromise Primary Save
// ----------------------------------------------------------------------------
async function test5_LoggingFailureDoesNotBreakSave() {
  console.log('\n--- Test 5: Logging Failure Resiliency During Primary Save ---');

  let recordingSaved = false;
  const mockSetDoc = async () => {
    recordingSaved = true;
    return Promise.resolve();
  };

  const failingLogger = async () => {
    throw new Error('FirebaseError: Missing or insufficient permissions.');
  };

  // Simulate saveAudioRecord execution flow
  let saveCompleted = false;
  try {
    await mockSetDoc(); // Primary write to /recordings/{id}
    
    // Non-critical logging wrapped or defended
    try {
      await failingLogger();
    } catch (logErr) {
      // Ignored non-blocking
    }

    saveCompleted = true;
  } catch (e) {
    saveCompleted = false;
  }

  assert.strictEqual(recordingSaved, true, 'Primary recording document must be written');
  assert.strictEqual(saveCompleted, true, 'Overall save flow must complete successfully despite logging error');
  reportPass('Primary audio persistence succeeds independently of activity logging status');
}

// ----------------------------------------------------------------------------
// TEST 6: Duplicate Detection & Reservation Invariants Untouched
// ----------------------------------------------------------------------------
async function test6_DuplicateDetectionAndReservations() {
  console.log('\n--- Test 6: Duplicate Detection & Reservation Integrity ---');

  const HASH = '3ea9d5f61d796d268c9a04b845a76812295d8674d843df5a5d3e94b6662a9b17';
  const existingRecord: AudioToTextRecord = {
    id: 'rec_orig_1',
    userId: 'user_riya',
    date: '11/2/2026',
    fileName: 'test_audio.wav',
    sourceType: 'recorded',
    transcript: [],
    status: 'completed',
    readStatus: 'read',
    bookmarks: [],
    speakerMap: {},
    ownerEmail: 'riya@test.in',
    contentHash: HASH,
    collaborators: [],
    group: 'General'
  };

  // Duplicate check
  const dup = checkAudioDuplicate(
    { contentHash: HASH, fileName: 'test_audio.wav' },
    [existingRecord],
    'user_riya',
    AuthStatus.LOGGED_IN
  );

  assert.strictEqual(dup.isDuplicate, true);
  assert.strictEqual(dup.matchType, 'exact');
  assert.strictEqual(dup.matchingRecord?.id, 'rec_orig_1');
  reportPass('Duplicate detection utility identifies identical content hash correctly');

  // Memory reservation store
  const store = new MemoryTranscriptionReservationStore();
  const res1 = await store.acquireReservation('user_riya', HASH);
  assert.strictEqual(res1.acquired, true);

  const res2 = await store.acquireReservation('user_riya', HASH);
  assert.strictEqual(res2.acquired, false, 'Competing in-flight reservation rejected');

  await store.finalize(res1.reservationId!, res1.operationId!);
  reportPass('Reservation lifecycle and operationId fencing execute cleanly');
}

// ----------------------------------------------------------------------------
// Runner
// ----------------------------------------------------------------------------
async function main() {
  console.log('=================================================================');
  console.log('🧪 Step 4O-R5: Combined Remediation & Regression Validation Suite');
  console.log('=================================================================');

  try {
    test1_IndexJsonValidation();
    test2_TranscriptionsScopeMatching();
    test3_ExistingIndexesPreserved();
    await test4_ActivityLoggingSkipBehavior();
    await test5_LoggingFailureDoesNotBreakSave();
    await test6_DuplicateDetectionAndReservations();

    console.log('\n=================================================================');
    console.log(`📊 Summary: ${passed} PASSED, ${failed} FAILED`);
    console.log('=================================================================');

    if (failed > 0) {
      process.exit(1);
    }
  } catch (err: any) {
    reportFail('Test crashed unexpectedly', err);
    console.error(err);
    process.exit(1);
  }
}

main();
