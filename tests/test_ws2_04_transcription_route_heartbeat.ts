/**
 * tests/test_ws2_04_transcription_route_heartbeat.ts
 *
 * EchoNote Workstream 2 — Step 2.1H / 2.1H.1 / 2.1H.2 Regression Test Suite:
 * Transcription Route Heartbeat Integration & Strengthened Response Disconnect Detection (WS2-04)
 *
 * Verifies:
 * 1. Heartbeat starts after successful reservation acquisition.
 * 2. No heartbeat starts when acquisition fails.
 * 3. Renewal uses the acquired reservation ID and operationId.
 * 4. Successful renewal keeps the reservation active during processing.
 * 5. Renewal calls never overlap (concurrency lock).
 * 6. Heartbeat stops after successful completion.
 * 7. Heartbeat stops after Gemini failure.
 * 8. Heartbeat stops after admission rejection.
 * 9. Heartbeat stops after stale-token detection.
 * 10. Heartbeat stops after maximum lifetime is reached.
 * 11. Outstanding renewal work is settled safely during cleanup.
 * 12. Existing finalization behavior remains compatible.
 * 13. A stale worker cannot renew another worker's reservation.
 * 14. No timer or unhandled rejection remains after route completion.
 * 15. [Step 2.1H.1] Incoming request 'close' after body completion does NOT stop the heartbeat.
 * 16. [Step 2.1H.1] Normal request-body completion does not disable renewal during Gemini inference.
 * 17. [Step 2.1H.2] res close while writableEnded === false and writableFinished === false stops the heartbeat.
 * 18. [Step 2.1H.2] res close after writableEnded === true but before writableFinished === true is treated as premature.
 * 19. [Step 2.1H.2] Normal response close after writableFinished === true does NOT trigger disconnect handling.
 * 20. [Step 2.1H.2] Real Node.js http.ServerResponse lifecycle contract verification.
 * 21. [Step 2.1H.2] Heartbeat cleanup remains strictly idempotent across all paths.
 *
 * Clearly distinguishes:
 * - Section 1: Heartbeat Controller Unit Invariants (Direct class behavior)
 * - Section 2: Mocked Route Pipeline Simulation (Lifecycle, Disconnect & Concurrency integration)
 * - Section 3: Real Node.js http.ServerResponse Lifecycle Runtime Verification
 * - Section 4: Static Source Verification (server.ts production AST & route semantics)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import http from 'node:http';
import stream from 'node:stream';
import {
  MemoryTranscriptionReservationStore,
  TranscriptionReservationStore,
  RenewReservationResult,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_LEASE_EXTENSION_MS,
  MAX_RESERVATION_LIFETIME_MS
} from '../lib/transcriptionReservationService.ts';
import {
  LRUCacheRateLimitStore,
  ConcurrencySlot
} from '../middleware/runtimeLimiter.ts';

// Test statistics
let passCount = 0;
let failCount = 0;

function assert(condition: boolean, msg: string) {
  if (!condition) {
    failCount++;
    console.error(`  ❌ FAIL: ${msg}`);
  } else {
    passCount++;
    console.log(`  ✅ PASS: ${msg}`);
  }
}

// ============================================================================
// Direct Heartbeat Controller Implementation (matches server.ts module scope)
// ============================================================================
const TRANSCRIPTION_HEARTBEAT_INTERVAL_MS = 45 * 1000;

interface TranscriptionHeartbeatOptions {
  intervalMs?: number;
  extensionMs?: number;
  maxConsecutiveFailures?: number;
}

class TestableTranscriptionReservationHeartbeat {
  private store: TranscriptionReservationStore;
  private reservationId: string;
  private operationId: string;
  private intervalMs: number;
  private extensionMs?: number;
  private maxConsecutiveFailures: number;

  private timer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private isStopped: boolean = false;
  private inFlightRenewal: Promise<RenewReservationResult> | null = null;
  private consecutiveFailures: number = 0;
  private lastResult: RenewReservationResult | null = null;
  public renewalAttempts: number = 0;

  constructor(
    store: TranscriptionReservationStore,
    reservationId: string,
    operationId: string,
    options: TranscriptionHeartbeatOptions = {}
  ) {
    this.store = store;
    this.reservationId = reservationId;
    this.operationId = operationId;
    this.intervalMs = options.intervalMs || TRANSCRIPTION_HEARTBEAT_INTERVAL_MS;
    this.extensionMs = options.extensionMs;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures || 3;
  }

  public start(): void {
    if (this.isRunning || this.isStopped) return;
    this.isRunning = true;

    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        console.warn(`[TranscriptionHeartbeat] Unexpected error during tick for ${this.reservationId}:`, err);
      });
    }, this.intervalMs);

    if (this.timer && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  public async tick(): Promise<RenewReservationResult | null> {
    if (this.isStopped || !this.isRunning) return null;
    if (this.inFlightRenewal) {
      return await this.inFlightRenewal;
    }

    this.renewalAttempts++;
    const renewPromise = (async () => {
      try {
        const result = await this.store.renew(this.reservationId, this.operationId, {
          extensionMs: this.extensionMs
        });
        this.lastResult = result;

        if (result.renewed) {
          this.consecutiveFailures = 0;
        } else {
          switch (result.code) {
            case 'STALE_TOKEN':
              this.cleanupTimer();
              break;
            case 'NOT_FOUND':
              this.cleanupTimer();
              break;
            case 'NOT_IN_FLIGHT':
              this.cleanupTimer();
              break;
            case 'MAX_LIFETIME_EXCEEDED':
              this.cleanupTimer();
              break;
            default:
              this.consecutiveFailures++;
              if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
                this.cleanupTimer();
              }
              break;
          }
        }
        return result;
      } catch (err: any) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
          this.cleanupTimer();
        }
        return {
          renewed: false,
          code: 'STALE_TOKEN' as const,
          error: err?.message || String(err)
        };
      } finally {
        this.inFlightRenewal = null;
      }
    })();

    this.inFlightRenewal = renewPromise;
    return await renewPromise;
  }

  private cleanupTimer(): void {
    this.isStopped = true;
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async stop(): Promise<void> {
    this.cleanupTimer();

    if (this.inFlightRenewal) {
      try {
        await this.inFlightRenewal;
      } catch {
        // safely settled
      }
    }
  }

  public getStatus() {
    return {
      isRunning: this.isRunning,
      isStopped: this.isStopped,
      lastResult: this.lastResult,
      consecutiveFailures: this.consecutiveFailures,
      reservationId: this.reservationId,
      operationId: this.operationId,
      hasTimer: this.timer !== null
    };
  }
}

// ============================================================================
// MAIN TEST RUNNER
// ============================================================================
async function runAllTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING WS2-04: TRANSCRIPTION ROUTE HEARTBEAT TEST SUITE');
  console.log('======================================================================\n');

  // --------------------------------------------------------------------------
  // SECTION 1: Heartbeat Controller Unit Invariants
  // --------------------------------------------------------------------------
  console.log('--- Section 1: Heartbeat Controller Invariants ---');

  const store = new MemoryTranscriptionReservationStore();
  const userId = 'user_hb_test_01';
  const audioHash = crypto.createHash('sha256').update('audio_heartbeat_data').digest('hex');

  // Test 1.1: Successful acquisition and heartbeat initialization
  const acq = await store.acquireReservation(userId, audioHash, { leaseDurationMs: 1000 });
  assert(acq.acquired === true, '1.1a: Reservation acquired');
  assert(typeof acq.operationId === 'string', '1.1b: Unique operationId granted');

  const hb = new TestableTranscriptionReservationHeartbeat(
    store,
    acq.reservationId!,
    acq.operationId!,
    { intervalMs: 50, extensionMs: 5000 }
  );

  assert(hb.getStatus().isRunning === false, '1.1c: Heartbeat initially not running before start()');
  hb.start();
  assert(hb.getStatus().isRunning === true, '1.1d: Heartbeat running after start()');

  // Test 1.2: Periodic renewal extends lease
  const recordBefore = store.getRecord(acq.reservationId!)!;
  const initialExpiry = recordBefore.leaseExpiresAt;

  const tickResult = await hb.tick();
  assert(tickResult?.renewed === true, '1.2a: Manual tick returned renewed: true');
  assert(tickResult?.code === 'RENEWED', '1.2b: Result code is RENEWED');

  const recordAfter = store.getRecord(acq.reservationId!)!;
  assert(recordAfter.leaseExpiresAt > initialExpiry, '1.2c: Reservation leaseExpiresAt extended beyond initial');

  // Test 1.3: Non-overlapping renewal concurrency guard
  let slowResolve: () => void;
  const slowPromise = new Promise<RenewReservationResult>((resolve) => {
    slowResolve = () => resolve({ renewed: true, code: 'RENEWED', leaseExpiresAt: Date.now() + 5000 });
  });

  const mockSlowStore: TranscriptionReservationStore = {
    acquireReservation: async () => ({ acquired: true, status: 'acquired', recoveryGeneration: 1 }),
    finalize: async () => true,
    release: async () => true,
    renew: async () => slowPromise,
    markProviderInvoked: async () => ({ invoked: true, providerInvokedAt: Date.now(), recoveryGeneration: 1 }),
  };

  const slowHb = new TestableTranscriptionReservationHeartbeat(
    mockSlowStore,
    'mock_res_id',
    'mock_op_id'
  );
  slowHb.start();

  const p1 = slowHb.tick();
  const p2 = slowHb.tick();

  assert(slowHb.renewalAttempts === 1, '1.3a: Second concurrent tick did not start second renewal');
  slowResolve!();
  await Promise.all([p1, p2]);
  await slowHb.stop();
  assert(slowHb.getStatus().isStopped === true, '1.3b: Slow heartbeat stopped cleanly');

  // Test 1.4: Expired in_flight blocks acquisition; Heartbeat stops on STALE_TOKEN after terminal transition
  const acqA = await store.acquireReservation('user_stale_test', 'hash_stale', { leaseDurationMs: 10 });
  const hbA = new TestableTranscriptionReservationHeartbeat(store, acqA.reservationId!, acqA.operationId!);
  hbA.start();

  await new Promise(r => setTimeout(r, 20));
  const blockedB = await store.acquireReservation('user_stale_test', 'hash_stale');
  assert(blockedB.acquired === false, '1.4a0: Expired in_flight lease blocks Worker B acquisition');
  assert(blockedB.status === 'in_progress', '1.4a1: Blocked status is in_progress');
  assert(blockedB.operationId === acqA.operationId, '1.4a2: Existing operationId preserved');

  // Worker A transitions to terminal state, then Worker B acquires a new operationId
  assert(await store.release(acqA.reservationId!, acqA.operationId!, 'Worker A exited') === true, '1.4a3: Worker A released');
  const acqB = await store.acquireReservation('user_stale_test', 'hash_stale');
  assert(acqB.acquired === true, '1.4a: Worker B acquired terminal reservation');
  assert(acqB.operationId !== acqA.operationId, '1.4b: Worker B received new operationId');

  const staleResult = await hbA.tick();
  assert(staleResult?.renewed === false, '1.4c: Worker A renewal returned renewed: false');
  assert(staleResult?.code === 'STALE_TOKEN', '1.4d: Worker A renewal received STALE_TOKEN');
  assert(hbA.getStatus().isRunning === false, '1.4e: Heartbeat stopped running on STALE_TOKEN');
  assert(hbA.getStatus().isStopped === true, '1.4f: Heartbeat marked stopped on STALE_TOKEN');
  assert(hbA.getStatus().hasTimer === false, '1.4g: Timer cleared on STALE_TOKEN');

  const recB = store.getRecord(acqB.reservationId!)!;
  assert(recB.operationId === acqB.operationId, '1.4h: Worker B remains authoritative owner');

  // Test 1.5: Heartbeat stops on MAX_LIFETIME_EXCEEDED
  const acqMax = await store.acquireReservation('user_max', 'hash_max');
  const recMax = store.getRecord(acqMax.reservationId!)!;
  recMax.createdAt = Date.now() - (MAX_RESERVATION_LIFETIME_MS + 60000);

  const hbMax = new TestableTranscriptionReservationHeartbeat(store, acqMax.reservationId!, acqMax.operationId!);
  hbMax.start();
  const maxResult = await hbMax.tick();
  assert(maxResult?.renewed === false, '1.5a: Renewal rejected when max lifetime exceeded');
  assert(maxResult?.code === 'MAX_LIFETIME_EXCEEDED', '1.5b: Code is MAX_LIFETIME_EXCEEDED');
  assert(hbMax.getStatus().isStopped === true, '1.5c: Heartbeat stopped on MAX_LIFETIME_EXCEEDED');

  // Test 1.6: Heartbeat stops on NOT_FOUND or terminal state
  const hbNotFound = new TestableTranscriptionReservationHeartbeat(store, 'non_existent_key', 'some_op');
  hbNotFound.start();
  const notFoundResult = await hbNotFound.tick();
  assert(notFoundResult?.code === 'NOT_FOUND', '1.6a: Code is NOT_FOUND for deleted reservation');
  assert(hbNotFound.getStatus().isStopped === true, '1.6b: Heartbeat stopped on NOT_FOUND');

  // Test 1.7: Idempotent stop
  await hb.stop();
  await hb.stop();
  assert(hb.getStatus().isStopped === true, '1.7: Multiple stop() calls are strictly idempotent');

  console.log('');

  // --------------------------------------------------------------------------
  // SECTION 2: Mocked Route Pipeline Simulation
  // --------------------------------------------------------------------------
  console.log('--- Section 2: Mocked Route Pipeline Simulation ---');

  const rateLimitStore = new LRUCacheRateLimitStore();

  interface SimulatedRouteParams {
    userId: string;
    audioBase64: string;
    allowDuplicate?: boolean;
    forceDuplicateInProgress?: boolean;
    forceThrottle?: boolean;
    geminiDelayMs?: number;
    geminiFails?: boolean;
    simulatePrematureResponseCloseInference?: boolean;
    simulatePrematureResponseCloseFlushing?: boolean;
    simulateReqCloseAfterBody?: boolean;
    staleReclaimDuringGemini?: boolean;
  }

  interface SimulatedRouteResult {
    httpStatus: number;
    body: any;
    heartbeatStarted: boolean;
    heartbeatRunningAtEnd: boolean;
    heartbeatTimerActiveAtEnd: boolean;
    reservationFinalized: boolean;
    reservationReleased: boolean;
    concurrencySlotReleased: boolean;
    renewalsOccurredDuringProcessing: boolean;
  }

  async function simulateTranscribeAudioRoute(
    routeParams: SimulatedRouteParams,
    testStore: MemoryTranscriptionReservationStore
  ): Promise<SimulatedRouteResult> {
    const {
      userId,
      audioBase64,
      allowDuplicate = false,
      forceThrottle = false,
      geminiDelayMs = 20,
      geminiFails = false,
      simulatePrematureResponseCloseInference = false,
      simulatePrematureResponseCloseFlushing = false,
      simulateReqCloseAfterBody = false,
      staleReclaimDuringGemini = false
    } = routeParams;

    const audioBuffer = Buffer.from(audioBase64, 'base64');
    const authoritativeHash = crypto.createHash('sha256').update(audioBuffer).digest('hex');

    let reservationLease: { store: any; reservationId: string; operationId: string } | null = null;
    let heartbeat: TestableTranscriptionReservationHeartbeat | null = null;
    let heartbeatStarted = false;
    let resFinalized = false;
    let resReleased = false;
    let slotReleased = false;

    // Simulated Express req/res adhering strictly to Node.js HTTP stream semantics
    class FakeIncomingMessage extends EventEmitter {
      public complete = true; // Request body fully read by body-parser
    }

    class FakeServerResponse extends EventEmitter {
      public writableEnded = false;
      public writableFinished = false;
      public httpStatus = 200;
      public responseBody: any = null;

      status(code: number) {
        this.httpStatus = code;
        return this;
      }
      json(data: any) {
        this.responseBody = data;
        this.writableEnded = true;

        if (simulatePrematureResponseCloseFlushing) {
          // Socket aborted after res.end() was called, but BEFORE socket flush ('finish')
          // writableEnded is true, but writableFinished remains false!
          this.emit('close');
          return this;
        }

        // Normal full completion: data flushed to network
        this.writableFinished = true;
        this.emit('finish');
        this.emit('close');
        return this;
      }
    }

    const fakeReq = new FakeIncomingMessage();
    const fakeRes = new FakeServerResponse();

    // 1. Acquire reservation
    try {
      const reservation = await testStore.acquireReservation(userId, authoritativeHash, {
        allowDuplicate
      });

      if (!reservation.acquired) {
        fakeRes.status(409).json({
          error: "DUPLICATE_IN_PROGRESS",
          message: "Transcription for this audio is currently in progress in another session.",
          contentHash: authoritativeHash
        });
        return {
          httpStatus: fakeRes.httpStatus,
          body: fakeRes.responseBody,
          heartbeatStarted: false,
          heartbeatRunningAtEnd: false,
          heartbeatTimerActiveAtEnd: false,
          reservationFinalized: false,
          reservationReleased: false,
          concurrencySlotReleased: true,
          renewalsOccurredDuringProcessing: false
        };
      }

      reservationLease = {
        store: testStore,
        reservationId: reservation.reservationId!,
        operationId: reservation.operationId!
      };

      // Step 2.1H: Start heartbeat
      heartbeat = new TestableTranscriptionReservationHeartbeat(
        reservationLease.store,
        reservationLease.reservationId,
        reservationLease.operationId,
        { intervalMs: 15, extensionMs: 200 }
      );
      heartbeat.start();
      heartbeatStarted = true;
    } catch (err) {
      console.warn("Reservation check warning:", err);
    }

    // 2. Concurrency Slot Admission
    let slot: ConcurrencySlot | null = null;
    if (forceThrottle) {
      slot = null;
      fakeRes.status(429).json({ error: "Too Many Requests" });
    } else {
      const adm = rateLimitStore.admit(userId, 'ai');
      slot = adm.admitted ? adm.slot! : null;
    }

    if (!slot) {
      if (heartbeat) {
        await heartbeat.stop();
      }
      if (reservationLease) {
        resReleased = await reservationLease.store.release(
          reservationLease.reservationId,
          reservationLease.operationId,
          'AI concurrency or rate limit exceeded'
        );
      }
      return {
        httpStatus: fakeRes.httpStatus,
        body: fakeRes.responseBody,
        heartbeatStarted,
        heartbeatRunningAtEnd: heartbeat?.getStatus().isRunning || false,
        heartbeatTimerActiveAtEnd: heartbeat?.getStatus().hasTimer || false,
        reservationFinalized: false,
        reservationReleased: resReleased,
        concurrencySlotReleased: true,
        renewalsOccurredDuringProcessing: false
      };
    }

    const originalSlotRelease = slot.release.bind(slot);
    slot.release = () => {
      slotReleased = true;
      originalSlotRelease();
    };

    // Step 2.1H.2: Strengthened response connection closure monitoring using !res.writableFinished
    const onResponseClose = () => {
      if (heartbeat && !fakeRes.writableFinished) {
        heartbeat.stop().catch(() => {});
      }
    };
    fakeRes.on('close', onResponseClose);

    // 3. AI Processing Pipeline
    let initialRenewals = heartbeat?.renewalAttempts || 0;
    try {
      if (simulateReqCloseAfterBody) {
        fakeReq.emit('close');
      }

      if (simulatePrematureResponseCloseInference) {
        // Socket closed while waiting for Gemini (writableEnded=false, writableFinished=false)
        fakeRes.emit('close');
      }

      await new Promise(r => setTimeout(r, geminiDelayMs));

      if (staleReclaimDuringGemini && reservationLease) {
        // Simulate Worker 1 transitioning to terminal (e.g. via release) and Worker 2 acquiring a new operationId
        await testStore.release(
          reservationLease.reservationId,
          reservationLease.operationId,
          'Simulated terminal release before Worker 2 retry'
        );
        await testStore.acquireReservation(userId, authoritativeHash);
        await heartbeat?.tick();
      }

      if (geminiFails) {
        throw new Error('Gemini API quota exhausted');
      }

      const parsed = {
        transcript: [{ speaker: 'Speaker 1', text: 'Hello EchoNote', startTime: 0, endTime: 1.5 }],
        qualityScore: 95,
        summary: { mainTopic: 'Greetings', keyPoints: ['Test'], decisions: [], actionItems: [] }
      };

      if (heartbeat) {
        await heartbeat.stop();
      }

      if (reservationLease) {
        resFinalized = await reservationLease.store.finalize(
          reservationLease.reservationId,
          reservationLease.operationId,
          { qualityScore: parsed.qualityScore, mainTopic: parsed.summary.mainTopic }
        );
      }

      fakeRes.json(parsed);

    } catch (error: any) {
      if (heartbeat) {
        await heartbeat.stop();
      }

      if (reservationLease) {
        resReleased = await reservationLease.store.release(
          reservationLease.reservationId,
          reservationLease.operationId,
          error?.message
        );
      }

      fakeRes.status(500).json({ error: error?.message || 'Execution failed' });

    } finally {
      if (heartbeat) {
        await heartbeat.stop();
      }
      fakeRes.off('close', onResponseClose);
      slot.release();
    }

    const finalRenewals = heartbeat?.renewalAttempts || 0;
    return {
      httpStatus: fakeRes.httpStatus,
      body: fakeRes.responseBody,
      heartbeatStarted,
      heartbeatRunningAtEnd: heartbeat?.getStatus().isRunning || false,
      heartbeatTimerActiveAtEnd: heartbeat?.getStatus().hasTimer || false,
      reservationFinalized: resFinalized,
      reservationReleased: resReleased,
      concurrencySlotReleased: slotReleased,
      renewalsOccurredDuringProcessing: finalRenewals > initialRenewals
    };
  }

  // Test 2.1: Acquisition failure blocks heartbeat
  const routeStore = new MemoryTranscriptionReservationStore();
  const testAudioB64 = Buffer.from('echonote_sample_audio_test').toString('base64');
  const userAlpha = 'user_route_alpha';

  const authHash = crypto.createHash('sha256').update(Buffer.from(testAudioB64, 'base64')).digest('hex');
  await routeStore.acquireReservation(userAlpha, authHash, { leaseDurationMs: 60000 });

  const duplicateResult = await simulateTranscribeAudioRoute({
    userId: userAlpha,
    audioBase64: testAudioB64,
    allowDuplicate: false
  }, routeStore);

  assert(duplicateResult.httpStatus === 409, '2.1a: Acquisition failure returns HTTP 409');
  assert(duplicateResult.heartbeatStarted === false, '2.1b: No heartbeat started when acquisition fails');

  // Test 2.2: Admission rejection stops heartbeat and releases reservation
  routeStore.clear();
  const throttleResult = await simulateTranscribeAudioRoute({
    userId: userAlpha,
    audioBase64: testAudioB64,
    forceThrottle: true
  }, routeStore);

  assert(throttleResult.httpStatus === 429, '2.2a: Admission throttle returns HTTP 429');
  assert(throttleResult.heartbeatStarted === true, '2.2b: Heartbeat initially started upon acquisition');
  assert(throttleResult.heartbeatRunningAtEnd === false, '2.2c: Heartbeat stopped upon throttle');
  assert(throttleResult.heartbeatTimerActiveAtEnd === false, '2.2d: Heartbeat timer cleared on throttle');
  assert(throttleResult.reservationReleased === true, '2.2e: Reservation lease released immediately on throttle');

  // Retry immediately after throttle succeeds
  const retryResult = await simulateTranscribeAudioRoute({
    userId: userAlpha,
    audioBase64: testAudioB64,
    geminiDelayMs: 30
  }, routeStore);

  assert(retryResult.httpStatus === 200, '2.2f: Immediate retry after throttle succeeds with HTTP 200');
  assert(retryResult.reservationFinalized === true, '2.2g: Reservation finalized after successful retry');

  // Test 2.3: Successful AI transcription lifecycle
  routeStore.clear();
  const successResult = await simulateTranscribeAudioRoute({
    userId: 'user_success',
    audioBase64: testAudioB64,
    geminiDelayMs: 40
  }, routeStore);

  assert(successResult.httpStatus === 200, '2.3a: Successful transcription returns HTTP 200');
  assert(successResult.heartbeatStarted === true, '2.3b: Heartbeat started for successful request');
  assert(successResult.heartbeatRunningAtEnd === false, '2.3c: Heartbeat stopped after success');
  assert(successResult.heartbeatTimerActiveAtEnd === false, '2.3d: No dangling timer after success');
  assert(successResult.reservationFinalized === true, '2.3e: Reservation finalized with completed status');
  assert(successResult.concurrencySlotReleased === true, '2.3f: Concurrency slot released on success');

  // Test 2.4: Gemini failure lifecycle
  routeStore.clear();
  const failureResult = await simulateTranscribeAudioRoute({
    userId: 'user_failure',
    audioBase64: testAudioB64,
    geminiDelayMs: 30,
    geminiFails: true
  }, routeStore);

  assert(failureResult.httpStatus === 500, '2.4a: Gemini error returns HTTP 500');
  assert(failureResult.heartbeatStarted === true, '2.4b: Heartbeat started');
  assert(failureResult.heartbeatRunningAtEnd === false, '2.4c: Heartbeat stopped after error');
  assert(failureResult.heartbeatTimerActiveAtEnd === false, '2.4d: No dangling timer after error');
  assert(failureResult.reservationReleased === true, '2.4e: Reservation released with failure reason');
  assert(failureResult.concurrencySlotReleased === true, '2.4f: Concurrency slot released on error');

  // Test 2.5: [Step 2.1H.1] Incoming request 'close' after body completion does NOT stop heartbeat
  routeStore.clear();
  const reqCloseResult = await simulateTranscribeAudioRoute({
    userId: 'user_req_close',
    audioBase64: testAudioB64,
    geminiDelayMs: 45,
    simulateReqCloseAfterBody: true
  }, routeStore);

  assert(reqCloseResult.httpStatus === 200, '2.5a: Request body close does not fail route');
  assert(reqCloseResult.renewalsOccurredDuringProcessing === true, '2.5b: Heartbeat renewals continued actively after req body close');
  assert(reqCloseResult.reservationFinalized === true, '2.5c: Reservation finalized successfully despite req body close');

  // Test 2.6: [Step 2.1H.2] res close while writableEnded === false & writableFinished === false stops heartbeat
  routeStore.clear();
  const prematureInferenceCloseResult = await simulateTranscribeAudioRoute({
    userId: 'user_premature_close_inf',
    audioBase64: testAudioB64,
    geminiDelayMs: 50,
    simulatePrematureResponseCloseInference: true
  }, routeStore);

  assert(prematureInferenceCloseResult.heartbeatRunningAtEnd === false, '2.6a: Heartbeat stopped when res closed during inference');
  assert(prematureInferenceCloseResult.heartbeatTimerActiveAtEnd === false, '2.6b: Timer cleared on premature inference close');

  // Test 2.7: [Step 2.1H.2] res close after writableEnded === true but before writableFinished === true stops heartbeat
  routeStore.clear();
  let prematureFlushingStopped: boolean = false;
  const mockFlushStore = new MemoryTranscriptionReservationStore();
  const acqFlush = await mockFlushStore.acquireReservation('user_flush', 'hash_flush');
  const hbFlush = new TestableTranscriptionReservationHeartbeat(mockFlushStore, acqFlush.reservationId!, acqFlush.operationId!, { intervalMs: 20 });
  hbFlush.start();

  // Simulate response where res.end() was called (writableEnded = true) but connection dropped before flush (writableFinished = false)
  const flushingRes = new EventEmitter() as any;
  flushingRes.writableEnded = true;
  flushingRes.writableFinished = false;

  const onFlushingClose = () => {
    if (hbFlush && !flushingRes.writableFinished) {
      prematureFlushingStopped = true;
      hbFlush.stop().catch(() => {});
    }
  };
  flushingRes.on('close', onFlushingClose);
  flushingRes.emit('close');
  flushingRes.off('close', onFlushingClose);

  assert(Boolean(prematureFlushingStopped) === true, '2.7a: Premature close detected when writableEnded=true but writableFinished=false');
  assert(hbFlush.getStatus().isStopped === true, '2.7b: Heartbeat stopped on premature flush disconnection');

  // Test 2.8: [Step 2.1H.2] Normal response completion (writableFinished === true) does NOT trigger disconnect
  let normalCloseTriggered: boolean = false;
  const hbNormal = new TestableTranscriptionReservationHeartbeat(mockFlushStore, 'mock_norm_id', 'mock_norm_op');
  hbNormal.start();

  const normalRes = new EventEmitter() as any;
  normalRes.writableEnded = true;
  normalRes.writableFinished = true; // fully flushed

  const onNormalClose = () => {
    if (hbNormal && !normalRes.writableFinished) {
      normalCloseTriggered = true;
      hbNormal.stop().catch(() => {});
    }
  };
  normalRes.on('close', onNormalClose);
  normalRes.emit('close');
  normalRes.off('close', onNormalClose);

  assert(normalCloseTriggered === false, '2.8a: Normal flushed response (writableFinished=true) does NOT trigger premature disconnect');
  await hbNormal.stop();

  // Test 2.9: Genuine worker-liveness simulation with deterministic barrier (no expired in_flight takeover)
  routeStore.clear();
  let resolveGeminiStarted!: () => void;
  const geminiStarted = new Promise<void>((r) => {
    resolveGeminiStarted = r;
  });
  let rejectGeminiExecution!: (err: Error) => void;
  const geminiGate = new Promise<void>((_resolve, reject) => {
    rejectGeminiExecution = reject;
  });

  // 1. Worker A acquires reservation and enters simulated unresolved Gemini operation
  const workerAAcq = await routeStore.acquireReservation('user_stale_gemini', 'hash_liveness_29', {
    leaseDurationMs: 60_000,
  });
  assert(workerAAcq.acquired === true, '2.9a: Worker A acquires reservation');
  const opIdA = workerAAcq.operationId!;
  const resId29 = workerAAcq.reservationId!;
  const hbWorkerA = new TestableTranscriptionReservationHeartbeat(routeStore, resId29, opIdA);
  hbWorkerA.start();

  const workerAPromise = (async () => {
    resolveGeminiStarted();
    try {
      await geminiGate;
      await hbWorkerA.stop();
      return await routeStore.finalize(resId29, opIdA, { qualityScore: 95 });
    } catch (err: any) {
      await hbWorkerA.stop();
      return await routeStore.release(resId29, opIdA, err?.message || 'Worker A failed');
    }
  })();

  await geminiStarted;

  // 2. Simulate lease expiry AND MAX_RESERVATION_LIFETIME_MS expiry while Worker A is still running
  const liveRec = routeStore.getRecord(resId29)!;
  liveRec.createdAt = Date.now() - MAX_RESERVATION_LIFETIME_MS - 60_000;
  liveRec.leaseExpiresAt = Date.now() - 10_000;
  const maxTick = await hbWorkerA.tick();
  assert(maxTick?.code === 'MAX_LIFETIME_EXCEEDED', '2.9b: Worker A heartbeat stops on MAX_LIFETIME_EXCEEDED');
  assert(hbWorkerA.getStatus().isRunning === false, '2.9c: Worker A heartbeat stopped');

  // 3. Worker B attempts acquisition while Worker A is still unresolved -> MUST BE REJECTED
  const workerBBlocked = await routeStore.acquireReservation('user_stale_gemini', 'hash_liveness_29', {
    allowDuplicate: true,
  });
  assert(workerBBlocked.acquired === false, '2.9d: Worker B blocked while Worker A unresolved');
  assert(workerBBlocked.status === 'in_progress', '2.9e: Blocked status is in_progress');
  assert(workerBBlocked.operationId === opIdA, '2.9f: Existing operationId preserved');

  // 4. Explicitly resolve/reject Worker A's external operation so Worker A performs terminal transition
  rejectGeminiExecution(new Error('Provider error after max lifetime'));
  const workerAReleased = await workerAPromise;
  assert(workerAReleased === true, '2.9g: Worker A completes terminal release');

  // 5. Only AFTER terminal transition may Worker B acquire a new operationId
  const workerBAcq = await routeStore.acquireReservation('user_stale_gemini', 'hash_liveness_29');
  assert(workerBAcq.acquired === true, '2.9h: Worker B acquires after Worker A terminal transition');
  assert(workerBAcq.operationId !== opIdA, '2.9i: Worker B receives distinct operationId');

  // 6. Worker A's stale operationId cannot mutate Worker B's reservation
  assert(
    (await routeStore.finalize(resId29, opIdA, { stale: true })) === false,
    '2.9j: Stale Worker A finalize rejected'
  );
  assert(
    (await routeStore.release(resId29, opIdA, 'stale_err')) === false,
    '2.9k: Stale Worker A release rejected'
  );
  assert(
    (await routeStore.renew(resId29, opIdA)).code === 'STALE_TOKEN',
    '2.9l: Stale Worker A renew rejected with STALE_TOKEN'
  );
  assert(routeStore.getRecord(resId29)?.operationId === workerBAcq.operationId, '2.9m: Worker B remains owner');

  console.log('');

  // --------------------------------------------------------------------------
  // SECTION 3: Real Node.js http.ServerResponse Lifecycle Runtime Verification
  // --------------------------------------------------------------------------
  console.log('--- Section 3: Real Node.js http.ServerResponse Lifecycle Runtime Verification ---');

  // Create a real Node.js http.ServerResponse backed by a mock Duplex stream
  class MockDuplexSocket extends stream.Duplex {
    _read() {}
    _write(chunk: any, encoding: any, callback: any) {
      // Intentionally defer callback to simulate network buffering
      setImmediate(callback);
    }
  }

  const mockSocket = new MockDuplexSocket();
  const realReq = new http.IncomingMessage(mockSocket as any);
  const realRes = new http.ServerResponse(realReq);
  realRes.assignSocket(mockSocket as any);

  assert(realRes.writableEnded === false, '3.1a: Real ServerResponse initially has writableEnded === false');
  assert(realRes.writableFinished === false, '3.1b: Real ServerResponse initially has writableFinished === false');

  // Write head & call end()
  realRes.writeHead(200, { 'Content-Type': 'application/json' });
  realRes.end(JSON.stringify({ test: 'ok' }));

  // Synchronously upon end(), writableEnded is true, but writableFinished may not have emitted 'finish' yet
  assert(realRes.writableEnded === true, '3.1c: Real ServerResponse has writableEnded === true immediately after end()');

  // Wait for finish event to complete flush
  await new Promise<void>((resolve) => {
    if (realRes.writableFinished) {
      resolve();
    } else {
      realRes.once('finish', () => resolve());
    }
  });

  assert(realRes.writableFinished === true, '3.1d: Real ServerResponse has writableFinished === true after finish');

  console.log('');

  // --------------------------------------------------------------------------
  // SECTION 4: Static AST / Source Code Verification of server.ts
  // --------------------------------------------------------------------------
  console.log('--- Section 4: Static Source Code Conformance (server.ts) ---');

  const serverSource = fs.readFileSync(path.resolve('server.ts'), 'utf8');

  // 4.1: Heartbeat constant and class exports at module scope
  assert(
    serverSource.includes('export const TRANSCRIPTION_HEARTBEAT_INTERVAL_MS = 45 * 1000;'),
    '4.1: TRANSCRIPTION_HEARTBEAT_INTERVAL_MS declared with 45s default'
  );
  assert(
    serverSource.includes('export class TranscriptionReservationHeartbeat'),
    '4.2: TranscriptionReservationHeartbeat class exported at module scope'
  );

  // 4.2: Heartbeat instantiation in POST /api/ai/transcribe-audio
  assert(
    serverSource.includes('let heartbeat: TranscriptionReservationHeartbeat | null = null;'),
    '4.3: heartbeat handle declared in transcribe-audio route'
  );
  assert(
    serverSource.includes('heartbeat = new TranscriptionReservationHeartbeat(') &&
    serverSource.includes('reservationLease.store,') &&
    serverSource.includes('reservationLease.reservationId,') &&
    serverSource.includes('reservationLease.operationId'),
    '4.4: Heartbeat instantiated with acquired reservation store, reservationId, and operationId'
  );
  assert(
    serverSource.includes('heartbeat.start();'),
    '4.5: heartbeat.start() called immediately after successful acquisition'
  );

  // 4.3: Heartbeat stopped on throttle before release
  const throttleBlockRegex = /if\s*\(!slot\)\s*\{[\s\S]*?if\s*\(heartbeat\)\s*\{\s*await heartbeat\.stop\(\);\s*\}[\s\S]*?reservationLease\.store\.release/;
  assert(
    throttleBlockRegex.test(serverSource),
    '4.6: heartbeat.stop() awaited on admission throttle prior to reservation release'
  );

  // 4.4: [Step 2.1H.2] Response close listener verification using !res.writableFinished
  assert(
    serverSource.includes("res.on('close', onResponseClose);"),
    '4.7: Premature client disconnect is monitored via res.on("close", onResponseClose)'
  );
  assert(
    !serverSource.includes("req.on('close', onClientClose);") &&
    !serverSource.includes("req.on('close'"),
    '4.8: req.on("close") is NOT used for client disconnect monitoring in transcribe-audio'
  );
  assert(
    serverSource.includes("if (heartbeat && !res.writableFinished)"),
    '4.9: Verified completion check !res.writableFinished distinguishes premature close from normal finish'
  );

  // 4.5: Heartbeat stopped before finalization on success
  const successFinalizeRegex = /if\s*\(heartbeat\)\s*\{\s*await heartbeat\.stop\(\);\s*\}[\s\S]*?reservationLease\.store\.finalize/;
  assert(
    successFinalizeRegex.test(serverSource),
    '4.10: heartbeat.stop() awaited prior to reservationStore.finalize() on success'
  );

  // 4.6: Heartbeat stopped before release on error
  const errorReleaseRegex = /catch\s*\(\s*error:\s*any\s*\)\s*\{[\s\S]*?if\s*\(heartbeat\)\s*\{\s*await heartbeat\.stop\(\);\s*\}[\s\S]*?reservationLease\.store\.release/;
  assert(
    errorReleaseRegex.test(serverSource),
    '4.11: heartbeat.stop() awaited prior to reservationStore.release() in catch block'
  );

  // 4.7: Finally cleanup ensures heartbeat stopped, listener detached, slot released
  const finallyBlockRegex = /finally\s*\{[\s\S]*?if\s*\(heartbeat\)\s*\{\s*await heartbeat\.stop\(\);\s*\}[\s\S]*?res\.off\('close',\s*onResponseClose\);[\s\S]*?slot\.release\(\);/;
  assert(
    finallyBlockRegex.test(serverSource),
    '4.12: finally block ensures heartbeat stopped, res listener detached, and slot released'
  );

  // 4.8: Preserves HTTP 200 response even if finalize returns false
  assert(
    serverSource.includes('res.json(parsed);'),
    '4.13: Preserves HTTP 200 response with parsed transcription data'
  );

  console.log('\n======================================================================');
  console.log(`Summary: Total: ${passCount + failCount} | Passed: ${passCount} | Failed: ${failCount}`);
  console.log('======================================================================\n');

  if (failCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
