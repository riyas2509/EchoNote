/**
 * tests/test_ws2_09_teams_webhook_backend_redaction.ts
 *
 * EchoNote Workstream 2, Step 2.4B.6:
 * Comprehensive Backend Redaction, Encryption, and Safe Credential Merge Test Suite.
 *
 * Verified Invariants:
 * 1. Raw teamsWebhookUrl is classified as sensitive by containsSensitiveSecrets().
 * 2. Raw URL is redacted by sanitizeIntegrationConfig() with bullet mask.
 * 3. has_teamsWebhookUrl accurately signals credential presence.
 * 4. Neither administrators nor ordinary members receive the raw URL from GET endpoints.
 * 5. Raw submitted URL follows mandatory encryption path (HTTP 422 if key is missing, AES-256-GCM encrypted if configured).
 * 6. Legitimate masked round-trip display values preserve original encrypted credential.
 * 7. Arbitrary caller-supplied strings resembling masks (counterfeit masks) are rejected (HTTP 400).
 * 8. Unrelated integration updates or updates omitting teamsWebhookUrl preserve existing credentials.
 * 9. Legacy integration credential fields continue to behave identically.
 * 10. Audit utilities classify unencrypted legacy teamsWebhookUrl records as potential plaintext.
 */

import http from "http";
import express from "express";
import { AddressInfo } from "net";
import {
  SENSITIVE_INTEGRATION_FIELDS,
  sanitizeIntegrationConfig,
  containsSensitiveSecrets,
  maskSecretValue,
  isLegitimateSecretMask,
  resolveIntegrationSecretsForSave,
  encryptSecret,
  decryptSecret,
  isIntegrationEncryptionConfigured
} from "../lib/integrationSecurity.ts";
import { classifyIntegrationRecord } from "../scripts/audit-historical-integration-secrets.ts";

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${message}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${message}`);
  }
}

const TEST_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SAMPLE_RAW_TEAMS_URL = "https://outlook.office.com/webhook/5b94879b-1234-4567-89ab-cdef01234567/IncomingWebhook/abcdef123456/11223344-5566-7788-99aa-bbccddeeff00?sig=secretToken1234";
const SAMPLE_EXPECTED_MASK = maskSecretValue(SAMPLE_RAW_TEAMS_URL);

async function runTests() {
  console.log("================================================================================");
  console.log("🧪 RUNNING WS2-09: TEAMS WEBHOOK BACKEND REDACTION & SAFE MERGE TEST SUITE");
  console.log("================================================================================\n");

  // ---------------------------------------------------------------------------
  // SECTION 1: Sensitive Classification & Static Whitelist
  // ---------------------------------------------------------------------------
  console.log("--- Section 1: Sensitive Classification & Whitelist Membership ---");

  assert(
    SENSITIVE_INTEGRATION_FIELDS.has("teamsWebhookUrl"),
    "Case 1a: teamsWebhookUrl is present in authoritative SENSITIVE_INTEGRATION_FIELDS set"
  );

  assert(
    containsSensitiveSecrets({ teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL }),
    "Case 1b: containsSensitiveSecrets flags raw teamsWebhookUrl as sensitive"
  );

  assert(
    !containsSensitiveSecrets({ teamsWebhookUrl: SAMPLE_EXPECTED_MASK }),
    "Case 1c: containsSensitiveSecrets does NOT flag a masked bullet string as a new unencrypted secret"
  );

  assert(
    !containsSensitiveSecrets({ teamsWebhookUrl: "" }),
    "Case 1d: containsSensitiveSecrets ignores empty string"
  );

  // ---------------------------------------------------------------------------
  // SECTION 2: Sanitization & Masking Output
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 2: Sanitization & Masking Invariants ---");

  const sanitized = sanitizeIntegrationConfig({
    teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL,
    enabled: true,
    status: "connected"
  });

  assert(
    sanitized.has_teamsWebhookUrl === true,
    "Case 2a: sanitizeIntegrationConfig signals has_teamsWebhookUrl: true"
  );

  assert(
    sanitized.teamsWebhookUrl === SAMPLE_EXPECTED_MASK,
    `Case 2b: teamsWebhookUrl is replaced with bullet mask (${SAMPLE_EXPECTED_MASK})`
  );

  assert(
    !JSON.stringify(sanitized).includes("secretToken1234") &&
    !JSON.stringify(sanitized).includes("outlook.office.com") &&
    !JSON.stringify(sanitized).includes("5b94879b"),
    "Case 2c: Zero raw URL components, tokens, or signatures leak in sanitized output"
  );

  const sanitizedEmpty = sanitizeIntegrationConfig({ teamsWebhookUrl: "" });
  assert(
    sanitizedEmpty.has_teamsWebhookUrl === undefined && sanitizedEmpty.teamsWebhookUrl === undefined,
    "Case 2d: Empty teamsWebhookUrl does not produce phantom credentials"
  );

  // ---------------------------------------------------------------------------
  // SECTION 3: Legitimate vs Counterfeit Mask Authentication
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 3: Legitimate vs Counterfeit Mask Authentication ---");

  assert(
    isLegitimateSecretMask(SAMPLE_EXPECTED_MASK, SAMPLE_RAW_TEAMS_URL) === true,
    "Case 3a: isLegitimateSecretMask returns true for authentic mask matching stored raw secret"
  );

  assert(
    isLegitimateSecretMask("••••••••••••fake", SAMPLE_RAW_TEAMS_URL) === false,
    "Case 3b: isLegitimateSecretMask returns false when mask suffix differs from actual secret"
  );

  assert(
    isLegitimateSecretMask("••••bogus", SAMPLE_RAW_TEAMS_URL) === false,
    "Case 3c: isLegitimateSecretMask returns false for arbitrary caller-supplied bullet string"
  );

  assert(
    isLegitimateSecretMask(SAMPLE_EXPECTED_MASK, null) === false,
    "Case 3d: isLegitimateSecretMask returns false when no existing secret exists in store"
  );

  assert(
    isLegitimateSecretMask(SAMPLE_EXPECTED_MASK, "") === false,
    "Case 3e: isLegitimateSecretMask returns false when existing secret is empty string"
  );

  // ---------------------------------------------------------------------------
  // SECTION 4: Safe Credential Merge Unit Tests
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 4: Safe Credential Merge Unit Invariants ---");
  process.env.INTEGRATION_ENCRYPTION_KEY = TEST_KEY;

  // 4A: New raw secret requires encryption and sets hasNewSensitiveSecrets
  const resNew = resolveIntegrationSecretsForSave({
    incomingConfig: { teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL, enabled: true },
    existingData: {}
  });
  assert(
    resNew.hasNewSensitiveSecrets === true &&
    resNew.invalidMaskFields.length === 0 &&
    resNew.finalConfigToStore.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
    resNew.finalConfigToStore.has_teamsWebhookUrl === true &&
    resNew.secretsEncryptedPayload !== null,
    "Case 4a: resolveIntegrationSecretsForSave flags new raw secret, encrypts payload, and masks output"
  );

  // 4B: Legitimate mask preserves existing raw encrypted secret
  const existingEncrypted = encryptSecret(JSON.stringify({ teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL }));
  const resRoundTrip = resolveIntegrationSecretsForSave({
    incomingConfig: { teamsWebhookUrl: SAMPLE_EXPECTED_MASK, notes: "updated notes" },
    existingData: {
      config: { teamsWebhookUrl: SAMPLE_EXPECTED_MASK, has_teamsWebhookUrl: true },
      _encryptedSecrets: existingEncrypted
    }
  });
  assert(
    resRoundTrip.hasNewSensitiveSecrets === false &&
    resRoundTrip.invalidMaskFields.length === 0 &&
    resRoundTrip.mergedSecrets.teamsWebhookUrl === SAMPLE_RAW_TEAMS_URL &&
    resRoundTrip.finalConfigToStore.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
    resRoundTrip.finalConfigToStore.has_teamsWebhookUrl === true &&
    resRoundTrip.finalConfigToStore.notes === "updated notes",
    "Case 4b: Legitimate masked round-trip value preserves original decrypted secret without re-encryption"
  );

  // 4C: Counterfeit mask is flagged in invalidMaskFields
  const resCounterfeit = resolveIntegrationSecretsForSave({
    incomingConfig: { teamsWebhookUrl: "••••••••••••counterfeit99" },
    existingData: {
      config: { teamsWebhookUrl: SAMPLE_EXPECTED_MASK, has_teamsWebhookUrl: true },
      _encryptedSecrets: existingEncrypted
    }
  });
  assert(
    resCounterfeit.invalidMaskFields.includes("teamsWebhookUrl"),
    "Case 4c: Counterfeit mask string is identified in invalidMaskFields"
  );

  // 4D: Absent field in partial update preserves existing credential
  const resAbsent = resolveIntegrationSecretsForSave({
    incomingConfig: { enabled: false },
    existingData: {
      config: { teamsWebhookUrl: SAMPLE_EXPECTED_MASK, has_teamsWebhookUrl: true, zoomAccountId: "acc_1" },
      _encryptedSecrets: existingEncrypted
    }
  });
  assert(
    resAbsent.mergedSecrets.teamsWebhookUrl === SAMPLE_RAW_TEAMS_URL &&
    resAbsent.finalConfigToStore.has_teamsWebhookUrl === true &&
    resAbsent.finalConfigToStore.teamsWebhookUrl === SAMPLE_EXPECTED_MASK,
    "Case 4d: Absent field in unrelated update retains existing credential and has_teamsWebhookUrl flag"
  );

  // ---------------------------------------------------------------------------
  // SECTION 5: End-to-End Mock HTTP Endpoint Tests (Admin vs Member, GET & POST)
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 5: End-to-End API Route Redaction & Role Verification ---");

  const app = express();
  app.use(express.json());

  // In-memory Firestore mock store
  const mockDb = new Map<string, any>();

  // Mock authentication and role middlewares
  const mockAuth = (req: any, res: any, next: any) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: "Unauthorized" });
    if (authHeader === "Bearer token_admin") {
      req.user = { uid: "admin_uid", email: "admin@echonote.ai", role: "org_admin" };
      next();
    } else if (authHeader === "Bearer token_member") {
      req.user = { uid: "member_uid", email: "member@echonote.ai", role: "member" };
      next();
    } else {
      res.status(403).json({ error: "Forbidden" });
    }
  };

  const mockRequireRole = (role: string) => (req: any, res: any, next: any) => {
    if (role === "org_admin" && req.user.role !== "org_admin") {
      return res.status(403).json({ error: "Admin role required" });
    }
    next();
  };

  // 1. GET /api/organizations/:orgId/integrations
  app.get("/api/organizations/:orgId/integrations", mockAuth, (req, res) => {
    const { orgId } = req.params;
    const integrations: Record<string, any> = {};
    for (const [k, v] of mockDb.entries()) {
      if (k.startsWith(`orgs/${orgId}/integrations/`)) {
        const id = k.split("/").pop()!;
        integrations[id] = {
          id,
          enabled: v.enabled,
          status: v.status,
          config: sanitizeIntegrationConfig(v.config || {}),
          hasEncryptedSecrets: Boolean(v._secretsEncrypted)
        };
      }
    }
    res.json({ success: true, integrations });
  });

  // 2. GET /api/organizations/:orgId/integrations/:id
  app.get("/api/organizations/:orgId/integrations/:id", mockAuth, (req, res) => {
    const { orgId, id } = req.params;
    const doc = mockDb.get(`orgs/${orgId}/integrations/${id}`) || {};
    res.json({
      success: true,
      integration: {
        id,
        enabled: Boolean(doc.enabled),
        status: doc.status || "disconnected",
        config: sanitizeIntegrationConfig(doc.config || {})
      }
    });
  });

  // 3. POST /api/organizations/:orgId/integrations/:id
  app.post("/api/organizations/:orgId/integrations/:id", mockAuth, mockRequireRole("org_admin"), (req, res) => {
    const { orgId, id } = req.params;
    const { enabled, status, config } = req.body;
    const key = `orgs/${orgId}/integrations/${id}`;
    const existingData = mockDb.get(key) || {};

    const {
      hasNewSensitiveSecrets,
      invalidMaskFields,
      finalConfigToStore,
      secretsEncryptedPayload
    } = resolveIntegrationSecretsForSave({
      incomingConfig: config,
      existingData
    });

    if (invalidMaskFields.length > 0) {
      return res.status(400).json({
        error: "INVALID_MASKED_CREDENTIAL",
        message: `Invalid masked credential for fields: ${invalidMaskFields.join(", ")}`,
        fields: invalidMaskFields
      });
    }

    if (hasNewSensitiveSecrets && !isIntegrationEncryptionConfigured()) {
      return res.status(422).json({
        error: "ENCRYPTION_KEY_REQUIRED",
        message: "Server encryption key is missing"
      });
    }

    const record = {
      id,
      enabled: enabled !== undefined ? Boolean(enabled) : (existingData.enabled ?? true),
      status: status || "connected",
      config: sanitizeIntegrationConfig(finalConfigToStore),
      _secretsEncrypted: Boolean(secretsEncryptedPayload),
      _encryptedSecrets: secretsEncryptedPayload
    };

    mockDb.set(key, record);

    res.json({
      success: true,
      integration: {
        id,
        enabled: record.enabled,
        status: record.status,
        config: sanitizeIntegrationConfig(finalConfigToStore),
        hasEncryptedSecrets: Boolean(secretsEncryptedPayload)
      }
    });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const orgId = "org_alpha";

    // 5A: Posting raw secret without encryption key fails safely with 422
    delete process.env.INTEGRATION_ENCRYPTION_KEY;
    delete process.env.INTEGRATION_SECRET_KEY;

    const postNoKeyRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      method: "POST",
      headers: { Authorization: "Bearer token_admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        config: { teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL }
      })
    });
    const postNoKeyData = await postNoKeyRes.json();
    assert(
      postNoKeyRes.status === 422 && postNoKeyData.error === "ENCRYPTION_KEY_REQUIRED",
      "Case 5a: Posting raw teamsWebhookUrl without encryption key fails safely with HTTP 422"
    );

    // 5B: Posting raw secret WITH encryption key succeeds and encrypts
    process.env.INTEGRATION_ENCRYPTION_KEY = TEST_KEY;
    const postWithKeyRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      method: "POST",
      headers: { Authorization: "Bearer token_admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        config: { teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL }
      })
    });
    const postWithKeyData = await postWithKeyRes.json();
    assert(
      postWithKeyRes.status === 200 &&
      postWithKeyData.integration.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      postWithKeyData.integration.config.has_teamsWebhookUrl === true,
      "Case 5b: Admin posting raw teamsWebhookUrl succeeds and response contains bullet mask"
    );

    // 5C: Verify database storage holds ciphertext, not plaintext
    const storedDoc = mockDb.get(`orgs/${orgId}/integrations/teams`);
    assert(
      storedDoc &&
      storedDoc._secretsEncrypted === true &&
      typeof storedDoc._encryptedSecrets.ciphertext === "string" &&
      storedDoc.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      decryptSecret(storedDoc._encryptedSecrets).includes("secretToken1234"),
      "Case 5c: Database document stores encrypted ciphertext and decryptSecret recovers raw URL"
    );

    // 5D: Ordinary member querying GET list receives sanitized config (zero secret leak)
    const memberListRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations`, {
      headers: { Authorization: "Bearer token_member" }
    });
    const memberListData = await memberListRes.json();
    assert(
      memberListRes.status === 200 &&
      memberListData.integrations.teams.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      memberListData.integrations.teams.config.has_teamsWebhookUrl === true &&
      !JSON.stringify(memberListData).includes("secretToken1234"),
      "Case 5d: Ordinary member GET list receives sanitized teamsWebhookUrl with zero token exposure"
    );

    // 5E: Ordinary member querying single GET receives sanitized config (zero secret leak)
    const memberSingleRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      headers: { Authorization: "Bearer token_member" }
    });
    const memberSingleData = await memberSingleRes.json();
    assert(
      memberSingleRes.status === 200 &&
      memberSingleData.integration.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      memberSingleData.integration.config.has_teamsWebhookUrl === true &&
      !JSON.stringify(memberSingleData).includes("secretToken1234"),
      "Case 5e: Ordinary member GET single receives sanitized teamsWebhookUrl with zero token exposure"
    );

    // 5F: Admin querying GET receives identically sanitized config (admin does not receive raw secret)
    const adminGetRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      headers: { Authorization: "Bearer token_admin" }
    });
    const adminGetData = await adminGetRes.json();
    assert(
      adminGetRes.status === 200 &&
      adminGetData.integration.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      !JSON.stringify(adminGetData).includes("secretToken1234"),
      "Case 5f: Administrator GET also receives sanitized config (admin does not receive raw secret)"
    );

    // 5F: Submitting legitimate mask round-trip does NOT overwrite encrypted secret
    const postMaskRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      method: "POST",
      headers: { Authorization: "Bearer token_admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        config: { teamsWebhookUrl: SAMPLE_EXPECTED_MASK, customNote: "v2" }
      })
    });
    const postMaskData = await postMaskRes.json();
    const storedAfterRoundTrip = mockDb.get(`orgs/${orgId}/integrations/teams`);
    assert(
      postMaskRes.status === 200 &&
      postMaskData.integration.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      decryptSecret(storedAfterRoundTrip._encryptedSecrets).includes("secretToken1234"),
      "Case 5f: Submitting legitimate mask round-trip preserves stored encrypted raw secret"
    );

    // 5G: Submitting counterfeit mask is rejected with HTTP 400
    const postCounterfeitRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      method: "POST",
      headers: { Authorization: "Bearer token_admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        config: { teamsWebhookUrl: "••••••••••••counterfeit99" }
      })
    });
    const postCounterfeitData = await postCounterfeitRes.json();
    assert(
      postCounterfeitRes.status === 400 &&
      postCounterfeitData.error === "INVALID_MASKED_CREDENTIAL",
      "Case 5g: Submitting arbitrary caller-supplied string resembling a mask is rejected (HTTP 400)"
    );

    // 5H: Unrelated update omitting teamsWebhookUrl preserves credential
    const postUnrelatedRes = await fetch(`${baseUrl}/api/organizations/${orgId}/integrations/teams`, {
      method: "POST",
      headers: { Authorization: "Bearer token_admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: false,
        status: "disconnected"
      })
    });
    const storedAfterUnrelated = mockDb.get(`orgs/${orgId}/integrations/teams`);
    assert(
      postUnrelatedRes.status === 200 &&
      storedAfterUnrelated.enabled === false &&
      storedAfterUnrelated.config.teamsWebhookUrl === SAMPLE_EXPECTED_MASK &&
      decryptSecret(storedAfterUnrelated._encryptedSecrets).includes("secretToken1234"),
      "Case 5h: Unrelated update preserves existing Teams encrypted secret and masked configuration"
    );

  } finally {
    server.close();
  }

  // ---------------------------------------------------------------------------
  // SECTION 6: Audit Utility Classification
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 6: Audit Utility Legacy Plaintext Detection ---");

  // 6A: Document with unencrypted raw teamsWebhookUrl is classified as potential_plaintext
  const classificationPlaintext = classifyIntegrationRecord(
    "organizations/org_1/integrations/teams",
    {
      enabled: true,
      config: { teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL }
    }
  );
  assert(
    classificationPlaintext.status === "potential_plaintext" &&
    classificationPlaintext.detectedSensitiveFieldNames.includes("teamsWebhookUrl"),
    "Case 6a: classifyIntegrationRecord detects unencrypted historical teamsWebhookUrl as potential_plaintext"
  );

  // 6B: Document with masked teamsWebhookUrl and _secretsEncrypted is classified as encrypted
  const classificationEncrypted = classifyIntegrationRecord(
    "organizations/org_1/integrations/teams",
    {
      enabled: true,
      _secretsEncrypted: true,
      _encryptedSecrets: encryptSecret(JSON.stringify({ teamsWebhookUrl: SAMPLE_RAW_TEAMS_URL })),
      config: { teamsWebhookUrl: SAMPLE_EXPECTED_MASK, has_teamsWebhookUrl: true }
    }
  );
  assert(
    classificationEncrypted.status === "encrypted",
    "Case 6b: classifyIntegrationRecord classifies encrypted teamsWebhookUrl record as encrypted"
  );

  // ---------------------------------------------------------------------------
  // SUMMARY
  // ---------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log(`WS2-09 TEST SUMMARY: ${passed} passed, ${failed} failed (Total: ${passed + failed})`);
  console.log("================================================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
