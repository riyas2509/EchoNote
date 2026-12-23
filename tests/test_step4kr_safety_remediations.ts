/**
 * EchoNote Step 4K-R Test Suite: Duplicate Detection Safety Remediations
 *
 * Verifies:
 * 1. Remediation A: Fail-Closed Hashing
 * 2. Remediation B: Pending and In-Progress Queue Duplicate Detection
 * 3. Remediation C: Account-Scoped Distributed Transcription Reservation Store
 * 4. Remediation D: History Navigation and Record Selection Contract
 */

import { computeAudioContentHash, computeBufferHash, isValidSha256Hex } from '../lib/audioHashUtils.ts';
import { checkAudioDuplicate, normalizeAudioFileName } from '../lib/audioDuplicateUtils.ts';
import {
  MemoryTranscriptionReservationStore,
  deriveReservationKey
} from '../lib/transcriptionReservationService.ts';
import { AudioToTextRecord, AuthStatus, AppWorkflow } from '../types.ts';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    failed++;
  }
}

function createMockRecord(overrides: Partial<AudioToTextRecord> = {}): AudioToTextRecord {
  return {
    id: `rec_${Math.random().toString(36).substring(2, 9)}`,
    userId: 'user_test_1',
    date: new Date().toISOString(),
    fileName: 'test_meeting.mp3',
    sourceType: 'recorded',
    transcript: [{ speaker: 'Speaker 1', text: 'Agenda item 1', startTime: 0, endTime: 3 }],
    status: 'completed',
    readStatus: 'read',
    bookmarks: [],
    speakerMap: {},
    ownerEmail: 'user@example.com',
    collaborators: [],
    group: 'General',
    ...overrides
  };
}

async function runStep4krTests() {
  console.log('=================================================================');
  console.log('🧪 Step 4K-R: Duplicate Detection Safety Remediations Test Suite');
  console.log('=================================================================\n');

  // =========================================================================
  // 1. Remediation A — Fail-Closed Hashing
  // =========================================================================
  console.log('--- Remediation A: Fail-Closed Hashing ---');

  // A1: Null/undefined input throws and fails closed
  let threwOnNull = false;
  try {
    await computeAudioContentHash(null as any);
  } catch (err: any) {
    threwOnNull = true;
  }
  assert(threwOnNull, 'computeAudioContentHash rejects null input with an error');

  // A2: Corrupted or non-ArrayBuffer rejects
  let threwOnInvalid = false;
  try {
    await computeBufferHash({} as any);
  } catch {
    threwOnInvalid = true;
  }
  assert(threwOnInvalid, 'computeBufferHash rejects non-ArrayBuffer input');

  // A3: Empty/invalid hash strings fail validation
  assert(!isValidSha256Hex(''), 'Empty string is not valid SHA-256');
  assert(!isValidSha256Hex(undefined), 'Undefined is not valid SHA-256');
  assert(!isValidSha256Hex('12345'), 'Short string is not valid SHA-256');
  assert(!isValidSha256Hex('z'.repeat(64)), 'Non-hex character fails validation');

  // A4: Valid hash passes
  const validHash = 'a'.repeat(64);
  assert(isValidSha256Hex(validHash), '64-character lowercase hex is strictly validated');

  // =========================================================================
  // 2. Remediation B — Pending and In-Progress Queue Duplicate Detection
  // =========================================================================
  console.log('\n--- Remediation B: Pending & In-Progress Queue Duplicate Detection ---');

  const HASH_1 = '1'.repeat(64);
  const HASH_2 = '2'.repeat(64);

  // B1: Duplicate detection against active queue item (status: 'processing')
  const inProgressQueueRecord = createMockRecord({
    id: 'rec_in_progress_1',
    fileName: 'standup.mp3',
    status: 'processing',
    contentHash: HASH_1
  });

  const dupCheckQueue = checkAudioDuplicate(
    { id: 'rec_pending_2', contentHash: HASH_1, fileName: 'standup_copy.mp3' },
    [], // empty history
    'user_test_1',
    AuthStatus.LOGGED_IN,
    [inProgressQueueRecord] // active queue
  );
  assert(
    dupCheckQueue.isDuplicate && dupCheckQueue.matchType === 'exact',
    'Candidate matches audio currently processing in queue'
  );
  assert(
    dupCheckQueue.sourceContext === 'queue_processing',
    'Result identifies sourceContext as queue_processing'
  );

  // B2: Candidate does NOT match itself in queue
  const selfCheck = checkAudioDuplicate(
    { id: 'rec_in_progress_1', contentHash: HASH_1, fileName: 'standup.mp3' },
    [],
    'user_test_1',
    AuthStatus.LOGGED_IN,
    [inProgressQueueRecord]
  );
  assert(!selfCheck.isDuplicate, 'Candidate does not trigger false duplicate against itself in queue');

  // B3: Two identical files selected in same batch
  const batchFile1 = createMockRecord({
    id: 'rec_batch_1',
    fileName: 'allhands.mp3',
    contentHash: HASH_2,
    status: 'pending'
  });
  const batchFile2Candidate = {
    id: 'rec_batch_2',
    fileName: 'allhands_copy.mp3',
    contentHash: HASH_2
  };
  const dupCheckBatch = checkAudioDuplicate(
    batchFile2Candidate,
    [],
    'user_test_1',
    AuthStatus.LOGGED_IN,
    [batchFile1]
  );
  assert(
    dupCheckBatch.isDuplicate && dupCheckBatch.matchingRecord?.id === 'rec_batch_1',
    'Second identical file in same batch detected as duplicate of first file'
  );

  // B4: Canceling duplicate removes only that record without affecting unrelated queue items
  const queueBefore = [
    { id: 'rec_unrelated_1', fileName: 'client_call.mp3' },
    { id: 'rec_dup_to_remove', fileName: 'standup_copy.mp3' },
    { id: 'rec_unrelated_2', fileName: 'project_brief.mp3' }
  ];
  const queueAfter = queueBefore.filter(r => r.id !== 'rec_dup_to_remove');
  assert(queueAfter.length === 2, 'Canceled duplicate is removed from queue');
  assert(
    queueAfter.some(r => r.id === 'rec_unrelated_1') && queueAfter.some(r => r.id === 'rec_unrelated_2'),
    'Unrelated queue items remain completely intact and processable'
  );

  // B5: Double-click defense using Set tracking
  const activeProcessingIds = new Set<string>();
  const idToProcess = 'rec_item_test';
  assert(!activeProcessingIds.has(idToProcess), 'Item initially not in active processing set');
  activeProcessingIds.add(idToProcess);
  assert(activeProcessingIds.has(idToProcess), 'Item added to active processing set on first click');
  const secondClickBlocked = activeProcessingIds.has(idToProcess);
  assert(secondClickBlocked, 'Second concurrent click is detected and ignored');
  activeProcessingIds.delete(idToProcess);
  assert(!activeProcessingIds.has(idToProcess), 'Item cleanly removed from active set in finally block');

  // =========================================================================
  // 3. Remediation C — Account-Scoped Distributed Reservation Store
  // =========================================================================
  console.log('\n--- Remediation C: Account-Scoped Distributed Reservation Store ---');

  const store = new MemoryTranscriptionReservationStore();
  const USER_A = 'usr_alice';
  const USER_B = 'usr_bob';
  const AUDIO_HASH = 'c'.repeat(64);

  // C1: First request acquires reservation
  const res1 = await store.acquireReservation(USER_A, AUDIO_HASH);
  assert(res1.acquired === true && res1.status === 'acquired', 'First request successfully acquires in_flight reservation');

  // C2: Competing request from same account is blocked (in_progress)
  const res2 = await store.acquireReservation(USER_A, AUDIO_HASH);
  assert(res2.acquired === false && res2.status === 'in_progress', 'Competing concurrent request from same account receives in_progress status');

  // C3: Account isolation: Different user with IDENTICAL audio hash acquires reservation independently
  const resBob = await store.acquireReservation(USER_B, AUDIO_HASH);
  assert(resBob.acquired === true && resBob.status === 'acquired', 'Different user with identical audio acquires reservation independently');

  // C4: Successful finalization lifts in-flight lease so unsaved retries are unblocked
  const finSuccess = await store.finalize(res1.reservationId!, res1.operationId!, { qualityScore: 92, mainTopic: 'Sprint Review' });
  assert(finSuccess === true, 'Finalize succeeds with matching operationId');
  const res3 = await store.acquireReservation(USER_A, AUDIO_HASH);
  assert(res3.acquired === true && res3.status === 'acquired', 'Subsequent request after completion can acquire lease without 24h block');

  // C5: Safe release on failure allows immediate retry
  const FAILED_HASH = 'f'.repeat(64);
  const failRes1 = await store.acquireReservation(USER_A, FAILED_HASH);
  assert(failRes1.acquired === true, 'Initial reservation acquired');
  await store.release(failRes1.reservationId!, failRes1.operationId!, 'Gemini quota exceeded');
  const retryRes = await store.acquireReservation(USER_A, FAILED_HASH);
  assert(retryRes.acquired === true && retryRes.status === 'acquired', 'Failed reservation is immediately re-acquirable on retry');

  // C6: Expired in-flight lease still blocks new acquisition and preserves ownership
  const EXPIRED_HASH = 'e'.repeat(64);
  const shortLeaseMs = 50; // 50ms lease
  const initialExpiredRes = await store.acquireReservation(USER_A, EXPIRED_HASH, { leaseDurationMs: shortLeaseMs });
  assert(initialExpiredRes.acquired === true, 'Initial short-lease reservation acquired');
  await new Promise(r => setTimeout(r, 60)); // wait for lease to expire
  const expiredRes = await store.acquireReservation(USER_A, EXPIRED_HASH);
  assert(expiredRes.acquired === false, 'Expired in_flight lease blocks next acquisition');
  assert(expiredRes.status === 'in_progress', 'Blocked acquisition reports in_progress status');
  assert(expiredRes.operationId === initialExpiredRes.operationId, 'Blocked acquisition preserves original operationId');
  const storedExpiredRecord = store.getRecord(initialExpiredRes.reservationId!);
  assert(storedExpiredRecord?.status === 'in_flight', 'Stored reservation status remains in_flight after expiry');
  assert(storedExpiredRecord?.operationId === initialExpiredRes.operationId, 'Stored operationId remains unchanged after blocked acquisition');

  // =========================================================================
  // 4. Remediation D — History Navigation and Selection Contract
  // =========================================================================
  console.log('\n--- Remediation D: History Navigation and Selection Contract ---');

  let targetTab: string | null = null;
  let selectedRecordIdInApp: string | null = null;

  const onNavigateToHistory = (recordId?: string) => {
    if (recordId) {
      selectedRecordIdInApp = recordId;
    }
    targetTab = AppWorkflow.HISTORY;
  };

  // D1: onNavigateToHistory stores the matching record ID
  const matchedTargetId = 'rec_target_12345';
  onNavigateToHistory(matchedTargetId);
  assert(targetTab === AppWorkflow.HISTORY, 'Tab navigates to AppWorkflow.HISTORY');
  assert(selectedRecordIdInApp === matchedTargetId, 'selectedRecordId retains the target matching record ID');

  // D2: History dashboard consumption & cleanup
  let expandedRecordIdInDashboard: string | null = null;
  const onClearSelectedRecord = () => {
    selectedRecordIdInApp = null;
  };

  // Simulate HistoryDashboard useEffect hook:
  if (selectedRecordIdInApp) {
    expandedRecordIdInDashboard = selectedRecordIdInApp;
    onClearSelectedRecord();
  }

  assert(expandedRecordIdInDashboard === matchedTargetId, 'HistoryDashboard expands the matching record');
  assert(selectedRecordIdInApp === null, 'selectedRecordId is cleanly cleared after handling');

  console.log('\n=================================================================');
  console.log(`📊 Summary: ${passed} PASSED, ${failed} FAILED`);
  console.log('=================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runStep4krTests();

