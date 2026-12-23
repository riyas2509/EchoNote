/**
 * tests/test_ws2_05_zoom_import_safeguards.ts
 *
 * EchoNote Workstream 2, Step 2.2B: Zoom Import Safeguards Regression Suite
 *
 * Verifies end-to-end alignment of imported Zoom cloud recordings with central
 * transcription safeguards:
 * 1. SHA-256 fingerprinting of downloaded audio bytes.
 * 2. Authoritative owner identity resolution (never trusting unverified webhook UIDs).
 * 3. User-scoped duplicate audio detection (reusing existing transcriptions without duplicate Gemini calls).
 * 4. Account isolation (identical audio imported by different users generates separate transcripts).
 * 5. Reservation acquisition and fencing (competing workers yield safely).
 * 6. AI concurrency admission controls (throttled requests release reservations and back off).
 * 7. Heartbeat lease renewal during long-running inference (with safe in-flight settling).
 * 8. Stale worker fencing (reclaimed leases reject stale finalize/release).
 * 9. Gemini failure handling and transient error classification.
 * 10. Durable job state transitions and manifest idempotency.
 */

import crypto from "crypto";
import {
  importZoomRecording,
  resolveAuthoritativeZoomOwner,
  checkZoomRecordingDuplicate,
  ZoomTranscriptionHeartbeat,
  ZoomImportJobRecord,
  StorageBucketLike
} from "../lib/zoomRecordingImportService.ts";
import {
  MemoryTranscriptionReservationStore,
  TranscriptionReservationStore,
  deriveReservationKey
} from "../lib/transcriptionReservationService.ts";
import {
  LRUCacheRateLimitStore,
  IRateLimitStore
} from "../middleware/runtimeLimiter.ts";

let passedTests = 0;
let totalTests = 0;

function assert(condition: boolean, testId: string, description: string): void {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✅ PASS [${testId}]: ${description}`);
  } else {
    console.error(`  ❌ FAIL [${testId}]: ${description}`);
    throw new Error(`Test assertion failed: [${testId}] ${description}`);
  }
}

/**
 * In-memory Mock Firestore implementation tailored for Zoom import tests.
 */
function createMockFirestore(initialData: Record<string, any> = {}) {
  const store = new Map<string, any>();

  // Preload initial records
  for (const [key, val] of Object.entries(initialData)) {
    store.set(key, JSON.parse(JSON.stringify(val)));
  }

  const getDoc = (path: string): any => {
    return {
      id: path.split("/").pop()!,
      path,
      collection: (subColName: string) => getCollection(`${path}/${subColName}`),
      get: async () => {
        const val = store.get(path);
        return {
          exists: val !== undefined,
          id: path.split("/").pop()!,
          data: () => (val ? JSON.parse(JSON.stringify(val)) : undefined)
        };
      },
      set: async (data: any, options?: { merge?: boolean }) => {
        if (options?.merge && store.has(path)) {
          store.set(path, { ...store.get(path), ...JSON.parse(JSON.stringify(data)) });
        } else {
          store.set(path, JSON.parse(JSON.stringify(data)));
        }
      },
      update: async (updates: any) => {
        if (!store.has(path)) {
          store.set(path, JSON.parse(JSON.stringify(updates)));
        } else {
          store.set(path, { ...store.get(path), ...JSON.parse(JSON.stringify(updates)) });
        }
      },
      delete: async () => {
        store.delete(path);
      }
    };
  };

  const getCollection = (colName: string) => {
    return {
      doc: (id: string) => getDoc(`${colName}/${id}`),
      where: (field: string, op: string, value: any) => {
        let filters = [{ field, op, value }];
        const queryObj: any = {
          where: (f2: string, op2: string, v2: any) => {
            filters.push({ field: f2, op: op2, value: v2 });
            return queryObj;
          },
          limit: (limitCount: number) => {
            return {
              get: async () => {
                const results: any[] = [];
                for (const [key, docData] of store.entries()) {
                  if (key.startsWith(`${colName}/`)) {
                    let matches = true;
                    for (const filter of filters) {
                      // Support nested property lookups like "importedRecordingArtifact.contentHash"
                      const parts = filter.field.split(".");
                      let targetVal = docData;
                      for (const part of parts) {
                        targetVal = targetVal?.[part];
                      }
                      if (filter.op === "==" && targetVal !== filter.value) {
                        matches = false;
                        break;
                      }
                    }
                    if (matches) {
                      results.push({
                        id: key.split("/").pop()!,
                        data: () => JSON.parse(JSON.stringify(docData))
                      });
                      if (results.length >= limitCount) break;
                    }
                  }
                }
                return {
                  empty: results.length === 0,
                  size: results.length,
                  docs: results
                };
              }
            };
          },
          get: async () => {
            const results: any[] = [];
            for (const [key, docData] of store.entries()) {
              if (key.startsWith(`${colName}/`)) {
                let matches = true;
                for (const filter of filters) {
                  const parts = filter.field.split(".");
                  let targetVal = docData;
                  for (const part of parts) {
                    targetVal = targetVal?.[part];
                  }
                  if (filter.op === "==" && targetVal !== filter.value) {
                    matches = false;
                    break;
                  }
                }
                if (matches) {
                  results.push({
                    id: key.split("/").pop()!,
                    data: () => JSON.parse(JSON.stringify(docData))
                  });
                }
              }
            }
            return {
              empty: results.length === 0,
              size: results.length,
              docs: results
            };
          }
        };
        return queryObj;
      }
    };
  };

  const db: any = {
    collection: (name: string) => getCollection(name),
    runTransaction: async (updateFunction: (transaction: any) => Promise<any>) => {
      const transaction = {
        get: async (docRef: any) => docRef.get(),
        set: (docRef: any, data: any, options?: any) => docRef.set(data, options),
        update: (docRef: any, data: any) => docRef.update(data),
        delete: (docRef: any) => docRef.delete()
      };
      return await updateFunction(transaction);
    },
    _getRawStore: () => store
  };

  return db;
}

/**
 * Mock Storage Bucket supporting save, exists, and download.
 */
function createMockStorage() {
  const files = new Map<string, Buffer>();
  const fileMeta = new Map<string, { generation: string; metadata?: Record<string, any> }>();
  let genCounter = 1;
  return {
    file: (path: string) => ({
      save: async (buffer: Buffer, opts?: any) => {
        files.set(path, Buffer.from(buffer));
        fileMeta.set(path, {
          generation: String(genCounter++),
          metadata: opts?.metadata?.metadata,
        });
      },
      exists: async (): Promise<[boolean]> => {
        return [files.has(path)];
      },
      getMetadata: async (): Promise<[any]> => {
        const b = files.get(path);
        const m = fileMeta.get(path);
        if (!b || !m) throw new Error("File not found in mock storage");
        return [{
          name: path,
          generation: m.generation,
          size: b.length,
          metadata: m.metadata || {},
        }];
      },
      download: async (): Promise<[Buffer]> => {
        const b = files.get(path);
        if (!b) throw new Error("File not found in mock storage");
        return [b];
      }
    }),
    _getFiles: () => files
  };
}

function createMockQuotaService(): any {
  return {
    reserveQuota: async (p: any) => ({
      success: true,
      reservationId: p.reservationId,
      operationId: `op_${crypto.randomUUID()}`,
    }),
    startInference: async (p: any) => ({
      success: true,
      operationId: p.operationId,
      inferenceOperationId: p.inferenceOperationId || `inf_${crypto.randomUUID()}`,
    }),
    heartbeatInference: async () => ({ success: true }),
    settleQuota: async () => ({ success: true, billedMinutes: 1 }),
    releaseQuota: async () => ({ success: true }),
    recordLateCompletionEvidence: async () => ({ success: true }),
  };
}

const mockAudioDurationProber = async () => ({ durationSeconds: 60, source: 'mock' });

async function runTestSuite() {
  console.log("================================================================================");
  console.log("EchoNote — Workstream 2, Step 2.2B: Zoom Import Safeguards Regression Suite");
  console.log("================================================================================");

  // Setup sample audio bytes and deterministic content hashes
  const sampleAudioBuffer1 = Buffer.from("M4A_SAMPLE_AUDIO_BYTES_TEST_STREAM_ONE_1234567890");
  const sampleHash1 = crypto.createHash("sha256").update(sampleAudioBuffer1).digest("hex");

  const sampleAudioBuffer2 = Buffer.from("M4A_SAMPLE_AUDIO_BYTES_TEST_STREAM_TWO_DIFFERENT_98765");
  const sampleHash2 = crypto.createHash("sha256").update(sampleAudioBuffer2).digest("hex");

  const mockFetch = async (url: string, init?: any) => {
    if (url.includes("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: "test_zoom_token_123", expires_in: 3600 })
      } as any;
    }
    if (url.includes("/rec/download/audio1")) {
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name.toLowerCase() === "content-type" ? "audio/mp4" : null)
        },
        arrayBuffer: async () => sampleAudioBuffer1.buffer.slice(
          sampleAudioBuffer1.byteOffset,
          sampleAudioBuffer1.byteOffset + sampleAudioBuffer1.byteLength
        )
      } as any;
    }
    if (url.includes("/rec/download/audio2")) {
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name.toLowerCase() === "content-type" ? "audio/mp4" : null)
        },
        arrayBuffer: async () => sampleAudioBuffer2.buffer.slice(
          sampleAudioBuffer2.byteOffset,
          sampleAudioBuffer2.byteOffset + sampleAudioBuffer2.byteLength
        )
      } as any;
    }
    return { ok: false, status: 404 } as any;
  };

  // Configure environment credentials
  process.env.ZOOM_ACCOUNT_ID = "test_acc";
  process.env.ZOOM_CLIENT_ID = "test_client";
  process.env.ZOOM_CLIENT_SECRET = "test_secret";

  // ============================================================================
  // Section 1: Authoritative Owner Identity Resolution
  // ============================================================================
  console.log("\n--- Section 1: Authoritative Owner Identity Resolution ---");
  {
    const db = createMockFirestore({
      "users/user_registered_01": { email: "verified.host@company.com", name: "Verified Host" },
      "meetingSessions/zoom_sess_known_01": { userId: "user_session_owner_01" }
    });

    // 1.1: Resolves by email lookup in users collection
    const owner1 = await resolveAuthoritativeZoomOwner(db, {
      hostEmail: "verified.host@company.com",
      hostId: "zoom_ext_host_1"
    });
    assert(owner1 === "user_registered_01", "OWNER-1", "Resolves by verified host email to user doc ID");

    // 1.2: Reuses verified owner from existing meetingSession
    const owner2 = await resolveAuthoritativeZoomOwner(db, {
      sessionId: "zoom_sess_known_01",
      hostId: "zoom_ext_host_2"
    });
    assert(owner2 === "user_session_owner_01", "OWNER-2", "Reuses verified userId from existing meeting session");

    // 1.3: Unmapped host email falls back to deterministic unmapped host ID
    const owner3 = await resolveAuthoritativeZoomOwner(db, {
      hostEmail: "unknown.host@external.org",
      hostId: "zoom_ext_host_999"
    });
    assert(owner3 === "zoom-unmapped-host:zoom_ext_host_999", "OWNER-3", "Unregistered host falls back to deterministic unmapped host ID");

    // 1.4: Accepts verified caller-supplied explicitUserId
    const owner4 = await resolveAuthoritativeZoomOwner(db, {
      explicitUserId: "user_registered_01"
    });
    assert(owner4 === "user_registered_01", "OWNER-4", "Accepts trusted explicit user ID");
  }

  // ============================================================================
  // Section 2: Successful Import & Reservation Finalization
  // ============================================================================
  console.log("\n--- Section 2: Successful Import & Reservation Finalization ---");
  let firstTranscriptionId = "";
  let firstRecordingId = "";
  const sharedReservationStore = new MemoryTranscriptionReservationStore();
  const sharedRateLimiter = new LRUCacheRateLimitStore();
  let aiCallCount = 0;

  const mockAiClient = {
    models: {
      generateContent: async () => {
        aiCallCount++;
        return {
          text: JSON.stringify({
            summary: "Executive briefing summary of Zoom call.",
            actionItems: ["Deploy safeguards to production"],
            segments: [
              { speaker: "Speaker A", text: "Hello and welcome.", startTime: 0, endTime: 5 }
            ]
          })
        };
      }
    }
  };

  const sharedDb = createMockFirestore({
    "users/user_alice": { email: "alice@company.com" }
  });
  const sharedStorage = createMockStorage();

  {
    const result = await importZoomRecording(
      sharedDb,
      {
        externalMeetingId: "meeting_1001",
        meetingInstanceUuid: "inst_1001",
        hostEmail: "alice@company.com",
        recordingFiles: [
          { id: "file_1001", downloadUrl: "https://zoom.us/rec/download/audio1", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: sharedStorage,
        customReservationStore: sharedReservationStore,
        customRateLimiterStore: sharedRateLimiter,
        customAiClient: mockAiClient,
        audioDurationProber: mockAudioDurationProber,
        quotaService: createMockQuotaService()
      }
    );

    assert(result.status === "completed", "FLOW-1", "Import completes successfully with AI transcription");
    assert(Boolean(result.transcriptionId), "FLOW-2", "Generates transcriptionId");
    assert(Boolean(result.recordingId), "FLOW-3", "Generates recordingId");
    assert(aiCallCount === 1, "FLOW-4", "Invoked AI generation exactly once");

    firstTranscriptionId = result.transcriptionId!;
    firstRecordingId = result.recordingId!;

    // Check reservation status in reservation store
    const key = deriveReservationKey("user_alice", sampleHash1);
    const reservationRecord = (sharedReservationStore as any).records.get(key);
    assert(reservationRecord !== undefined, "FLOW-5", "Reservation record created in store");
    assert(reservationRecord.status === "completed", "FLOW-6", "Reservation finalized with status completed");
    assert(reservationRecord.metadata?.transcriptionId === firstTranscriptionId, "FLOW-7", "Reservation metadata links transcriptionId");

    // Check recording record in Firestore
    const recSnap = await sharedDb.collection("recordings").doc(firstRecordingId).get();
    assert(recSnap.exists, "FLOW-8", "Recording document exists in Firestore");
    assert(recSnap.data()?.status === "completed", "FLOW-9", "Recording status is completed");
    assert(recSnap.data()?.contentHash === sampleHash1, "FLOW-10", "Recording has authoritative contentHash");
    assert(recSnap.data()?.transcriptionId === firstTranscriptionId, "FLOW-11", "Recording links transcriptionId");

    // Check job record in Firestore
    const jobSnap = await sharedDb.collection("zoom_import_jobs").doc(result.jobId).get();
    assert(jobSnap.data()?.status === "completed", "FLOW-12", "Job document marked completed");
    assert(jobSnap.data()?.transcriptionId === firstTranscriptionId, "FLOW-13", "Job document contains transcriptionId");
  }

  // ============================================================================
  // Section 3: Duplicate Audio Import by Same Owner (Deduplication)
  // ============================================================================
  console.log("\n--- Section 3: Duplicate Audio Import by Same Owner ---");
  {
    // Alice imports the same audio file under a different meeting instance
    const dupResult = await importZoomRecording(
      sharedDb,
      {
        externalMeetingId: "meeting_1002_different_session",
        meetingInstanceUuid: "inst_1002",
        hostEmail: "alice@company.com",
        recordingFiles: [
          { id: "file_1002", downloadUrl: "https://zoom.us/rec/download/audio1", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: sharedStorage,
        customReservationStore: sharedReservationStore,
        customRateLimiterStore: sharedRateLimiter,
        customAiClient: mockAiClient,
        audioDurationProber: mockAudioDurationProber,
        quotaService: createMockQuotaService()
      }
    );

    assert(dupResult.status === "completed", "DUP-1", "Duplicate import completes successfully");
    assert(dupResult.transcriptionId === firstTranscriptionId, "DUP-2", "Reuses existing transcription ID without creating duplicate");
    assert(aiCallCount === 1, "DUP-3", "AI generation was NOT called again (zero redundant token expenditure)");
    assert(dupResult.message.includes("exact duplicate"), "DUP-4", "Status message explicitly identifies duplicate reuse");

    // Second recording document references the same transcriptionId
    const secondRecSnap = await sharedDb.collection("recordings").doc(dupResult.recordingId!).get();
    assert(secondRecSnap.data()?.transcriptionId === firstTranscriptionId, "DUP-5", "Second recording links to original transcriptionId");
    assert(secondRecSnap.data()?.status === "completed", "DUP-6", "Second recording status marked completed");
  }

  // ============================================================================
  // Section 4: Account Isolation (Same Audio by Different User)
  // ============================================================================
  console.log("\n--- Section 4: Account Isolation (Same Audio by Different User) ---");
  {
    // Bob imports identical audio file. Bob must NOT get Alice's transcription!
    // Setup Bob in DB
    await sharedDb.collection("users").doc("user_bob").set({ email: "bob@company.com" });

    const bobResult = await importZoomRecording(
      sharedDb,
      {
        externalMeetingId: "meeting_bob_2001",
        meetingInstanceUuid: "inst_bob_2001",
        hostEmail: "bob@company.com",
        recordingFiles: [
          { id: "file_bob_01", downloadUrl: "https://zoom.us/rec/download/audio1", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: sharedStorage,
        customReservationStore: sharedReservationStore,
        customRateLimiterStore: sharedRateLimiter,
        customAiClient: mockAiClient,
        audioDurationProber: mockAudioDurationProber,
        quotaService: createMockQuotaService()
      }
    );

    assert(bobResult.status === "completed", "ISOL-1", "Bob's import completes successfully");
    assert(bobResult.transcriptionId !== firstTranscriptionId, "ISOL-2", "Bob gets his OWN distinct transcription (Account Isolation preserved)");
    assert(aiCallCount === 2, "ISOL-3", "AI inference was executed for Bob independently");

    // Check Bob's reservation key in store
    const bobKey = deriveReservationKey("user_bob", sampleHash1);
    const bobReservation = (sharedReservationStore as any).records.get(bobKey);
    assert(bobReservation !== undefined, "ISOL-4", "Bob has an independent reservation in the store");
    assert(bobReservation.userId === "user_bob", "ISOL-5", "Bob's reservation is strictly scoped to user_bob");
  }

  // ============================================================================
  // Section 5: Concurrent Imports for Same Owner (Reservation Fencing)
  // ============================================================================
  console.log("\n--- Section 5: Concurrent Imports for Same Owner ---");
  {
    const concurrentDb = createMockFirestore({
      "users/user_charlie": { email: "charlie@company.com" }
    });
    const concurrentReservationStore = new MemoryTranscriptionReservationStore();

    // Worker 1 acquires reservation first
    const acquire1 = await concurrentReservationStore.acquireReservation("user_charlie", sampleHash2);
    assert(acquire1.acquired === true, "CONC-1", "Worker 1 acquires in-flight reservation");

    // Worker 2 attempts to import the same audio concurrently
    let worker2AiCalled = false;
    const worker2AiClient = {
      models: {
        generateContent: async () => {
          worker2AiCalled = true;
          return { text: "{}" };
        }
      }
    };

    const worker2Res = await importZoomRecording(
      concurrentDb,
      {
        externalMeetingId: "meeting_charlie_concurrent",
        meetingInstanceUuid: "inst_charlie_02",
        hostEmail: "charlie@company.com",
        recordingFiles: [
          { id: "file_charlie_02", downloadUrl: "https://zoom.us/rec/download/audio2", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: createMockStorage(),
        customReservationStore: concurrentReservationStore,
        customRateLimiterStore: new LRUCacheRateLimitStore(),
        customAiClient: worker2AiClient
      }
    );

    assert(worker2Res.status === "transcribing", "CONC-2", "Worker 2 detects in-progress reservation and yields");
    assert(worker2Res.isRetryable === true, "CONC-3", "Worker 2 flags job as retryable");
    assert(worker2AiCalled === false, "CONC-4", "Worker 2 does NOT run duplicate AI inference");
    assert(worker2Res.message.includes("currently in progress"), "CONC-5", "Yield message identifies in-progress worker");
  }

  // ============================================================================
  // Section 6: AI Admission Throttling After Reservation Acquisition
  // ============================================================================
  console.log("\n--- Section 6: AI Admission Throttling After Reservation Acquisition ---");
  {
    const throttleDb = createMockFirestore({
      "users/user_throttled": { email: "throttled@company.com" }
    });
    const throttleReservationStore = new MemoryTranscriptionReservationStore();

    // Custom rate limiter that rejects AI admission
    const mockThrottledLimiter: IRateLimitStore = {
      admit: () => ({
        admitted: false,
        status: 429,
        error: "Too Many Requests",
        code: "RATE_LIMIT_EXCEEDED",
        retryAfter: 7
      }),
      getActiveCount: () => 0,
      getUserActiveCount: () => 0,
      reset: () => {}
    };

    let throttledAiCalled = false;
    const throttledResult = await importZoomRecording(
      throttleDb,
      {
        externalMeetingId: "meeting_throttled",
        meetingInstanceUuid: "inst_throttled",
        hostEmail: "throttled@company.com",
        recordingFiles: [
          { id: "file_th", downloadUrl: "https://zoom.us/rec/download/audio2", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: createMockStorage(),
        customReservationStore: throttleReservationStore,
        customRateLimiterStore: mockThrottledLimiter,
        customAiClient: {
          models: {
            generateContent: async () => {
              throttledAiCalled = true;
              return { text: "{}" };
            }
          }
        }
      }
    );

    assert(throttledResult.status === "failed", "THROT-1", "Throttled import returns status failed");
    assert(throttledResult.isRetryable === true, "THROT-2", "Throttled import flagged as retryable");
    assert(throttledAiCalled === false, "THROT-3", "AI inference was NOT invoked on throttle");
    assert(throttledResult.message.includes("concurrency or rate limit"), "THROT-4", "Message explains rate limit");

    // Verify reservation was released in reservation store
    const key = deriveReservationKey("user_throttled", sampleHash2);
    const resRecord = (throttleReservationStore as any).records.get(key);
    assert(resRecord.status === "failed" && resRecord.leaseExpiresAt === 0, "THROT-5", "Reservation was released immediately upon throttle");
    assert(resRecord.errorMessage?.includes("concurrency or rate limit"), "THROT-6", "Release records rate limit reason");

    // Verify job in Firestore has nextRetryAt set
    const jobSnap = await throttleDb.collection("zoom_import_jobs").doc(throttledResult.jobId).get();
    assert(jobSnap.data()?.isRetryable === true, "THROT-7", "Job record has isRetryable true");
    assert(typeof jobSnap.data()?.nextRetryAt === "number", "THROT-8", "Job record has numeric nextRetryAt timestamp");
  }

  // ============================================================================
  // Section 7: Gemini Failure & Exception Handling
  // ============================================================================
  console.log("\n--- Section 7: Gemini Failure & Exception Handling ---");
  {
    const failDb = createMockFirestore({
      "users/user_fail": { email: "fail@company.com" }
    });
    const failReservationStore = new MemoryTranscriptionReservationStore();
    let slotReleased: boolean = false;

    // Rate limiter tracking slot release
    const trackingLimiter: IRateLimitStore = {
      admit: () => ({
        admitted: true,
        slot: {
          release: () => {
            slotReleased = true;
          }
        }
      }),
      getActiveCount: () => 0,
      getUserActiveCount: () => 0,
      reset: () => {}
    };

    const failingAiClient = {
      models: {
        generateContent: async () => {
          throw new Error("GEMINI_503_SERVICE_UNAVAILABLE: Model overloaded, please retry");
        }
      }
    };

    const failResult = await importZoomRecording(
      failDb,
      {
        externalMeetingId: "meeting_fail",
        meetingInstanceUuid: "inst_fail",
        hostEmail: "fail@company.com",
        recordingFiles: [
          { id: "file_fail", downloadUrl: "https://zoom.us/rec/download/audio2", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: createMockStorage(),
        customReservationStore: failReservationStore,
        customRateLimiterStore: trackingLimiter,
        customAiClient: failingAiClient,
        audioDurationProber: mockAudioDurationProber,
        quotaService: createMockQuotaService()
      }
    );

    assert(failResult.status === "failed", "FAIL-1", "Import status is failed");
    assert(failResult.isRetryable === true, "FAIL-2", "Transient 503 classified as retryable");
    assert(Boolean(slotReleased), "FAIL-3", "AI concurrency slot was safely released in finally block");

    // Check provider-invoked reservation remains in_flight (GAP-01 Batch 1 barrier invariant)
    const key = deriveReservationKey("user_fail", sampleHash2);
    const resRecord = (failReservationStore as any).records.get(key);
    assert(
      resRecord.status === "in_flight" && resRecord.executionPhase === "provider_invoked",
      "FAIL-4",
      "Provider-invoked reservation remains in_flight upon post-barrier Gemini failure"
    );

    // Check job record is retryable with backoff
    const jobSnap = await failDb.collection("zoom_import_jobs").doc(failResult.jobId).get();
    assert(jobSnap.data()?.status === "failed", "FAIL-5", "Job doc marked failed");
    assert(jobSnap.data()?.isRetryable === true, "FAIL-6", "Job doc marked isRetryable true");
    assert(typeof jobSnap.data()?.nextRetryAt === "number", "FAIL-7", "Job doc contains nextRetryAt backoff");
  }

  // ============================================================================
  // Section 8: Stale Worker Fencing (Reclaimed Lease Protection)
  // ============================================================================
  console.log("\n--- Section 8: Stale Worker Fencing ---");
  {
    const store = new MemoryTranscriptionReservationStore();
    const userId = "user_fenced";
    const contentHash = sampleHash1;

    // Worker 1 acquires reservation
    const acq1 = await store.acquireReservation(userId, contentHash, { leaseDurationMs: 50 });
    const opId1 = acq1.operationId!;
    const resId = acq1.reservationId!;

    // Wait for Worker 1's lease to expire — expired in_flight MUST still block acquisition
    await new Promise(r => setTimeout(r, 60));

    const blocked2 = await store.acquireReservation(userId, contentHash, { allowDuplicate: true });
    assert(blocked2.acquired === false, "FENCE-0a", "Expired in_flight lease blocks Worker 2");
    assert(blocked2.status === "in_progress", "FENCE-0b", "Blocked status is in_progress");
    assert(blocked2.operationId === opId1, "FENCE-0c", "Existing operationId preserved");

    // Worker 1 transitions to terminal state, then Worker 2 acquires a new operationId
    assert(await store.release(resId, opId1, "worker 1 exited") === true, "FENCE-0d", "Worker 1 released");
    const acq2 = await store.acquireReservation(userId, contentHash);
    assert(acq2.acquired === true, "FENCE-0e", "Worker 2 acquires terminal reservation");
    const opId2 = acq2.operationId!;
    assert(opId1 !== opId2, "FENCE-1", "Worker 2 gets a new distinct operationId");

    // Stale Worker 1 attempts to finalize with stale token
    const staleFinalize = await store.finalize(resId, opId1, { transcriptionId: "stale_trn" });
    assert(staleFinalize === false, "FENCE-2", "Stale Worker 1 cannot finalize reclaimed reservation");

    // Stale Worker 1 attempts to release with stale token
    const staleRelease = await store.release(resId, opId1, "stale error");
    assert(staleRelease === false, "FENCE-3", "Stale Worker 1 cannot release reclaimed reservation");

    // Worker 2's reservation state is still in_flight and intact
    const currentRecord = (store as any).records.get(resId);
    assert(currentRecord.operationId === opId2, "FENCE-4", "Worker 2 remains active owner");
    assert(currentRecord.status === "in_flight", "FENCE-5", "Worker 2 reservation remains in_flight");

    // Worker 2 successfully finalizes
    const worker2Finalize = await store.finalize(resId, opId2, { transcriptionId: "valid_trn" });
    assert(worker2Finalize === true, "FENCE-6", "Worker 2 successfully finalizes active reservation");
  }

  // ============================================================================
  // Section 9: Heartbeat Lease Renewal During Long-Running Inference
  // ============================================================================
  console.log("\n--- Section 9: Heartbeat Lease Renewal ---");
  {
    const store = new MemoryTranscriptionReservationStore();
    const userId = "user_heartbeat";
    const contentHash = sampleHash1;

    const acq = await store.acquireReservation(userId, contentHash, { leaseDurationMs: 10000 });
    const resId = acq.reservationId!;
    const opId = acq.operationId!;

    const initialExpiry = (store as any).records.get(resId).leaseExpiresAt;

    // Create heartbeat with fast interval for testing
    const heartbeat = new ZoomTranscriptionHeartbeat(store, resId, opId, {
      intervalMs: 100,
      extensionMs: 30000
    });

    heartbeat.start();
    assert(heartbeat.getIsRunning() === true, "HB-1", "Heartbeat started");

    // Trigger explicit tick
    const tickResult = await heartbeat.tick();
    assert(tickResult !== null && tickResult.renewed === true, "HB-2", "Heartbeat tick renewed lease");

    const newExpiry = (store as any).records.get(resId).leaseExpiresAt;
    assert(newExpiry > initialExpiry, "HB-3", "Heartbeat extended lease expiration");

    // Stop heartbeat
    await heartbeat.stop();
    assert(heartbeat.getIsRunning() === false, "HB-4", "Heartbeat cleanly stopped");

    // Expired in_flight lease must block acquisition; terminal transition allows new owner and makes old token stale
    (store as any).records.get(resId).leaseExpiresAt = Date.now() - 1000;
    const blockedAcq = await store.acquireReservation(userId, contentHash);
    assert(blockedAcq.acquired === false && blockedAcq.status === "in_progress" && blockedAcq.operationId === opId, "HB-5a", "Expired in_flight blocks acquisition");

    assert(await store.release(resId, opId, "worker 1 exited") === true, "HB-5b", "Worker 1 transitions to terminal");
    const acq2 = await store.acquireReservation(userId, contentHash);
    assert(acq2.acquired === true && acq2.operationId !== opId, "HB-5", "Terminal reservation acquired by Worker 2");

    // Old heartbeat ticking with stale token
    const staleHeartbeat = new ZoomTranscriptionHeartbeat(store, resId, opId);
    staleHeartbeat.start();
    const staleTick = await staleHeartbeat.tick();
    assert(staleTick !== null && staleTick.renewed === false, "HB-6", "Stale token renewal fails");
    assert(staleTick?.code === "STALE_TOKEN", "HB-7", "Error code is STALE_TOKEN");
    assert(staleHeartbeat.getIsRunning() === false, "HB-8", "Heartbeat stopped automatically on stale token");
    await staleHeartbeat.stop();
  }

  // ============================================================================
  // Section 10: Retry After Transient Failure & Storage Deduplication
  // ============================================================================
  console.log("\n--- Section 10: Retry After Transient Failure & Storage Deduplication ---");
  {
    const retryDb = createMockFirestore({
      "users/user_retry": { email: "retry@company.com" }
    });
    const retryStorage = createMockStorage();
    let downloadCount = 0;
    let aiAttempt = 0;

    const retryFetch = async (url: string) => {
      if (url.includes("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: "test_token", expires_in: 3600 })
        } as any;
      }
      if (url.includes("/rec/download")) {
        downloadCount++;
        return {
          ok: true,
          status: 200,
          headers: {
            get: (n: string) => (n.toLowerCase() === "content-type" ? "audio/mp4" : null)
          },
          arrayBuffer: async () => sampleAudioBuffer2.buffer.slice(
            sampleAudioBuffer2.byteOffset,
            sampleAudioBuffer2.byteOffset + sampleAudioBuffer2.byteLength
          )
        } as any;
      }
      return { ok: false, status: 404 } as any;
    };

    const retryAiClient = {
      models: {
        generateContent: async () => {
          aiAttempt++;
          if (aiAttempt === 1) {
            throw new Error("GEMINI_TIMEOUT: Gateway timeout connecting to model");
          }
          return {
            text: JSON.stringify({
              summary: "Meeting transcript after successful retry.",
              actionItems: [],
              segments: []
            })
          };
        }
      }
    };

    // Attempt 1: Downloads audio and uploads to storage, but AI fails transiently
    const res1 = await importZoomRecording(
      retryDb,
      {
        externalMeetingId: "meeting_retry_01",
        meetingInstanceUuid: "inst_retry_01",
        hostEmail: "retry@company.com",
        recordingFiles: [
          { id: "file_retry", downloadUrl: "https://zoom.us/rec/download/audio2", fileType: "M4A" }
        ]
      },
      {
        customFetch: retryFetch,
        customStorageBucket: retryStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: new LRUCacheRateLimitStore(),
        customAiClient: retryAiClient,
        audioDurationProber: mockAudioDurationProber,
        quotaService: createMockQuotaService()
      }
    );

    assert(res1.status === "failed", "RETRY-1", "Attempt 1 failed due to transient AI timeout");
    assert(res1.isRetryable === true, "RETRY-2", "Attempt 1 classified as retryable");
    assert(downloadCount === 1, "RETRY-3", "Audio was downloaded during attempt 1");

    // Check storage has the file
    const [stored] = await retryStorage.file(retryDb._getRawStore().get(`zoom_import_jobs/${res1.jobId}`).storagePath).exists();
    assert(stored === true, "RETRY-4", "Audio was safely preserved in storage despite AI failure");

    // Attempt 2: Resumes the job, bypasses provider download, successfully completes AI
    const res2 = await importZoomRecording(
      retryDb,
      {
        externalMeetingId: "meeting_retry_01",
        meetingInstanceUuid: "inst_retry_01",
        hostEmail: "retry@company.com",
        recordingFiles: [
          { id: "file_retry", downloadUrl: "https://zoom.us/rec/download/audio2", fileType: "M4A" }
        ]
      },
      {
        customFetch: retryFetch,
        customStorageBucket: retryStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: new LRUCacheRateLimitStore(),
        customAiClient: retryAiClient,
        audioDurationProber: mockAudioDurationProber,
        quotaService: createMockQuotaService()
      }
    );

    assert(res2.status === "completed", "RETRY-5", "Attempt 2 completed successfully on retry");
    assert(Boolean(res2.transcriptionId), "RETRY-6", "Attempt 2 generated transcriptionId");
    assert(downloadCount === 1, "RETRY-7", "Provider download was bypassed on retry (Storage deduplication intact)");
    assert(aiAttempt === 2, "RETRY-8", "AI inference was retried and succeeded");
  }

  // ============================================================================
  // Section 11: Manifest Idempotency Preservation
  // ============================================================================
  console.log("\n--- Section 11: Manifest Idempotency Preservation ---");
  {
    const manifestDb = createMockFirestore({
      "users/user_manifest": { email: "manifest@company.com" }
    });
    const manifestStorage = createMockStorage();

    const manifestRes = await importZoomRecording(
      manifestDb,
      {
        externalMeetingId: "meeting_manifest_01",
        meetingInstanceUuid: "inst_manifest_01",
        hostEmail: "manifest@company.com",
        recordingFiles: [
          { id: "file_man_01", downloadUrl: "https://zoom.us/rec/download/audio1", fileType: "M4A" }
        ]
      },
      {
        customFetch: mockFetch,
        customStorageBucket: manifestStorage,
        skipAiTranscription: true
      }
    );

    assert(manifestRes.status === "completed", "MAN-1", "Import completed");
    assert(Boolean(manifestRes.manifestId), "MAN-2", "Returned manifestId");

    const manSnap = await manifestDb.collection("meetingProvenanceManifests").doc(manifestRes.manifestId!).get();
    assert(manSnap.exists, "MAN-3", "Manifest doc exists in Firestore");
    assert(manSnap.data()?.importedRecordingArtifact?.contentHash === sampleHash1, "MAN-4", "Manifest contains authoritative SHA-256 contentHash");
    assert(manSnap.data()?.importedRecordingArtifact?.uri.startsWith("gs://"), "MAN-5", "Manifest artifact URI uses gs:// scheme");
  }

  console.log("\n================================================================================");
  console.log(`ZOOM IMPORT SAFEGUARDS TEST SUMMARY: ${passedTests} passed, 0 failed (Total: ${totalTests})`);
  console.log("================================================================================");
}

runTestSuite().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
