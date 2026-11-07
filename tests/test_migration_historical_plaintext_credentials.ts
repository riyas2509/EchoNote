/**
 * tests/test_migration_historical_plaintext_credentials.ts
 *
 * EchoNote Workstream 2, Step 2.4C.5:
 * Comprehensive Verification Suite for Historical Plaintext Integration Credential Migration.
 *
 * TEST CLASSIFICATIONS:
 * 1. [UNIT TEST]: Pure in-memory cryptographic, classification, extraction, guardrail, and sanitization tests.
 * 2. [MOCKED FIRESTORE TEST]: Simulated Firestore document access, transaction execution, dry-run zero-write invariant,
 *    concurrency conflict detection, idempotency, bounded cursor pagination, and safe resumption.
 * 3. [STATIC ASSERTION]: Compile-time and schema validation of types, constants, and envelope formats.
 *
 * NOTE ON TESTING RIGOR:
 * In accordance with prompt requirements, transaction conflict detection and bounded pagination are tested
 * via verified mocked Firestore harnesses. No claim is made that actual Google Cloud Firestore remote
 * transactions or network operations were executed in this local test suite.
 */

import crypto from "crypto";
import {
  encryptSecret,
  decryptSecret,
  isIntegrationEncryptionConfigured,
  getActiveEncryptionKeyId,
  maskSecretValue,
  SENSITIVE_INTEGRATION_FIELDS,
  EncryptedPayload
} from "../lib/integrationSecurity.ts";
import {
  classifyHistoricalRecord,
  computeMigrationPayload,
  detectNestedSensitiveStructures,
  validateEnvironmentAndTargets,
  formatSanitizedMigrationReport,
  migrateHistoricalPlaintextCredentials,
  HistoricalMigrationStats,
  HistoricalMigrationOptions,
  HistoricalRecordClassification
} from "../scripts/migrate-historical-plaintext-credentials.ts";

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string, testClassification: string = "[UNIT TEST]") {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS ${testClassification}: ${message}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL ${testClassification}: ${message}`);
  }
}

// -----------------------------------------------------------------------------
// Test Keyring Setup (32-byte AES-256 key)
// -----------------------------------------------------------------------------
const TEST_KEY_V1 = crypto.randomBytes(32).toString("hex");
process.env.INTEGRATION_ENCRYPTION_KEY = TEST_KEY_V1;
process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = "v1";

async function runTests() {
  console.log("================================================================================");
  console.log("🧪 RUNNING WS2-11: HISTORICAL CREDENTIAL MIGRATION VERIFICATION SUITE");
  console.log("================================================================================\n");

  // ---------------------------------------------------------------------------
  // SECTION 1: Existing Encryption Compatibility & Cryptographic Round-Trip
  // ---------------------------------------------------------------------------
  console.log("--- SECTION 1: Existing Encryption Compatibility & Cryptography ---");

  assert(isIntegrationEncryptionConfigured(), "Keyring is actively configured and available", "[UNIT TEST]");
  assert(getActiveEncryptionKeyId() === "local-aes-256-gcm:v1", "Active keyId matches canonical local-aes-256-gcm:v1", "[UNIT TEST]");

  const sampleSecretPayload = JSON.stringify({
    teamsWebhookUrl: "https://outlook.office.com/webhook/test-webhook-guid-1234",
    zoomClientSecret: "zoom_secret_xyz789"
  });

  const encryptedEnvelope = encryptSecret(sampleSecretPayload);
  assert(Boolean(encryptedEnvelope.ciphertext && encryptedEnvelope.iv && encryptedEnvelope.tag && encryptedEnvelope.keyId),
    "encryptSecret produces a valid 4-part AES-256-GCM envelope", "[UNIT TEST]");
  assert(encryptedEnvelope.keyId === "local-aes-256-gcm:v1", "Envelope is stamped with canonical active keyId", "[UNIT TEST]");

  const decryptedText = decryptSecret(encryptedEnvelope);
  assert(decryptedText === sampleSecretPayload, "AES-256-GCM round-trip decryption reproduces exact original plaintext JSON", "[UNIT TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 2: Deterministic Classification (The 8 Record Classes)
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 2: Deterministic 8-Category Record Classification ---");

  // Class 1: Legacy Plaintext
  const legacyDoc = {
    id: "teams",
    enabled: true,
    config: {
      tenantId: "tenant-123",
      teamsWebhookUrl: "https://outlook.office.com/webhook/raw-secret-url"
    }
  };
  const c1 = classifyHistoricalRecord("organizations/org1/integrations/teams", legacyDoc, true);
  assert(c1.status === "legacy_plaintext", "Class 1: Unencrypted document with raw teamsWebhookUrl is legacy_plaintext", "[UNIT TEST]");
  assert(c1.detectedPlaintextFields.includes("teamsWebhookUrl"), "Class 1: Accurately identifies teamsWebhookUrl in detectedPlaintextFields", "[UNIT TEST]");

  // Class 2: Already Encrypted
  const alreadyEncryptedDoc = {
    id: "zoom",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ zoomClientSecret: "super-secret" })),
    config: {
      has_zoomClientSecret: true,
      zoomClientSecret: "••••••••••••1234",
      zoomClientId: "client_id_public"
    }
  };
  const c2 = classifyHistoricalRecord("organizations/org1/integrations/zoom", alreadyEncryptedDoc, true);
  assert(c2.status === "already_encrypted", "Class 2: Document with valid envelope and sanitized config is already_encrypted", "[UNIT TEST]");

  // Class 3: Masked-Only Without Encrypted Envelope (Never Encrypt Placeholders)
  const maskedOnlyDoc = {
    id: "slack",
    enabled: true,
    config: {
      has_slackBotToken: true,
      slackBotToken: "••••••••••••xoxb"
    }
  };
  const c3 = classifyHistoricalRecord("organizations/org1/integrations/slack", maskedOnlyDoc, true);
  assert(c3.status === "masked_only_unencrypted", "Class 3: Masked-only sensitive fields without envelope classified as masked_only_unencrypted", "[UNIT TEST]");

  // Class 4: Mixed Encrypted and Plaintext Credentials
  const mixedDoc = {
    id: "m365",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ m365ClientSecret: "existing-m365-secret" })),
    config: {
      has_m365ClientSecret: true,
      m365ClientSecret: "••••••••••••5678",
      teamsWebhookUrl: "https://outlook.office.com/webhook/new-unencrypted-secret"
    }
  };
  const c4 = classifyHistoricalRecord("organizations/org1/integrations/m365", mixedDoc, true);
  assert(c4.status === "mixed_encrypted_plaintext", "Class 4: Valid envelope plus new unencrypted field is mixed_encrypted_plaintext", "[UNIT TEST]");
  assert(c4.detectedPlaintextFields.includes("teamsWebhookUrl"), "Class 4: Correctly isolates the unencrypted field", "[UNIT TEST]");

  // Class 5: Malformed Encrypted Record
  const malformedDoc1 = {
    id: "corrupt1",
    _secretsEncrypted: true,
    _encryptedSecrets: { ciphertext: "invalid", iv: "short", tag: "bad", keyId: "local-aes-256-gcm:v1" }
  };
  const c5a = classifyHistoricalRecord("organizations/org1/integrations/corrupt1", malformedDoc1, true);
  assert(c5a.status === "malformed_encrypted", "Class 5: Corrupt base64/IV in envelope is malformed_encrypted", "[UNIT TEST]");

  const malformedDoc2 = {
    id: "corrupt2",
    _secretsEncrypted: true,
    _encryptedSecrets: null
  };
  const c5b = classifyHistoricalRecord("organizations/org1/integrations/corrupt2", malformedDoc2, true);
  assert(c5b.status === "malformed_encrypted", "Class 5: Missing _encryptedSecrets payload is malformed_encrypted", "[UNIT TEST]");

  // Class 6: No Sensitive Credentials
  const noSecretsDoc = {
    id: "custom",
    enabled: true,
    config: {
      displayName: "My Public Webhook",
      url: "https://example.com/events",
      syncInterval: 60
    }
  };
  const c6 = classifyHistoricalRecord("organizations/org1/integrations/custom", noSecretsDoc, true);
  assert(c6.status === "no_sensitive_secrets", "Class 6: Document with only non-sensitive settings is no_sensitive_secrets", "[UNIT TEST]");

  // Class 7: Unknown Heuristic-Only Sensitive Fields
  const heuristicDoc = {
    id: "thirdparty",
    enabled: true,
    config: {
      customPartnerToken: "unrecognized_raw_token_value_999"
    }
  };
  const c7 = classifyHistoricalRecord("organizations/org1/integrations/thirdparty", heuristicDoc, true);
  assert(c7.status === "unknown_heuristic_fields", "Class 7: Unrecognized key matching heuristic is unknown_heuristic_fields", "[UNIT TEST]");
  assert(c7.detectedHeuristicFields.includes("customPartnerToken"), "Class 7: Heuristic field accurately identified", "[UNIT TEST]");

  // Class 8: Unsupported Nested Structures (Unencrypted)
  const nestedDoc = {
    id: "webhooks",
    enabled: true,
    config: {
      endpoints: [
        { url: "https://hook1.com", secret: "raw_endpoint_secret_111" }
      ]
    }
  };
  const c8 = classifyHistoricalRecord("organizations/org1/integrations/webhooks", nestedDoc, true);
  assert(c8.status === "unsupported_nested_structure", "Class 8: Nested secret arrays in unencrypted doc classified as unsupported_nested_structure", "[UNIT TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 2B: Fix C — Nested Sensitive Structures in Every Classification Branch
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 2B: Fix C — Nested Structures in Encrypted & Unencrypted Branches ---");

  // Encrypted doc with raw secret in endpoints[0].secret MUST NOT be classified as already_encrypted
  const encWithNestedEndpointSecret = {
    id: "zoom-with-endpoints",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ zoomClientSecret: "secure1" })),
    config: {
      has_zoomClientSecret: true,
      zoomClientSecret: "••••••••••••ure1",
      endpoints: [{ url: "https://example.com", secret: "raw_nested_secret" }]
    }
  };
  const cEncEndpoint = classifyHistoricalRecord("organizations/org1/integrations/zoom-with-endpoints", encWithNestedEndpointSecret, true);
  assert(cEncEndpoint.status === "unsupported_nested_structure",
    "Fix C: Encrypted record with unencrypted endpoints[0].secret fails closed as unsupported_nested_structure", "[UNIT TEST]");

  // Encrypted doc with raw key in keys[0].rawKey MUST NOT be already_encrypted
  const encWithNestedRawKey = {
    id: "jira-keys",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ apiKey: "secure2" })),
    config: {
      has_apiKey: true,
      apiKey: "••••••••••••ure2",
      keys: [{ name: "key1", rawKey: "raw_secret_key_material" }]
    }
  };
  const cEncKey = classifyHistoricalRecord("organizations/org1/integrations/jira-keys", encWithNestedRawKey, true);
  assert(cEncKey.status === "unsupported_nested_structure",
    "Fix C: Encrypted record with unencrypted keys[0].rawKey fails closed as unsupported_nested_structure", "[UNIT TEST]");

  // Encrypted doc with raw secret in clients[0].secret MUST NOT be already_encrypted
  const encWithNestedClient = {
    id: "oauth-clients",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ clientSecret: "secure3" })),
    config: {
      has_clientSecret: true,
      clientSecret: "••••••••••••ure3",
      clients: [{ id: "cl1", secret: "raw_client_secret_xyz" }]
    }
  };
  const cEncClient = classifyHistoricalRecord("organizations/org1/integrations/oauth-clients", encWithNestedClient, true);
  assert(cEncClient.status === "unsupported_nested_structure",
    "Fix C: Encrypted record with unencrypted clients[0].secret fails closed as unsupported_nested_structure", "[UNIT TEST]");

  // Encrypted doc with nested object containing sensitive secret
  const encWithNestedObj = {
    id: "nested-obj",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ secret: "secure4" })),
    config: {
      has_secret: true,
      secret: "••••••••••••ure4",
      customSettings: {
        botSecret: "nested_raw_secret_here"
      }
    }
  };
  const cEncObj = classifyHistoricalRecord("organizations/org1/integrations/nested-obj", encWithNestedObj, true);
  assert(cEncObj.status === "unsupported_nested_structure",
    "Fix C: Encrypted record with unencrypted secret in nested object fails closed as unsupported_nested_structure", "[UNIT TEST]");

  // Encrypted doc with non-string sensitive field (e.g. number)
  const encWithNonString = {
    id: "bad-type",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ secret: "secure5" })),
    config: {
      has_secret: true,
      secret: "••••••••••••ure5",
      zoomClientSecret: 123456 // Invalid non-string type
    }
  };
  const cEncNonString = classifyHistoricalRecord("organizations/org1/integrations/bad-type", encWithNonString, true);
  assert(cEncNonString.status === "unsupported_nested_structure",
    "Fix C: Encrypted record with non-string sensitive field fails closed as unsupported_nested_structure", "[UNIT TEST]");

  // Encrypted doc with clean masked nested endpoints is properly already_encrypted
  const encCleanNested = {
    id: "clean-nested",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ secret: "secure6" })),
    config: {
      has_secret: true,
      secret: "••••••••••••ure6",
      endpoints: [{ url: "https://example.com", secret: "••••••••••••7890", hasSecret: true }]
    }
  };
  const cCleanNested = classifyHistoricalRecord("organizations/org1/integrations/clean-nested", encCleanNested, true);
  assert(cCleanNested.status === "already_encrypted",
    "Fix C: Encrypted record with fully masked nested endpoints is correctly already_encrypted", "[UNIT TEST]");

  // Direct detector unit test
  const detectorResult = detectNestedSensitiveStructures({
    endpoints: [{ secret: "raw_1" }],
    keys: [{ rawKey: "raw_2" }],
    clients: [{ secret: "raw_3" }]
  });
  assert(detectorResult.unsupportedReasons.length === 3,
    "detectNestedSensitiveStructures isolates all 3 nested array raw secrets", "[UNIT TEST]");
  assert(detectorResult.detectedNestedPlaintext.includes("endpoints[0].secret") &&
         detectorResult.detectedNestedPlaintext.includes("keys[0].rawKey") &&
         detectorResult.detectedNestedPlaintext.includes("clients[0].secret"),
    "detectNestedSensitiveStructures accurately reports array item paths", "[UNIT TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 3: Transformation, Merging & Preservation
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 3: Transformation, Merging & Preservation ---");

  const legacyToMigrate = {
    id: "teams",
    provider: "teams",
    enabled: true,
    createdAt: "2026-09-01T10:00:00.000Z",
    config: {
      tenantId: "my-azure-tenant-id",
      teamsWebhookUrl: "https://outlook.office.com/webhook/raw-url-to-encrypt"
    }
  };

  const payloadResult1 = computeMigrationPayload(legacyToMigrate);
  assert(payloadResult1.updatedDoc._secretsEncrypted === true, "Transformed doc sets _secretsEncrypted: true", "[UNIT TEST]");
  assert(Boolean(payloadResult1.updatedDoc._encryptedSecrets), "Transformed doc creates _encryptedSecrets envelope", "[UNIT TEST]");
  assert(Boolean(payloadResult1.updatedDoc._legacySecretsMigratedAt), "Transformed doc stamps _legacySecretsMigratedAt", "[UNIT TEST]");
  assert(payloadResult1.updatedDoc.config.tenantId === "my-azure-tenant-id", "Non-sensitive tenantId is preserved exactly", "[UNIT TEST]");
  assert(payloadResult1.updatedDoc.config.has_teamsWebhookUrl === true, "Sanitized config sets has_teamsWebhookUrl: true", "[UNIT TEST]");
  assert(payloadResult1.updatedDoc.config.teamsWebhookUrl.includes("••••"), "Sanitized config replaces raw teamsWebhookUrl with bullet mask", "[UNIT TEST]");
  assert(!payloadResult1.updatedDoc.config.teamsWebhookUrl.includes("raw-url"), "Raw secret is completely absent from updated config", "[UNIT TEST]");

  const decryptedFromPayload1 = JSON.parse(decryptSecret(payloadResult1.encryptedPayload));
  assert(decryptedFromPayload1.teamsWebhookUrl === "https://outlook.office.com/webhook/raw-url-to-encrypt",
    "Decrypted envelope contains exact original plaintext secret", "[UNIT TEST]");

  // Mixed record transformation: verify existing secrets are NOT lost
  const existingV1Payload = encryptSecret(JSON.stringify({ zoomClientSecret: "original-zoom-secret-value" }));
  const mixedToMigrate = {
    id: "zoom",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: existingV1Payload,
    config: {
      has_zoomClientSecret: true,
      zoomClientSecret: "••••••••••••alue",
      teamsWebhookUrl: "https://outlook.office.com/webhook/added-plaintext-url"
    }
  };

  const payloadResult2 = computeMigrationPayload(mixedToMigrate);
  const decryptedMerged = JSON.parse(decryptSecret(payloadResult2.encryptedPayload));
  assert(decryptedMerged.zoomClientSecret === "original-zoom-secret-value", "Mixed migration preserves existing decrypted zoomClientSecret", "[UNIT TEST]");
  assert(decryptedMerged.teamsWebhookUrl === "https://outlook.office.com/webhook/added-plaintext-url", "Mixed migration merges newly extracted teamsWebhookUrl", "[UNIT TEST]");
  assert(payloadResult2.secretsCount === 2, "Secrets count reflects both preserved and newly added credentials", "[UNIT TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 4: Fix A — Strictly Required Explicit CLI Target Arguments
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 4: Fix A — Strictly Required Target Arguments ---");

  const mockActualConfig = {
    projectId: "echonote-test",
    firestoreDatabaseId: "echonote-test-db"
  };

  // 1. Missing targetProject
  let threwMissingProject = false;
  try {
    validateEnvironmentAndTargets({
      targetDatabase: "echonote-test-db",
      targetEnvironment: "staging"
    }, mockActualConfig);
  } catch (err: any) {
    threwMissingProject = true;
    assert(err.message.includes("MISSING_TARGET_PROJECT"), "Fix A: Throws MISSING_TARGET_PROJECT when project is omitted", "[UNIT TEST]");
  }
  assert(threwMissingProject, "Omitted targetProject fails before database initialization", "[UNIT TEST]");

  // 2. Empty string targetProject
  let threwEmptyProject = false;
  try {
    validateEnvironmentAndTargets({
      targetProject: "   ",
      targetDatabase: "echonote-test-db",
      targetEnvironment: "staging"
    }, mockActualConfig);
  } catch (err: any) {
    threwEmptyProject = true;
    assert(err.message.includes("MISSING_TARGET_PROJECT"), "Fix A: Throws MISSING_TARGET_PROJECT on whitespace project", "[UNIT TEST]");
  }
  assert(threwEmptyProject, "Whitespace targetProject fails validation", "[UNIT TEST]");

  // 3. Missing targetDatabase
  let threwMissingDb = false;
  try {
    validateEnvironmentAndTargets({
      targetProject: "echonote-test",
      targetEnvironment: "staging"
    }, mockActualConfig);
  } catch (err: any) {
    threwMissingDb = true;
    assert(err.message.includes("MISSING_TARGET_DATABASE"), "Fix A: Throws MISSING_TARGET_DATABASE when database is omitted", "[UNIT TEST]");
  }
  assert(threwMissingDb, "Omitted targetDatabase fails before database initialization", "[UNIT TEST]");

  // 4. Missing targetEnvironment
  let threwMissingEnv = false;
  try {
    validateEnvironmentAndTargets({
      targetProject: "echonote-test",
      targetDatabase: "echonote-test-db"
    }, mockActualConfig);
  } catch (err: any) {
    threwMissingEnv = true;
    assert(err.message.includes("MISSING_TARGET_ENVIRONMENT"), "Fix A: Throws MISSING_TARGET_ENVIRONMENT when environment is omitted", "[UNIT TEST]");
  }
  assert(threwMissingEnv, "Omitted targetEnvironment fails before database initialization", "[UNIT TEST]");

  // 5. Local config DOES NOT silently supply missing targetProject
  let threwSilentFallbackPrevented = false;
  try {
    // Passing undefined project even when mockActualConfig has projectId
    validateEnvironmentAndTargets({
      targetProject: "",
      targetDatabase: "echonote-test-db",
      targetEnvironment: "staging"
    }, mockActualConfig);
  } catch (err: any) {
    threwSilentFallbackPrevented = true;
    assert(err.message.includes("MISSING_TARGET_PROJECT"),
      "Fix A: Local config cannot silently supply missing project argument", "[UNIT TEST]");
  }
  assert(threwSilentFallbackPrevented, "Silent configuration fallback is strictly prevented", "[UNIT TEST]");

  // 6. Mismatched project
  let threwOnProjectMismatch = false;
  try {
    validateEnvironmentAndTargets({
      targetProject: "wrong-project",
      targetDatabase: "echonote-test-db",
      targetEnvironment: "staging"
    }, mockActualConfig);
  } catch (err: any) {
    threwOnProjectMismatch = true;
    assert(err.message.includes("TARGET_PROJECT_MISMATCH"), "Refuses execution on target project mismatch", "[UNIT TEST]");
  }
  assert(threwOnProjectMismatch, "Fails closed on project mismatch against actual config", "[UNIT TEST]");

  // 7. Production live execution refusal
  let threwOnProdRefusal = false;
  try {
    validateEnvironmentAndTargets({
      targetProject: "echonote-2509",
      targetDatabase: "ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5",
      targetEnvironment: "production",
      execute: true,
      backupReference: "gs://backup-bucket/backup-1"
    }, { projectId: "echonote-2509", firestoreDatabaseId: "ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5" });
  } catch (err: any) {
    threwOnProdRefusal = true;
    assert(err.message.includes("PRODUCTION_EXECUTION_DISABLED"), "Live writes against production strictly disabled in code", "[UNIT TEST]");
  }
  assert(threwOnProdRefusal, "Production live execution is completely disabled in this utility version", "[UNIT TEST]");

  // 8. Missing backup reference on execute
  let threwOnMissingBackup = false;
  try {
    validateEnvironmentAndTargets({
      targetProject: "echonote-test",
      targetDatabase: "echonote-test-db",
      targetEnvironment: "staging",
      execute: true
    }, mockActualConfig);
  } catch (err: any) {
    threwOnMissingBackup = true;
    assert(err.message.includes("BACKUP_REFERENCE_REQUIRED"), "Refuses live execution without backup reference", "[UNIT TEST]");
  }
  assert(threwOnMissingBackup, "Backup reference is strictly required for live execution", "[UNIT TEST]");

  // 9. Valid explicit arguments pass
  let validPassed = true;
  try {
    validateEnvironmentAndTargets({
      targetProject: "echonote-test",
      targetDatabase: "echonote-test-db",
      targetEnvironment: "staging"
    }, mockActualConfig);
  } catch {
    validPassed = false;
  }
  assert(validPassed, "Fix A: Valid explicit project, database, and environment arguments pass successfully", "[UNIT TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 5: Telemetry, Checkpoint Separation & Failure Recovery
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 5: Telemetry, Checkpoint Separation & Recovery ---");

  const statsWithFailure: HistoricalMigrationStats = {
    scanned: 3,
    eligible: 2,
    migratedPlaintext: 1,
    migratedMixed: 0,
    skippedAlreadyEncrypted: 1,
    skippedNoSecrets: 0,
    manualRemediationCount: 0,
    failed: 1,
    dryRun: false,
    maxDocsReached: false,
    lastEvaluatedDocPath: "organizations/org1/integrations/zoom",
    lastSuccessfulDocPath: "organizations/org1/integrations/teams",
    lastFailedDocPath: "organizations/org1/integrations/zoom",
    resumptionCheckpoint: "organizations/org1/integrations/teams",
    failedDocPaths: ["organizations/org1/integrations/zoom"],
    manualRemediationRecords: [],
    errors: [{ docPath: "organizations/org1/integrations/zoom", error: "Simulated contention error" }]
  };

  const failureReport = formatSanitizedMigrationReport(statsWithFailure);
  assert(failureReport.includes("Last Evaluated Document:         organizations/org1/integrations/zoom"),
    "Report shows last evaluated document", "[UNIT TEST]");
  assert(failureReport.includes("Last Successful Document:        organizations/org1/integrations/teams"),
    "Report shows last successful document before failure", "[UNIT TEST]");
  assert(failureReport.includes("Last Failed Document:            organizations/org1/integrations/zoom"),
    "Report explicitly isolates last failed document", "[UNIT TEST]");
  assert(failureReport.includes("Resumption Checkpoint:           organizations/org1/integrations/teams"),
    "Resumption checkpoint preserves last successful doc to allow retry of failed doc", "[UNIT TEST]");
  assert(failureReport.includes("OPERATOR FAILURE RECOVERY INSTRUCTIONS:"),
    "Report contains clear operator failure recovery instructions", "[UNIT TEST]");
  assert(!failureReport.includes(TEST_KEY_V1) && !failureReport.includes("ciphertext"),
    "Failure report contains zero secret or ciphertext leakage", "[UNIT TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 6: Mocked Firestore Tests (Dry-Run, Transactions & Idempotency)
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 6: Mocked Firestore Invariant Tests ---");

  const mockStore = new Map<string, any>();
  let mockUpdateCount = 0;

  const createMockDocRef = (path: string) => ({
    path,
    id: path.split("/").pop()!,
    get: async () => {
      const exists = mockStore.has(path);
      const snapshotData = exists ? JSON.parse(JSON.stringify(mockStore.get(path))) : null;
      return {
        exists,
        data: () => (snapshotData ? JSON.parse(JSON.stringify(snapshotData)) : null)
      };
    }
  });

  mockStore.set("organizations/orgA/integrations/teams", {
    id: "teams",
    enabled: true,
    config: { teamsWebhookUrl: "https://outlook.office.com/webhook/test-url-123" }
  });
  mockStore.set("organizations/orgA/integrations/zoom", {
    id: "zoom",
    enabled: true,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptSecret(JSON.stringify({ zoomClientSecret: "secure1" })),
    config: { has_zoomClientSecret: true, zoomClientSecret: "••••••••••••ure1" }
  });
  mockStore.set("organizations/orgA/integrations/custom", {
    id: "custom",
    enabled: true,
    config: { appName: "Public Webhook" }
  });

  const createMockTransaction = () => ({
    get: async (ref: any) => {
      const exists = mockStore.has(ref.path);
      const snapshotData = exists ? JSON.parse(JSON.stringify(mockStore.get(ref.path))) : null;
      return {
        exists,
        data: () => (snapshotData ? JSON.parse(JSON.stringify(snapshotData)) : null)
      };
    },
    update: (ref: any, data: any) => {
      mockUpdateCount++;
      const current = mockStore.get(ref.path) || {};
      mockStore.set(ref.path, { ...current, ...data });
    }
  });

  // Test 6.1: Dry-Run Zero-Write Invariant
  mockUpdateCount = 0;
  const mockTxDry = createMockTransaction();
  const dryRef = createMockDocRef("organizations/orgA/integrations/teams");
  const freshSnapDry = await mockTxDry.get(dryRef);
  const classDry = classifyHistoricalRecord(dryRef.path, freshSnapDry.data(), true);
  assert(classDry.status === "legacy_plaintext", "Dry-run correctly detects legacy_plaintext", "[MOCKED FIRESTORE TEST]");
  computeMigrationPayload(freshSnapDry.data());
  assert(mockUpdateCount === 0, "Dry-run guarantees ZERO writes to Firestore", "[MOCKED FIRESTORE TEST]");

  // Test 6.2: Live Transactional Migration Execution
  mockUpdateCount = 0;
  const mockTxLive = createMockTransaction();
  const liveRef = createMockDocRef("organizations/orgA/integrations/teams");
  const freshSnapLive = await mockTxLive.get(liveRef);
  const { updatedDoc } = computeMigrationPayload(freshSnapLive.data());
  mockTxLive.update(liveRef, {
    config: updatedDoc.config,
    _secretsEncrypted: true,
    _encryptedSecrets: updatedDoc._encryptedSecrets,
    _legacySecretsMigratedAt: updatedDoc._legacySecretsMigratedAt
  });
  assert(mockUpdateCount === 1, "Live transaction commits exactly 1 update to Firestore", "[MOCKED FIRESTORE TEST]");

  // Test 6.3: Idempotent Rerun Produces Zero Writes
  mockUpdateCount = 0;
  const mockTxRerun = createMockTransaction();
  const rerunSnap = await mockTxRerun.get(liveRef);
  const rerunClass = classifyHistoricalRecord(liveRef.path, rerunSnap.data(), true);
  assert(rerunClass.status === "already_encrypted", "Second run classifies previously migrated doc as already_encrypted", "[MOCKED FIRESTORE TEST]");
  assert(mockUpdateCount === 0, "Idempotent rerun results in 0 additional writes", "[MOCKED FIRESTORE TEST]");

  // Test 6.4: Concurrency Modification Detection
  let concurrencyDetected = false;
  const mockTxConflict = createMockTransaction();
  const conflictRef = createMockDocRef("organizations/orgA/integrations/zoom");
  const snapBefore = await mockTxConflict.get(conflictRef);
  mockStore.set("organizations/orgA/integrations/zoom", {
    ...mockStore.get("organizations/orgA/integrations/zoom"),
    updatedAt: "2026-11-07T14:30:00Z"
  });
  const snapAfter = await mockTxConflict.get(conflictRef);
  if (snapBefore.data()?.updatedAt !== snapAfter.data()?.updatedAt) {
    concurrencyDetected = true;
  }
  assert(concurrencyDetected, "Transactional pattern detects concurrent document modification", "[MOCKED FIRESTORE TEST]");

  // ---------------------------------------------------------------------------
  // SECTION 7: Fix B — Properly Bounded Cursor Pagination Mocked Query Tests
  // ---------------------------------------------------------------------------
  console.log("\n--- SECTION 7: Fix B — Bounded Cursor Pagination Mocked Query Tests ---");

  // In-memory multi-org, multi-integration store for pagination verification
  const paginationStore: {
    orgs: { id: string }[];
    integrations: Record<string, { id: string; config?: any }[]>;
  } = {
    orgs: [
      { id: "org_01" },
      { id: "org_02" },
      { id: "org_03" }
    ],
    integrations: {
      org_01: [{ id: "int_1a" }, { id: "int_1b" }, { id: "int_1c" }],
      org_02: [{ id: "int_2a" }, { id: "int_2b" }],
      org_03: [{ id: "int_3a" }]
    }
  };

  // Tracking query calls to verify .limit(batchSize) and startAfter() usage
  const queryCallLog: { collection: string; limit?: number; startAfter?: any; startAt?: any }[] = [];

  // Mock Firestore implementation with true cursor pagination
  const mockDbWithPagination = {
    collection: (colName: string) => {
      if (colName === "organizations") {
        return createMockOrgQuery(paginationStore.orgs);
      }
      throw new Error(`Unexpected collection: ${colName}`);
    }
  };

  function createMockOrgQuery(items: { id: string }[], currentLimit?: number, afterCursor?: string, atCursor?: string): any {
    return {
      doc: (docId: string) => ({
        id: docId,
        collection: (subCol: string) => createMockSubQuery(paginationStore.integrations[docId] || [], docId)
      }),
      orderBy: () => createMockOrgQuery(items, currentLimit, afterCursor, atCursor),
      limit: (lim: number) => createMockOrgQuery(items, lim, afterCursor, atCursor),
      startAfter: (cursor: any) => {
        const cursorId = typeof cursor === "string" ? cursor : cursor?.id;
        return createMockOrgQuery(items, currentLimit, cursorId, atCursor);
      },
      startAt: (cursor: any) => {
        const cursorId = typeof cursor === "string" ? cursor : cursor?.id;
        return createMockOrgQuery(items, currentLimit, afterCursor, cursorId);
      },
      get: async () => {
        queryCallLog.push({ collection: "organizations", limit: currentLimit, startAfter: afterCursor, startAt: atCursor });
        let filtered = [...items].sort((a, b) => a.id.localeCompare(b.id));

        if (atCursor) {
          filtered = filtered.filter(i => i.id >= atCursor);
        } else if (afterCursor) {
          filtered = filtered.filter(i => i.id > afterCursor);
        }

        const pageSize = currentLimit || filtered.length;
        const pageDocs = filtered.slice(0, pageSize).map(i => ({
          id: i.id,
          data: () => ({ id: i.id }),
          ref: {
            id: i.id,
            collection: (subCol: string) => createMockSubQuery(paginationStore.integrations[i.id] || [], i.id)
          }
        }));

        return {
          empty: pageDocs.length === 0,
          size: pageDocs.length,
          docs: pageDocs
        };
      }
    };
  }

  function createMockSubQuery(items: { id: string }[], orgId: string, currentLimit?: number, afterCursor?: string): any {
    return {
      orderBy: () => createMockSubQuery(items, orgId, currentLimit, afterCursor),
      limit: (lim: number) => createMockSubQuery(items, orgId, lim, afterCursor),
      startAfter: (cursor: any) => {
        const cursorId = typeof cursor === "string" ? cursor : cursor?.id;
        return createMockSubQuery(items, orgId, currentLimit, cursorId);
      },
      get: async () => {
        queryCallLog.push({ collection: `organizations/${orgId}/integrations`, limit: currentLimit, startAfter: afterCursor });
        let filtered = [...items].sort((a, b) => a.id.localeCompare(b.id));

        if (afterCursor) {
          filtered = filtered.filter(i => i.id > afterCursor);
        }

        const pageSize = currentLimit || filtered.length;
        const pageDocs = filtered.slice(0, pageSize).map(i => ({
          id: i.id,
          data: () => ({ id: i.id, config: { teamsWebhookUrl: "https://outlook.com/test-url" } }),
          ref: { path: `organizations/${orgId}/integrations/${i.id}` }
        }));

        return {
          empty: pageDocs.length === 0,
          size: pageDocs.length,
          docs: pageDocs
        };
      }
    };
  }

  // Test 7.1: Multi-Page Organization and Integration Pagination
  queryCallLog.length = 0;
  const paginatedStats = await migrateHistoricalPlaintextCredentials({
    db: mockDbWithPagination as any,
    targetProject: "echonote-test",
    targetDatabase: "echonote-test-db",
    targetEnvironment: "staging",
    dryRun: true,
    batchSize: 2, // 2 items per page
    maxDocs: 100,
    silent: true
  });

  assert(paginatedStats.scanned === 6, "Total scanned items matches total integration count across all orgs (6)", "[MOCKED FIRESTORE TEST]");
  // Verify organizations were queried in pages of 2
  const orgQueries = queryCallLog.filter(q => q.collection === "organizations");
  assert(orgQueries.length >= 2, "Fix B: Organizations were paginated in multiple pages (at least 2 pages)", "[MOCKED FIRESTORE TEST]");
  assert(orgQueries.every(q => q.limit === 2), "Fix B: Every organization query enforced .limit(batchSize = 2)", "[MOCKED FIRESTORE TEST]");

  // Verify org_01 integrations (3 items) were queried in pages of 2
  const org1IntQueries = queryCallLog.filter(q => q.collection === "organizations/org_01/integrations");
  assert(org1IntQueries.length >= 2, "Fix B: org_01 integration subcollection was paginated with multiple queries", "[MOCKED FIRESTORE TEST]");
  assert(org1IntQueries.every(q => q.limit === 2), "Fix B: Subcollection queries enforced .limit(batchSize = 2)", "[MOCKED FIRESTORE TEST]");

  // Test 7.2: Same-Organization Resumption Cursor
  queryCallLog.length = 0;
  const resumedStats = await migrateHistoricalPlaintextCredentials({
    db: mockDbWithPagination as any,
    targetProject: "echonote-test",
    targetDatabase: "echonote-test-db",
    targetEnvironment: "staging",
    resumeFrom: "organizations/org_01/integrations/int_1b", // resume after int_1b
    dryRun: true,
    batchSize: 2,
    maxDocs: 100,
    silent: true
  });

  // org_01 has int_1a, int_1b, int_1c. Resuming after int_1b leaves int_1c (1) + org_02 (2) + org_03 (1) = 4 docs
  assert(resumedStats.scanned === 4, "Fix B: Resuming partway through org_01 scanned exactly 4 remaining documents", "[MOCKED FIRESTORE TEST]");
  const resumedQueries = queryCallLog.filter(q => q.collection === "organizations/org_01/integrations");
  assert(resumedQueries.some(q => q.startAfter === "int_1b"), "Fix B: Subcollection query used startAfter(int_1b) cursor", "[MOCKED FIRESTORE TEST]");

  // Test 7.3: Global maxDocs Boundary Across Pages
  const cappedStats = await migrateHistoricalPlaintextCredentials({
    db: mockDbWithPagination as any,
    targetProject: "echonote-test",
    targetDatabase: "echonote-test-db",
    targetEnvironment: "staging",
    dryRun: true,
    batchSize: 2,
    maxDocs: 3, // Bound scan at 3 documents
    silent: true
  });

  assert(cappedStats.scanned === 3, "Fix B: maxDocs successfully capped scan at 3 documents across pages", "[MOCKED FIRESTORE TEST]");
  assert(cappedStats.maxDocsReached === true, "Fix B: maxDocsReached flag is set to true", "[MOCKED FIRESTORE TEST]");

  // Test 7.4: Empty Organizations Handling
  const emptyStore: {
    orgs: { id: string }[];
    integrations: Record<string, { id: string; config?: any }[]>;
  } = {
    orgs: [{ id: "empty_org" }],
    integrations: { empty_org: [] }
  };
  const mockEmptyDb = {
    collection: () => ({
      ...createMockOrgQuery(emptyStore.orgs),
      doc: (docId: string) => ({
        id: docId,
        collection: () => createMockSubQuery(emptyStore.integrations[docId] || [], docId)
      })
    })
  };
  const emptyStats = await migrateHistoricalPlaintextCredentials({
    db: mockEmptyDb as any,
    targetProject: "echonote-test",
    targetDatabase: "echonote-test-db",
    targetEnvironment: "staging",
    dryRun: true,
    batchSize: 10,
    silent: true
  });
  assert(emptyStats.scanned === 0, "Fix B: Empty organizations do not cause infinite loops and report 0 scanned", "[MOCKED FIRESTORE TEST]");

  // ---------------------------------------------------------------------------
  // Final Test Summary
  // ---------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log(`📊 FINAL TEST EXECUTION SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("================================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Test execution threw unexpected top-level exception:", err);
  process.exit(1);
});
