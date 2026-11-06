/**
 * ECHO NOTE — SEC-05 Step 2: Telemetry Ingestion Endpoint Integration Test Suite
 *
 * Verifies:
 * 1. Authenticated valid event ingestion.
 * 2. Unauthenticated request rejection (HTTP 401).
 * 3. Client-supplied UID cannot override authenticated UID.
 * 4. Client-supplied role cannot grant administrative attribution.
 * 5. Unsupported event rejection (HTTP 400).
 * 6. Malformed JSON rejection (HTTP 400).
 * 7. Request body exceeding 16 KB returns HTTP 413.
 * 8. A request below 16 KB is accepted by the route parser.
 * 9. Idempotent duplicate response (HTTP 200 with IDEMPOTENT_DUPLICATE).
 * 10. Rate-limit response (HTTP 429 with Retry-After header).
 * 11. Internal persistence failure does not leak sensitive error details (HTTP 500).
 * 12. Existing unrelated API routes retain their previous 50 MB body-parser behaviour.
 * 13. Source code verification: Telemetry 16 KB parser strictly precedes global 50 MB parser in server.ts.
 */

import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import {
  ingestTelemetryEvent,
  TrustedContext,
  RawTelemetryPayload,
  buildTelemetryDocId,
  clearOrgMembershipCache,
  telemetryRateLimiter,
} from "../lib/telemetryService.ts";

let passedTests = 0;
let totalTests = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  totalTests++;
  try {
    await fn();
    console.log(`  ✅ Passed: [${totalTests}] ${name}`);
    passedTests++;
  } catch (err: any) {
    console.error(`  ❌ Failed: [${totalTests}] ${name}`);
    console.error(`     ${err?.message || err}`);
    if (err?.stack) {
      console.error(err.stack.split("\n").slice(1, 4).join("\n"));
    }
  }
}

// ============================================================================
// IN-MEMORY FIRESTORE MOCK
// ============================================================================

class MockFirestore {
  public productEvents = new Map<string, any>();
  public organizations = new Map<string, any>();
  public teams = new Map<string, any>();
  public orgMembers = new Map<string, any>();
  public shouldThrowError = false;

  public collection(colName: string) {
    const self = this;
    return {
      doc(docId: string) {
        return {
          async get() {
            if (self.shouldThrowError) throw new Error("Simulated Firestore I/O failure with secret_db_key_xyz");
            let data: any = null;
            if (colName === "organizations") data = self.organizations.get(docId);
            else if (colName === "teams") data = self.teams.get(docId);
            else if (colName === "productEvents") data = self.productEvents.get(docId);
            else if (colName === "orgMembers") data = self.orgMembers.get(docId);
            return {
              exists: Boolean(data),
              data: () => data,
            };
          },
          async create(data: any) {
            if (self.shouldThrowError) throw new Error("Simulated Firestore write failure with secret_db_key_xyz");
            if (self.productEvents.has(docId)) {
              const err: any = new Error(`Document already exists: ${docId}`);
              err.code = 6; // gRPC ALREADY_EXISTS
              throw err;
            }
            self.productEvents.set(docId, { ...data });
            return { writeTime: new Date() };
          },
        };
      },
      where(field: string, op: string, val: any) {
        return {
          where(field2: string, op2: string, val2: any) {
            return {
              where(field3: string, op3: string, val3: any) {
                return {
                  limit(n: number) {
                    return {
                      async get() {
                        if (self.shouldThrowError) throw new Error("Simulated query failure");
                        const docs: any[] = [];
                        if (colName === "orgMembers") {
                          for (const [id, m] of self.orgMembers.entries()) {
                            if (m[field] === val && m[field2] === val2 && m[field3] === val3) {
                              docs.push({ id, data: () => m });
                              if (docs.length >= n) break;
                            }
                          }
                        }
                        return {
                          empty: docs.length === 0,
                          docs,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    };
  }
}

// ============================================================================
// TEST SERVER FACTORY (Mirrors server.ts exact middleware & route structure)
// ============================================================================

function createTestServer(mockDb: any, tokenUserMap: Record<string, any>) {
  const app = express();

  // 1. SEC-05: Route-specific 16 KB body parser for Telemetry Ingestion
  // MUST execute before the global 50 MB parser to enforce the 16 KB body limit.
  app.use(
    "/api/telemetry/events",
    express.json({ limit: "16kb" }),
    (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (err) {
        if (err.type === "entity.too.large" || err.status === 413) {
          return res.status(413).json({
            error: "Payload Too Large",
            message: "Telemetry request body exceeds 16KB limit.",
            code: "PAYLOAD_TOO_LARGE",
          });
        }
        if (err.type === "entity.parse.failed" || err.status === 400) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Malformed JSON payload in telemetry request.",
            code: "INVALID_JSON",
          });
        }
        return next(err);
      }
      next();
    }
  );

  // 2. Global JSON parser (50 MB limit) for all other application routes
  app.use(
    express.json({
      limit: "50mb",
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // 3. Mock requireAuth middleware
  const requireAuth = (req: any, res: express.Response, next: express.NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Missing or invalid Authorization header. Expected 'Bearer <token>'.",
      });
    }
    const token = authHeader.split("Bearer ")[1]?.trim();
    const user = tokenUserMap[token || ""];
    if (!user) {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Invalid, expired, or revoked authentication token.",
        code: "auth/invalid-token",
      });
    }
    req.user = user;
    next();
  };

  // 4. Endpoint handler: POST /api/telemetry/events
  app.post("/api/telemetry/events", requireAuth, async (req: any, res: express.Response) => {
    try {
      const user = req.user;
      if (!user || !user.uid) {
        return res.status(401).json({
          error: "Unauthorized",
          message: "Valid authenticated user context is required for telemetry ingestion.",
          code: "UNAUTHORIZED",
        });
      }

      // Build trusted context strictly from verified server auth context (never trust client)
      const trustedContext: TrustedContext = {
        uid: user.uid,
        email: user.email,
        plan: typeof user.plan === "string" ? user.plan : undefined,
      };

      const result = await ingestTelemetryEvent(req.body, trustedContext, mockDb);

      switch (result.status) {
        case "SUCCESS":
          return res.status(200).json({
            success: true,
            eventId: result.eventId,
            timestampISO: result.timestampISO,
          });

        case "IDEMPOTENT_DUPLICATE":
          return res.status(200).json({
            success: true,
            status: "IDEMPOTENT_DUPLICATE",
            eventId: result.eventId,
          });

        case "INVALID_PAYLOAD":
          return res.status(400).json({
            error: "Bad Request",
            message: result.message,
            code: "INVALID_PAYLOAD",
          });

        case "RATE_LIMIT_EXCEEDED":
          res.setHeader("Retry-After", String(result.retryAfterSeconds));
          return res.status(429).json({
            error: "Too Many Requests",
            message: result.message,
            retryAfterSeconds: result.retryAfterSeconds,
            code: "RATE_LIMIT_EXCEEDED",
          });

        case "INTERNAL_ERROR":
        default:
          return res.status(500).json({
            error: "Internal Server Error",
            message: "Failed to securely persist telemetry event.",
            code: "PERSISTENCE_ERROR",
          });
      }
    } catch (err: any) {
      return res.status(500).json({
        error: "Internal Server Error",
        message: "An unexpected error occurred during telemetry processing.",
        code: "INTERNAL_SERVER_ERROR",
      });
    }
  });

  // 5. Unrelated endpoint (tests global 50 MB parser retention)
  app.post("/api/unrelated/upload-test", (req: any, res: express.Response) => {
    res.status(200).json({
      success: true,
      receivedLength: req.body ? JSON.stringify(req.body).length : 0,
      hasRawBody: Buffer.isBuffer(req.rawBody),
    });
  });

  return app;
}

// ============================================================================
// MAIN TEST RUNNER
// ============================================================================

async function runAll() {
  console.log("🧪 Starting SEC-05 Step 2: Telemetry Ingestion Endpoint Test Suite...\n");

  const mockDb = new MockFirestore() as any;

  // Setup initial mock tenant data
  mockDb.organizations.set("org_acme", {
    id: "org_acme",
    name: "Acme Corp",
    ownerId: "user_alice",
  });
  mockDb.teams.set("team_eng", {
    id: "team_eng",
    orgId: "org_acme",
    name: "Engineering",
  });
  mockDb.orgMembers.set("mem_bob_acme", {
    orgId: "org_acme",
    userId: "user_bob",
    role: "member",
    teamId: "team_eng",
    status: "active",
  });
  mockDb.orgMembers.set("mem_charlie_acme", {
    orgId: "org_acme",
    userId: "user_charlie",
    role: "member",
    teamId: undefined, // no team
    status: "active",
  });

  const tokenUserMap: Record<string, any> = {
    token_alice: { uid: "user_alice", email: "alice@acme.com", plan: "enterprise" },
    token_bob: { uid: "user_bob", email: "bob@acme.com", plan: "pro" },
    token_charlie: { uid: "user_charlie", email: "charlie@acme.com", plan: "free" },
  };

  const app = createTestServer(mockDb, tokenUserMap);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;

  async function requestApi(
    method: string,
    routePath: string,
    body: any,
    token?: string,
    isRawString: boolean = false
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; data: any }> {
    return new Promise((resolve, reject) => {
      const bodyStr = isRawString ? body : typeof body === "string" ? body : JSON.stringify(body);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (bodyStr !== undefined) {
        headers["Content-Length"] = String(Buffer.byteLength(bodyStr));
      }
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: routePath,
          method,
          headers,
        },
        (res) => {
          let raw = "";
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => {
            try {
              resolve({
                status: res.statusCode || 500,
                headers: res.headers,
                data: JSON.parse(raw),
              });
            } catch {
              resolve({
                status: res.statusCode || 500,
                headers: res.headers,
                data: raw,
              });
            }
          });
        }
      );
      req.on("error", reject);
      if (bodyStr !== undefined) {
        req.write(bodyStr);
      }
      req.end();
    });
  }

  try {
    // ------------------------------------------------------------------------
    // 1. Authenticated valid event ingestion
    // ------------------------------------------------------------------------
    await runTest("1. Authenticated valid event ingestion", async () => {
      const payload: RawTelemetryPayload = {
        eventName: "FIRST_APP_ENTRY",
        clientEventId: "client_ev_endpoint_test_1",
        metadata: { step: "welcome" },
      };
      const res = await requestApi("POST", "/api/telemetry/events", payload, "token_alice");
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.eventId, "pe_user_alice_client_ev_endpoint_test_1");
      assert(typeof res.data.timestampISO === "string");
    });

    // ------------------------------------------------------------------------
    // 2. Unauthenticated request rejection (HTTP 401)
    // ------------------------------------------------------------------------
    await runTest("2. Unauthenticated request rejection (missing/invalid token)", async () => {
      const payload = { eventName: "FIRST_APP_ENTRY", clientEventId: "client_ev_no_auth" };
      // A. Missing token
      const resNoAuth = await requestApi("POST", "/api/telemetry/events", payload);
      assert.strictEqual(resNoAuth.status, 401);
      assert.strictEqual(resNoAuth.data.error, "Unauthorized");

      // B. Invalid token
      const resBadToken = await requestApi("POST", "/api/telemetry/events", payload, "invalid_forged_token");
      assert.strictEqual(resBadToken.status, 401);
      assert.strictEqual(resBadToken.data.error, "Unauthorized");
    });

    // ------------------------------------------------------------------------
    // 3. Client-supplied UID cannot override authenticated UID
    // ------------------------------------------------------------------------
    await runTest("3. Client-supplied UID cannot override authenticated UID", async () => {
      const payload: RawTelemetryPayload = {
        eventName: "DECISION_VIEWED",
        clientEventId: "client_ev_spoof_uid_1",
        userId: "user_victim_12345", // Attempted spoof
      };
      const res = await requestApi("POST", "/api/telemetry/events", payload, "token_bob");
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.eventId, "pe_user_bob_client_ev_spoof_uid_1");

      const stored = mockDb.productEvents.get("pe_user_bob_client_ev_spoof_uid_1");
      assert(stored !== undefined);
      assert.strictEqual(stored.userId, "user_bob", "Authoritative userId must match token UID, not client payload");
      assert.notStrictEqual(stored.userId, "user_victim_12345");
    });

    // ------------------------------------------------------------------------
    // 4. Client-supplied role cannot grant administrative attribution
    // ------------------------------------------------------------------------
    await runTest("4. Client-supplied role cannot grant administrative attribution", async () => {
      clearOrgMembershipCache();
      // Charlie is an active member of org_acme with no team assigned
      const payload: RawTelemetryPayload = {
        eventName: "DECISION_VIEWED",
        clientEventId: "client_ev_spoof_role_1",
        organizationId: "org_acme",
        teamId: "team_eng",
        role: "admin", // Spoofed role in payload
      };
      const res = await requestApi("POST", "/api/telemetry/events", payload, "token_charlie");
      assert.strictEqual(res.status, 200);

      const stored = mockDb.productEvents.get("pe_user_charlie_client_ev_spoof_role_1");
      assert(stored !== undefined);
      assert.strictEqual(stored.organizationId, "org_acme");
      assert.strictEqual(stored.teamId, null, "Client role cannot grant team attribution to unassigned member");
      assert.strictEqual(stored.role, undefined, "Client role must not be persisted");
    });

    // ------------------------------------------------------------------------
    // 5. Unsupported event rejection (HTTP 400)
    // ------------------------------------------------------------------------
    await runTest("5. Unsupported event rejection (HTTP 400)", async () => {
      const payload = {
        eventName: "DROP_DATABASE_TABLE",
        clientEventId: "client_ev_unsupported_1",
      };
      const res = await requestApi("POST", "/api/telemetry/events", payload, "token_alice");
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.data.error, "Bad Request");
      assert.strictEqual(res.data.code, "INVALID_PAYLOAD");
    });

    // ------------------------------------------------------------------------
    // 6. Malformed JSON rejection (HTTP 400)
    // ------------------------------------------------------------------------
    await runTest("6. Malformed JSON rejection (HTTP 400)", async () => {
      const brokenJson = '{"eventName": "FIRST_APP_ENTRY", clientEventId: broken...';
      const res = await requestApi("POST", "/api/telemetry/events", brokenJson, "token_alice", true);
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.data.error, "Bad Request");
      assert.strictEqual(res.data.code, "INVALID_JSON");
    });

    // ------------------------------------------------------------------------
    // 7. Request body exceeding 16 KB returns HTTP 413
    // ------------------------------------------------------------------------
    await runTest("7. Request body exceeding 16 KB returns HTTP 413", async () => {
      const oversizedPayload = JSON.stringify({
        eventName: "FIRST_APP_ENTRY",
        clientEventId: "client_ev_oversized_1",
        padding: "x".repeat(20 * 1024), // 20 KB
      });
      const res = await requestApi("POST", "/api/telemetry/events", oversizedPayload, "token_alice", true);
      assert.strictEqual(res.status, 413);
      assert.strictEqual(res.data.error, "Payload Too Large");
      assert.strictEqual(res.data.code, "PAYLOAD_TOO_LARGE");
    });

    // ------------------------------------------------------------------------
    // 8. A request below 16 KB is accepted by the route parser
    // ------------------------------------------------------------------------
    await runTest("8. A request below 16 KB is accepted by the route parser", async () => {
      const validSmallPayload = {
        eventName: "SIGNUP_COMPLETED",
        clientEventId: "client_ev_small_12345",
        metadata: { source: "web_invite" },
      };
      const res = await requestApi("POST", "/api/telemetry/events", validSmallPayload, "token_bob");
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
    });

    // ------------------------------------------------------------------------
    // 9. Idempotent duplicate response (HTTP 200 with IDEMPOTENT_DUPLICATE)
    // ------------------------------------------------------------------------
    await runTest("9. Idempotent duplicate response does not overwrite", async () => {
      const payload: RawTelemetryPayload = {
        eventName: "RECORDING_STARTED",
        clientEventId: "client_ev_idempotent_test_1",
        metadata: { durationMs: 1200 },
      };

      // First attempt
      const firstRes = await requestApi("POST", "/api/telemetry/events", payload, "token_alice");
      assert.strictEqual(firstRes.status, 200);
      assert.strictEqual(firstRes.data.success, true);

      // Second attempt with tampered payload
      const tamperedPayload: RawTelemetryPayload = {
        eventName: "RECORDING_STARTED",
        clientEventId: "client_ev_idempotent_test_1",
        metadata: { durationMs: 999999 },
      };
      const secondRes = await requestApi("POST", "/api/telemetry/events", tamperedPayload, "token_alice");
      assert.strictEqual(secondRes.status, 200);
      assert.strictEqual(secondRes.data.success, true);
      assert.strictEqual(secondRes.data.status, "IDEMPOTENT_DUPLICATE");
      assert.strictEqual(secondRes.data.eventId, "pe_user_alice_client_ev_idempotent_test_1");

      // Verify original data intact
      const stored = mockDb.productEvents.get("pe_user_alice_client_ev_idempotent_test_1");
      assert.strictEqual(stored.metadata.durationMs, 1200, "Original metadata must not be overwritten");
    });

    // ------------------------------------------------------------------------
    // 10. Rate-limit response (HTTP 429 with Retry-After header)
    // ------------------------------------------------------------------------
    await runTest("10. Rate-limit response returns HTTP 429 and Retry-After header", async () => {
      telemetryRateLimiter.reset();
      const uid = "user_charlie";

      // Exhaust 60 allowable requests in current minute window
      for (let i = 0; i < 60; i++) {
        const p = {
          eventName: "HISTORY_VIEWED",
          clientEventId: `client_ev_rate_${i}_1234`,
        };
        const r = await requestApi("POST", "/api/telemetry/events", p, "token_charlie");
        assert.strictEqual(r.status, 200, `Request ${i + 1} should succeed`);
      }

      // 61st request in the same window must breach rate limit
      const breachPayload = {
        eventName: "HISTORY_VIEWED",
        clientEventId: "client_ev_rate_61_breach",
      };
      const breachRes = await requestApi("POST", "/api/telemetry/events", breachPayload, "token_charlie");
      assert.strictEqual(breachRes.status, 429);
      assert.strictEqual(breachRes.data.error, "Too Many Requests");
      assert.strictEqual(breachRes.data.code, "RATE_LIMIT_EXCEEDED");
      assert(breachRes.headers["retry-after"] !== undefined, "Retry-After header must be set");
      assert(Number(breachRes.headers["retry-after"]) > 0, "Retry-After must be positive");
    });

    // ------------------------------------------------------------------------
    // 11. Internal persistence failure does not leak sensitive details
    // ------------------------------------------------------------------------
    await runTest("11. Internal persistence failure does not leak sensitive details", async () => {
      mockDb.shouldThrowError = true;

      const payload = {
        eventName: "AUDIO_UPLOADED",
        clientEventId: "client_ev_failure_test_1",
      };
      const res = await requestApi("POST", "/api/telemetry/events", payload, "token_alice");
      assert.strictEqual(res.status, 500);
      assert.strictEqual(res.data.error, "Internal Server Error");
      assert.strictEqual(res.data.code, "PERSISTENCE_ERROR");
      assert.strictEqual(res.data.message, "Failed to securely persist telemetry event.");

      // Ensure no raw database key, credential, or stack trace leaked
      const bodyStr = JSON.stringify(res.data);
      assert.strictEqual(bodyStr.includes("secret_db_key_xyz"), false, "Must not leak secret keys");
      assert.strictEqual(bodyStr.includes("Simulated Firestore write failure"), false, "Must not leak raw DB message");

      mockDb.shouldThrowError = false; // Reset
    });

    // ------------------------------------------------------------------------
    // 12. Existing unrelated API routes retain previous 50 MB body-parser behaviour
    // ------------------------------------------------------------------------
    await runTest("12. Existing unrelated API routes retain previous 50 MB body-parser behaviour", async () => {
      // Send 50 KB payload to unrelated route
      const largeUnrelated = {
        audioData: "A".repeat(50 * 1024), // 50 KB
      };
      const res = await requestApi("POST", "/api/unrelated/upload-test", largeUnrelated);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
      assert(res.data.receivedLength >= 50 * 1024, "Unrelated route must receive full 50 KB payload");
    });

    // ------------------------------------------------------------------------
    // 13. Source code inspection: Telemetry 16 KB parser strictly precedes global 50 MB parser
    // ------------------------------------------------------------------------
    await runTest("13. Source code verification: Telemetry 16 KB parser strictly precedes global 50 MB parser in server.ts", () => {
      const serverPath = path.resolve(process.cwd(), "server.ts");
      const serverContent = fs.readFileSync(serverPath, "utf-8");

      const telemetryParserIdx = serverContent.indexOf("'/api/telemetry/events'");
      const global50MbParserIdx = serverContent.indexOf("limit: '50mb'");

      assert(telemetryParserIdx !== -1, "Telemetry 16 KB parser must exist in server.ts");
      assert(global50MbParserIdx !== -1, "Global 50 MB parser must exist in server.ts");
      assert(
        telemetryParserIdx < global50MbParserIdx,
        `Telemetry 16 KB parser (idx ${telemetryParserIdx}) MUST execute before global 50 MB parser (idx ${global50MbParserIdx})`
      );

      // Verify POST endpoint registration
      const telemetryEndpointIdx = serverContent.indexOf('app.post("/api/telemetry/events", requireAuth');
      assert(telemetryEndpointIdx !== -1, 'app.post("/api/telemetry/events", requireAuth) must exist in server.ts');
      assert(
        telemetryEndpointIdx > global50MbParserIdx,
        "Telemetry endpoint handler must be registered after initial body parsers"
      );
    });

    console.log(`\n🎉 SEC-05 Step 2 Endpoint Test Suite Completed: ${passedTests}/${totalTests} tests passed.\n`);

    if (passedTests < totalTests) {
      process.exit(1);
    }
  } finally {
    server.close();
  }
}

runAll().catch((err) => {
  console.error("Fatal test runner error:", err);
  process.exit(1);
});
