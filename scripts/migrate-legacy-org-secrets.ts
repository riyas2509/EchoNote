/**
 * scripts/migrate-legacy-org-secrets.ts
 *
 * Auditable Legacy Plaintext Credential Migration Tool (Task C)
 *
 * Migrates legacy plaintext credentials out of client-readable `organizations/{orgId}.securitySettings`:
 *   1. `securitySettings.googleClientSecret` / `microsoftClientSecret` -> `organizations/{orgId}/securitySecrets/sso_oauth`
 *   2. `securitySettings.apiKeys` -> `organizations/{orgId}/apiKeys/{keyId}` (SHA-256 `keyHash` + `last4`)
 *   3. Verifies exact equality of each migrated record before any plaintext cleanup.
 *
 * Safety:
 *   - Defaults to `--dry-run` (read-only).
 *   - Never logs plaintext secret values or key hashes.
 *   - Never overwrites conflicting destination credentials.
 *   - Requires `--execute --confirm-migration` to write migrated records.
 *   - Requires `--cleanup-plaintext` (in addition to `--execute --confirm-migration`) to remove legacy fields,
 *     and only removes a legacy field if its corresponding destination value is verified as equal.
 */

import crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { getAdminFirestore } from "../lib/firebaseAdmin.ts";

export interface OrgMigrationReport {
  organizationId: string;
  mode: "dry-run" | "execute";
  legacyGoogleSecretPresent: boolean;
  legacyMicrosoftSecretPresent: boolean;
  legacyApiKeyCount: number;
  migratedOAuthSecrets: boolean;
  verifiedGoogleSecret: boolean;
  verifiedMicrosoftSecret: boolean;
  verifiedOAuthSecrets: boolean;
  migratedApiKeys: number;
  verifiedApiKeys: number;
  cleanedGoogleSecret: boolean;
  cleanedMicrosoftSecret: boolean;
  cleanedApiKeys: boolean;
  cleanedPlaintextFields: boolean;
  conflicts: string[];
  notes: string[];
}

export async function runLegacyCredentialMigration(options: {
  db: FirebaseFirestore.Firestore;
  dryRun?: boolean;
  cleanupPlaintext?: boolean;
}): Promise<OrgMigrationReport[]> {
  const dryRun = options.dryRun !== false;
  const cleanupPlaintext = Boolean(options.cleanupPlaintext) && !dryRun;
  const orgsSnap = await options.db.collection("organizations").get();
  const reports: OrgMigrationReport[] = [];

  for (const orgDoc of orgsSnap.docs) {
    const orgId = orgDoc.id;
    const data = orgDoc.data() || {};
    const sec = data.securitySettings || {};

    const normalizedGoogle = typeof sec.googleClientSecret === "string" ? sec.googleClientSecret.trim() : "";
    const normalizedMs = typeof sec.microsoftClientSecret === "string" ? sec.microsoftClientSecret.trim() : "";
    const legacyGoogle = normalizedGoogle.length > 0;
    const legacyMs = normalizedMs.length > 0;
    const rawLegacyKeys: any[] = Array.isArray(sec.apiKeys) ? sec.apiKeys : [];
    const originalApiKeysSnapshot = JSON.stringify(rawLegacyKeys);

    const report: OrgMigrationReport = {
      organizationId: orgId,
      mode: dryRun ? "dry-run" : "execute",
      legacyGoogleSecretPresent: legacyGoogle,
      legacyMicrosoftSecretPresent: legacyMs,
      legacyApiKeyCount: rawLegacyKeys.length,
      migratedOAuthSecrets: false,
      verifiedGoogleSecret: !legacyGoogle,
      verifiedMicrosoftSecret: !legacyMs,
      verifiedOAuthSecrets: !legacyGoogle && !legacyMs,
      migratedApiKeys: 0,
      verifiedApiKeys: 0,
      cleanedGoogleSecret: false,
      cleanedMicrosoftSecret: false,
      cleanedApiKeys: false,
      cleanedPlaintextFields: false,
      conflicts: [],
      notes: []
    };

    if (!legacyGoogle && !legacyMs && rawLegacyKeys.length === 0) {
      reports.push(report);
      continue;
    }

    if (dryRun) {
      if (legacyGoogle || legacyMs) {
        report.notes.push("Would copy legacy OAuth secret(s) to securitySecrets/sso_oauth and verify exact equality.");
      }
      if (rawLegacyKeys.length > 0) {
        report.notes.push(`Would inspect and migrate ${rawLegacyKeys.length} legacy API key entry(ies) to apiKeys subcollection and verify.`);
      }
      reports.push(report);
      continue;
    }

    // 1. Copy & verify OAuth secrets with exact equality and conflict protection
    if (legacyGoogle || legacyMs) {
      try {
        const secretRef = options.db.collection("organizations").doc(orgId).collection("securitySecrets").doc("sso_oauth");
        const existingSecretSnap = await secretRef.get();
        const existingSecretData = existingSecretSnap.exists ? existingSecretSnap.data() || {} : {};

        const payload: Record<string, any> = {};

        if (legacyGoogle) {
          const destGoogle = typeof existingSecretData.googleClientSecret === "string" ? existingSecretData.googleClientSecret : "";
          if (destGoogle && destGoogle !== normalizedGoogle) {
            report.conflicts.push("googleClientSecret");
            report.notes.push("Conflict: destination googleClientSecret differs from legacy source; preserving both.");
            report.verifiedGoogleSecret = false;
          } else if (!destGoogle) {
            payload.googleClientSecret = normalizedGoogle;
          }
        }

        if (legacyMs) {
          const destMs = typeof existingSecretData.microsoftClientSecret === "string" ? existingSecretData.microsoftClientSecret : "";
          if (destMs && destMs !== normalizedMs) {
            report.conflicts.push("microsoftClientSecret");
            report.notes.push("Conflict: destination microsoftClientSecret differs from legacy source; preserving both.");
            report.verifiedMicrosoftSecret = false;
          } else if (!destMs) {
            payload.microsoftClientSecret = normalizedMs;
          }
        }

        if (Object.keys(payload).length > 0) {
          payload.migratedAt = new Date().toISOString();
          await secretRef.set(payload, { merge: true });
          report.migratedOAuthSecrets = true;
        }

        const verifySnap = await secretRef.get();
        const verifyData = verifySnap.exists ? verifySnap.data() || {} : {};

        if (legacyGoogle) {
          report.verifiedGoogleSecret = verifyData.googleClientSecret === normalizedGoogle;
          if (!report.verifiedGoogleSecret && !report.conflicts.includes("googleClientSecret")) {
            report.notes.push("Verification failed: destination googleClientSecret did not match legacy source.");
          }
        }
        if (legacyMs) {
          report.verifiedMicrosoftSecret = verifyData.microsoftClientSecret === normalizedMs;
          if (!report.verifiedMicrosoftSecret && !report.conflicts.includes("microsoftClientSecret")) {
            report.notes.push("Verification failed: destination microsoftClientSecret did not match legacy source.");
          }
        }

        report.verifiedOAuthSecrets = report.verifiedGoogleSecret && report.verifiedMicrosoftSecret;

        await orgDoc.ref.update({
          "securitySettings.hasGoogleClientSecret": Boolean(verifyData.googleClientSecret),
          "securitySettings.hasMicrosoftClientSecret": Boolean(verifyData.microsoftClientSecret)
        });
      } catch (oauthErr: any) {
        if (legacyGoogle) report.verifiedGoogleSecret = false;
        if (legacyMs) report.verifiedMicrosoftSecret = false;
        report.verifiedOAuthSecrets = false;
        report.notes.push(`OAuth migration/verification failed: ${oauthErr?.message || "Unknown error"}`);
      }
    }

    // 2. Detect duplicate IDs across the complete original array before migrating any entries
    const idCounts = new Map<string, number>();
    for (const k of rawLegacyKeys) {
      if (k && typeof k === "object" && !Array.isArray(k) && typeof k.id === "string") {
        const trimmedId = k.id.trim();
        if (trimmedId) {
          idCounts.set(trimmedId, (idCounts.get(trimmedId) || 0) + 1);
        }
      }
    }
    const duplicateIds = new Set<string>(
      Array.from(idCounts.entries())
        .filter(([, count]) => count > 1)
        .map(([id]) => id)
    );
    for (const dupId of duplicateIds) {
      report.conflicts.push(`apiKey:${dupId}:duplicate_id`);
      report.notes.push(
        `Duplicate legacy API key ID "${dupId}" detected; refusing to migrate or verify duplicate entries and preserving source array.`
      );
    }

    // Hash, migrate & verify EVERY original legacy API-key array entry
    for (let idx = 0; idx < rawLegacyKeys.length; idx++) {
      const k = rawLegacyKeys[idx];
      if (!k || typeof k !== "object" || Array.isArray(k)) {
        report.conflicts.push(`apiKey:index_${idx}:malformed_entry`);
        report.notes.push(`Malformed or null legacy API key entry at index ${idx}; preserving legacy array.`);
        continue;
      }

      const rawId = typeof k.id === "string" ? k.id.trim() : "";
      if (!rawId || rawId.includes("/")) {
        report.conflicts.push(`apiKey:index_${idx}:missing_id`);
        report.notes.push(`Legacy API key entry at index ${idx} lacks a safe identity; preserving legacy array.`);
        continue;
      }
      const keyId = rawId;

      if (duplicateIds.has(keyId)) {
        continue;
      }

      if (typeof k.key !== "string" || k.key.trim().length === 0) {
        report.conflicts.push(`apiKey:${keyId}:missing_key`);
        report.notes.push(`Legacy API key ${keyId} lacks a usable key; preserving legacy array.`);
        continue;
      }

      if (k.status !== "active" && k.status !== "revoked") {
        report.conflicts.push(`apiKey:${keyId}:unsupported_status`);
        report.notes.push(
          `Unsupported legacy API key status (${String(k.status)}) for ${keyId}; refusing to activate and preserving source.`
        );
        continue;
      }

      const validatedStatus: "active" | "revoked" = k.status;
      const keyHash = crypto.createHash("sha256").update(k.key).digest("hex");
      const last4 = k.key.slice(-4);
      try {
        const keyRef = options.db.collection("organizations").doc(orgId).collection("apiKeys").doc(keyId);
        const existingKey = await keyRef.get();
        if (!existingKey.exists) {
          await keyRef.set({
            id: keyId,
            label: String(k.label || "Migrated API Key"),
            role: String(k.role || "Viewer"),
            status: validatedStatus,
            keyHash,
            last4,
            keyPreview: validatedStatus === "revoked" ? "REVOKED" : `••••••••••••••••••••${last4}`,
            createdAt: String(k.createdAt || new Date().toISOString()),
            migratedAt: new Date().toISOString()
          });
          report.migratedApiKeys++;
        } else if (existingKey.data()?.keyHash !== keyHash) {
          report.conflicts.push(`apiKey:${keyId}`);
          report.notes.push(`Conflict: destination apiKeys/${keyId} exists with a different keyHash; preserving source.`);
          continue;
        } else if (existingKey.data()?.status !== validatedStatus) {
          report.conflicts.push(`apiKey:${keyId}:status_mismatch`);
          report.notes.push(`Conflict: destination apiKeys/${keyId} status differs from legacy source; preserving source.`);
          continue;
        }

        const verifyKey = await keyRef.get();
        if (verifyKey.exists && verifyKey.data()?.keyHash === keyHash && verifyKey.data()?.status === validatedStatus) {
          report.verifiedApiKeys++;
        }
      } catch (keyErr: any) {
        report.notes.push(`API key ${keyId} migration/verification failed: ${keyErr?.message || "Unknown error"}`);
      }
    }

    // 3. Remove ONLY individually verified plaintext fields when cleanup is explicitly requested
    if (cleanupPlaintext) {
      const oauthCleanupPatch: Record<string, any> = {};
      if (legacyGoogle && report.verifiedGoogleSecret) {
        oauthCleanupPatch["securitySettings.googleClientSecret"] = FieldValue.delete();
        report.cleanedGoogleSecret = true;
      }
      if (legacyMs && report.verifiedMicrosoftSecret) {
        oauthCleanupPatch["securitySettings.microsoftClientSecret"] = FieldValue.delete();
        report.cleanedMicrosoftSecret = true;
      }
      if (Object.keys(oauthCleanupPatch).length > 0) {
        await orgDoc.ref.update(oauthCleanupPatch);
        report.cleanedPlaintextFields = true;
      }

      if (rawLegacyKeys.length > 0 && report.verifiedApiKeys === rawLegacyKeys.length) {
        const deletedApiKeys = await options.db.runTransaction(async (tx) => {
          const freshOrgSnap = await tx.get(orgDoc.ref);
          const freshSec = freshOrgSnap.exists ? freshOrgSnap.data()?.securitySettings || {} : {};
          const freshApiKeys = Array.isArray(freshSec.apiKeys) ? freshSec.apiKeys : null;
          if (!freshApiKeys || JSON.stringify(freshApiKeys) !== originalApiKeysSnapshot) {
            return false;
          }
          tx.update(orgDoc.ref, {
            "securitySettings.apiKeys": FieldValue.delete()
          });
          return true;
        });

        if (deletedApiKeys) {
          report.cleanedApiKeys = true;
          report.cleanedPlaintextFields = true;
        } else {
          report.conflicts.push("apiKeys:concurrent_modification");
          report.notes.push(
            "Skipped securitySettings.apiKeys cleanup because the source array changed concurrently during migration."
          );
        }
      } else if (rawLegacyKeys.length > 0) {
        report.notes.push("Preserved securitySettings.apiKeys because not all original legacy API-key entries were verified.");
      }
    }

    reports.push(report);
  }

  return reports;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("migrate-legacy-org-secrets.ts")) {
  const args = new Set(process.argv.slice(2));
  const execute = args.has("--execute") && args.has("--confirm-migration");
  const cleanup = args.has("--cleanup-plaintext");

  const db = getAdminFirestore();
  runLegacyCredentialMigration({
    db,
    dryRun: !execute,
    cleanupPlaintext: cleanup
  })
    .then((reports) => {
      console.log(JSON.stringify({ dryRun: !execute, cleanupPlaintext: cleanup, reports }, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error("Migration failed:", err?.message || err);
      process.exit(1);
    });
}
