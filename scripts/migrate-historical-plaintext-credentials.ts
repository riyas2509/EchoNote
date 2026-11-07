/**
 * scripts/migrate-historical-plaintext-credentials.ts
 *
 * EchoNote Phase 1B / Workstream 2, Step 2.4C.5:
 * Dedicated Historical Plaintext Integration Credential Migration Utility.
 *
 * OPERATIONAL & SECURITY INVARIANTS:
 * 1. STRICT ENCRYPTION COMPATIBILITY: Uses EchoNote's existing production AES-256-GCM
 *    envelope encryption and versioned keyring (lib/integrationSecurity.ts).
 * 2. DETERMINISTIC 8-CATEGORY CLASSIFICATION:
 *    - legacy_plaintext: Migrated via AES-256-GCM; plaintext in config replaced with mask.
 *    - already_encrypted: Skipped (Idempotent).
 *    - masked_only_unencrypted: Manual remediation (NEVER encrypts masked placeholders).
 *    - mixed_encrypted_plaintext: Migrated (preserves existing decrypted secrets, merges new plaintext).
 *    - malformed_encrypted: Manual remediation (NEVER overwrites corrupt/undecryptable records).
 *    - no_sensitive_secrets: Skipped.
 *    - unknown_heuristic_fields: Flagged for review; skipped by default.
 *    - unsupported_nested_structure: Manual remediation (avoids flattening or corrupting nested schemas).
 * 3. CONSISTENT NESTED STRUCTURE DETECTION:
 *    - Inspects nested arrays (endpoints, keys, clients), nested objects, and non-string types
 *      in EVERY classification branch (both encrypted and unencrypted).
 *    - Never classifies a document as already_encrypted if unencrypted nested secrets exist.
 * 4. DETERMINISTIC BOUNDED PAGINATION:
 *    - Cursor pagination applied to BOTH organizations and integrations via .limit(batchSize)
 *      and startAfter() to prevent unbounded in-memory loading.
 *    - Independent maxDocs global processing bound.
 * 5. SEPARATED CHECKPOINT & RESUMPTION TELEMETRY:
 *    - Explicitly separates lastEvaluatedDocPath, lastSuccessfulDocPath, lastFailedDocPath,
 *      and resumptionCheckpoint.
 *    - Failed documents are not skipped; clear operator retry instructions provided.
 * 6. FAIL-CLOSED TARGET SAFEGUARDS:
 *    - Defaults to dryRun: true.
 *    - Requires explicit --execute for live writes.
 *    - Requires explicit --project, --database, and --environment with ZERO silent config fallback.
 *    - Production live execution is strictly disabled in code (fail-closed).
 * 7. ZERO SECRET EXPOSURE: Credentials, tokens, keys, ciphertexts, and IVs are never printed or logged.
 */

import { Firestore, Transaction, DocumentReference, FieldPath, Query } from "firebase-admin/firestore";
import {
  encryptSecret,
  decryptSecret,
  isIntegrationEncryptionConfigured,
  getActiveEncryptionKeyId,
  maskSecretValue,
  sanitizeIntegrationConfig,
  containsSensitiveSecrets,
  SENSITIVE_INTEGRATION_FIELDS,
  EncryptedPayload
} from "../lib/integrationSecurity.ts";
import {
  getFirebaseConfig,
  getAdminFirestore,
  KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB,
  FirebaseAppletConfig
} from "../lib/firebaseAdmin.ts";

export type HistoricalRecordClassification =
  | "legacy_plaintext"
  | "already_encrypted"
  | "masked_only_unencrypted"
  | "mixed_encrypted_plaintext"
  | "malformed_encrypted"
  | "no_sensitive_secrets"
  | "unknown_heuristic_fields"
  | "unsupported_nested_structure";

export interface ClassificationResult {
  status: HistoricalRecordClassification;
  detectedPlaintextFields: string[];
  detectedMaskedFields: string[];
  detectedHeuristicFields: string[];
  unsupportedReasons: string[];
  keyId?: string;
  notes?: string;
}

export interface NestedStructureAnalysis {
  unsupportedReasons: string[];
  detectedNestedPlaintext: string[];
}

export interface HistoricalMigrationOptions {
  db: Firestore;
  dryRun?: boolean;
  execute?: boolean;
  targetProject: string;
  targetDatabase: string;
  targetEnvironment: string;
  backupReference?: string;
  batchSize?: number;
  maxDocs?: number;
  resumeFrom?: string; // Exact document path: organizations/{orgId}/integrations/{intId}
  orgIdFilter?: string;
  targetKeyId?: string;
  silent?: boolean;
}

export interface HistoricalMigrationStats {
  scanned: number;
  eligible: number;
  migratedPlaintext: number;
  migratedMixed: number;
  skippedAlreadyEncrypted: number;
  skippedNoSecrets: number;
  manualRemediationCount: number;
  failed: number;
  dryRun: boolean;
  maxDocsReached: boolean;
  lastEvaluatedDocPath: string | null;
  lastAttemptedDocPath?: string | null;
  lastSuccessfulDocPath: string | null;
  lastFailedDocPath: string | null;
  resumptionCheckpoint: string | null;
  failedDocPaths: string[];
  manualRemediationRecords: { docPath: string; status: HistoricalRecordClassification; reason: string }[];
  errors: { docPath: string; error: string }[];
}

export interface SingleMigrationResult {
  status: HistoricalRecordClassification;
  migrated: boolean;
  skipped: boolean;
  dryRun: boolean;
  notes?: string;
}

/**
 * Shared nested-sensitive-structure detector.
 * Inspects endpoints[], keys[], clients[], nested objects, and non-string types.
 * Invoked consistently across both encrypted and unencrypted classification branches.
 */
export function detectNestedSensitiveStructures(config: any): NestedStructureAnalysis {
  const unsupportedReasons: string[] = [];
  const detectedNestedPlaintext: string[] = [];

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { unsupportedReasons, detectedNestedPlaintext };
  }

  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith("has_") || typeof value === "boolean") continue;

    // 1. Inspect webhook endpoints
    if (key === "endpoints") {
      if (!Array.isArray(value)) {
        unsupportedReasons.push("Property endpoints is non-array");
      } else {
        value.forEach((ep: any, idx: number) => {
          if (!ep || typeof ep !== "object") {
            unsupportedReasons.push(`Nested array endpoints[${idx}] is non-object`);
          } else if (ep.secret !== undefined && ep.secret !== null) {
            if (typeof ep.secret !== "string") {
              unsupportedReasons.push(`Nested array endpoints[${idx}].secret has non-string type: ${typeof ep.secret}`);
            } else if (ep.secret.trim().length > 0 && !ep.secret.includes("••••")) {
              detectedNestedPlaintext.push(`endpoints[${idx}].secret`);
              unsupportedReasons.push(`Nested array endpoints[${idx}].secret contains raw secret`);
            }
          }
        });
      }
      continue;
    }

    // 2. Inspect API keys
    if (key === "keys") {
      if (!Array.isArray(value)) {
        unsupportedReasons.push("Property keys is non-array");
      } else {
        value.forEach((k: any, idx: number) => {
          if (!k || typeof k !== "object") {
            unsupportedReasons.push(`Nested array keys[${idx}] is non-object`);
          } else {
            if (k.rawKey) {
              detectedNestedPlaintext.push(`keys[${idx}].rawKey`);
              unsupportedReasons.push(`Nested array keys[${idx}] contains rawKey`);
            }
            if (k.keySecret) {
              detectedNestedPlaintext.push(`keys[${idx}].keySecret`);
              unsupportedReasons.push(`Nested array keys[${idx}] contains keySecret`);
            }
            if (k.key !== undefined && k.key !== null) {
              if (typeof k.key !== "string") {
                unsupportedReasons.push(`Nested array keys[${idx}].key has non-string type: ${typeof k.key}`);
              } else if (k.key.trim().length > 0 && !k.key.includes("••••")) {
                detectedNestedPlaintext.push(`keys[${idx}].key`);
                unsupportedReasons.push(`Nested array keys[${idx}].key contains raw key`);
              }
            }
          }
        });
      }
      continue;
    }

    // 3. Inspect OAuth clients
    if (key === "clients") {
      if (!Array.isArray(value)) {
        unsupportedReasons.push("Property clients is non-array");
      } else {
        value.forEach((cl: any, idx: number) => {
          if (!cl || typeof cl !== "object") {
            unsupportedReasons.push(`Nested array clients[${idx}] is non-object`);
          } else if (cl.secret !== undefined && cl.secret !== null) {
            if (typeof cl.secret !== "string") {
              unsupportedReasons.push(`Nested array clients[${idx}].secret has non-string type: ${typeof cl.secret}`);
            } else if (cl.secret.trim().length > 0 && !cl.secret.includes("••••")) {
              detectedNestedPlaintext.push(`clients[${idx}].secret`);
              unsupportedReasons.push(`Nested array clients[${idx}].secret contains raw secret`);
            }
          }
        });
      }
      continue;
    }

    // 4. Inspect arbitrary nested objects containing sensitive fields
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (containsSensitiveSecrets(value)) {
        unsupportedReasons.push(`Nested object "${key}" contains unmasked secrets`);
      }
      continue;
    }

    // 5. Inspect sensitive fields with non-string types
    if (SENSITIVE_INTEGRATION_FIELDS.has(key)) {
      if (value !== null && value !== undefined && typeof value !== "string") {
        unsupportedReasons.push(`Sensitive field "${key}" has non-string type: ${typeof value}`);
      }
    }
  }

  return { unsupportedReasons, detectedNestedPlaintext };
}

/**
 * Pure classification function for an integration document.
 * Examines document structure without mutating or exposing credential values.
 */
export function classifyHistoricalRecord(
  docPath: string,
  data: any,
  keyringConfigured: boolean = isIntegrationEncryptionConfigured()
): ClassificationResult {
  if (!data || typeof data !== "object") {
    return {
      status: "malformed_encrypted",
      detectedPlaintextFields: [],
      detectedMaskedFields: [],
      detectedHeuristicFields: [],
      unsupportedReasons: ["Document data is null or non-object"],
      notes: "Document body is null or non-object"
    };
  }

  const isMarkedEncrypted = Boolean(data._secretsEncrypted);
  const encryptedPayload = data._encryptedSecrets;
  const config = data.config;

  // ---------------------------------------------------------------------------
  // Check 1: Encrypted Envelope Evaluation (Classes 2, 4, 5, 8)
  // ---------------------------------------------------------------------------
  if (isMarkedEncrypted || encryptedPayload) {
    // Validate envelope structure
    if (
      !encryptedPayload ||
      typeof encryptedPayload !== "object" ||
      typeof encryptedPayload.ciphertext !== "string" ||
      typeof encryptedPayload.iv !== "string" ||
      typeof encryptedPayload.tag !== "string" ||
      typeof encryptedPayload.keyId !== "string"
    ) {
      return {
        status: "malformed_encrypted",
        detectedPlaintextFields: [],
        detectedMaskedFields: [],
        detectedHeuristicFields: [],
        unsupportedReasons: ["Envelope is missing required fields (ciphertext, iv, tag, keyId)"],
        notes: "Document marked encrypted but envelope structure is malformed"
      };
    }

    // Decryption verification
    if (!keyringConfigured) {
      return {
        status: "malformed_encrypted",
        detectedPlaintextFields: [],
        detectedMaskedFields: [],
        detectedHeuristicFields: [],
        unsupportedReasons: ["Keyring not configured to decrypt envelope"],
        keyId: encryptedPayload.keyId,
        notes: "Keyring is not configured; cannot decrypt envelope"
      };
    }

    try {
      decryptSecret(encryptedPayload);
    } catch (err: any) {
      return {
        status: "malformed_encrypted",
        detectedPlaintextFields: [],
        detectedMaskedFields: [],
        detectedHeuristicFields: [],
        unsupportedReasons: [`Decryption verification failed: ${err.message}`],
        keyId: encryptedPayload.keyId,
        notes: "Decryption failed (corrupt ciphertext, tampered tag, or missing key)"
      };
    }

    // Shared nested structure detection: Fail closed if nested unencrypted secrets exist
    const nestedAnalysis = detectNestedSensitiveStructures(config);
    if (nestedAnalysis.unsupportedReasons.length > 0) {
      return {
        status: "unsupported_nested_structure",
        detectedPlaintextFields: nestedAnalysis.detectedNestedPlaintext,
        detectedMaskedFields: [],
        detectedHeuristicFields: [],
        unsupportedReasons: nestedAnalysis.unsupportedReasons,
        keyId: encryptedPayload.keyId,
        notes: `Unsupported nested secret structures in encrypted record: ${nestedAnalysis.unsupportedReasons.join("; ")}`
      };
    }

    // Envelope is valid and no nested unsupported structures. Inspect top-level config fields
    if (config && typeof config === "object") {
      const plaintextFields: string[] = [];
      const heuristicFields: string[] = [];

      for (const [key, value] of Object.entries(config)) {
        if (key.startsWith("has_") || typeof value === "boolean") continue;

        if (SENSITIVE_INTEGRATION_FIELDS.has(key)) {
          if (typeof value === "string" && value.trim().length > 0 && !value.includes("••••")) {
            plaintextFields.push(key);
          }
        } else if (
          key.toLowerCase().includes("secret") ||
          key.toLowerCase().includes("token") ||
          key.toLowerCase().includes("serviceaccount") ||
          key.toLowerCase().includes("password")
        ) {
          if (typeof value === "string" && value.trim().length > 0 && !value.includes("••••")) {
            heuristicFields.push(key);
          }
        }
      }

      if (plaintextFields.length > 0) {
        return {
          status: "mixed_encrypted_plaintext",
          detectedPlaintextFields: plaintextFields,
          detectedMaskedFields: [],
          detectedHeuristicFields: heuristicFields,
          unsupportedReasons: [],
          keyId: encryptedPayload.keyId,
          notes: `Valid envelope exists but config contains unencrypted fields: ${plaintextFields.join(", ")}`
        };
      }

      if (heuristicFields.length > 0) {
        return {
          status: "unknown_heuristic_fields",
          detectedPlaintextFields: [],
          detectedMaskedFields: [],
          detectedHeuristicFields: heuristicFields,
          unsupportedReasons: [],
          keyId: encryptedPayload.keyId,
          notes: `Config contains unknown heuristic-only fields: ${heuristicFields.join(", ")}`
        };
      }
    }

    return {
      status: "already_encrypted",
      detectedPlaintextFields: [],
      detectedMaskedFields: [],
      detectedHeuristicFields: [],
      unsupportedReasons: [],
      keyId: encryptedPayload.keyId,
      notes: "Valid encrypted envelope present with clean sanitized config"
    };
  }

  // ---------------------------------------------------------------------------
  // Check 2: Unencrypted Record Evaluation (Classes 1, 3, 6, 7, 8)
  // ---------------------------------------------------------------------------
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return {
      status: "no_sensitive_secrets",
      detectedPlaintextFields: [],
      detectedMaskedFields: [],
      detectedHeuristicFields: [],
      unsupportedReasons: [],
      notes: "Config is empty or non-object"
    };
  }

  // Shared nested structure detection: Fail closed if nested unencrypted secrets exist
  const nestedAnalysis = detectNestedSensitiveStructures(config);
  if (nestedAnalysis.unsupportedReasons.length > 0) {
    return {
      status: "unsupported_nested_structure",
      detectedPlaintextFields: nestedAnalysis.detectedNestedPlaintext,
      detectedMaskedFields: [],
      detectedHeuristicFields: [],
      unsupportedReasons: nestedAnalysis.unsupportedReasons,
      notes: `Unsupported nested secret structures detected: ${nestedAnalysis.unsupportedReasons.join("; ")}`
    };
  }

  const detectedPlaintext: string[] = [];
  const detectedMasked: string[] = [];
  const detectedHeuristics: string[] = [];

  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith("has_") || typeof value === "boolean") continue;

    // Check recognized sensitive fields
    if (SENSITIVE_INTEGRATION_FIELDS.has(key)) {
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length > 0) {
          if (trimmed.includes("••••")) {
            detectedMasked.push(key);
          } else {
            detectedPlaintext.push(key);
          }
        }
      }
      continue;
    }

    // Check unknown heuristic-only fields
    if (
      key.toLowerCase().includes("secret") ||
      key.toLowerCase().includes("token") ||
      key.toLowerCase().includes("serviceaccount") ||
      key.toLowerCase().includes("password")
    ) {
      if (typeof value === "string" && value.trim().length > 0 && !value.includes("••••")) {
        detectedHeuristics.push(key);
      }
    }
  }

  // Class 1: Legacy Plaintext
  if (detectedPlaintext.length > 0) {
    return {
      status: "legacy_plaintext",
      detectedPlaintextFields: detectedPlaintext,
      detectedMaskedFields: detectedMasked,
      detectedHeuristicFields: detectedHeuristics,
      unsupportedReasons: [],
      notes: `Unencrypted record contains recognized sensitive fields: ${detectedPlaintext.join(", ")}`
    };
  }

  // Class 3: Masked-only with no envelope (NEVER encrypt masked placeholders)
  if (detectedMasked.length > 0 && detectedPlaintext.length === 0) {
    return {
      status: "masked_only_unencrypted",
      detectedPlaintextFields: [],
      detectedMaskedFields: detectedMasked,
      detectedHeuristicFields: detectedHeuristics,
      unsupportedReasons: [],
      notes: `Record contains masked values (${detectedMasked.join(", ")}) but lacks encrypted envelope. Raw secrets lost.`
    };
  }

  // Class 7: Unknown heuristic-only fields
  if (detectedHeuristics.length > 0) {
    return {
      status: "unknown_heuristic_fields",
      detectedPlaintextFields: [],
      detectedMaskedFields: [],
      detectedHeuristicFields: detectedHeuristics,
      unsupportedReasons: [],
      notes: `Record contains unknown heuristic-only sensitive fields: ${detectedHeuristics.join(", ")}`
    };
  }

  // Class 6: No sensitive secrets
  return {
    status: "no_sensitive_secrets",
    detectedPlaintextFields: [],
    detectedMaskedFields: [],
    detectedHeuristicFields: [],
    unsupportedReasons: [],
    notes: "No unencrypted sensitive credentials detected"
  };
}

/**
 * Computes the transformed document and AES-256-GCM envelope for an eligible record.
 * Fails safely if any candidate secret contains a masked placeholder.
 */
export function computeMigrationPayload(
  data: any,
  options: { targetKeyId?: string } = {}
): {
  updatedDoc: Record<string, any>;
  encryptedPayload: EncryptedPayload;
  secretsCount: number;
} {
  const { targetKeyId } = options;
  const config = data?.config || {};

  // 1. Recover existing decrypted secrets if this is a mixed record
  let existingSecrets: Record<string, any> = {};
  if (data._encryptedSecrets) {
    const decryptedJson = decryptSecret(data._encryptedSecrets);
    try {
      const parsed = JSON.parse(decryptedJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingSecrets = parsed;
      }
    } catch {
      throw new Error("MALFORMED_ENCRYPTED_SECRETS: Decrypted payload was not valid JSON object.");
    }
  }

  // 2. Extract eligible legacy plaintext credentials
  const extractedPlaintext: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (SENSITIVE_INTEGRATION_FIELDS.has(key) && typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        // Strict guard: NEVER encrypt masked placeholders
        if (trimmed.includes("••••")) {
          continue;
        }
        extractedPlaintext[key] = trimmed;
      }
    }
  }

  // Merge secrets: existing decrypted secrets + extracted plaintext
  const mergedSecrets: Record<string, any> = {
    ...existingSecrets,
    ...extractedPlaintext
  };

  const secretsCount = Object.keys(mergedSecrets).length;
  if (secretsCount === 0) {
    throw new Error("NO_SECRETS_TO_ENCRYPT: No valid unmasked secrets were extracted for encryption.");
  }

  // Re-verify no value in mergedSecrets contains masked placeholders
  for (const [key, val] of Object.entries(mergedSecrets)) {
    if (typeof val === "string" && val.includes("••••")) {
      throw new Error(`CRITICAL_GUARD_VIOLATION: Attempted to encrypt masked placeholder for field "${key}".`);
    }
  }

  // 3. Encrypt via production encryptSecret (AES-256-GCM)
  const encryptedPayload = encryptSecret(JSON.stringify(mergedSecrets), targetKeyId);

  // 4. Produce sanitized configuration using application conventions
  const sanitizedConfig = sanitizeIntegrationConfig({
    ...config,
    ...mergedSecrets
  });

  // Preserve all non-sensitive configuration properties exactly
  const finalConfig: Record<string, any> = {
    ...config,
    ...sanitizedConfig
  };

  const updatedDoc: Record<string, any> = {
    ...data,
    config: finalConfig,
    _secretsEncrypted: true,
    _encryptedSecrets: encryptedPayload,
    _legacySecretsMigratedAt: new Date().toISOString()
  };

  return {
    updatedDoc,
    encryptedPayload,
    secretsCount
  };
}

/**
 * Executes migration for a single document inside a Firestore transaction.
 */
export async function migrateSingleDocumentInTransaction(
  transaction: Transaction,
  docRef: DocumentReference,
  options: {
    targetKeyId?: string;
    dryRun?: boolean;
    keyringConfigured?: boolean;
  }
): Promise<SingleMigrationResult> {
  const { targetKeyId, dryRun = true, keyringConfigured = isIntegrationEncryptionConfigured() } = options;

  // Read latest document inside the transaction
  const freshSnap = await transaction.get(docRef);
  if (!freshSnap.exists) {
    return {
      status: "no_sensitive_secrets",
      migrated: false,
      skipped: true,
      dryRun,
      notes: "Document not found or deleted"
    };
  }

  const freshData = freshSnap.data() || {};
  const classification = classifyHistoricalRecord(docRef.path, freshData, keyringConfigured);

  // If not eligible for migration, do not modify
  if (
    classification.status !== "legacy_plaintext" &&
    classification.status !== "mixed_encrypted_plaintext"
  ) {
    return {
      status: classification.status,
      migrated: false,
      skipped: true,
      dryRun,
      notes: classification.notes
    };
  }

  // Compute transformed document
  const { updatedDoc } = computeMigrationPayload(freshData, { targetKeyId });

  if (dryRun) {
    return {
      status: classification.status,
      migrated: false,
      skipped: false,
      dryRun: true,
      notes: "Dry run: would encrypt and redact credentials"
    };
  }

  // Atomic transactional write
  transaction.update(docRef, {
    config: updatedDoc.config,
    _secretsEncrypted: true,
    _encryptedSecrets: updatedDoc._encryptedSecrets,
    _legacySecretsMigratedAt: updatedDoc._legacySecretsMigratedAt
  });

  return {
    status: classification.status,
    migrated: true,
    skipped: false,
    dryRun: false,
    notes: "Successfully encrypted secrets and redacted config"
  };
}

/**
 * Validates CLI execution arguments and environment isolation safeguards.
 * Strictly requires explicit --project, --database, and --environment.
 * Fails closed before any database initialization occurs.
 */
export function validateEnvironmentAndTargets(
  options: {
    targetProject?: string;
    targetDatabase?: string;
    targetEnvironment?: string;
    backupReference?: string;
    execute?: boolean;
    [key: string]: any;
  },
  actualConfig: FirebaseAppletConfig
): void {
  const { targetProject, targetDatabase, targetEnvironment, execute = false } = options;

  if (!targetProject || !targetProject.trim()) {
    throw new Error("MISSING_TARGET_PROJECT: Explicit --project=<project-id> is required.");
  }
  if (!targetDatabase || !targetDatabase.trim()) {
    throw new Error("MISSING_TARGET_DATABASE: Explicit --database=<database-id> is required.");
  }
  if (!targetEnvironment || !targetEnvironment.trim()) {
    throw new Error("MISSING_TARGET_ENVIRONMENT: Explicit --environment=<env> is required.");
  }

  const normalizedEnv = targetEnvironment.trim().toLowerCase();
  const normalizedProject = targetProject.trim();
  const normalizedDb = targetDatabase.trim();

  // Safeguard: Refuse mismatched project or database against actual environment configuration
  if (actualConfig.projectId && actualConfig.projectId !== normalizedProject) {
    throw new Error(
      `TARGET_PROJECT_MISMATCH: Configured project "${actualConfig.projectId}" does not match requested --project="${normalizedProject}".`
    );
  }
  if (actualConfig.firestoreDatabaseId && actualConfig.firestoreDatabaseId !== normalizedDb) {
    throw new Error(
      `TARGET_DATABASE_MISMATCH: Configured database "${actualConfig.firestoreDatabaseId}" does not match requested --database="${normalizedDb}".`
    );
  }

  // Safeguard: Strict refusal of production live writes in this utility version
  const isProductionTarget =
    normalizedEnv === "production" ||
    normalizedProject === KNOWN_PRODUCTION_PROJECT ||
    normalizedDb === KNOWN_PRODUCTION_DB ||
    process.env.NODE_ENV === "production";

  if (isProductionTarget && execute) {
    throw new Error(
      "PRODUCTION_EXECUTION_DISABLED: Live writes against production are strictly disabled in this migration utility. " +
      "Production migration requires a dedicated operational authorization step."
    );
  }

  // Safeguard: If live execution is requested, require a backup reference
  if (execute) {
    if (!options.backupReference || !options.backupReference.trim()) {
      throw new Error(
        "BACKUP_REFERENCE_REQUIRED: Live execution (--execute) requires an explicit --backup-reference=<gcs-uri-or-id>."
      );
    }
  }
}

/**
 * Main migration execution workflow.
 * Uses deterministic two-level cursor pagination (.limit(batchSize) and startAfter())
 * to ensure memory safety across both organizations and integration subcollections.
 */
export async function migrateHistoricalPlaintextCredentials(
  options: HistoricalMigrationOptions
): Promise<HistoricalMigrationStats> {
  const {
    db,
    dryRun = true,
    execute = false,
    batchSize = 50,
    maxDocs = 1000,
    resumeFrom,
    orgIdFilter,
    targetKeyId,
    silent = false
  } = options;

  const isLive = execute && !dryRun;

  const stats: HistoricalMigrationStats = {
    scanned: 0,
    eligible: 0,
    migratedPlaintext: 0,
    migratedMixed: 0,
    skippedAlreadyEncrypted: 0,
    skippedNoSecrets: 0,
    manualRemediationCount: 0,
    failed: 0,
    dryRun: !isLive,
    maxDocsReached: false,
    lastEvaluatedDocPath: null,
    lastSuccessfulDocPath: null,
    lastFailedDocPath: null,
    resumptionCheckpoint: null,
    failedDocPaths: [],
    manualRemediationRecords: [],
    errors: []
  };

  if (!isIntegrationEncryptionConfigured()) {
    throw new Error("ENCRYPTION_KEY_REQUIRED: Migration cannot proceed without a valid configured keyring.");
  }

  // Parse resume checkpoint if provided
  let resumeOrgId: string | null = null;
  let resumeIntId: string | null = null;
  if (resumeFrom && resumeFrom.trim()) {
    const cleanPath = resumeFrom.trim().replace(/^\//, "");
    const parts = cleanPath.split("/");
    if (parts.length >= 4 && parts[0] === "organizations" && parts[2] === "integrations") {
      resumeOrgId = parts[1];
      resumeIntId = parts[3];
    } else {
      throw new Error(
        `INVALID_RESUME_CHECKPOINT: Checkpoint must follow "organizations/{orgId}/integrations/{intId}", received "${resumeFrom}".`
      );
    }
  }

  // Level 1: Page through organizations with .limit(batchSize) and startAfter()
  let lastOrgSnapshot: FirebaseFirestore.DocumentSnapshot | null = null;
  let hasMoreOrgs = true;

  while (hasMoreOrgs) {
    if (stats.scanned >= maxDocs) {
      stats.maxDocsReached = true;
      if (!silent) console.log(`[CAP_REACHED] Reached maximum document scan limit (${maxDocs}).`);
      break;
    }

    let orgsQuery: Query = db.collection("organizations");

    if (orgIdFilter) {
      orgsQuery = orgsQuery.where("id", "==", orgIdFilter);
      hasMoreOrgs = false; // Filtered to single org ID
    } else {
      orgsQuery = orgsQuery.orderBy(FieldPath.documentId());
      if (lastOrgSnapshot) {
        orgsQuery = orgsQuery.startAfter(lastOrgSnapshot);
      } else if (resumeOrgId) {
        orgsQuery = orgsQuery.startAt(resumeOrgId);
      }
      orgsQuery = orgsQuery.limit(batchSize);
    }

    const orgsSnap = await orgsQuery.get();
    if (orgsSnap.empty) {
      break;
    }

    lastOrgSnapshot = orgsSnap.docs[orgsSnap.docs.length - 1];
    if (orgsSnap.size < batchSize) {
      hasMoreOrgs = false;
    }

    for (const orgDoc of orgsSnap.docs) {
      const orgId = orgDoc.id;

      if (resumeOrgId && orgId < resumeOrgId) {
        continue;
      }

      // Level 2: Page through integrations for this organization with .limit(batchSize) and startAfter()
      let lastIntSnapshot: FirebaseFirestore.DocumentSnapshot | null = null;
      let hasMoreInts = true;
      const isResumeOrg = Boolean(resumeOrgId && orgId === resumeOrgId);

      while (hasMoreInts) {
        if (stats.scanned >= maxDocs) {
          stats.maxDocsReached = true;
          if (!silent) console.log(`[CAP_REACHED] Reached maximum document scan limit (${maxDocs}).`);
          return stats;
        }

        let integrationsRef: Query = db
          .collection("organizations")
          .doc(orgId)
          .collection("integrations")
          .orderBy(FieldPath.documentId());

        if (lastIntSnapshot) {
          integrationsRef = integrationsRef.startAfter(lastIntSnapshot);
        } else if (isResumeOrg && resumeIntId) {
          // Resume within this organization: start after the checkpoint integration
          integrationsRef = integrationsRef.startAfter(resumeIntId);
        }

        integrationsRef = integrationsRef.limit(batchSize);

        const integrationsSnap = await integrationsRef.get();
        if (integrationsSnap.empty) {
          break;
        }

        lastIntSnapshot = integrationsSnap.docs[integrationsSnap.docs.length - 1];
        if (integrationsSnap.size < batchSize) {
          hasMoreInts = false;
        }

        for (const intDoc of integrationsSnap.docs) {
          const intId = intDoc.id;
          const docPath = `organizations/${orgId}/integrations/${intId}`;

          if (stats.scanned >= maxDocs) {
            stats.maxDocsReached = true;
            if (!silent) console.log(`[CAP_REACHED] Reached maximum document scan limit (${maxDocs}).`);
            return stats;
          }

          stats.scanned++;
          stats.lastEvaluatedDocPath = docPath;

          try {
            let result: SingleMigrationResult;

            if (isLive) {
              result = await db.runTransaction(async (transaction) => {
                return migrateSingleDocumentInTransaction(transaction, intDoc.ref, {
                  targetKeyId,
                  dryRun: false,
                  keyringConfigured: true
                });
              });
            } else {
              // Dry-run in-memory evaluation
              const data = intDoc.data() || {};
              const classification = classifyHistoricalRecord(docPath, data, true);

              if (
                classification.status === "legacy_plaintext" ||
                classification.status === "mixed_encrypted_plaintext"
              ) {
                // Verify payload computation succeeds
                computeMigrationPayload(data, { targetKeyId });
                result = {
                  status: classification.status,
                  migrated: false,
                  skipped: false,
                  dryRun: true,
                  notes: "Dry run: would encrypt and redact credentials"
                };
              } else {
                result = {
                  status: classification.status,
                  migrated: false,
                  skipped: true,
                  dryRun: true,
                  notes: classification.notes
                };
              }
            }

            // Tally results
            switch (result.status) {
              case "legacy_plaintext":
                stats.eligible++;
                if (result.migrated || result.dryRun) stats.migratedPlaintext++;
                break;
              case "mixed_encrypted_plaintext":
                stats.eligible++;
                if (result.migrated || result.dryRun) stats.migratedMixed++;
                break;
              case "already_encrypted":
                stats.skippedAlreadyEncrypted++;
                break;
              case "no_sensitive_secrets":
                stats.skippedNoSecrets++;
                break;
              case "masked_only_unencrypted":
              case "malformed_encrypted":
              case "unknown_heuristic_fields":
              case "unsupported_nested_structure":
                stats.manualRemediationCount++;
                stats.manualRemediationRecords.push({
                  docPath,
                  status: result.status,
                  reason: result.notes || "Requires manual remediation"
                });
                break;
            }

            // On success or safe evaluation, advance checkpoint
            stats.lastSuccessfulDocPath = docPath;
            stats.resumptionCheckpoint = docPath;

            if (!silent) {
              const actionTag = isLive ? (result.migrated ? "[MIGRATED]" : "[SKIPPED]") : "[DRY-RUN]";
              console.log(`${actionTag} ${docPath} (${result.status})`);
            }
          } catch (err: any) {
            stats.failed++;
            stats.lastFailedDocPath = docPath;
            stats.failedDocPaths.push(docPath);
            stats.errors.push({ docPath, error: err?.message || String(err) });
            if (!silent) {
              console.error(`[ERROR] Migration failed for ${docPath}: ${err?.message || err}`);
            }
          }
        }
      }
    }
  }

  return stats;
}

/**
 * Formats a sanitized summary report of migration results with clear checkpoint telemetry.
 */
export function formatSanitizedMigrationReport(stats: HistoricalMigrationStats): string {
  const lines: string[] = [];

  lines.push("================================================================================");
  lines.push(`🛡️  ECHONOTE HISTORICAL CREDENTIAL MIGRATION REPORT (${stats.dryRun ? "DRY-RUN" : "LIVE EXECUTION"})`);
  lines.push("================================================================================");
  lines.push(`Total Documents Scanned:           ${stats.scanned}`);
  lines.push(`Total Eligible Documents:          ${stats.eligible}`);
  lines.push(`  - Migrated Plaintext:            ${stats.migratedPlaintext}`);
  lines.push(`  - Migrated Mixed (Merged):       ${stats.migratedMixed}`);
  lines.push(`Skipped (Already Encrypted):       ${stats.skippedAlreadyEncrypted}`);
  lines.push(`Skipped (No Secrets Detected):     ${stats.skippedNoSecrets}`);
  lines.push(`Manual Remediation Required:       ${stats.manualRemediationCount}`);
  lines.push(`Failed Transactions:               ${stats.failed}`);
  if (stats.maxDocsReached) {
    lines.push(`⚠️  Processing stopped: reached global maxDocs threshold.`);
  }
  lines.push("--------------------------------------------------------------------------------");
  lines.push("CHECKPOINT & RESUMPTION TELEMETRY:");
  lines.push(`  Last Evaluated Document:         ${stats.lastEvaluatedDocPath || "None"}`);
  lines.push(`  Last Successful Document:        ${stats.lastSuccessfulDocPath || "None"}`);
  lines.push(`  Last Failed Document:            ${stats.lastFailedDocPath || "None"}`);
  lines.push(`  Resumption Checkpoint:           ${stats.resumptionCheckpoint || "None"}`);
  lines.push("--------------------------------------------------------------------------------");

  if (stats.failed > 0 && stats.lastFailedDocPath) {
    lines.push("OPERATOR FAILURE RECOVERY INSTRUCTIONS:");
    lines.push(`  1. Document "${stats.lastFailedDocPath}" encountered a transaction error.`);
    lines.push(`  2. Safe resumption checkpoint: ${stats.resumptionCheckpoint || "(Start of scope)"}`);
    lines.push(`  3. To retry the failed document after resolving contention/network issues, run with:`);
    lines.push(`     --resume-from=${stats.resumptionCheckpoint}`);
    lines.push(`  4. If the failure was caused by corrupted data and must be bypassed, run with:`);
    lines.push(`     --resume-from=${stats.lastFailedDocPath}`);
    lines.push("--------------------------------------------------------------------------------");
  }

  if (stats.manualRemediationRecords.length > 0) {
    lines.push("MANUAL REMEDIATION RECORDS (SANITIZED PATHS ONLY):");
    for (const rec of stats.manualRemediationRecords) {
      lines.push(`  ⚠️  [${rec.status.toUpperCase()}] ${rec.docPath} - Reason: ${rec.reason}`);
    }
    lines.push("--------------------------------------------------------------------------------");
  }

  if (stats.errors.length > 0) {
    lines.push("TRANSACTION ERRORS (ZERO SECRET LEAKAGE):");
    for (const err of stats.errors) {
      lines.push(`  ❌ ${err.docPath}: ${err.error}`);
    }
    lines.push("--------------------------------------------------------------------------------");
  }

  lines.push("================================================================================");
  return lines.join("\n");
}

/**
 * CLI Entrypoint with comprehensive safety validations.
 */
async function main() {
  const args = process.argv.slice(2);

  const getArg = (name: string): string | undefined => {
    const prefix = `--${name}=`;
    const found = args.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };

  // Strictly capture explicit CLI arguments without silent config defaults
  const projectArg = getArg("project")?.trim();
  const databaseArg = getArg("database")?.trim();
  const envArg = getArg("environment")?.trim();
  const backupArg = getArg("backup-reference")?.trim();
  const resumeArg = getArg("resume-from")?.trim();
  const batchSizeArg = getArg("batch-size")?.trim();
  const maxDocsArg = getArg("max-docs")?.trim();
  const executeFlag = args.includes("--execute");

  const actualConfig = getFirebaseConfig();

  const options: HistoricalMigrationOptions = {
    db: null as any, // Initialized ONLY after target validation passes
    dryRun: !executeFlag,
    execute: executeFlag,
    targetProject: projectArg || "",
    targetDatabase: databaseArg || "",
    targetEnvironment: envArg || "",
    backupReference: backupArg,
    resumeFrom: resumeArg,
    batchSize: batchSizeArg ? parseInt(batchSizeArg, 10) : 50,
    maxDocs: maxDocsArg ? parseInt(maxDocsArg, 10) : 1000
  };

  try {
    // 1. Validate target arguments BEFORE initializing Firestore
    validateEnvironmentAndTargets(options, actualConfig);

    // 2. Safe client initialization after target verification passes
    options.db = getAdminFirestore();

    console.log(`🚀 Initializing Historical Credential Migration (${executeFlag ? "LIVE" : "DRY-RUN"})...`);
    console.log(`   Target Project:     ${options.targetProject}`);
    console.log(`   Target Database:    ${options.targetDatabase}`);
    console.log(`   Target Environment: ${options.targetEnvironment}`);
    if (backupArg) {
      console.log(`   Backup Reference:   ${backupArg}`);
      console.log(`   Notice: Backup reference provided. Operator must verify backup integrity prior to live run.`);
    }

    const stats = await migrateHistoricalPlaintextCredentials(options);
    console.log("\n" + formatSanitizedMigrationReport(stats));
  } catch (err: any) {
    console.error("\n❌ Migration halted safely:", err.message);
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("migrate-historical-plaintext-credentials.ts") ||
    process.argv[1].endsWith("migrate-historical-plaintext-credentials.js"))
) {
  main();
}
