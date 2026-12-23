/**
 * EchoNote Step 4K-S Test Suite: Reservation Lifecycle & Concurrency Corrections
 *
 * Verifies:
 * 1. Correction A: Unique Operation Fencing Tokens
 * 2. Correction B: Decoupled Inference Completion from Saved-Record Persistence
 * 3. Correction C: In-Flight Concurrency Protection for `allowDuplicate`
 * 4. Correction D: Lease Expiration, Stale Action Defense & Error Handling
 * 5. Correction E: Multi-File Batch Duplicate Detection & Canonical Selection
 */

import crypto from 'crypto';
import {
  MemoryTranscriptionReservationStore,
  deriveReservationKey
} from '../lib/transcriptionReservationService.ts';
import { checkAudioDuplicate } from '../lib/audioDuplicateUtils.ts';
import { AudioToTextRecord, AuthStatus } from '../types.ts';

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
    userId: 'user_alice',
    date: new Date().toISOString(),
    fileName: 'audio_meeting.mp3',
    sourceType: 'recorded',
    transcript: [{ speaker: 'Speaker 1', text: 'Discussion points', startTime: 0, endTime: 4 }],
    status: 'completed',
    readStatus: 'read',
    bookmarks: [],
    speakerMap: {},
    ownerEmail: 'alice@example.com',
    collaborators: [],
    group: 'General',
    ...overrides
  };
}

async function runStep4ksTests() {
  console.log('=================================================================');
  console.log('🧪 Step 4K-S: Reservation Lifecycle & Concurrency Test Suite');
  console.log('=================================================================\n');

  const store = new MemoryTranscriptionReservationStore();
  const USER_1 = 'user_alice';
  const USER_2 = 'user_bob';
  const HASH_X = '1'.repeat(64);
  const HASH_Y = '2'.repeat(64);

  // =========================================================================
  // 1. Correction A — Unique Operation Fencing Tokens
  // =========================================================================
  console.log('--- 1. Correction A: Operation Fencing Tokens ---');

  // A1: Operation A acquires a lease and receives a unique operationId
  const leaseA = await store.acquireReservation(USER_1, HASH_X, { leaseDurationMs: 50 }); // 50ms short lease
  assert(leaseA.acquired === true, 'Operation A successfully acquires lease');
  assert(typeof leaseA.operationId === 'string' && leaseA.operationId.length > 0, 'Operation A receives unique operationId');
  const opIdA = leaseA.operationId!;

  // A2: Wait for lease A to expire — expired in_flight MUST still block acquisition
  await new Promise(r => setTimeout(r, 60));

  const blockedB = await store.acquireReservation(USER_1, HASH_X, { leaseDurationMs: 5000, allowDuplicate: true });
  assert(blockedB.acquired === false, 'Expired in_flight lease blocks acquisition');
  assert(blockedB.status === 'in_progress', 'Blocked acquisition reports in_progress');
  assert(blockedB.operationId === opIdA, 'Blocked acquisition preserves existing operationId');
  assert(store.getRecord(leaseA.reservationId!)?.operationId === opIdA, 'Stored operationId remains unchanged');

  // A3: Operation A transitions to terminal state, then Operation B acquires a new operationId
  const finA = await store.finalize(leaseA.reservationId!, opIdA, { mainTopic: 'Completed A' });
  assert(finA === true, 'Operation A transitions to completed');

  const leaseB = await store.acquireReservation(USER_1, HASH_X, { leaseDurationMs: 5000 });
  assert(leaseB.acquired === true, 'Operation B acquires terminal reservation');
  assert(leaseB.operationId !== opIdA, 'Operation B receives different operationId than Operation A');
  const opIdB = leaseB.operationId!;

  // A4: Stale Operation A attempts finalize() with opIdA -> MUST BE REJECTED
  const staleFinalizeResult = await store.finalize(leaseA.reservationId!, opIdA, { mainTopic: 'Stale' });
  assert(staleFinalizeResult === false, 'Stale Operation A finalize is rejected by fencing check');

  // Verify stored record still belongs to Operation B
  const recordAfterStaleFin = store.getRecord(leaseA.reservationId!);
  assert(recordAfterStaleFin?.operationId === opIdB, 'Reservation ownership remains with Operation B');
  assert(recordAfterStaleFin?.status === 'in_flight', 'Reservation status remains in_flight for Operation B');

  // A5: Stale Operation A attempts release() with opIdA -> MUST BE REJECTED
  const staleReleaseResult = await store.release(leaseA.reservationId!, opIdA, 'Stale error');
  assert(staleReleaseResult === false, 'Stale Operation A release is rejected by fencing check');
  assert(store.getRecord(leaseA.reservationId!)?.status === 'in_flight', 'Reservation remains in_flight after stale release');

  // A6: Active Operation B can successfully finalize its own lease
  const validFinalizeResult = await store.finalize(leaseB.reservationId!, opIdB, { mainTopic: 'Valid Operation B' });
  assert(validFinalizeResult === true, 'Active Operation B successfully finalizes with its operationId');
  assert(store.getRecord(leaseB.reservationId!)?.status === 'completed', 'Reservation marked completed by Operation B');

  // =========================================================================
  // 2. Correction B — Decoupled Inference from Saved-Record Persistence
  // =========================================================================
  console.log('\n--- 2. Correction B: Decoupled Inference Completion & Retry ---');

  // B1: Inference completed, but client persistence was aborted/failed
  // Next request for same audio should be able to acquire in-flight reservation immediately
  const retryAfterUnsaved = await store.acquireReservation(USER_1, HASH_X);
  assert(
    retryAfterUnsaved.acquired === true && retryAfterUnsaved.status === 'acquired',
    'Unsaved audio is eligible for retry after inference finishes (no 24h block)'
  );
  await store.finalize(retryAfterUnsaved.reservationId!, retryAfterUnsaved.operationId!);

  // B2: If recording WAS saved to History, client-side duplicate detection catches it
  const savedHistory = [
    createMockRecord({ id: 'rec_saved_1', contentHash: HASH_X, fileName: 'quarterly_allhands.mp3' })
  ];
  const clientDupCheck = checkAudioDuplicate(
    { contentHash: HASH_X, fileName: 'quarterly_allhands.mp3' },
    savedHistory,
    USER_1,
    AuthStatus.LOGGED_IN
  );
  assert(clientDupCheck.isDuplicate === true && clientDupCheck.matchType === 'exact', 'Saved history duplicate correctly identified by client check');

  // =========================================================================
  // 3. Correction C — In-Flight Concurrency Protection for allowDuplicate
  // =========================================================================
  console.log('\n--- 3. Correction C: Concurrency Protection with allowDuplicate ---');

  // C1: First intentional re-transcription request acquires in-flight lease
  const retranscribe1 = await store.acquireReservation(USER_1, HASH_Y, { allowDuplicate: true });
  assert(retranscribe1.acquired === true && retranscribe1.status === 'acquired', 'First re-transcription acquires in-flight reservation');

  // C2: Simultaneous competing re-transcription request from same account is BLOCKED
  const retranscribe2 = await store.acquireReservation(USER_1, HASH_Y, { allowDuplicate: true });
  assert(
    retranscribe2.acquired === false && retranscribe2.status === 'in_progress',
    'Simultaneous competing re-transcription request is blocked (in_progress)'
  );

  // C3: Account isolation: Different user with identical hash can acquire concurrently
  const retranscribeUser2 = await store.acquireReservation(USER_2, HASH_Y, { allowDuplicate: true });
  assert(
    retranscribeUser2.acquired === true && retranscribeUser2.status === 'acquired',
    'Different account can independently acquire reservation for identical hash'
  );

  // Clean up
  await store.release(retranscribe1.reservationId!, retranscribe1.operationId!);
  await store.release(retranscribeUser2.reservationId!, retranscribeUser2.operationId!);

  // =========================================================================
  // 4. Correction D — Reservation Expiry and Lifecycle Exit Paths
  // =========================================================================
  console.log('\n--- 4. Correction D: Lifecycle Exit Paths & Error Cleanup ---');

  const HASH_Z = '3'.repeat(64);

  // D1: Gemini error path releases lease immediately
  const errLease = await store.acquireReservation(USER_1, HASH_Z);
  assert(errLease.acquired === true, 'Lease acquired for error path test');
  const releaseSuccess = await store.release(errLease.reservationId!, errLease.operationId!, 'Gemini 500 error');
  assert(releaseSuccess === true, 'Release succeeds with valid operationId');
  assert(store.getRecord(errLease.reservationId!)?.status === 'failed', 'Record status set to failed');

  // D2: Immediate retry after error succeeds
  const retryAfterErr = await store.acquireReservation(USER_1, HASH_Z);
  assert(retryAfterErr.acquired === true, 'Immediate retry after error succeeds without lock');
  await store.finalize(retryAfterErr.reservationId!, retryAfterErr.operationId!);

  // =========================================================================
  // 5. Correction E — Multi-File Batch Duplicate Detection & Canonical Selection
  // =========================================================================
  console.log('\n--- 5. Correction E: Multi-File Batch Duplicate Detection ---');

  // Simulate selecting 4 files in one batch:
  // File 0: Audio A (First occurrence -> Canonical)
  // File 1: Audio B (Unique -> Canonical)
  // File 2: Audio A (Duplicate of File 0)
  // File 3: Audio A (Duplicate of File 0)

  const batchFiles = [
    { name: 'meeting_part1.mp3', hash: 'a'.repeat(64), id: 'rec_batch_0' },
    { name: 'client_notes.mp3', hash: 'b'.repeat(64), id: 'rec_batch_1' },
    { name: 'meeting_copy1.mp3', hash: 'a'.repeat(64), id: 'rec_batch_2' },
    { name: 'meeting_copy2.mp3', hash: 'a'.repeat(64), id: 'rec_batch_3' }
  ];

  const processedQueue: any[] = [];
  const identifiedDuplicates: any[] = [];

  for (const file of batchFiles) {
    const dupCheck = checkAudioDuplicate(
      { contentHash: file.hash, fileName: file.name, id: file.id },
      [], // no history
      USER_1,
      AuthStatus.LOGGED_IN,
      processedQueue
    );

    if (dupCheck.isDuplicate && dupCheck.matchingRecord) {
      identifiedDuplicates.push({ file, duplicateOf: dupCheck.matchingRecord.fileName });
      processedQueue.push({
        id: file.id,
        userId: USER_1,
        contentHash: file.hash,
        fileName: file.name,
        status: 'error',
        errorMessage: `Duplicate file in batch: Identical audio content to "${dupCheck.matchingRecord.fileName}".`
      });
    } else {
      processedQueue.push({
        id: file.id,
        userId: USER_1,
        contentHash: file.hash,
        fileName: file.name,
        status: 'pending'
      });
    }
  }

  // E1: Canonical files remain pending
  assert(processedQueue[0].status === 'pending', 'First occurrence of Audio A remains canonical (pending)');
  assert(processedQueue[1].status === 'pending', 'Audio B remains canonical (pending)');

  // E2: Every duplicate copy is identified
  assert(identifiedDuplicates.length === 2, 'Both duplicate copies of Audio A identified in batch');
  assert(processedQueue[2].status === 'error', 'File 2 marked with duplicate error');
  assert(processedQueue[3].status === 'error', 'File 3 marked with duplicate error');
  assert(processedQueue[2].errorMessage.includes('meeting_part1.mp3'), 'File 2 error references canonical file');
  assert(processedQueue[3].errorMessage.includes('meeting_part1.mp3'), 'File 3 error references canonical file');

  // E3: Unrelated files can be processed independently
  const processableFiles = processedQueue.filter(r => r.status === 'pending');
  assert(processableFiles.length === 2, 'Exactly 2 canonical unique files are processable');

  console.log('\n=================================================================');
  console.log(`📊 Summary: ${passed} PASSED, ${failed} FAILED`);
  console.log('=================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runStep4ksTests();
