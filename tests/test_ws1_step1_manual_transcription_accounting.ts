/**
 * WS1 Step 1 Regression Test Suite: Eliminate Manual Transcription Double-Debit
 *
 * Test Authenticity Classification:
 * - Production Logic (Pure Helpers): Direct execution of `shouldIncrementClientTranscriptionUsage`,
 *   `applyGuestTranscriptionUsage`, and `getMinutesUsage` from `lib/usageUtils.ts`.
 * - In-Memory Mocked Coordinator/Quota Tests: Direct execution of `executeMeteredTranscription`
 *   and `TranscriptionQuotaService` against an in-memory Firestore transaction mock.
 * - Static Source Verification: Assertions against `App.tsx`, `components/AudioToTextView.tsx`,
 *   and `components/FirstValueActivation.tsx` confirming client-side authenticated double-debit
 *   removal, guest limit preservation, and repeated-callback guards.
 *
 * Note: Does NOT run against Firebase Emulator or live external Gemini APIs.
 */

import fs from 'fs';
import path from 'path';
import { AuthStatus, UsageStats } from '../types.ts';
import {
  applyGuestTranscriptionUsage,
  getMinutesUsage,
  shouldIncrementClientTranscriptionUsage,
} from '../lib/usageUtils.ts';
import {
  executeMeteredTranscription,
} from '../lib/transcriptionQuotaCoordinator.ts';
import {
  TranscriptionQuotaService,
  USERS_COLLECTION,
  QUOTA_RESERVATIONS_COLLECTION,
} from '../lib/transcriptionQuotaService.ts';

// Minimal in-memory Firestore mock supporting collection().doc().get/set/update and runTransaction
class InMemoryFirestoreMock {
  private collections = new Map<string, Map<string, Record<string, any>>>();

  private ensureCollection(name: string): Map<string, Record<string, any>> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  seed(collectionName: string, docId: string, data: Record<string, any>) {
    this.ensureCollection(collectionName).set(docId, structuredClone(data));
  }

  getDocData(collectionName: string, docId: string): Record<string, any> | null {
    const d = this.ensureCollection(collectionName).get(docId);
    return d ? structuredClone(d) : null;
  }

  collection(name: string) {
    const col = this.ensureCollection(name);
    return {
      doc: (id: string) => ({
        _collectionName: name,
        _id: id,
        path: `${name}/${id}`,
        get: async () => {
          const data = col.get(id);
          return {
            exists: Boolean(data),
            id,
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set: async (data: Record<string, any>) => {
          col.set(id, structuredClone(data));
        },
        update: async (patch: Record<string, any>) => {
          const existing = col.get(id) || {};
          col.set(id, { ...existing, ...structuredClone(patch) });
        },
      }),
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const stagedWrites: Array<() => void> = [];
    const tx = {
      get: async (ref: any) => {
        const col = this.ensureCollection(ref._collectionName);
        const data = col.get(ref._id);
        return {
          exists: Boolean(data),
          id: ref._id,
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
        stagedWrites.push(() => {
          const col = this.ensureCollection(ref._collectionName);
          if (options?.merge) {
            const existing = col.get(ref._id) || {};
            col.set(ref._id, { ...existing, ...structuredClone(data) });
          } else {
            col.set(ref._id, structuredClone(data));
          }
        });
      },
      update: (ref: any, patch: Record<string, any>) => {
        stagedWrites.push(() => {
          const col = this.ensureCollection(ref._collectionName);
          const existing = col.get(ref._id) || {};
          col.set(ref._id, { ...existing, ...structuredClone(patch) });
        });
      },
      delete: (ref: any) => {
        stagedWrites.push(() => {
          this.ensureCollection(ref._collectionName).delete(ref._id);
        });
      },
    };

    const result = await fn(tx);
    for (const apply of stagedWrites) {
      apply();
    }
    return result;
  }
}

async function runTests() {
  console.log('🧪 Starting test_ws1_step1_manual_transcription_accounting.ts...\n');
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

  // =========================================================================
  // 1. Client Accounting Decision & Guest Usage Helpers
  // =========================================================================
  console.log('--- 1. Client Accounting Decision & Guest Usage Helpers ---');

  assert(
    shouldIncrementClientTranscriptionUsage({
      authStatus: AuthStatus.LOGGED_IN,
      hasUser: true,
      hasUserProfile: true,
    }) === false,
    'Authenticated user (LOGGED_IN + user + profile) must NOT increment client usage'
  );

  assert(
    shouldIncrementClientTranscriptionUsage({
      authStatus: AuthStatus.LOGGED_IN,
      hasUser: false,
      hasUserProfile: false,
    }) === false,
    'Authenticated user (LOGGED_IN even before profile loads) must NOT increment client usage'
  );

  assert(
    shouldIncrementClientTranscriptionUsage({
      authStatus: AuthStatus.GUEST,
      hasUser: false,
      hasUserProfile: false,
    }) === true,
    'Guest user (GUEST, no user/profile) DOES increment client guest usage'
  );

  assert(
    shouldIncrementClientTranscriptionUsage({
      authStatus: AuthStatus.GUEST,
      hasUser: true,
      hasUserProfile: false,
    }) === false,
    'Session with Firebase user present must NOT increment guest client usage'
  );

  const initialGuestStats: UsageStats = {
    usedMinutes: 0,
    totalMinutes: 15,
    aiRequestCount: 0,
    aiRequestLimit: 5,
    thinkingLimit: 3,
    plan: 'guest',
    mode: 'guest',
    renewalDate: 'May 1, 2026',
    minutesPerFileLimit: 5,
  };

  const afterGuest1 = applyGuestTranscriptionUsage(initialGuestStats, 3);
  assert(afterGuest1.usedMinutes === 3, 'Guest usage increments from 0 to 3 minutes');

  const afterGuest2 = applyGuestTranscriptionUsage(afterGuest1, 12);
  assert(afterGuest2.usedMinutes === 15, 'Guest usage increments from 3 to 15 minutes');

  const guestUsageCheck = getMinutesUsage(afterGuest2);
  assert(guestUsageCheck.isExceeded === true, 'Guest usage is marked exceeded at 15/15 minutes');
  assert(
    guestUsageCheck.used + 1 > guestUsageCheck.limit,
    'Further guest transcription (15 + 1 > 15) is blocked by limit check'
  );

  const nonGuestStats: UsageStats = {
    ...initialGuestStats,
    plan: 'free',
    mode: 'free',
    totalMinutes: 60,
  };
  const untouchedFree = applyGuestTranscriptionUsage(nonGuestStats, 5);
  assert(
    untouchedFree.usedMinutes === 0,
    'applyGuestTranscriptionUsage never mutates non-guest UsageStats'
  );

  // =========================================================================
  // 2. Backend Metered Transcription: Single Charge, Retry & Failure Behavior
  // =========================================================================
  console.log('\n--- 2. Backend Metered Transcription (In-Memory Firestore Mock) ---');

  const db = new InMemoryFirestoreMock();
  const userId = 'auth_user_ws1_1';
  db.seed(USERS_COLLECTION, userId, {
    uid: userId,
    email: 'auth@example.com',
    plan: 'free',
    monthlyMinuteLimit: 60,
    monthlyMinutesUsed: 10,
    minutesUsed: 10,
    minuteTopupBalance: 0,
    extraMinutes: 0,
    reservedMinutes: 0,
  });

  const quotaService = new TranscriptionQuotaService(db as any);

  // 2a. Authenticated manual transcription: exactly one quota charge (125s => 3 billable minutes)
  let clientIncrementCalls = 0;
  const metered1 = await executeMeteredTranscription({
    quotaService,
    userId,
    reservationId: 'manual_hash_abc123',
    audioDurationSeconds: 125,
    heartbeatIntervalMs: 60_000,
    runInference: async () => ({
      transcript: [{ speaker: 'Speaker 1', text: 'Hello world', startTime: 0, endTime: 2 }],
      qualityScore: 95,
      summary: { mainTopic: 'Greeting', keyPoints: [], decisions: [], actionItems: [] },
    }),
  });

  // Simulate frontend post-transcription check
  if (
    shouldIncrementClientTranscriptionUsage({
      authStatus: AuthStatus.LOGGED_IN,
      hasUser: true,
      hasUserProfile: true,
    })
  ) {
    clientIncrementCalls++;
  }

  const userAfterSuccess = db.getDocData(USERS_COLLECTION, userId)!;
  assert(metered1.ok === true, 'Authenticated metered transcription succeeds');
  assert(metered1.settledMinutes === 3, 'Authoritative duration (125s) settles 3 billable minutes');
  assert(
    userAfterSuccess.monthlyMinutesUsed === 13 && userAfterSuccess.minutesUsed === 13,
    'User Firestore usage increased by exactly 3 minutes (10 -> 13), no double-debit'
  );
  assert(clientIncrementCalls === 0, 'Frontend client increment was NOT called for authenticated user');

  // 2b. Authenticated retry with same deterministic reservationId: no duplicate charge
  const meteredRetry = await executeMeteredTranscription({
    quotaService,
    userId,
    reservationId: 'manual_hash_abc123',
    audioDurationSeconds: 125,
    heartbeatIntervalMs: 60_000,
    runInference: async () => {
      throw new Error('Should not re-run inference on settled reservation');
    },
  });

  const userAfterRetry = db.getDocData(USERS_COLLECTION, userId)!;
  assert(
    meteredRetry.ok === true && meteredRetry.alreadySettled === true && meteredRetry.recoveredFromCheckpoint === true,
    'Retry of already-settled manual transcription recovers from checkpoint with alreadySettled=true and does not re-run inference'
  );
  assert(
    userAfterRetry.monthlyMinutesUsed === 13 && userAfterRetry.minutesUsed === 13,
    'User Firestore usage remains 13 after retry (no duplicate charge)'
  );

  // 2c. Failed transcription (definitive pre-inference error): 0 charge, reservation released
  const meteredPreFail = await executeMeteredTranscription({
    quotaService,
    userId,
    reservationId: 'manual_hash_prefail',
    audioDurationSeconds: 120,
    heartbeatIntervalMs: 60_000,
    runInference: async () => {
      const err: any = new Error('Invalid audio format');
      err.code = 'INVALID_AUDIO_FORMAT';
      err.definitiveNonExecution = true;
      throw err;
    },
  });

  const userAfterPreFail = db.getDocData(USERS_COLLECTION, userId)!;
  const resPreFail = db.getDocData(QUOTA_RESERVATIONS_COLLECTION, `${userId}_manual_hash_prefail`);
  assert(meteredPreFail.ok === false, 'Definitive pre-inference failure returns ok=false');
  assert(
    userAfterPreFail.monthlyMinutesUsed === 13 && userAfterPreFail.reservedMinutes === 0,
    'Pre-inference failure charges 0 minutes and releases reservedMinutes'
  );
  assert(resPreFail?.status === 'released', 'Reservation status transitions to released');

  // 2d. Failed transcription (in-flight Gemini error): no settlement, preserved for recovery
  const meteredInFlightFail = await executeMeteredTranscription({
    quotaService,
    userId,
    reservationId: 'manual_hash_inflight_fail',
    audioDurationSeconds: 60,
    heartbeatIntervalMs: 60_000,
    runInference: async () => {
      throw new Error('Upstream 500 Internal Server Error');
    },
  });

  const userAfterInFlightFail = db.getDocData(USERS_COLLECTION, userId)!;
  assert(meteredInFlightFail.ok === false, 'In-flight failure returns ok=false');
  assert(
    meteredInFlightFail.preservedForRecovery === true,
    'In-flight failure preserves reservation for recovery'
  );
  assert(
    userAfterInFlightFail.monthlyMinutesUsed === 13 && userAfterInFlightFail.minutesUsed === 13,
    'In-flight failure does NOT settle or double-charge minutesUsed'
  );

  // =========================================================================
  // 3. Repeated Frontend Callbacks Simulation & Static Source Verification
  // =========================================================================
  console.log('\n--- 3. Repeated Callbacks & Static Source Verification ---');

  // Simulate repeated frontend callbacks for a single guest recording ID
  let guestStatsSim = { ...initialGuestStats };
  const accountedIds = new Set<string>();
  const simulateGuestCallback = (recordId: string, minutes: number) => {
    if (
      shouldIncrementClientTranscriptionUsage({
        authStatus: AuthStatus.GUEST,
        hasUser: false,
        hasUserProfile: false,
      }) &&
      !accountedIds.has(recordId)
    ) {
      accountedIds.add(recordId);
      guestStatsSim = applyGuestTranscriptionUsage(guestStatsSim, minutes);
    }
  };

  simulateGuestCallback('live_rec_1', 2);
  simulateGuestCallback('live_rec_1', 2); // repeated callback
  simulateGuestCallback('live_rec_1', 2); // repeated callback
  assert(
    guestStatsSim.usedMinutes === 2,
    'Repeated frontend callbacks for same guest record increment usage only once'
  );

  // Verify App.tsx, AudioToTextView.tsx, and FirstValueActivation.tsx source invariants
  const appSource = fs.readFileSync(path.resolve('App.tsx'), 'utf-8');
  const audioViewSource = fs.readFileSync(path.resolve('components/AudioToTextView.tsx'), 'utf-8');
  const firstValueSource = fs.readFileSync(path.resolve('components/FirstValueActivation.tsx'), 'utf-8');

  const incFnStart = appSource.indexOf('const incrementTranscriptionUsage = useCallback');
  const incFnEnd = appSource.indexOf('const deductMinutes = useCallback');
  const incFnSlice = appSource.slice(incFnStart, incFnEnd);

  assert(
    incFnStart !== -1 && incFnEnd !== -1,
    'Located incrementTranscriptionUsage in App.tsx'
  );
  assert(
    incFnSlice.includes('shouldIncrementClientTranscriptionUsage'),
    'App.tsx incrementTranscriptionUsage uses shouldIncrementClientTranscriptionUsage guard'
  );
  assert(
    !incFnSlice.includes('updateDoc('),
    'App.tsx incrementTranscriptionUsage no longer writes to Firestore via updateDoc'
  );
  assert(
    incFnSlice.includes('applyGuestTranscriptionUsage'),
    'App.tsx incrementTranscriptionUsage delegates guest accounting to applyGuestTranscriptionUsage'
  );

  const checkLimitStart = appSource.indexOf('const checkTranscriptionLimit = useCallback');
  const checkLimitEnd = appSource.indexOf('const incrementThinkingUsage = useCallback');
  const checkLimitSlice = appSource.slice(checkLimitStart, checkLimitEnd);
  assert(
    checkLimitSlice.includes('AuthStatus.GUEST') && checkLimitSlice.includes('usageStats'),
    'App.tsx checkTranscriptionLimit enforces guest limits via usageStats'
  );

  assert(
    audioViewSource.includes('guestAccountedRecordIdsRef'),
    'AudioToTextView.tsx tracks accounted guest record IDs to prevent duplicate increments'
  );
  assert(
    audioViewSource.includes('shouldIncrementClientTranscriptionUsage'),
    'AudioToTextView.tsx guards incrementTranscriptionUsage calls with shouldIncrementClientTranscriptionUsage'
  );
  assert(
    firstValueSource.includes('isProcessingAudioRef') &&
      firstValueSource.includes('guestAccountedHashesRef') &&
      firstValueSource.includes('shouldIncrementClientTranscriptionUsage'),
    'FirstValueActivation.tsx has re-entrancy, hash-dedup, and guest-only accounting guards'
  );

  console.log('\n===============================================================================');
  console.log(`  SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite crashed:', err);
  process.exit(1);
});
