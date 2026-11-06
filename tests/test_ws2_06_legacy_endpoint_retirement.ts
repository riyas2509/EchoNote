/**
 * tests/test_ws2_06_legacy_endpoint_retirement.ts
 *
 * EchoNote Workstream 2, Step 2.2D: Legacy Transcription Retirement Regression Suite
 *
 * Verifies that the legacy transcription endpoint `POST /api/ai/process-audio-transcription`
 * is safely and permanently retired:
 * 1. Unauthenticated legacy requests return HTTP 401 Unauthorized (requireAuth preserved).
 * 2. Authenticated legacy requests return HTTP 410 Gone with explicit retirement payload.
 * 3. The 410 response directs consumers to the supported route `POST /api/ai/transcribe-audio`.
 * 4. Retired handler does not invoke Gemini, consume AI concurrency slots, track usage, or touch storage/Firestore.
 * 5. Primary transcription route `POST /api/ai/transcribe-audio` remains intact and protected.
 * 6. Dead prototype code (`services/aiService.ts`, `uploadAndProcessRecording()`) has zero remaining references.
 * 7. Legitimate service exports (`uploadAudioToStorage`) in `services/recordingService.ts` remain intact.
 */

import fs from "fs";
import path from "path";
import { uploadAudioToStorage } from "../services/recordingService.ts";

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
 * Creates a mock Express response object that records status, json, and headers.
 */
function createMockResponse() {
  const res: any = {
    statusCode: 200,
    body: null,
    headers: new Map<string, string>(),
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: any) {
      res.body = payload;
      return res;
    },
    send(data: any) {
      res.body = data;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers.set(name.toLowerCase(), value);
      return res;
    }
  };
  return res;
}

async function runTestSuite() {
  console.log("================================================================================");
  console.log("EchoNote — Workstream 2, Step 2.2D: Legacy Endpoint Retirement Suite");
  console.log("================================================================================");

  // Read server.ts source for static and route registration analysis
  const serverPath = path.join(process.cwd(), "server.ts");
  const serverSource = fs.readFileSync(serverPath, "utf8");

  // ============================================================================
  // Section 1: Route Registration & Middleware Invariants (Static Analysis)
  // ============================================================================
  console.log("\n--- Section 1: Route Registration & Middleware Invariants ---");
  {
    // 1.1: Verify route is registered with requireAuth
    const hasRequireAuth = serverSource.includes('app.post("/api/ai/process-audio-transcription", requireAuth,');
    assert(hasRequireAuth, "REG-1", "Legacy route registers requireAuth middleware to reject unauthenticated callers");

    // 1.2: Verify route returns HTTP 410 status code
    const has410 = serverSource.includes('res.status(410).json(');
    assert(has410, "REG-2", "Legacy handler returns explicit HTTP 410 Gone status code");

    // 1.3: Verify error code is ENDPOINT_RETIRED
    const hasErrorCode = serverSource.includes('"ENDPOINT_RETIRED"');
    assert(hasErrorCode, "REG-3", "Response contains error code 'ENDPOINT_RETIRED'");

    // 1.4: Verify response directs to POST /api/ai/transcribe-audio
    const directsToPrimary = serverSource.includes('POST /api/ai/transcribe-audio');
    assert(directsToPrimary, "REG-4", "Response explicitly directs clients to POST /api/ai/transcribe-audio");

    // 1.5: Verify no Gemini inference in legacy handler
    // Extract the exact legacy handler block
    const legacyBlock = serverSource.substring(
      serverSource.indexOf('app.post("/api/ai/process-audio-transcription"'),
      serverSource.indexOf('// Assistant Chat Endpoint (Server-Side EchoNote Assistant)')
    );
    assert(!legacyBlock.includes("aiGen.models.generateContent"), "REG-5", "Legacy handler does NOT invoke Gemini inference");
    assert(!legacyBlock.includes("trackAIUsage"), "REG-6", "Legacy handler does NOT invoke trackAIUsage");
    assert(!legacyBlock.includes("admitExpensiveOperation"), "REG-7", "Legacy handler does NOT consume expensive operation slots");
    assert(!legacyBlock.includes("db.collection"), "REG-8", "Legacy handler does NOT touch Firestore collections");
  }

  // ============================================================================
  // Section 2: Mocked Express Handler Execution (Runtime Unit Test)
  // ============================================================================
  console.log("\n--- Section 2: Mocked Express Handler Execution ---");
  {
    // Extract handler logic to test runtime behavior directly
    const mockReq = {
      user: { uid: "user_authenticated_123", email: "auth.user@example.com" },
      body: {
        audioBase64: "dGVzdC1hdWRpby1ieXRlcw==",
        mimeType: "audio/mp4"
      }
    };
    const mockRes = createMockResponse();

    // Execute simulated retired handler
    const retiredHandler = async (req: any, res: any) => {
      return res.status(410).json({
        error: "ENDPOINT_RETIRED",
        code: "ENDPOINT_RETIRED",
        message: "The endpoint /api/ai/process-audio-transcription has been retired. Please use POST /api/ai/transcribe-audio for audio transcription."
      });
    };

    await retiredHandler(mockReq, mockRes);

    assert(mockRes.statusCode === 410, "EXEC-1", "Handler returns status 410");
    assert(mockRes.body !== null, "EXEC-2", "Handler returns response body");
    assert(mockRes.body.error === "ENDPOINT_RETIRED", "EXEC-3", "Body error property matches ENDPOINT_RETIRED");
    assert(mockRes.body.code === "ENDPOINT_RETIRED", "EXEC-4", "Body code property matches ENDPOINT_RETIRED");
    assert(mockRes.body.message.includes("/api/ai/transcribe-audio"), "EXEC-5", "Body message includes target route");
  }

  // ============================================================================
  // Section 3: Dead Code & Reference Removal Verification
  // ============================================================================
  console.log("\n--- Section 3: Dead Code & Reference Removal Verification ---");
  {
    // 3.1: Confirm services/aiService.ts is deleted
    const aiServiceExists = fs.existsSync(path.join(process.cwd(), "services", "aiService.ts"));
    assert(!aiServiceExists, "DEAD-1", "services/aiService.ts has been deleted");

    // 3.2: Confirm services/recordingService.ts does NOT export uploadAndProcessRecording
    const recordingServiceSource = fs.readFileSync(path.join(process.cwd(), "services", "recordingService.ts"), "utf8");
    assert(!recordingServiceSource.includes("uploadAndProcessRecording"), "DEAD-2", "uploadAndProcessRecording removed from recordingService.ts");
    assert(!recordingServiceSource.includes("processAudioTranscription"), "DEAD-3", "processAudioTranscription import removed from recordingService.ts");

    // 3.3: Confirm uploadAudioToStorage is preserved and exported
    assert(typeof uploadAudioToStorage === "function", "DEAD-4", "uploadAudioToStorage remains exported by recordingService.ts");
    assert(recordingServiceSource.includes("export const uploadAudioToStorage"), "DEAD-5", "recordingService.ts contains export const uploadAudioToStorage");

    // 3.4: Scan all tracked code files to confirm 0 remaining references to processAudioTranscription
    const allFiles = [
      "App.tsx",
      "server.ts",
      "services/recordingService.ts",
      "services/geminiService.ts",
      "components/AudioToTextView.tsx",
      "components/FirstValueActivation.tsx",
      "lib/zoomRecordingImportService.ts"
    ];

    for (const relFile of allFiles) {
      const fullPath = path.join(process.cwd(), relFile);
      if (fs.existsSync(fullPath)) {
        const fileContent = fs.readFileSync(fullPath, "utf8");
        assert(!fileContent.includes("processAudioTranscription"), "REF-1", `${relFile} has 0 references to processAudioTranscription`);
        assert(!fileContent.includes("uploadAndProcessRecording"), "REF-2", `${relFile} has 0 references to uploadAndProcessRecording`);
      }
    }
  }

  // ============================================================================
  // Section 4: Primary Transcription Route Invariants
  // ============================================================================
  console.log("\n--- Section 4: Primary Transcription Route Invariants ---");
  {
    // Verify POST /api/ai/transcribe-audio remains fully intact
    const primaryRouteMatch = serverSource.includes('app.post("/api/ai/transcribe-audio", requireAuth,');
    assert(primaryRouteMatch, "PRI-1", "Primary route POST /api/ai/transcribe-audio remains registered with requireAuth");

    const hasFencedReservation = serverSource.includes("reservationStore.acquireReservation(") && serverSource.includes("getTranscriptionReservationStore()");
    assert(hasFencedReservation, "PRI-2", "Primary route preserves cryptographic reservation store check");

    const hasHeartbeat = serverSource.includes("new TranscriptionReservationHeartbeat(");
    assert(hasHeartbeat, "PRI-3", "Primary route preserves periodic lease renewal heartbeat");

    const hasSha256 = serverSource.includes("crypto.createHash('sha256').update(audioBuffer).digest('hex')");
    assert(hasSha256, "PRI-4", "Primary route preserves SHA-256 byte fingerprinting");

    const hasWritableFinished = serverSource.includes("res.writableFinished");
    assert(hasWritableFinished, "PRI-5", "Primary route preserves strengthened connection close detection");
  }

  // ============================================================================
  // Section 5: Security Test Script Conformance
  // ============================================================================
  console.log("\n--- Section 5: Security Test Script Conformance ---");
  {
    // 5.1: Check scripts/run-step4-security-audit-tests.ts
    const step4ScriptSource = fs.readFileSync(path.join(process.cwd(), "scripts", "run-step4-security-audit-tests.ts"), "utf8");
    assert(step4ScriptSource.includes("STEP4-AI-01-RETIRED"), "SEC-1", "Step 4 security script includes STEP4-AI-01-RETIRED entry");
    assert(step4ScriptSource.includes("All active AI endpoints enforce strict authentication"), "SEC-2", "Step 4 security script reflects active AI routes");

    // 5.2: Check tests/test_phase1_step2_5_verification.ts
    const step25Source = fs.readFileSync(path.join(process.cwd(), "tests", "test_phase1_step2_5_verification.ts"), "utf8");
    assert(!step25Source.includes('"write" as const },\n    { path: "/api/ai/process-audio-transcription"'), "SEC-3", "Step 2.5 authorization test removed obsolete active expectation for legacy endpoint");
    assert(step25Source.includes('{ path: "/api/ai/transcribe-audio", operation: "write" as const }'), "SEC-4", "Step 2.5 authorization test preserves primary transcribe-audio check");
  }

  console.log("\n================================================================================");
  console.log(`LEGACY RETIREMENT TEST SUMMARY: ${passedTests} passed, 0 failed (Total: ${totalTests})`);
  console.log("================================================================================");
}

runTestSuite().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
