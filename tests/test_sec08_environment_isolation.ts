/**
 * SEC-08 Environment Isolation & Safe Fallback Elimination Regression Tests
 *
 * Verifies that:
 * 1. Explicit staging configuration resolves only to staging resources (project, bucket, authDomain).
 * 2. Explicit development configuration does not resolve to production authDomain or resources.
 * 3. Emulator and test configurations isolate authDomain and cloud resources.
 * 4. Missing project or bucket configuration fails closed.
 * 5. Targeting production authDomain, database, or bucket from non-production fails closed.
 * 6. Contradictory environment configuration is rejected.
 * 7. Explicit production configuration resolves correctly with explicit authorization.
 * 8. Functions runtime classification: deployed detection, staging priority, emulator/test safety.
 * 9. Functions event-bucket validation: fail-closed mismatch and missing payload enforcement.
 * 10. Server and functions runtime code has eliminated unsafe hardcoded production fallbacks.
 */

// Ensure baseline test environment before module loading
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  getFirebaseConfig,
  getAdminBucket,
  getAuthoritativeBucketName,
  getRecordingAdminBucket,
  getAuthoritativeRecordingBucketName,
  resetFirebaseAdminInstancesForTesting,
  KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB,
  KNOWN_PRODUCTION_BUCKET,
  KNOWN_PRODUCTION_AUTH_DOMAIN,
  DEFAULT_TEST_PROJECT,
  DEFAULT_TEST_DB,
  DEFAULT_TEST_BUCKET,
  DEFAULT_TEST_AUTH_DOMAIN,
  DEFAULT_EMULATOR_PROJECT,
  DEFAULT_EMULATOR_DB,
  DEFAULT_EMULATOR_BUCKET,
  DEFAULT_EMULATOR_AUTH_DOMAIN,
  DEFAULT_LOCAL_DEV_PROJECT,
  DEFAULT_LOCAL_DEV_BUCKET,
  DEFAULT_LOCAL_DEV_AUTH_DOMAIN
} from '../lib/firebaseAdmin.ts';

const { resolveFunctionsStorageBucket, validateEventBucket } = await import('../functions/index.ts');

let passed = 0;
let failed = 0;

function runTest(name: string, fn: () => void) {
  const originalEnv = { ...process.env };
  try {
    resetFirebaseAdminInstancesForTesting();
    fn();
    console.log(`  ✅ [PASS] ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ [FAIL] ${name}`);
    console.error(`     ${err?.message || err}`);
    failed++;
  } finally {
    process.env = { ...originalEnv };
    resetFirebaseAdminInstancesForTesting();
  }
}

console.log('=== Running SEC-08 Environment Isolation Regression Tests ===\n');

// 1. Staging configuration resolution & authDomain sanitization
runTest('1a. Host staging configuration without FIREBASE_AUTH_DOMAIN resolves to staging authDomain, not production', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.FIREBASE_AUTH_DOMAIN;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, 'echonote-staging');
  assert.strictEqual(cfg.storageBucket, 'echonote-staging-reports');
  assert.strictEqual(cfg.firestoreDatabaseId, '(default)');
  assert.strictEqual(cfg.authDomain, 'echonote-staging.firebaseapp.com');
  assert.notStrictEqual(cfg.authDomain, KNOWN_PRODUCTION_AUTH_DOMAIN);

  const bucketName = getAuthoritativeBucketName();
  assert.strictEqual(bucketName, 'echonote-staging-reports');

  const bucket = getAdminBucket();
  assert.strictEqual(bucket.name, 'echonote-staging-reports');
});

runTest('1b. Staging with custom GOOGLE_CLOUD_PROJECT derives matching authDomain', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging-preview-15';
  process.env.STORAGE_BUCKET = 'echonote-staging-preview-15-reports';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.FIREBASE_AUTH_DOMAIN;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, 'echonote-staging-preview-15');
  assert.strictEqual(cfg.authDomain, 'echonote-staging-preview-15.firebaseapp.com');
});

runTest('1c. Staging with explicit non-production FIREBASE_AUTH_DOMAIN resolves custom domain', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.FIREBASE_AUTH_DOMAIN = 'auth.staging.echonote.app';

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.authDomain, 'auth.staging.echonote.app');
});

runTest('1d. Staging with FIREBASE_AUTH_DOMAIN set to production authDomain fails closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.FIREBASE_AUTH_DOMAIN = KNOWN_PRODUCTION_AUTH_DOMAIN;

  assert.throws(() => getFirebaseConfig(), /FIREBASE_AUTH_DOMAIN is set to the production auth domain/);
});

// 2. Development configuration does not inherit production authDomain
runTest('2. Development configuration resolves authDomain to local-dev and strips production config', () => {
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  process.env.NODE_ENV = 'development';
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIRESTORE_DATABASE_ID;
  delete process.env.FIREBASE_AUTH_DOMAIN;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, DEFAULT_LOCAL_DEV_PROJECT);
  assert.strictEqual(cfg.storageBucket, DEFAULT_LOCAL_DEV_BUCKET);
  assert.strictEqual(cfg.authDomain, DEFAULT_LOCAL_DEV_AUTH_DOMAIN);
  assert.notStrictEqual(cfg.authDomain, KNOWN_PRODUCTION_AUTH_DOMAIN);

  const bucketName = getAuthoritativeBucketName();
  assert.strictEqual(bucketName, DEFAULT_LOCAL_DEV_BUCKET);
});

// 3. Emulator mode resolves emulator authDomain
runTest('3. Emulator mode resolves authDomain to emulator domain and rejects production', () => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.FIREBASE_AUTH_DOMAIN;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, DEFAULT_EMULATOR_PROJECT);
  assert.strictEqual(cfg.authDomain, DEFAULT_EMULATOR_AUTH_DOMAIN);
  assert.notStrictEqual(cfg.authDomain, KNOWN_PRODUCTION_AUTH_DOMAIN);
});

// 4. Test configuration resolves test authDomain & rejects production authDomain
runTest('4a. Test configuration resolves authDomain to test domain', () => {
  process.env.NODE_ENV = 'test';
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIRESTORE_DATABASE_ID;
  delete process.env.FIREBASE_AUTH_DOMAIN;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, DEFAULT_TEST_PROJECT);
  assert.strictEqual(cfg.firestoreDatabaseId, DEFAULT_TEST_DB);
  assert.strictEqual(cfg.storageBucket, DEFAULT_TEST_BUCKET);
  assert.strictEqual(cfg.authDomain, DEFAULT_TEST_AUTH_DOMAIN);
  assert.notStrictEqual(cfg.authDomain, KNOWN_PRODUCTION_AUTH_DOMAIN);
});

runTest('4b. Test configuration attempting to target production authDomain fails closed', () => {
  process.env.NODE_ENV = 'test';
  process.env.FIREBASE_AUTH_DOMAIN = KNOWN_PRODUCTION_AUTH_DOMAIN;

  assert.throws(() => getFirebaseConfig(), /prohibited in non-production environments/);
});

// 5. Staging isolation guard rails for project and bucket
runTest('5a. In staging mode, setting GOOGLE_CLOUD_PROJECT to production fails closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.FIRESTORE_DATABASE_ID = '(default)';

  assert.throws(() => getFirebaseConfig(), /GOOGLE_CLOUD_PROJECT is set to production project/);
});

runTest('5b. Missing storage bucket configuration in staging mode fails closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  process.env.FIRESTORE_DATABASE_ID = '(default)';

  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is missing or empty/);
});

runTest('5c. Staging mode targeting production storage bucket fails closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  process.env.FIRESTORE_DATABASE_ID = '(default)';

  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to the production bucket/);
});

// 6. Contradictory environment configuration is rejected
runTest('6a. Contradictory environment configuration (production + staging) is rejected', () => {
  process.env.NODE_ENV = 'production';
  process.env.STAGING_ISOLATION_REQUIRED = 'true';

  assert.throws(() => getFirebaseConfig(), /Conflicting environment configuration/);
});

runTest('6b. Contradictory environment configuration (ALLOW_PRODUCTION + staging) is rejected', () => {
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.STAGING_ISOLATION_REQUIRED = 'true';

  assert.throws(() => getFirebaseConfig(), /ALLOW_PRODUCTION_RESOURCES=true cannot be combined with staging/);
});

// 7. Explicit production configuration resolves correctly
runTest('7a. Explicit production configuration resolves correctly with explicit authorization', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  delete process.env.FIREBASE_AUTH_DOMAIN;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, KNOWN_PRODUCTION_PROJECT);
  assert.strictEqual(cfg.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
  assert.strictEqual(cfg.storageBucket, KNOWN_PRODUCTION_BUCKET);
  assert.strictEqual(cfg.authDomain, KNOWN_PRODUCTION_AUTH_DOMAIN);

  const bucket = getAdminBucket();
  assert.strictEqual(bucket.name, KNOWN_PRODUCTION_BUCKET);
});

runTest('7b. Production mode without ALLOW_PRODUCTION_RESOURCES fails closed', () => {
  process.env.NODE_ENV = 'production';
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;

  assert.throws(() => getFirebaseConfig(), /explicit authorization required/);
});

// =========================================================================
// 8. Step 2A-U Cloud Functions Runtime Classification Tests (Table 4 minimum 17)
// =========================================================================

// Table 4 — Test 1: NODE_ENV=development, no GCP runtime indicators, no bucket -> Local dev fallback allowed
runTest('8.01 (Table Test 1): NODE_ENV=development, no GCP indicators, no bucket -> Local fallback allowed', () => {
  process.env.NODE_ENV = 'development';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTION_TARGET;
  delete process.env.K_REVISION;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  delete process.env.STAGING_ISOLATION_REQUIRED;
  delete process.env.ALLOW_PRODUCTION_RESOURCES;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// Table 4 — Test 2: NODE_ENV=development, K_SERVICE present, no bucket -> Fail closed
runTest('8.02 (Table Test 2): NODE_ENV=development, K_SERVICE present, no bucket -> Fail closed', () => {
  process.env.NODE_ENV = 'development';
  process.env.K_SERVICE = 'onAudioUpload';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Deployed Cloud Functions runtime detected/);
});

// Table 4 — Test 3: NODE_ENV=development, FUNCTION_TARGET present, no bucket -> Fail closed
runTest('8.03 (Table Test 3): NODE_ENV=development, FUNCTION_TARGET present, no bucket -> Fail closed', () => {
  process.env.NODE_ENV = 'development';
  process.env.FUNCTION_TARGET = 'onAudioUpload';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Deployed Cloud Functions runtime detected/);
});

// Table 4 — Test 4: NODE_ENV=development, K_REVISION present, no bucket -> Fail closed
runTest('8.04 (Table Test 4): NODE_ENV=development, K_REVISION present, no bucket -> Fail closed', () => {
  process.env.NODE_ENV = 'development';
  process.env.K_REVISION = 'onAudioUpload-00001-abc';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Deployed Cloud Functions runtime detected/);
});

// Table 4 — Test 5: NODE_ENV=test, deployed runtime indicators present, no bucket -> Fail closed
runTest('8.05 (Table Test 5): NODE_ENV=test, deployed runtime indicators present, no bucket -> Fail closed', () => {
  process.env.NODE_ENV = 'test';
  process.env.K_SERVICE = 'onAudioUpload';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Deployed Cloud Functions runtime detected/);
});

// Table 4 — Test 6: FUNCTIONS_EMULATOR=true, genuine local emulator, no bucket -> Local fallback allowed
runTest('8.06 (Table Test 6): FUNCTIONS_EMULATOR=true, genuine local emulator, no bucket -> Local fallback allowed', () => {
  delete process.env.NODE_ENV;
  delete process.env.K_SERVICE;
  delete process.env.FUNCTION_TARGET;
  delete process.env.K_REVISION;
  delete process.env.STAGING_ISOLATION_REQUIRED;
  process.env.FUNCTIONS_EMULATOR = 'true';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// Table 4 — Test 7: STAGING_ISOLATION_REQUIRED=true, NODE_ENV=development, no bucket -> Fail closed
runTest('8.07 (Table Test 7): STAGING_ISOLATION_REQUIRED=true, NODE_ENV=development, no bucket -> Fail closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'development';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Staging isolation is required, but STORAGE_BUCKET or FIREBASE_STORAGE_BUCKET is missing/);
});

// Table 4 — Test 8: Staging plus FUNCTIONS_EMULATOR=true, no staging bucket -> Fail closed
runTest('8.08 (Table Test 8): Staging plus FUNCTIONS_EMULATOR=true, no staging bucket -> Fail closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FUNCTIONS_EMULATOR = 'true';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Staging isolation is required, but STORAGE_BUCKET or FIREBASE_STORAGE_BUCKET is missing/);
});

// Table 4 — Test 9: Staging plus production bucket -> Reject
runTest('8.09 (Table Test 9): Staging plus production bucket -> Reject', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Staging cannot target production bucket/);
});

// Table 4 — Test 10: Staging plus ALLOW_PRODUCTION_RESOURCES=true -> Reject
runTest('8.10 (Table Test 10): Staging plus ALLOW_PRODUCTION_RESOURCES=true -> Reject', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-bucket';

  assert.throws(() => resolveFunctionsStorageBucket(), /ALLOW_PRODUCTION_RESOURCES=true cannot be combined with staging mode/);
});

// Table 4 — Test 11: Production runtime without explicit authorization -> Fail closed
runTest('8.11 (Table Test 11): Production runtime without explicit authorization -> Fail closed', () => {
  process.env.NODE_ENV = 'production';
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(() => resolveFunctionsStorageBucket(), /Production mode requires ALLOW_PRODUCTION_RESOURCES=true/);
});

// Table 4 — Test 12: Authorized production configuration -> Preserve existing intended behavior
runTest('8.12 (Table Test 12): Authorized production configuration -> Returns production bucket', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, KNOWN_PRODUCTION_BUCKET);
});

// Table 4 — Test 13: Test mode without deployment indicators -> Preserve test fallback
runTest('8.13 (Table Test 13): Test mode without deployment indicators -> Preserve test fallback', () => {
  process.env.NODE_ENV = 'test';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTION_TARGET;
  delete process.env.K_REVISION;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  delete process.env.STAGING_ISOLATION_REQUIRED;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// Table 4 — Test 14: Missing event bucket -> Reject before Storage access
runTest('8.14 (Table Test 14): Missing event bucket -> Reject before Storage access', () => {
  assert.throws(
    () => validateEventBucket(undefined, 'echonote-staging-recordings'),
    /Event payload missing or empty bucket name/
  );
  assert.throws(
    () => validateEventBucket(null as any, 'echonote-staging-recordings'),
    /Event payload missing or empty bucket name/
  );
});

// Table 4 — Test 15: Empty event bucket -> Reject before Storage access
runTest('8.15 (Table Test 15): Empty event bucket -> Reject before Storage access', () => {
  assert.throws(
    () => validateEventBucket('', 'echonote-staging-recordings'),
    /Event payload missing or empty bucket name/
  );
  assert.throws(
    () => validateEventBucket('   ', 'echonote-staging-recordings'),
    /Event payload missing or empty bucket name/
  );
});

// Table 4 — Test 16: Event bucket differs from STORAGE_BUCKET -> Reject before Storage access
runTest('8.16 (Table Test 16): Event bucket differs from STORAGE_BUCKET -> Reject before Storage access', () => {
  assert.throws(
    () => validateEventBucket('echonote-2509.firebasestorage.app', 'echonote-staging-recordings'),
    /Event bucket mismatch! Incoming event bucket 'echonote-2509.firebasestorage.app' does not match authoritative configured bucket 'echonote-staging-recordings'/
  );
  assert.throws(
    () => validateEventBucket('malicious-bucket', 'echonote-staging-recordings'),
    /Event bucket mismatch! Incoming event bucket 'malicious-bucket' does not match authoritative configured bucket 'echonote-staging-recordings'/
  );
});

// Table 4 — Test 17: Event bucket matches STORAGE_BUCKET -> Continue normal processing
runTest('8.17 (Table Test 17): Event bucket matches STORAGE_BUCKET -> Continue normal processing', () => {
  const authoritative = 'echonote-staging-recordings';
  const validated = validateEventBucket('echonote-staging-recordings', authoritative);
  assert.strictEqual(validated, authoritative);

  const prodBucket = KNOWN_PRODUCTION_BUCKET;
  const validatedProd = validateEventBucket(prodBucket, prodBucket);
  assert.strictEqual(validatedProd, prodBucket);
});

// Additional contradictory test: Deployed runtime with local emulator indicators -> Reject
runTest('8.18 Deployed runtime with emulator indicators fails closed', () => {
  process.env.K_SERVICE = 'onAudioUpload';
  process.env.FUNCTIONS_EMULATOR = 'true';

  assert.throws(() => resolveFunctionsStorageBucket(), /Deployed Cloud Functions runtime cannot run with local emulator indicators/);
});

// Additional test: Non-production attempting to pass production bucket directly -> Reject
runTest('8.19 Non-production environment attempting to configure production bucket fails closed', () => {
  process.env.NODE_ENV = 'development';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  delete process.env.ALLOW_PRODUCTION_RESOURCES;

  assert.throws(() => resolveFunctionsStorageBucket(), /Implicit or unauthorized selection of production bucket/);
});

// 9. Static source audits in server.ts and functions/index.ts
runTest('9a. Static source audit: server.ts has 0 unsafe storageBucket fallbacks and sanitizes authDomain', () => {
  const serverPath = path.join(process.cwd(), 'server.ts');
  const serverCode = fs.readFileSync(serverPath, 'utf8');

  // Verify no fallback expression defaulting to production bucket
  assert(
    !serverCode.includes('|| "echonote-2509.firebasestorage.app"'),
    'server.ts must not contain `|| "echonote-2509.firebasestorage.app"`'
  );
  assert(
    !serverCode.includes("|| 'echonote-2509.firebasestorage.app'"),
    "server.ts must not contain `|| 'echonote-2509.firebasestorage.app'`"
  );

  // Verify getAdminBucket and getRecordingAdminBucket are imported and used
  assert(
    serverCode.includes('import { appAdmin, db, firebaseConfig, getFirebaseConfig, getAdminBucket, getAuthoritativeBucketName, getRecordingAdminBucket, verifyLocalEmulatorsReachable }'),
    'server.ts must import getAdminBucket, getAuthoritativeBucketName, and getRecordingAdminBucket from firebaseAdmin'
  );
  assert(
    serverCode.includes('const recurringStorageBucket = getAdminBucket();'),
    'server.ts must keep recurringStorageBucket on getAdminBucket() (reports bucket)'
  );
  assert(
    serverCode.includes('getBucket: getRecordingAdminBucket'),
    'server.ts must wire recording workers/handlers to getRecordingAdminBucket'
  );

  // Verify checkIdentityPlatformReadiness does not default to echonote-2509
  assert(
    !serverCode.includes('process.env.GOOGLE_CLOUD_PROJECT || "echonote-2509"'),
    'checkIdentityPlatformReadiness must not fall back to "echonote-2509"'
  );

  // Verify SAML / SSO authDomain does not fall back to echonote-2509.firebaseapp.com
  assert(
    !serverCode.includes('firebaseConfig.authDomain || "echonote-2509.firebaseapp.com"'),
    'SAML / SSO config must not fall back to "echonote-2509.firebaseapp.com"'
  );
  assert(
    serverCode.includes('getResolvedAuthDomain()'),
    'SAML / SSO config must use getResolvedAuthDomain()'
  );
});

runTest('9b. Static source audit: functions/index.ts has 0 unsafe storageBucket fallbacks and exports resolver + validator', () => {
  const fnPath = path.join(process.cwd(), 'functions', 'index.ts');
  const fnCode = fs.readFileSync(fnPath, 'utf8');

  assert(
    !fnCode.includes("process.env.FIREBASE_STORAGE_BUCKET || 'echonote-2509.firebasestorage.app'"),
    "functions/index.ts must not contain fallback to 'echonote-2509.firebasestorage.app'"
  );
  assert(
    fnCode.includes('export function resolveFunctionsStorageBucket'),
    'functions/index.ts must export resolveFunctionsStorageBucket'
  );
  assert(
    fnCode.includes('export function validateEventBucket'),
    'functions/index.ts must export validateEventBucket'
  );
  assert(
    fnCode.includes('validateEventBucket(object.bucket, STORAGE_BUCKET)'),
    'functions/index.ts must validate object.bucket against STORAGE_BUCKET'
  );
  assert(
    fnCode.includes('admin.storage().bucket(STORAGE_BUCKET)'),
    'functions/index.ts must access Storage through verified STORAGE_BUCKET'
  );
});

// =========================================================================
// 10. Step 2A-W Local Development Bucket Rejection in Deployed and Staging Runtimes
// =========================================================================

// 10.1 Deployed runtime (K_SERVICE) + explicit dev bucket -> Reject
runTest('10.01 Deployed runtime (K_SERVICE) with explicit local dev bucket is rejected fail-closed', () => {
  process.env.K_SERVICE = 'onAudioUpload';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Deployed Cloud Functions runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.2 Deployed runtime (FUNCTION_TARGET) + explicit dev bucket -> Reject
runTest('10.02 Deployed runtime (FUNCTION_TARGET) with explicit local dev bucket is rejected fail-closed', () => {
  process.env.FUNCTION_TARGET = 'onAudioUpload';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Deployed Cloud Functions runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.3 Deployed runtime (K_REVISION) + explicit dev bucket -> Reject
runTest('10.03 Deployed runtime (K_REVISION) with explicit local dev bucket is rejected fail-closed', () => {
  process.env.K_REVISION = 'onAudioUpload-00001-xyz';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Deployed Cloud Functions runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.4 Deployed runtime with NODE_ENV=development + explicit dev bucket -> Reject
runTest('10.04 Deployed runtime with NODE_ENV=development and explicit local dev bucket is rejected fail-closed', () => {
  process.env.K_SERVICE = 'onAudioUpload';
  process.env.NODE_ENV = 'development';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Deployed Cloud Functions runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.5 Deployed runtime with NODE_ENV=test + explicit dev bucket -> Reject
runTest('10.05 Deployed runtime with NODE_ENV=test and explicit local dev bucket is rejected fail-closed', () => {
  process.env.K_SERVICE = 'onAudioUpload';
  process.env.NODE_ENV = 'test';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Deployed Cloud Functions runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.6 Staging mode + explicit dev bucket via STORAGE_BUCKET -> Reject
runTest('10.06 Staging mode with explicit local dev bucket via STORAGE_BUCKET is rejected fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Staging runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.7 Staging mode + explicit dev bucket via FIREBASE_STORAGE_BUCKET -> Reject
runTest('10.07 Staging mode with explicit local dev bucket via FIREBASE_STORAGE_BUCKET is rejected fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  delete process.env.STORAGE_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Staging runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.8 Staging mode + NODE_ENV=development + explicit dev bucket -> Reject
runTest('10.08 Staging mode with NODE_ENV=development and explicit local dev bucket is rejected fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'development';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Staging runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.9 Staging mode + FUNCTIONS_EMULATOR=true + explicit dev bucket -> Reject
runTest('10.09 Staging mode with FUNCTIONS_EMULATOR=true and explicit local dev bucket is rejected fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FUNCTIONS_EMULATOR = 'true';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Staging runtime cannot target local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 10.10 Staging mode + legitimate staging bucket -> Success
runTest('10.10 Staging mode with legitimate staging bucket succeeds and returns staging bucket', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, 'echonote-staging-recordings');
});

// 10.11 Deployed runtime + legitimate staging bucket -> Success
runTest('10.11 Deployed runtime with legitimate staging bucket succeeds and returns staging bucket', () => {
  process.env.K_SERVICE = 'onAudioUpload';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, 'echonote-staging-recordings');
});

// 10.12 Local development (no deployed indicators) + explicit dev bucket -> Success
runTest('10.12 Local development (no deployed indicators) with explicit dev bucket succeeds', () => {
  process.env.NODE_ENV = 'development';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTION_TARGET;
  delete process.env.K_REVISION;
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// 10.13 Local emulator (no deployed indicators) + explicit dev bucket -> Success
runTest('10.13 Local emulator (no deployed indicators) with explicit dev bucket succeeds', () => {
  process.env.FUNCTIONS_EMULATOR = 'true';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTION_TARGET;
  delete process.env.K_REVISION;
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// 10.14 Local test (no deployed indicators) + explicit dev bucket -> Success
runTest('10.14 Local test (no deployed indicators) with explicit dev bucket succeeds', () => {
  process.env.NODE_ENV = 'test';
  delete process.env.K_SERVICE;
  delete process.env.FUNCTION_TARGET;
  delete process.env.K_REVISION;
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// 10.15 Authorized production + production bucket -> Success
runTest('10.15 Authorized production with production bucket succeeds', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, KNOWN_PRODUCTION_BUCKET);
});

// 10.16 Unauthorized production + production bucket -> Reject
runTest('10.16 Unauthorized production with production bucket fails closed', () => {
  process.env.NODE_ENV = 'production';
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Implicit or unauthorized selection of production bucket/
  );
});

// =========================================================================
// 11. Step 2A-Y Conflicting Bucket Resolution & getAuthoritativeBucketName Hardening
// =========================================================================

// 11.01 Functions resolver: both variables set to same valid staging bucket -> accepts
runTest('11.01 Functions resolver: identical STORAGE_BUCKET and FIREBASE_STORAGE_BUCKET succeed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, 'echonote-staging-recordings');
});

// 11.02 Functions resolver: differing staging buckets -> rejects
runTest('11.02 Functions resolver: differing STORAGE_BUCKET and FIREBASE_STORAGE_BUCKET reject fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-alpha';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-beta';

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Conflicting storage bucket configuration: STORAGE_BUCKET='echonote-staging-alpha' and FIREBASE_STORAGE_BUCKET='echonote-staging-beta' do not match/
  );
});

// 11.03 Functions resolver: staging vs production conflict in either order -> rejects
runTest('11.03a Functions resolver: STORAGE_BUCKET staging + FIREBASE_STORAGE_BUCKET production -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Conflicting storage bucket configuration/
  );
});

runTest('11.03b Functions resolver: STORAGE_BUCKET production + FIREBASE_STORAGE_BUCKET staging -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Conflicting storage bucket configuration/
  );
});

// 11.04 Functions resolver: staging vs local dev conflict in either order -> rejects
runTest('11.04a Functions resolver: STORAGE_BUCKET staging + FIREBASE_STORAGE_BUCKET local dev -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Conflicting storage bucket configuration/
  );
});

runTest('11.04b Functions resolver: STORAGE_BUCKET local dev + FIREBASE_STORAGE_BUCKET staging -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';

  assert.throws(
    () => resolveFunctionsStorageBucket(),
    /Conflicting storage bucket configuration/
  );
});

// 11.05 Functions resolver: whitespace-only variable + valid second variable -> normal validation
runTest('11.05a Functions resolver: STORAGE_BUCKET whitespace + FIREBASE_STORAGE_BUCKET valid staging -> accepts', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = '    ';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, 'echonote-staging-recordings');
});

runTest('11.05b Functions resolver: STORAGE_BUCKET valid staging + FIREBASE_STORAGE_BUCKET whitespace -> accepts', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = '    ';

  const bucket = resolveFunctionsStorageBucket();
  assert.strictEqual(bucket, 'echonote-staging-recordings');
});

// 11.06 getAuthoritativeBucketName independently rejects production bucket in staging
runTest('11.06 getAuthoritativeBucketName independently rejects KNOWN_PRODUCTION_BUCKET in staging', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';

  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Staging isolation is required, but storage bucket is set to production bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 11.07 getAuthoritativeBucketName independently rejects DEFAULT_LOCAL_DEV_BUCKET in staging
runTest('11.07 getAuthoritativeBucketName independently rejects DEFAULT_LOCAL_DEV_BUCKET in staging', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';

  assert.throws(
    () => getAuthoritativeBucketName(DEFAULT_LOCAL_DEV_BUCKET),
    /Staging isolation is required, but storage bucket is set to local development bucket 'echonote-local-dev\.appspot\.com'/
  );
});

// 11.08 getAuthoritativeBucketName accepts valid custom staging bucket in staging
runTest('11.08 getAuthoritativeBucketName accepts valid custom staging bucket in staging', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';

  const resolved = getAuthoritativeBucketName('echonote-staging-user-uploads');
  assert.strictEqual(resolved, 'echonote-staging-user-uploads');
});

// =========================================================================
// 12. Step 2A-AA: Final SEC-08 Helper API Hardening Tests
// =========================================================================

// 12.01 Development + custom production bucket -> reject
runTest('12.01 Development + custom production bucket -> reject fail-closed', () => {
  process.env.NODE_ENV = 'development';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Unauthorized selection of production storage bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 12.02 Test + custom production bucket -> reject
runTest('12.02 Test + custom production bucket -> reject fail-closed', () => {
  process.env.NODE_ENV = 'test';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Unauthorized selection of production storage bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 12.03 Emulator + custom production bucket -> reject
runTest('12.03 Emulator + custom production bucket -> reject fail-closed', () => {
  process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Unauthorized selection of production storage bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 12.04 Staging + valid custom bucket without env vars -> accept
runTest('12.04 Staging + valid custom bucket without env vars -> accept', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  const res = getAuthoritativeBucketName('echonote-staging-user-uploads');
  assert.strictEqual(res, 'echonote-staging-user-uploads');
});

// 12.05 Staging + custom bucket + conflicting env vars -> reject
runTest('12.05 Staging + custom bucket + conflicting env vars -> reject', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-1';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-2';

  assert.throws(
    () => getAuthoritativeBucketName('echonote-staging-user-uploads'),
    /Conflicting storage bucket configuration/
  );
});

// 12.06 Authorized production + custom production bucket -> accept
runTest('12.06 Authorized production + custom production bucket -> accept', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;

  const res = getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET);
  assert.strictEqual(res, KNOWN_PRODUCTION_BUCKET);
});

// 13.01 Recording vs Reports caller separation in source files
runTest('13.01 Recording factories use recording bucket helpers while reports stay on reports bucket', () => {
  const monitoredFactory = fs.readFileSync(path.join(process.cwd(), 'lib', 'monitoredSourceFactory.ts'), 'utf8');
  const ingestionFactory = fs.readFileSync(path.join(process.cwd(), 'lib', 'ingestionProcessorFactory.ts'), 'utf8');

  assert(monitoredFactory.includes('getRecordingAdminBucket'), 'monitoredSourceFactory must use getRecordingAdminBucket');
  assert(!monitoredFactory.includes('getAdminBucket('), 'monitoredSourceFactory must not call getAdminBucket(');
  assert(ingestionFactory.includes('getRecordingAdminBucket'), 'ingestionProcessorFactory must use getRecordingAdminBucket');
  assert(!ingestionFactory.includes('getAdminBucket('), 'ingestionProcessorFactory must not call getAdminBucket(');
});

// 13.02 Recording bucket resolver enforces staging isolation and rejects reports-bucket fallback
runTest('13.02 getAuthoritativeRecordingBucketName enforces staging isolation', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  delete process.env.RECORDING_STORAGE_BUCKET;

  assert.throws(() => getAuthoritativeRecordingBucketName(), /RECORDING_STORAGE_BUCKET is missing or empty/);

  process.env.RECORDING_STORAGE_BUCKET = 'echonote-staging-reports';
  assert.throws(() => getAuthoritativeRecordingBucketName(), /cannot be equal to the reports bucket/);

  process.env.RECORDING_STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.strictEqual(getAuthoritativeRecordingBucketName(), 'echonote-staging-recordings');
  assert.strictEqual(getRecordingAdminBucket().name, 'echonote-staging-recordings');
  assert.strictEqual(getAdminBucket().name, 'echonote-staging-reports');
});

console.log('\n======================================================');
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('======================================================\n');

if (failed > 0) {
  process.exit(1);
}
