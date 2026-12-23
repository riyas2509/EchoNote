import assert from "node:assert";
import test from "node:test";
import admin from "firebase-admin";
import { getApps, deleteApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import {
  getFirebaseConfig,
  getFirebaseAdminApp,
  getAdminBucket,
  getAuthoritativeBucketName,
  getFirestoreRestBaseUrl,
  isLocalHost,
  resetFirebaseAdminInstancesForTesting,
  KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB,
  KNOWN_PRODUCTION_BUCKET,
  KNOWN_PRODUCTION_AUTH_DOMAIN,
  DEFAULT_EMULATOR_PROJECT,
  DEFAULT_EMULATOR_DB,
  DEFAULT_EMULATOR_BUCKET,
  DEFAULT_LOCAL_DEV_PROJECT,
  DEFAULT_LOCAL_DEV_DB,
  DEFAULT_LOCAL_DEV_BUCKET,
} from "../lib/firebaseAdmin.ts";
import {
  isSessionMfaVerified,
  evaluateOrgMfaPolicy,
  normalizeOrgRole,
  parseFirestoreRestFields,
} from "../middleware/auth.ts";

function clearEnv() {
  delete process.env.NODE_ENV;
  delete process.env.STAGING_ISOLATION_REQUIRED;
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  delete process.env.FIRESTORE_DATABASE_ID;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.FIREBASE_AUTH_DOMAIN;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  delete process.env.LOCAL_EMULATOR_MODE;
  resetFirebaseAdminInstancesForTesting();
}

test.beforeEach(clearEnv);
test.afterEach(clearEnv);

// 1. Real echonote-2509 authentication project identity with local persistence
test("1. Real echonote-2509 auth project identity with local persistence", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, "echonote-2509");
  assert.strictEqual(cfg.firestoreDatabaseId, DEFAULT_EMULATOR_DB); // (default)
  assert.strictEqual(cfg.storageBucket, DEFAULT_EMULATOR_BUCKET); // echonote-emulator.appspot.com
  assert.strictEqual(cfg.authDomain, "echonote-2509.firebaseapp.com");
  assert.notStrictEqual(cfg.storageBucket, KNOWN_PRODUCTION_BUCKET);
  assert.notStrictEqual(cfg.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
});

// 2. Configuration verification: Admin SDK initializes with echonote-2509 and public cert path prepared
test("2. Configuration verification: Admin SDK initializes with echonote-2509 without auth emulator", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";

  const app = getFirebaseAdminApp();
  assert.strictEqual(app.options.projectId, "echonote-2509");
  // Ensure FIREBASE_AUTH_EMULATOR_HOST is NOT set (token verification contacts public certs, not mock auth)
  assert.strictEqual(process.env.FIREBASE_AUTH_EMULATOR_HOST, undefined);
  // Note: Live token verification requires a running client session and is deferred to Step 3B.4
});

// 3. Cryptographic rejection verification: Malformed, synthetic, or wrong-audience tokens fail closed
test("3. Cryptographic rejection verification: Synthetic/invalid tokens are rejected by verifyIdToken without mock bypass", async () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";

  const app = getFirebaseAdminApp();
  const auth = getAuth(app);
  // An invalid, unsigned, or synthetic token must be rejected cryptographically
  await assert.rejects(
    async () => {
      await auth.verifyIdToken("invalid-synthetic-token-without-signature");
    },
    (err: any) => {
      return (
        err?.code === "auth/argument-error" ||
        err?.code === "auth/invalid-id-token" ||
        /Decoding Firebase ID token failed/i.test(err?.message || "")
      );
    }
  );
});

// 4. Unrelated project IDs remain rejected
test("4. Unrelated project IDs remain rejected in local emulator mode", () => {
  process.env.GOOGLE_CLOUD_PROJECT = "malicious-unrelated-project-999";
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";

  assert.throws(
    () => getFirebaseConfig(),
    /Unrecognized or unauthorized project ID 'malicious-unrelated-project-999'/
  );
});

// 5. Production Firestore database selection remains blocked
test("5. Production Firestore database selection remains blocked in emulator mode", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;

  assert.throws(
    () => getFirebaseConfig(),
    /Implicit or unauthenticated production resource selection is prohibited/
  );
});

// 6. Production Storage bucket selection remains blocked
test("6. Production Storage bucket selection remains blocked in emulator mode", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  assert.throws(
    () => getFirebaseConfig(),
    /Implicit or unauthenticated production resource selection is prohibited/
  );

  // Also via getAuthoritativeBucketName
  clearEnv();
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Implicit or unauthenticated production resource selection is prohibited|Unauthorized selection of production storage bucket/
  );
});

// 7. Missing Firestore emulator endpoint fails closed
test("7. Missing Firestore emulator endpoint fails closed when targeting echonote-2509", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
  // FIRESTORE_EMULATOR_HOST is missing

  assert.throws(
    () => getFirebaseConfig(),
    /requires FIRESTORE_EMULATOR_HOST to be set\. Fail-closed: refusing production Firestore access/
  );
});

// 8. Missing Storage emulator endpoint fails closed
test("8. Missing Storage emulator endpoint fails closed when targeting echonote-2509", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  // FIREBASE_STORAGE_EMULATOR_HOST is missing

  assert.throws(
    () => getFirebaseConfig(),
    /requires FIREBASE_STORAGE_EMULATOR_HOST to be set\. Fail-closed: refusing production Storage access/
  );
});

// 9. External/non-local emulator endpoints are rejected in local mode
test("9. External/non-local emulator endpoints are rejected fail-closed", () => {
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "192.168.1.105:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";

  assert.throws(
    () => getFirebaseConfig(),
    /FIRESTORE_EMULATOR_HOST must target a local address \(127\.0\.0\.1 or localhost\)/
  );

  clearEnv();
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "cloud-storage.internal.corp:9199";

  assert.throws(
    () => getFirebaseConfig(),
    /FIREBASE_STORAGE_EMULATOR_HOST must target a local address \(127\.0\.0\.1 or localhost\)/
  );

  // Wildcard bind address 0.0.0.0 is rejected as an emulator client destination
  clearEnv();
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "0.0.0.0:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";

  assert.throws(
    () => getFirebaseConfig(),
    /FIRESTORE_EMULATOR_HOST must target a local address \(127\.0\.0\.1 or localhost\)/
  );

  clearEnv();
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "0.0.0.0:9199";

  assert.throws(
    () => getFirebaseConfig(),
    /FIREBASE_STORAGE_EMULATOR_HOST must target a local address \(127\.0\.0\.1 or localhost\)/
  );

  // Accepted local loopback host forms
  assert.strictEqual(isLocalHost("127.0.0.1:8080"), true);
  assert.strictEqual(isLocalHost("localhost:8080"), true);
  assert.strictEqual(isLocalHost("::1:8080"), true);
  assert.strictEqual(isLocalHost("[::1]:8080"), true);
  assert.strictEqual(isLocalHost("http://localhost:8080"), true);
  assert.strictEqual(isLocalHost("http://127.0.0.1:8080"), true);

  // Rejected non-local or wildcard destination host forms
  assert.strictEqual(isLocalHost("0.0.0.0:8080"), false); // Wildcard bind address rejected
  assert.strictEqual(isLocalHost("0.0.0.0"), false);
  assert.strictEqual(isLocalHost("10.0.0.5:8080"), false); // Private LAN IP rejected
  assert.strictEqual(isLocalHost("192.168.1.1:8080"), false); // Private LAN IP rejected
  assert.strictEqual(isLocalHost("firestore.googleapis.com"), false); // Public domain rejected
  assert.strictEqual(isLocalHost("evil-host.com:8080"), false); // External domain rejected
  assert.strictEqual(isLocalHost(""), false); // Empty string rejected
  assert.strictEqual(isLocalHost(undefined), false); // Undefined rejected
});

// 10. Raw REST fallback cannot contact production Firestore in emulator mode
test("10. Raw REST fallback routes to local emulator and cannot contact production in emulator mode", () => {
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  const restBaseEmu = getFirestoreRestBaseUrl();
  assert.strictEqual(restBaseEmu, "http://127.0.0.1:8080/v1");
  assert.ok(!restBaseEmu.includes("firestore.googleapis.com"));

  // In non-production without emulator, raw REST is completely disabled (null)
  clearEnv();
  process.env.NODE_ENV = "development";
  const restBaseDev = getFirestoreRestBaseUrl();
  assert.strictEqual(restBaseDev, null);

  // In non-local/external emulator host, throws fail-closed
  clearEnv();
  process.env.FIRESTORE_EMULATOR_HOST = "evil-host.com:8080";
  assert.throws(
    () => getFirestoreRestBaseUrl(),
    /External emulator endpoint 'evil-host\.com:8080' rejected/
  );
});

// 11. Existing authentication, MFA and tenant enforcement behavior remains intact
test("11. Existing authentication, MFA and tenant enforcement helpers remain intact", () => {
  // isSessionMfaVerified checks
  assert.strictEqual(isSessionMfaVerified({ firebase: { sign_in_second_factor: "totp" } }), true);
  assert.strictEqual(isSessionMfaVerified({ sign_in_second_factor: "phone" }), true);
  assert.strictEqual(isSessionMfaVerified({ mfaEnabled: true }), false); // mfaEnabled flag does NOT prove session MFA
  assert.strictEqual(isSessionMfaVerified(null), false);

  // evaluateOrgMfaPolicy checks
  assert.strictEqual(evaluateOrgMfaPolicy({ mfaRequirement: "MFA_OPTIONAL" }, "member", false).allowed, true);
  assert.strictEqual(evaluateOrgMfaPolicy({ mfaRequirement: "MFA_REQUIRED_ADMINS" }, "owner", false).allowed, false);
  assert.strictEqual(evaluateOrgMfaPolicy({ mfaRequirement: "MFA_REQUIRED_ADMINS" }, "owner", true).allowed, true);
  assert.strictEqual(evaluateOrgMfaPolicy({ mfaRequirement: "MFA_ENFORCED_ALL" }, "member", false).allowed, false);
  assert.strictEqual(evaluateOrgMfaPolicy({ mfaRequirement: "MFA_ENFORCED_ALL" }, "member", true).allowed, true);

  // normalizeOrgRole checks
  assert.strictEqual(normalizeOrgRole("owner"), "owner");
  assert.strictEqual(normalizeOrgRole("org_admin"), "org_admin");
  assert.strictEqual(normalizeOrgRole("unknown"), "viewer");

  // parseFirestoreRestFields checks
  const parsed = parseFirestoreRestFields({
    name: { stringValue: "EchoNote Project" },
    active: { booleanValue: true },
    count: { integerValue: "42" },
  });
  assert.deepStrictEqual(parsed, {
    name: "EchoNote Project",
    active: true,
    count: 42,
  });
});

// 12. Existing staging and production configurations remain unchanged
test("12. Existing staging and production configurations remain unchanged", () => {
  // Production mode
  process.env.NODE_ENV = "production";
  process.env.ALLOW_PRODUCTION_RESOURCES = "true";
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;

  const prodCfg = getFirebaseConfig();
  assert.strictEqual(prodCfg.projectId, KNOWN_PRODUCTION_PROJECT);
  assert.strictEqual(prodCfg.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
  assert.strictEqual(prodCfg.storageBucket, KNOWN_PRODUCTION_BUCKET);
  assert.strictEqual(prodCfg.authDomain, KNOWN_PRODUCTION_AUTH_DOMAIN);

  // Staging mode
  clearEnv();
  process.env.STAGING_ISOLATION_REQUIRED = "true";
  process.env.FIRESTORE_DATABASE_ID = "staging-hermetic-db";
  process.env.STORAGE_BUCKET = "echonote-staging-bucket.appspot.com";
  process.env.GOOGLE_CLOUD_PROJECT = "echonote-staging";

  const stagingCfg = getFirebaseConfig();
  assert.strictEqual(stagingCfg.projectId, "echonote-staging");
  assert.strictEqual(stagingCfg.firestoreDatabaseId, "staging-hermetic-db");
  assert.strictEqual(stagingCfg.storageBucket, "echonote-staging-bucket.appspot.com");
  assert.strictEqual(stagingCfg.authDomain, "echonote-staging.firebaseapp.com");
});
