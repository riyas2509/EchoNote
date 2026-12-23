/**
 * EchoNote Step 4L-S Test Suite: AI Admission and Reservation Ordering Correction
 *
 * Verifies:
 * 1. Admission rejection releases in-flight reservation immediately without 5-minute freeze.
 * 2. User can retry immediately after admission rejection without receiving false HTTP 409.
 * 3. Genuine concurrent duplicate is rejected with HTTP 409 before AI slot admission.
 * 4. Duplicate-rejected request never consumes or leaks an AI concurrency slot.
 * 5. Successful transcription preserves reservation finalization behavior.
 * 6. Gemini failure preserves reservation release behavior.
 * 7. Concurrency slots are released exactly once across all exit paths (success, error, throttle).
 * 8. OperationId fencing remains strictly enforced across all lifecycle transitions.
 */

import crypto from 'crypto';
import {
  MemoryTranscriptionReservationStore,
  deriveReservationKey
} from '../lib/transcriptionReservationService.ts';
import {
  LRUCacheRateLimitStore,
  ConcurrencySlot,
  AdmissionResult
} from '../middleware/runtimeLimiter.ts';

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

async function runStep4lsTests() {
  console.log('=================================================================');
  console.log('🧪 Step 4L-S: AI Admission & Reservation Ordering Test Suite');
  console.log('=================================================================\n');

  const reservationStore = new MemoryTranscriptionReservationStore();
  const rateLimitStore = new LRUCacheRateLimitStore();

  const USER_1 = 'user_step4ls_alice';
  const USER_2 = 'user_step4ls_bob';
  const AUDIO_HASH_1 = crypto.createHash('sha256').update('audio_content_one').digest('hex');
  const AUDIO_HASH_2 = crypto.createHash('sha256').update('audio_content_two').digest('hex');

  // Helper simulating the exact Step 4L-S server handler pipeline
  async function simulateTranscriptionHandler(params: {
    userId: string;
    audioHash: string;
    allowDuplicate?: boolean;
    failInference?: boolean;
    forceThrottle?: boolean;
  }): Promise<{
    httpStatus: number;
    body: any;
    reservationLeaseReleased: boolean;
  }> {
    const { userId, audioHash, allowDuplicate = false, failInference = false, forceThrottle = false } = params;
    const allowDuplicateMode = allowDuplicate === true;

    // 1. Acquire reservation
    const reservation = await reservationStore.acquireReservation(userId, audioHash, {
      allowDuplicate: allowDuplicateMode
    });

    if (!reservation.acquired) {
      return {
        httpStatus: 409,
        body: { error: 'DUPLICATE_IN_PROGRESS', message: 'Transcription in progress' },
        reservationLeaseReleased: false
      };
    }

    const reservationLease = {
      store: reservationStore,
      reservationId: reservation.reservationId!,
      operationId: reservation.operationId!
    };

    // 2. Admit expensive operation
    let slot: ConcurrencySlot | null = null;
    if (forceThrottle) {
      // Simulate rateLimitStore.admit returning 429
      slot = null;
    } else {
      const admission = rateLimitStore.admit(userId, 'ai');
      slot = admission.admitted ? admission.slot! : null;
    }

    if (!slot) {
      // Step 4L-S Correction: Immediate release on admission throttle
      await reservationLease.store.release(
        reservationLease.reservationId,
        reservationLease.operationId,
        'AI concurrency or rate limit exceeded'
      );
      return {
        httpStatus: 429,
        body: { error: 'Too Many Requests', code: 'RATE_LIMIT_EXCEEDED' },
        reservationLeaseReleased: true
      };
    }

    // 3. Inference execution in try / catch / finally
    try {
      if (failInference) {
        throw new Error('Gemini upstream 503 error');
      }

      // Finalize reservation on success
      await reservationLease.store.finalize(
        reservationLease.reservationId,
        reservationLease.operationId,
        { qualityScore: 95, mainTopic: 'Executive Review' }
      );

      return {
        httpStatus: 200,
        body: { transcript: [{ speaker: 'A', text: 'Hello' }], qualityScore: 95 },
        reservationLeaseReleased: false
      };
    } catch (err: any) {
      await reservationLease.store.release(
        reservationLease.reservationId,
        reservationLease.operationId,
        err.message
      );
      return {
        httpStatus: 500,
        body: { error: 'Execution failed' },
        reservationLeaseReleased: true
      };
    } finally {
      // Release concurrency slot
      slot.release();
    }
  }

  // =========================================================================
  // 1. Admission Rejection Releases In-Flight Reservation Immediately
  // =========================================================================
  console.log('--- 1. Admission Rejection & Reservation Cleanup ---');

  const throttleResult = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: AUDIO_HASH_1,
    forceThrottle: true
  });

  assert(throttleResult.httpStatus === 429, 'Admission rejection returns HTTP 429');
  assert(throttleResult.reservationLeaseReleased === true, 'Handler reports reservation lease released');

  const resRecordAfterThrottle = reservationStore.getRecord(deriveReservationKey(USER_1, AUDIO_HASH_1));
  assert(resRecordAfterThrottle?.status === 'failed', 'Reservation record status transitioned to failed');
  assert(resRecordAfterThrottle?.leaseExpiresAt === 0, 'Reservation leaseExpiresAt reset to 0 (no 5-minute freeze)');

  // =========================================================================
  // 2. Immediate Retry Succeeds Without False 409
  // =========================================================================
  console.log('\n--- 2. Immediate Retry After Throttle ---');

  const retryResult = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: AUDIO_HASH_1,
    forceThrottle: false // Throttle resolved
  });

  assert(retryResult.httpStatus === 200, 'Immediate retry succeeds with HTTP 200 without false 409');
  const resRecordAfterRetry = reservationStore.getRecord(deriveReservationKey(USER_1, AUDIO_HASH_1));
  assert(resRecordAfterRetry?.status === 'completed', 'Reservation transitioned to completed after successful retry');

  // =========================================================================
  // 3. Genuine Concurrent Duplicate Still Receives HTTP 409
  // =========================================================================
  console.log('\n--- 3. Genuine Concurrent Duplicate Handling ---');

  // Start an in-flight operation manually
  const inFlightLease = await reservationStore.acquireReservation(USER_1, AUDIO_HASH_2);
  assert(inFlightLease.acquired === true, 'Primary request acquires in_flight reservation');

  // Competing request arrives for same user and audio
  const competingResult = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: AUDIO_HASH_2
  });

  assert(competingResult.httpStatus === 409, 'Competing duplicate request receives HTTP 409');
  assert(competingResult.body.error === 'DUPLICATE_IN_PROGRESS', 'Response error code is DUPLICATE_IN_PROGRESS');

  // Clean up primary
  await reservationStore.release(inFlightLease.reservationId!, inFlightLease.operationId!);

  // =========================================================================
  // 4. Duplicate Rejection Does Not Leak AI Concurrency Slot
  // =========================================================================
  console.log('\n--- 4. Concurrency Slot Leak Prevention on Duplicate 409 ---');

  rateLimitStore.reset();
  const initialUserActive = rateLimitStore.getUserActiveCount(USER_1, 'ai');
  const initialInstanceActive = rateLimitStore.getActiveCount('ai');

  // Acquire in-flight reservation
  const activeLease = await reservationStore.acquireReservation(USER_1, AUDIO_HASH_2);

  // Send competing duplicate
  const dupAttempt = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: AUDIO_HASH_2
  });
  assert(dupAttempt.httpStatus === 409, 'Duplicate request returned HTTP 409');

  const userActiveAfterDup = rateLimitStore.getUserActiveCount(USER_1, 'ai');
  const instanceActiveAfterDup = rateLimitStore.getActiveCount('ai');

  assert(userActiveAfterDup === initialUserActive, 'User AI active count unchanged after duplicate 409 (no slot leak)');
  assert(instanceActiveAfterDup === initialInstanceActive, 'Instance AI active count unchanged after duplicate 409');

  // Release primary lease
  await reservationStore.release(activeLease.reservationId!, activeLease.operationId!);

  // =========================================================================
  // 5. Successful Transcription Lifecycle
  // =========================================================================
  console.log('\n--- 5. Successful Transcription Lifecycle ---');

  const successAudio = crypto.createHash('sha256').update('audio_success').digest('hex');
  const successResult = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: successAudio
  });

  assert(successResult.httpStatus === 200, 'Successful transcription returns HTTP 200');
  const successRecord = reservationStore.getRecord(deriveReservationKey(USER_1, successAudio));
  assert(successRecord?.status === 'completed', 'Reservation is finalized with status completed');
  assert(successRecord?.metadata?.qualityScore === 95, 'Reservation metadata properly recorded');
  assert(rateLimitStore.getUserActiveCount(USER_1, 'ai') === 0, 'Concurrency slot released after success');

  // =========================================================================
  // 6. Gemini Failure Lifecycle & Exit Path
  // =========================================================================
  console.log('\n--- 6. Gemini Failure Lifecycle ---');

  const failAudio = crypto.createHash('sha256').update('audio_failure').digest('hex');
  const failResult = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: failAudio,
    failInference: true
  });

  assert(failResult.httpStatus === 500, 'Inference failure returns HTTP 500');
  const failedRecord = reservationStore.getRecord(deriveReservationKey(USER_1, failAudio));
  assert(failedRecord?.status === 'failed', 'Reservation released with status failed');
  assert(failedRecord?.leaseExpiresAt === 0, 'Reservation leaseExpiresAt set to 0');
  assert(rateLimitStore.getUserActiveCount(USER_1, 'ai') === 0, 'Concurrency slot released after error');

  // Immediate retry after failure succeeds
  const retryAfterFail = await simulateTranscriptionHandler({
    userId: USER_1,
    audioHash: failAudio,
    failInference: false
  });
  assert(retryAfterFail.httpStatus === 200, 'Immediate retry after failure succeeds with HTTP 200');

  // =========================================================================
  // 7. Concurrency Slots Released Exactly Once (Idempotency)
  // =========================================================================
  console.log('\n--- 7. Concurrency Slot Single Release & Idempotency ---');

  rateLimitStore.reset();
  const admission = rateLimitStore.admit(USER_1, 'ai');
  assert(admission.admitted === true, 'Admission granted for slot idempotency test');
  assert(rateLimitStore.getUserActiveCount(USER_1, 'ai') === 1, 'Active count is 1 after admission');

  admission.slot!.release();
  assert(rateLimitStore.getUserActiveCount(USER_1, 'ai') === 0, 'Active count is 0 after first release');

  // Second release call should be a no-op
  admission.slot!.release();
  assert(rateLimitStore.getUserActiveCount(USER_1, 'ai') === 0, 'Active count remains 0 after redundant release');

  // =========================================================================
  // 8. OperationId Fencing Remains Effective
  // =========================================================================
  console.log('\n--- 8. OperationId Fencing Remains Effective ---');

  const fenceAudio = crypto.createHash('sha256').update('audio_fence').digest('hex');
  const shortLease = await reservationStore.acquireReservation(USER_1, fenceAudio, { leaseDurationMs: 40 });
  const staleResId = shortLease.reservationId!;
  const staleOpId = shortLease.operationId!;

  // Wait for short lease to expire
  await new Promise(r => setTimeout(r, 50));

  // Worker B is blocked while Worker A's reservation remains in_flight (even after lease expiry)
  const blockedLease = await reservationStore.acquireReservation(USER_1, fenceAudio, { leaseDurationMs: 5000 });
  assert(blockedLease.acquired === false, 'Expired in_flight reservation blocks new acquisition');
  assert(blockedLease.status === 'in_progress', 'Blocked acquisition reports in_progress status');
  assert(blockedLease.operationId === staleOpId, 'Blocked acquisition preserves Worker A operationId');

  const recordWhileInFlight = reservationStore.getRecord(staleResId);
  assert(recordWhileInFlight?.status === 'in_flight', 'Stored record remains in_flight after blocked acquisition');
  assert(recordWhileInFlight?.operationId === staleOpId, 'Stored record ownership remains with Worker A');

  // Worker A performs a valid terminal release before Worker B retries
  const workerARelease = await reservationStore.release(staleResId, staleOpId, 'Worker A terminal release');
  assert(workerARelease === true, 'Worker A performs valid terminal release');

  // Worker B retries acquisition after terminal transition
  const newLease = await reservationStore.acquireReservation(USER_1, fenceAudio, { leaseDurationMs: 5000 });
  assert(newLease.acquired === true, 'Worker B acquires reservation after terminal release');
  const activeOpId = newLease.operationId!;
  assert(activeOpId !== staleOpId, 'New operation receives distinct operationId');

  // Stale operation tries to release with staleOpId
  const staleRelease = await reservationStore.release(staleResId, staleOpId, 'Stale throttle');
  assert(staleRelease === false, 'Stale operation release is rejected by operationId fencing check');

  const recordAfterStale = reservationStore.getRecord(staleResId);
  assert(recordAfterStale?.operationId === activeOpId, 'Record ownership remains with active operation');
  assert(recordAfterStale?.status === 'in_flight', 'Record status remains in_flight for active operation');

  // Active operation finalizes successfully
  const activeFinalize = await reservationStore.finalize(newLease.reservationId!, activeOpId);
  assert(activeFinalize === true, 'Active operation finalizes successfully');

  console.log('\n=================================================================');
  console.log(`📊 Summary: ${passed} PASSED, ${failed} FAILED`);
  console.log('=================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runStep4lsTests();

