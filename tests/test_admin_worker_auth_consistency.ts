/**
 * tests/test_admin_worker_auth_consistency.ts
 *
 * Deterministic Regression Test Suite for Internal Worker Authentication Consistency
 * & Canonical Wiring Verification
 *
 * Verifies:
 * 1. POST /api/admin/retention/purge-expired
 * 2. POST /api/admin/tasks/scan-overdue
 *
 * Requirements covered:
 * Accepted authentication paths:
 * 1. Correct x-cron-key with configured CRON_SECRET.
 * 2. Correct INTERNAL_WORKER_SECRET bearer token.
 * 3. Valid Google Scheduler OIDC token with correct issuer, audience, verified email, and authorized service-account identity.
 *
 * Rejected authentication paths:
 * 4. Missing credentials.
 * 5. Incorrect cron key.
 * 6. Incorrect internal worker secret.
 * 7. Firebase user ID token belonging to a platform administrator (strictly prohibited as worker credential).
 * 8. Firebase user ID token belonging to a non-admin user (strictly prohibited as worker credential).
 * 9. OIDC token with incorrect audience.
 * 10. OIDC token with unauthorized service-account identity.
 * 11. OIDC token with unverified email or invalid issuer, plus invalid nbf (future nbf, non-numeric nbf) across both routes.
 * 12. Worker authentication when the relevant credentials are unconfigured.
 *
 * No-side-effect assertions:
 * 13. Rejected authentication must not execute retention purge operations.
 * 14. Rejected authentication must not execute overdue task scanning or notification creation.
 * 15. Accepted authentication must reach the appropriate handler and preserve its existing validation behavior:
 *     - retentionDays parameter validation:
 *       - Require finite integer >= 1.
 *       - Reject Infinity, -Infinity, NaN, fractional, zero, negative, missing, malformed strings with HTTP 400.
 *       - maxBatch validation: ensure bounded batch (default 50, hard max 100, never unbounded).
 *     - projectId, evaluationDate, pageSize, dryRun validation, error handling.
 *
 * Canonical production wiring assertions:
 * 16. server.ts imports canonical helper authenticateInternalWorker from lib/adminWorkerRoutes.ts.
 * 17. Duplicate local helper implementation no longer exists in server.ts.
 * 18. Both admin routes use the canonical imported helper.
 * 19. Existing worker routes continue to use the canonical helper.
 * 20. Fails if production were changed back to a separate local implementation.
 */

import express from "express";
import http from "http";
import { AddressInfo } from "net";
import fs from "fs";
import path from "path";
import {
  authenticateInternalWorker,
  createRetentionPurgeHandler,
  createScanOverdueHandler,
  timingSafeStringCompare,
  MAX_RETENTION_DAYS
} from "../lib/adminWorkerRoutes.ts";

let passedCount = 0;
let failedCount = 0;

function assert(condition: boolean, id: string, description: string) {
  if (condition) {
    passedCount++;
    console.log(`  ✅ PASS [${id}]: ${description}`);
  } else {
    failedCount++;
    console.error(`  ❌ FAIL [${id}]: ${description}`);
    throw new Error(`Assertion failed: [${id}] ${description}`);
  }
}

// Configuration constants for testing
const TEST_CRON_SECRET = "super-secret-cron-key-123456789";
const TEST_WORKER_SECRET = "super-secret-internal-worker-bearer-987654321";
const TEST_OIDC_AUDIENCE = "https://echonote-api.a.run.app";
const TEST_SERVICE_ACCOUNT = "echonote-scheduler@my-project.iam.gserviceaccount.com";

// Deterministic in-memory Mock Firestore
function createMockDb() {
  const recordings: Array<{ id: string; deletedAt: string; [key: string]: any }> = [
    {
      id: "rec_expired_1",
      createdAt: "2015-01-01T00:00:00.000Z",
      deletedAt: new Date(Date.now() - 40 * 86400000).toISOString(),
      retentionUntil: new Date(Date.now() - 86400000).toISOString(),
      legalHold: false,
    },
    {
      id: "rec_expired_2",
      createdAt: "2015-01-01T00:00:00.000Z",
      deletedAt: new Date(Date.now() - 35 * 86400000).toISOString(),
      retentionUntil: new Date(Date.now() - 86400000).toISOString(),
      legalHold: false,
    },
    {
      id: "rec_recent",
      createdAt: new Date().toISOString(),
      deletedAt: new Date(Date.now() - 5 * 86400000).toISOString(),
      retentionUntil: new Date(Date.now() + 2922 * 86400000).toISOString(),
      legalHold: false,
    },
  ];

  let lastQueriedLimit = 0;
  let queryCount = 0;

  return {
    recordings,
    get lastQueriedLimit() {
      return lastQueriedLimit;
    },
    get queryCount() {
      return queryCount;
    },
    resetQueryCount() {
      queryCount = 0;
    },
    collection(name: string) {
      if (name === "recordings") {
        return {
          where(field: string, op: string, val: any) {
            return {
              limit(max: number) {
                lastQueriedLimit = max;
                return {
                  async get() {
                    queryCount++;
                    const filtered = recordings.filter(r => {
                      if (op === "!=") return r[field] !== val;
                      if (op === "==") return r[field] === val;
                      if (op === "<=") return typeof r[field] === "string" && r[field] <= val;
                      return true;
                    }).slice(0, max);
                    return {
                      docs: filtered.map(d => ({
                        id: d.id,
                        data: () => ({ ...d })
                      }))
                    };
                  }
                };
              }
            };
          }
        };
      }
      throw new Error(`Collection ${name} not supported in mock`);
    }
  };
}

async function runTests() {
  console.log("================================================================================");
  console.log("🛡️  PHASE 1 — INTERNAL WORKER AUTHENTICATION CONSISTENCY REGRESSION SUITE");
  console.log("================================================================================\n");

  // Track side-effect calls
  const purgeCalls: any[] = [];
  const scanCalls: any[] = [];

  const mockPurgeHelper = async (db: any, bucket: any, recData: any) => {
    purgeCalls.push({ recId: recData.id, recData });
  };

  const mockScanHelper = async (db: any, options: any) => {
    scanCalls.push({ options });
    return {
      scannedCount: 10,
      eligibleOverdueCount: 3,
      createdCount: 3,
      alreadyNotifiedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      evaluationDate: options.evaluationDate || "2026-11-21",
      durationMs: 45,
      details: [{ taskId: "task_1", status: "notified" }]
    };
  };

  // Deterministic mock OIDC verifier
  const mockOidcClient = {
    async verifyIdToken({ idToken, audience }: { idToken: string; audience: string }) {
      if (idToken === "token_valid_oidc") {
        return {
          getPayload: () => ({
            iss: "https://accounts.google.com",
            email: TEST_SERVICE_ACCOUNT,
            email_verified: true,
            aud: audience
          })
        };
      }
      if (idToken === "token_oidc_wrong_issuer") {
        return {
          getPayload: () => ({
            iss: "https://evil-issuer.com",
            email: TEST_SERVICE_ACCOUNT,
            email_verified: true,
            aud: audience
          })
        };
      }
      if (idToken === "token_oidc_unverified_email") {
        return {
          getPayload: () => ({
            iss: "https://accounts.google.com",
            email: TEST_SERVICE_ACCOUNT,
            email_verified: false,
            aud: audience
          })
        };
      }
      if (idToken === "token_oidc_wrong_sa") {
        return {
          getPayload: () => ({
            iss: "https://accounts.google.com",
            email: "unauthorized-sa@other-project.iam.gserviceaccount.com",
            email_verified: true,
            aud: audience
          })
        };
      }
      if (idToken === "token_oidc_future_nbf") {
        return {
          getPayload: () => ({
            iss: "https://accounts.google.com",
            email: TEST_SERVICE_ACCOUNT,
            email_verified: true,
            aud: audience,
            nbf: Math.floor(Date.now() / 1000) + 1000 // In the future beyond 300s clock skew
          })
        };
      }
      if (idToken === "token_oidc_invalid_nbf_type") {
        return {
          getPayload: () => ({
            iss: "https://accounts.google.com",
            email: TEST_SERVICE_ACCOUNT,
            email_verified: true,
            aud: audience,
            nbf: "not-a-number"
          })
        };
      }
      if (idToken === "token_oidc_wrong_audience") {
        if (audience !== "https://wrong-audience.com") {
          throw new Error("Audience mismatch");
        }
        return {
          getPayload: () => ({
            iss: "https://accounts.google.com",
            email: TEST_SERVICE_ACCOUNT,
            email_verified: true,
            aud: "https://wrong-audience.com"
          })
        };
      }
      throw new Error(`Invalid idToken: ${idToken}`);
    }
  };

  // Build the authenticator helper bound with test options
  const testWorkerAuthenticator = (req: express.Request) => {
    return authenticateInternalWorker(req, {
      cronSecret: TEST_CRON_SECRET,
      workerSecret: TEST_WORKER_SECRET,
      schedulerAudience: TEST_OIDC_AUDIENCE,
      schedulerServiceAccount: TEST_SERVICE_ACCOUNT,
      oidcClient: mockOidcClient as any
    });
  };

  // Create test express app
  const app = express();
  app.use(express.json());

  const mockDb = createMockDb();

  app.post(
    "/api/admin/retention/purge-expired",
    createRetentionPurgeHandler({
      db: mockDb,
      getBucket: () => ({}),
      purgeRecordingStorageAndDocs: mockPurgeHelper,
      authenticateWorker: testWorkerAuthenticator
    })
  );

  app.post(
    "/api/admin/tasks/scan-overdue",
    createScanOverdueHandler({
      db: mockDb,
      scanAndCreateOverdueNotifications: mockScanHelper,
      authenticateWorker: testWorkerAuthenticator
    })
  );

  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // ------------------------------------------------------------------------
    // Part 1: POST /api/admin/retention/purge-expired Tests
    // ------------------------------------------------------------------------
    console.log("--- PART 1: POST /api/admin/retention/purge-expired ---");

    // Path 1: Accepted - Correct x-cron-key
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({ retentionDays: 30, dryRun: true })
      });
      const data: any = await res.json();
      assert(res.status === 200, "RET_1A_STATUS", "Valid x-cron-key accepted with HTTP 200");
      assert(data.success === true && data.dryRun === true, "RET_1A_DRYRUN", "Dry run returns valid response structure");
      assert(purgeCalls.length === 0, "RET_1A_NO_PURGE", "Dry-run makes zero purge calls");
    }

    // Path 2: Accepted - Correct INTERNAL_WORKER_SECRET bearer token
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${TEST_WORKER_SECRET}`
        },
        body: JSON.stringify({ retentionDays: 30, dryRun: true })
      });
      assert(res.status === 200, "RET_2A_STATUS", "Valid INTERNAL_WORKER_SECRET accepted with HTTP 200");
    }

    // Path 3: Accepted - Valid Google Scheduler OIDC token
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_valid_oidc"
        },
        body: JSON.stringify({ retentionDays: 30, dryRun: true })
      });
      assert(res.status === 200, "RET_3A_STATUS", "Valid Scheduler OIDC token accepted with HTTP 200");
    }

    // Path 4: Rejected - Missing credentials
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_4_STATUS", "Missing credentials rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_4_NO_SIDE_EFFECT", "No purge operations executed on missing credentials");
    }

    // Path 5: Rejected - Incorrect cron key
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": "wrong_cron_key_value"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_5_STATUS", "Incorrect cron key rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_5_NO_SIDE_EFFECT", "No purge operations executed on wrong cron key");
    }

    // Path 6: Rejected - Incorrect internal worker secret
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer wrong_worker_secret_value"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_6_STATUS", "Incorrect internal worker secret rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_6_NO_SIDE_EFFECT", "No purge operations executed on wrong worker secret");
    }

    // Path 7: Rejected - Firebase user ID token belonging to platform administrator
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer firebase_id_token_platform_admin"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_7_STATUS", "Platform administrator Firebase user ID token rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_7_NO_SIDE_EFFECT", "No purge operations executed on platform admin ID token");
    }

    // Path 8: Rejected - Firebase user ID token belonging to non-admin user
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer firebase_id_token_regular_user"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_8_STATUS", "Non-admin Firebase user ID token rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_8_NO_SIDE_EFFECT", "No purge operations executed on non-admin ID token");
    }

    // Path 9: Rejected - OIDC token with incorrect audience
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_wrong_audience"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_9_STATUS", "OIDC token with incorrect audience rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_9_NO_SIDE_EFFECT", "No purge operations executed on wrong audience");
    }

    // Path 10: Rejected - OIDC token with unauthorized service-account identity
    {
      purgeCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_wrong_sa"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(res.status === 403, "RET_10_STATUS", "OIDC token with unauthorized service account rejected with HTTP 403");
      assert(purgeCalls.length === 0, "RET_10_NO_SIDE_EFFECT", "No purge operations executed on wrong service account");
    }

    // Path 11: Rejected - OIDC token with unverified email, invalid issuer, or invalid nbf
    {
      purgeCalls.length = 0;
      const resWrongIss = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_wrong_issuer"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(resWrongIss.status === 403, "RET_11A_STATUS", "OIDC token with invalid issuer rejected with HTTP 403");

      const resUnverified = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_unverified_email"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(resUnverified.status === 403, "RET_11B_STATUS", "OIDC token with unverified email rejected with HTTP 403");

      const resFutureNbf = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_future_nbf"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(resFutureNbf.status === 403, "RET_11C_STATUS", "OIDC token with future nbf beyond clock skew rejected with HTTP 403");

      const resInvalidNbf = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_invalid_nbf_type"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(resInvalidNbf.status === 403, "RET_11D_STATUS", "OIDC token with non-numeric nbf rejected with HTTP 403");

      assert(purgeCalls.length === 0, "RET_11_NO_SIDE_EFFECT", "No purge operations executed on invalid OIDC claims");
    }

    // Path 12: Rejected - Unconfigured credentials fail closed
    {
      const unconfiguredApp = express();
      unconfiguredApp.use(express.json());
      unconfiguredApp.post(
        "/api/admin/retention/purge-expired",
        createRetentionPurgeHandler({
          db: mockDb,
          getBucket: () => ({}),
          purgeRecordingStorageAndDocs: mockPurgeHelper,
          authenticateWorker: (req) => authenticateInternalWorker(req, {
            cronSecret: "",
            workerSecret: "",
            schedulerAudience: "",
            schedulerServiceAccount: ""
          })
        })
      );
      const unconfServer = unconfiguredApp.listen(0);
      const unconfPort = (unconfServer.address() as AddressInfo).port;

      purgeCalls.length = 0;
      const resUnconf = await fetch(`http://127.0.0.1:${unconfPort}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": "any_key",
          "Authorization": "Bearer any_token"
        },
        body: JSON.stringify({ retentionDays: 30 })
      });
      assert(resUnconf.status === 403, "RET_12_STATUS", "Unconfigured credentials fail closed with HTTP 403");
      assert(purgeCalls.length === 0, "RET_12_NO_SIDE_EFFECT", "No purge operations executed when credentials unconfigured");
      unconfServer.close();
    }

    // ------------------------------------------------------------------------
    // Path 15: Strengthened Retention Days & maxBatch Input Validation Tests
    // ------------------------------------------------------------------------
    console.log("\n--- Retention Days & maxBatch Input Validation (Strengthened) ---");
    {
      const invalidRetentionCases: Array<{ label: string; payload: any }> = [
        { label: "missing retentionDays", payload: {} },
        { label: "null retentionDays", payload: { retentionDays: null } },
        { label: "empty string retentionDays", payload: { retentionDays: "" } },
        { label: "whitespace string retentionDays", payload: { retentionDays: "   " } },
        { label: "string Infinity", payload: { retentionDays: "Infinity" } },
        { label: "string -Infinity", payload: { retentionDays: "-Infinity" } },
        { label: "Number.MAX_VALUE", payload: { retentionDays: Number.MAX_VALUE } },
        { label: "Number.MAX_SAFE_INTEGER", payload: { retentionDays: Number.MAX_SAFE_INTEGER } },
        { label: "extreme finite integer (1e9)", payload: { retentionDays: 1000000000 } },
        { label: "beyond MAX_RETENTION_DAYS (36501)", payload: { retentionDays: MAX_RETENTION_DAYS + 1 } },
        { label: "unsafe non-safe integer (Number.MAX_SAFE_INTEGER + 10)", payload: { retentionDays: Number.MAX_SAFE_INTEGER + 10 } },
        { label: "fractional retentionDays number (1.5)", payload: { retentionDays: 1.5 } },
        { label: "fractional retentionDays string ('30.5')", payload: { retentionDays: "30.5" } },
        { label: "alphanumeric string ('abc')", payload: { retentionDays: "abc" } },
        { label: "trailing characters ('12abc')", payload: { retentionDays: "12abc" } },
        { label: "leading characters ('abc12')", payload: { retentionDays: "abc12" } },
        { label: "zero retentionDays number (0)", payload: { retentionDays: 0 } },
        { label: "zero retentionDays string ('0')", payload: { retentionDays: "0" } },
        { label: "negative retentionDays number (-1)", payload: { retentionDays: -1 } },
        { label: "negative retentionDays string ('-10')", payload: { retentionDays: "-10" } },
        { label: "boolean retentionDays (true)", payload: { retentionDays: true } },
        { label: "array retentionDays ([30])", payload: { retentionDays: [30] } },
      ];

      for (const tc of invalidRetentionCases) {
        purgeCalls.length = 0;
        mockDb.resetQueryCount();
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cron-key": TEST_CRON_SECRET
          },
          body: JSON.stringify(tc.payload)
        });
        assert(res.status === 400, `RET_VAL_${tc.label.replace(/[^a-zA-Z0-9]/g, "_")}_400`, `Invalid ${tc.label} rejected with HTTP 400`);
        assert(purgeCalls.length === 0, `RET_VAL_${tc.label.replace(/[^a-zA-Z0-9]/g, "_")}_NO_PURGE`, `Zero purge calls executed for invalid ${tc.label}`);
        assert(mockDb.queryCount === 0, `RET_VAL_${tc.label.replace(/[^a-zA-Z0-9]/g, "_")}_NO_QUERY`, `Zero database queries executed for invalid ${tc.label}`);
      }

      // Valid integer retention days cases
      const validRetentionCases = [
        { label: "minimum valid integer (1)", val: 1 },
        { label: "standard integer (30)", val: 30 },
        { label: "standard integer string ('30')", val: "30" },
        { label: "large integer (365)", val: 365 },
        { label: "maximum supported integer (36500)", val: MAX_RETENTION_DAYS },
        { label: "string with optional plus ('+60')", val: "+60" },
      ];

      for (const vc of validRetentionCases) {
        purgeCalls.length = 0;
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cron-key": TEST_CRON_SECRET
          },
          body: JSON.stringify({ retentionDays: vc.val, dryRun: true })
        });
        assert(res.status === 200, `RET_VAL_VALID_${vc.label.replace(/[^a-zA-Z0-9]/g, "_")}`, `Valid retentionDays ${vc.label} returns HTTP 200`);
      }

      // Explicit cutoff timestamp sanity assertion
      {
        const cutoffMs = MAX_RETENTION_DAYS * 86400000;
        const threshold = Date.now() - cutoffMs;
        assert(Number.isFinite(cutoffMs) && Number.isFinite(threshold), "CUTOFF_FINITE_SANITY", "Cutoff timestamp for MAX_RETENTION_DAYS is strictly finite and not -Infinity");
      }

      // maxBatch bounded-batch guarantee tests
      // Case A: Negative maxBatch falls back safely to default 50 (query limit 100)
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: -1, dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_NEG_STATUS", "Negative maxBatch returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 100, "MAXBATCH_NEG_LIMIT", "Negative maxBatch falls back to default 50 (query limit 100)");
      }

      // Case B: Zero maxBatch falls back safely to default 50
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: 0, dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_ZERO_STATUS", "Zero maxBatch returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 100, "MAXBATCH_ZERO_LIMIT", "Zero maxBatch falls back to default 50 (query limit 100)");
      }

      // Case C: Malformed string maxBatch falls back safely to default 50
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: "abc", dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_MALFORMED_STATUS", "Malformed maxBatch returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 100, "MAXBATCH_MALFORMED_LIMIT", "Malformed maxBatch falls back to default 50 (query limit 100)");
      }

      // Case D: Fractional maxBatch falls back safely to default 50
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: 12.5, dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_FRACT_STATUS", "Fractional maxBatch returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 100, "MAXBATCH_FRACT_LIMIT", "Fractional maxBatch falls back to default 50 (query limit 100)");
      }

      // Case E: Excessively large maxBatch (1000) is capped at hard maximum 100 (query limit 200)
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: 1000, dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_LARGE_STATUS", "Excessive maxBatch returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 200, "MAXBATCH_LARGE_LIMIT", "Excessive maxBatch capped at hard maximum 100 (query limit 200)");
      }

      // Case F: Infinity maxBatch falls back safely to default 50
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: "Infinity", dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_INF_STATUS", "Infinity maxBatch returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 100, "MAXBATCH_INF_LIMIT", "Infinity maxBatch falls back to default 50 (query limit 100)");
      }

      // Case G: Explicit valid maxBatch (25) respected (query limit 50)
      {
        const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cron-key": TEST_CRON_SECRET },
          body: JSON.stringify({ retentionDays: 30, maxBatch: 25, dryRun: true })
        });
        assert(res.status === 200, "MAXBATCH_VALID_STATUS", "Valid maxBatch (25) returns HTTP 200");
        assert(mockDb.lastQueriedLimit === 50, "MAXBATCH_VALID_LIMIT", "Valid maxBatch (25) query limit is exactly 50");
      }

      // Case H: Real purge execution (dryRun: false) -> Executes purgeRecordingStorageAndDocs for candidate docs
      purgeCalls.length = 0;
      const resReal = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({ retentionDays: 30, dryRun: false })
      });
      const realData: any = await resReal.json();
      assert(resReal.status === 200, "RET_REAL_STATUS", "Real purge execution returns HTTP 200 OK");
      assert(realData.dryRun === false, "RET_REAL_DRYRUN_FLAG", "dryRun is false in response");
      assert(realData.purgedCount === 2, "RET_REAL_PURGED_COUNT", "2 expired documents purged");
      assert(purgeCalls.length === 2, "RET_REAL_SIDE_EFFECTS", "purgeRecordingStorageAndDocs called exactly twice for expired items");
      assert(purgeCalls[0].recId === "rec_expired_1", "RET_REAL_REC_1", "First purged recording matches");
      assert(purgeCalls[1].recId === "rec_expired_2", "RET_REAL_REC_2", "Second purged recording matches");
    }

    // ------------------------------------------------------------------------
    // Part 2: POST /api/admin/tasks/scan-overdue Tests
    // ------------------------------------------------------------------------
    console.log("\n--- PART 2: POST /api/admin/tasks/scan-overdue ---");

    // Path 1: Accepted - Correct x-cron-key
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({ dryRun: true })
      });
      const data: any = await res.json();
      assert(res.status === 200, "SCAN_1A_STATUS", "Valid x-cron-key accepted with HTTP 200");
      assert(data.success === true && data.dryRun === true, "SCAN_1A_PAYLOAD", "Scan result returns valid payload");
      assert(scanCalls.length === 1, "SCAN_1A_CALLED", "scanAndCreateOverdueNotifications called once");
    }

    // Path 2: Accepted - Correct INTERNAL_WORKER_SECRET bearer token
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${TEST_WORKER_SECRET}`
        },
        body: JSON.stringify({ dryRun: true })
      });
      assert(res.status === 200, "SCAN_2A_STATUS", "Valid INTERNAL_WORKER_SECRET accepted with HTTP 200");
      assert(scanCalls.length === 1, "SCAN_2A_CALLED", "scanAndCreateOverdueNotifications called once");
    }

    // Path 3: Accepted - Valid Google Scheduler OIDC token
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_valid_oidc"
        },
        body: JSON.stringify({ dryRun: true })
      });
      assert(res.status === 200, "SCAN_3A_STATUS", "Valid Scheduler OIDC token accepted with HTTP 200");
      assert(scanCalls.length === 1, "SCAN_3A_CALLED", "scanAndCreateOverdueNotifications called once");
    }

    // Path 4: Rejected - Missing credentials
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_4_STATUS", "Missing credentials rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_4_NO_SIDE_EFFECT", "No scan operations executed on missing credentials");
    }

    // Path 5: Rejected - Incorrect cron key
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": "bad_cron_secret"
        },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_5_STATUS", "Incorrect cron key rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_5_NO_SIDE_EFFECT", "No scan operations executed on wrong cron key");
    }

    // Path 6: Rejected - Incorrect internal worker secret
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer bad_internal_worker_secret"
        },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_6_STATUS", "Incorrect internal worker secret rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_6_NO_SIDE_EFFECT", "No scan operations executed on wrong worker secret");
    }

    // Path 7: Rejected - Firebase user ID token belonging to platform administrator
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer firebase_id_token_platform_admin"
        },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_7_STATUS", "Platform admin Firebase user ID token rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_7_NO_SIDE_EFFECT", "No scan operations executed on platform admin ID token");
    }

    // Path 8: Rejected - Firebase user ID token belonging to non-admin user
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer firebase_id_token_regular_user"
        },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_8_STATUS", "Non-admin Firebase user ID token rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_8_NO_SIDE_EFFECT", "No scan operations executed on non-admin ID token");
    }

    // Path 9: Rejected - OIDC token with incorrect audience
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_wrong_audience"
        },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_9_STATUS", "OIDC token with incorrect audience rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_9_NO_SIDE_EFFECT", "No scan operations executed on wrong audience");
    }

    // Path 10: Rejected - OIDC token with unauthorized service-account identity
    {
      scanCalls.length = 0;
      const res = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_wrong_sa"
        },
        body: JSON.stringify({})
      });
      assert(res.status === 403, "SCAN_10_STATUS", "OIDC token with unauthorized service account rejected with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_10_NO_SIDE_EFFECT", "No scan operations executed on wrong service account");
    }

    // Path 11: Rejected - OIDC token with unverified email, invalid issuer, or invalid nbf
    {
      scanCalls.length = 0;
      const resWrongIss = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_wrong_issuer"
        },
        body: JSON.stringify({})
      });
      assert(resWrongIss.status === 403, "SCAN_11A_STATUS", "OIDC token with invalid issuer rejected with HTTP 403");

      const resUnverified = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_unverified_email"
        },
        body: JSON.stringify({})
      });
      assert(resUnverified.status === 403, "SCAN_11B_STATUS", "OIDC token with unverified email rejected with HTTP 403");

      const resFutureNbf = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_future_nbf"
        },
        body: JSON.stringify({})
      });
      assert(resFutureNbf.status === 403, "SCAN_11C_STATUS", "OIDC token with future nbf beyond clock skew rejected with HTTP 403");

      const resInvalidNbf = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer token_oidc_invalid_nbf_type"
        },
        body: JSON.stringify({})
      });
      assert(resInvalidNbf.status === 403, "SCAN_11D_STATUS", "OIDC token with non-numeric nbf rejected with HTTP 403");

      assert(scanCalls.length === 0, "SCAN_11_NO_SIDE_EFFECT", "No scan operations executed on invalid OIDC claims");
    }

    // Path 12: Rejected - Unconfigured credentials fail closed
    {
      const unconfiguredApp = express();
      unconfiguredApp.use(express.json());
      unconfiguredApp.post(
        "/api/admin/tasks/scan-overdue",
        createScanOverdueHandler({
          db: mockDb,
          scanAndCreateOverdueNotifications: mockScanHelper,
          authenticateWorker: (req) => authenticateInternalWorker(req, {
            cronSecret: "",
            workerSecret: "",
            schedulerAudience: "",
            schedulerServiceAccount: ""
          })
        })
      );
      const unconfServer = unconfiguredApp.listen(0);
      const unconfPort = (unconfServer.address() as AddressInfo).port;

      scanCalls.length = 0;
      const resUnconf = await fetch(`http://127.0.0.1:${unconfPort}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": "any_key",
          "Authorization": "Bearer any_token"
        },
        body: JSON.stringify({})
      });
      assert(resUnconf.status === 403, "SCAN_12_STATUS", "Unconfigured credentials fail closed with HTTP 403");
      assert(scanCalls.length === 0, "SCAN_12_NO_SIDE_EFFECT", "No scan operations executed when credentials unconfigured");
      unconfServer.close();
    }

    // Path 15: Scan overdue business validation & parameter preservation
    {
      // Invalid projectId (empty string) -> 400
      const resBadProject = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({ projectId: "   " })
      });
      assert(resBadProject.status === 400, "SCAN_15A_STATUS", "Empty projectId returns HTTP 400 Bad Request");

      // Invalid evaluationDate format -> 400
      const resBadDate = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({ evaluationDate: "not-a-valid-date" })
      });
      assert(resBadDate.status === 400, "SCAN_15B_STATUS", "Invalid evaluationDate format returns HTTP 400 Bad Request");

      // Invalid pageSize (< 1) -> 400
      const resBadPage = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({ pageSize: 0 })
      });
      assert(resBadPage.status === 400, "SCAN_15C_STATUS", "Zero pageSize returns HTTP 400 Bad Request");

      // Valid parameters passed cleanly to scanAndCreateOverdueNotifications
      scanCalls.length = 0;
      const resValid = await fetch(`${baseUrl}/api/admin/tasks/scan-overdue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cron-key": TEST_CRON_SECRET
        },
        body: JSON.stringify({
          projectId: "proj_alpha",
          evaluationDate: "2026-11-25",
          pageSize: 250,
          dryRun: false
        })
      });
      const validData: any = await resValid.json();
      assert(resValid.status === 200, "SCAN_15D_STATUS", "Valid scan parameters return HTTP 200 OK");
      assert(validData.scannedCount === 10, "SCAN_15D_SCANNED", "Returns scan result counts");
      assert(scanCalls.length === 1, "SCAN_15D_CALL_COUNT", "Scanner called exactly once");
      assert(scanCalls[0].options.projectId === "proj_alpha", "SCAN_15D_PROJ", "projectId passed to service");
      assert(scanCalls[0].options.evaluationDate === "2026-11-25", "SCAN_15D_EVAL_DATE", "evaluationDate passed to service");
      assert(scanCalls[0].options.pageSize === 250, "SCAN_15D_PAGE_SIZE", "pageSize passed to service");
      assert(scanCalls[0].options.dryRun === false, "SCAN_15D_DRY_RUN", "dryRun passed to service");
    }

    // ------------------------------------------------------------------------
    // Part 3: Canonical Production server.ts Static Wiring Verification
    // ------------------------------------------------------------------------
    console.log("\n--- PART 3: Canonical Production server.ts Static Wiring Verification ---");
    {
      const serverPath = path.resolve(process.cwd(), "server.ts");
      const serverSource = fs.readFileSync(serverPath, "utf-8");

      // 16A: server.ts imports the canonical authenticateInternalWorker, createRetentionPurgeHandler, and createScanOverdueHandler
      const hasCanonicalImport = /import\s*\{[^}]*authenticateInternalWorker[^}]*createRetentionPurgeHandler[^}]*createScanOverdueHandler[^}]*\}\s*from\s*["']\.\/lib\/adminWorkerRoutes(?:\.ts)?["']/.test(serverSource);
      assert(hasCanonicalImport, "WIRING_16A_CANONICAL_IMPORT", "server.ts imports canonical authenticateInternalWorker and handlers from ./lib/adminWorkerRoutes.ts");

      // 16B: server.ts does NOT define a local duplicate function authenticateInternalWorker
      const hasLocalDuplicateHelper = /(?:async\s+function|function)\s+authenticateInternalWorker\s*\(/.test(serverSource);
      assert(!hasLocalDuplicateHelper, "WIRING_16B_NO_LOCAL_DUPLICATE_HELPER", "server.ts does NOT contain a duplicate local authenticateInternalWorker function definition");

      // 16C: server.ts does NOT contain local oidcClient instance
      const hasLocalOidcClient = /const\s+oidcClient\s*=\s*new\s+OAuth2Client/.test(serverSource);
      assert(!hasLocalOidcClient, "WIRING_16C_NO_LOCAL_OIDC_CLIENT", "server.ts does NOT contain duplicate local oidcClient");

      // 16D: server.ts registers POST /api/admin/retention/purge-expired using canonical authenticateInternalWorker
      const hasRetentionRoute = /app\.post\(\s*["']\/api\/admin\/retention\/purge-expired["']\s*,\s*createRetentionPurgeHandler\(\s*\{[^}]*authenticateWorker:\s*authenticateInternalWorker[^}]*\}\s*\)\s*\)/.test(serverSource);
      assert(hasRetentionRoute, "WIRING_16D_RETENTION_ROUTE", "server.ts registers POST /api/admin/retention/purge-expired with canonical authenticateWorker: authenticateInternalWorker");

      // 16E: server.ts registers POST /api/admin/tasks/scan-overdue using canonical authenticateInternalWorker
      const hasScanRoute = /app\.post\(\s*["']\/api\/admin\/tasks\/scan-overdue["']\s*,\s*createScanOverdueHandler\(\s*\{[^}]*authenticateWorker:\s*authenticateInternalWorker[^}]*\}\s*\)\s*\)/.test(serverSource);
      assert(hasScanRoute, "WIRING_16E_SCAN_ROUTE", "server.ts registers POST /api/admin/tasks/scan-overdue with canonical authenticateWorker: authenticateInternalWorker");

      // 16F: Existing worker routes continue to receive canonical authenticateInternalWorker
      const hasRecurringWorkerRegistration = /registerRecurringWorkerRoutes\(\s*app\s*,\s*db\s*,\s*recurringStorageBucket\s*,\s*authenticateInternalWorker\s*\)/.test(serverSource);
      assert(hasRecurringWorkerRegistration, "WIRING_16F_RECURRING_WORKER", "server.ts passes canonical authenticateInternalWorker to registerRecurringWorkerRoutes");

      const hasReportDeliveryRegistration = /registerReportDeliveryRoutes\(\s*app\s*,\s*db\s*,\s*recurringStorageBucket\s*,\s*authenticateInternalWorker\s*\)/.test(serverSource);
      assert(hasReportDeliveryRegistration, "WIRING_16G_REPORT_DELIVERY", "server.ts passes canonical authenticateInternalWorker to registerReportDeliveryRoutes");

      // 16H: Existing internal routes continue to call canonical authenticateInternalWorker
      const hasProcessJobsRoute = /app\.post\(\s*["']\/api\/internal\/tracking\/process-jobs["'][\s\S]{1,250}?await\s+authenticateInternalWorker\(req\)/.test(serverSource);
      assert(hasProcessJobsRoute, "WIRING_16H_PROCESS_JOBS", "server.ts calls canonical authenticateInternalWorker in /api/internal/tracking/process-jobs");

      const hasRecoverStaleRoute = /app\.post\(\s*["']\/api\/internal\/notifications\/recover-stale-dispatches["'][\s\S]{1,250}?await\s+authenticateInternalWorker\(req\)/.test(serverSource);
      assert(hasRecoverStaleRoute, "WIRING_16I_RECOVER_STALE", "server.ts calls canonical authenticateInternalWorker in /api/internal/notifications/recover-stale-dispatches");

      const hasDispatchRoute = /app\.post\(\s*["']\/api\/internal\/notifications\/dispatch["'][\s\S]{1,250}?await\s+authenticateInternalWorker\(req\)/.test(serverSource);
      assert(hasDispatchRoute, "WIRING_16J_DISPATCH", "server.ts calls canonical authenticateInternalWorker in /api/internal/notifications/dispatch");

      const hasSweepRoute = /app\.post\(\s*["']\/api\/internal\/tracking\/sweep["'][\s\S]{1,250}?await\s+authenticateInternalWorker\(req\)/.test(serverSource);
      assert(hasSweepRoute, "WIRING_16K_SWEEP", "server.ts calls canonical authenticateInternalWorker in /api/internal/tracking/sweep");

      // 16L: Neither admin endpoint has legacy inline Firebase token fallback
      const hasLegacyRetentionAdminCheck = /app\.post\(\s*["']\/api\/admin\/retention\/purge-expired["'][^)]*admin\.auth\(\)\.verifyIdToken/.test(serverSource);
      assert(!hasLegacyRetentionAdminCheck, "WIRING_16L_NO_LEGACY_RETENTION", "server.ts does not contain legacy admin.auth().verifyIdToken in retention route");

      const hasLegacyScanAdminCheck = /app\.post\(\s*["']\/api\/admin\/tasks\/scan-overdue["'][^)]*admin\.auth\(\)\.verifyIdToken/.test(serverSource);
      assert(!hasLegacyScanAdminCheck, "WIRING_16M_NO_LEGACY_SCAN", "server.ts does not contain legacy admin.auth().verifyIdToken in scan route");

      // 16N: Stale comment regarding Firebase Admin fallback is removed
      const hasStaleComment = /proceed\s+to\s+Firebase\s+Admin\s+fallback/i.test(serverSource);
      assert(!hasStaleComment, "WIRING_16N_NO_STALE_COMMENT", "server.ts does not contain misleading 'proceed to Firebase Admin fallback' comment");

      // 16O: Obsolete caller-identity check removed
      const hasObsoleteCallerBranch = /authenticatedCaller\s*&&\s*!authenticatedCaller\.platform_admin/.test(serverSource);
      assert(!hasObsoleteCallerBranch, "WIRING_16O_NO_OBSOLETE_BRANCH", "server.ts does not contain obsolete authenticatedCaller project authorization branch");
    }

    console.log("\n================================================================================");
    console.log(`🎉 TEST SUMMARY: ${passedCount} PASSED, ${failedCount} FAILED`);
    console.log("================================================================================\n");

  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
