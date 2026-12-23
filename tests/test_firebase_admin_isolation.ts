/**
 * EchoNote Firebase Admin Isolation & Production Guard Regression Tests
 * File: tests/test_firebase_admin_isolation.ts
 *
 * Verifies that:
 * 1. Unspecified and local development environments NEVER silently target production Firestore DB or bucket.
 * 2. Test mode isolates to safe test resources.
 * 3. Emulator mode isolates to emulator defaults and rejects production overrides.
 * 4. Staging mode strictly isolates and fails closed if production DB/bucket are targeted.
 * 5. Production mode requires explicit authorization (ALLOW_PRODUCTION_RESOURCES=true, NODE_ENV=production).
 * 6. Conflicting environment variables fail closed immediately.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  getFirebaseConfig,
  getAuthoritativeBucketName,
  getAuthoritativeRecordingBucketName,
  getRecordingAdminBucket,
  resetFirebaseAdminInstancesForTesting,
  KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB,
  KNOWN_PRODUCTION_BUCKET,
  DEFAULT_TEST_PROJECT,
  DEFAULT_TEST_DB,
  DEFAULT_TEST_BUCKET,
  DEFAULT_EMULATOR_PROJECT,
  DEFAULT_EMULATOR_DB,
  DEFAULT_EMULATOR_BUCKET,
  DEFAULT_LOCAL_DEV_PROJECT,
  DEFAULT_LOCAL_DEV_DB,
  DEFAULT_LOCAL_DEV_BUCKET,
} from '../lib/firebaseAdmin.ts';

const originalEnv = { ...process.env };

function cleanEnv() {
  process.env = { ...originalEnv };
  delete process.env.NODE_ENV;
  delete process.env.STAGING_ISOLATION_REQUIRED;
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  delete process.env.FIRESTORE_DATABASE_ID;
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  resetFirebaseAdminInstancesForTesting();
}

let passed = 0;
let total = 0;

function test(description: string, fn: () => void) {
  total++;
  try {
    cleanEnv();
    fn();
    console.log(`  ✓ [PASS] ${description}`);
    passed++;
  } catch (err: any) {
    console.error(`  ✗ [FAIL] ${description}:`, err.message);
    throw err;
  }
}

console.log('=== Running Firebase Admin Isolation & Production Guard Tests ===\n');

// 1. Unspecified environment
test('1. Unspecified environment defaults to safe local dev resources, NOT production', () => {
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.firestoreDatabaseId, DEFAULT_LOCAL_DEV_DB);
  assert.strictEqual(cfg.storageBucket, DEFAULT_LOCAL_DEV_BUCKET);
  assert.strictEqual(cfg.projectId, DEFAULT_LOCAL_DEV_PROJECT);
  assert.notStrictEqual(cfg.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
  assert.notStrictEqual(cfg.storageBucket, KNOWN_PRODUCTION_BUCKET);
});

// 2. Local development environment
test('2. NODE_ENV=development defaults to safe local dev resources, NOT production', () => {
  process.env.NODE_ENV = 'development';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.firestoreDatabaseId, DEFAULT_LOCAL_DEV_DB);
  assert.strictEqual(cfg.storageBucket, DEFAULT_LOCAL_DEV_BUCKET);
});

// 3. Test environment
test('3. NODE_ENV=test defaults to safe isolated test resources', () => {
  process.env.NODE_ENV = 'test';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.firestoreDatabaseId, DEFAULT_TEST_DB);
  assert.strictEqual(cfg.storageBucket, DEFAULT_TEST_BUCKET);
  assert.strictEqual(cfg.projectId, DEFAULT_TEST_PROJECT);
});

// 4. Test environment honors explicit custom test DB
test('4. NODE_ENV=test honors explicit non-production test DB override', () => {
  process.env.NODE_ENV = 'test';
  process.env.FIRESTORE_DATABASE_ID = 'custom-hermetic-unit-test-db';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.firestoreDatabaseId, 'custom-hermetic-unit-test-db');
});

// 5. Test environment rejects production DB
test('5. NODE_ENV=test throws error if FIRESTORE_DATABASE_ID targets production DB', () => {
  process.env.NODE_ENV = 'test';
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;
  assert.throws(() => getFirebaseConfig(), /prohibited in non-production environments/);
});

// 6. Test environment rejects production storage bucket
test('6. NODE_ENV=test throws error if STORAGE_BUCKET targets production bucket', () => {
  process.env.NODE_ENV = 'test';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  assert.throws(() => getFirebaseConfig(), /prohibited in non-production environments/);
});

// 7. Unspecified environment rejects production DB override
test('7. Unspecified environment throws error if FIRESTORE_DATABASE_ID targets production DB', () => {
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;
  assert.throws(() => getFirebaseConfig(), /prohibited in non-production environments/);
});

// 8. Emulator mode
test('8. FIRESTORE_EMULATOR_HOST sets emulator defaults and isolates from cloud', () => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.firestoreDatabaseId, DEFAULT_EMULATOR_DB);
  assert.strictEqual(cfg.storageBucket, DEFAULT_EMULATOR_BUCKET);
  assert.strictEqual(cfg.projectId, DEFAULT_EMULATOR_PROJECT);
});

// 9. Emulator mode rejects production DB
test('9. Emulator mode throws if production DB is configured as target', () => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;
  assert.throws(() => getFirebaseConfig(), /prohibited in non-production environments/);
});

// 10. Staging mode requires explicit non-production DB
test('10. Staging mode fails closed when FIRESTORE_DATABASE_ID is missing', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.STORAGE_BUCKET = 'staging-test-bucket';
  assert.throws(() => getFirebaseConfig(), /FIRESTORE_DATABASE_ID is missing or empty/);
});

// 11. Staging mode fails closed when STORAGE_BUCKET is missing
test('11. Staging mode fails closed when STORAGE_BUCKET is missing', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is missing or empty/);
});

// 12. Staging mode rejects production DB
test('12. Staging mode refuses configuration targeting production DB', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;
  process.env.STORAGE_BUCKET = 'staging-test-bucket';
  assert.throws(() => getFirebaseConfig(), /FIRESTORE_DATABASE_ID is set to the production database/);
});

// 13. Staging mode rejects production bucket
test('13. Staging mode refuses configuration targeting production bucket', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to the production bucket/);
});

// 14. Explicit production mode succeeds with all required flags
test('14. Explicit production mode succeeds when NODE_ENV=production, ALLOW_PRODUCTION_RESOURCES=true, and project is echonote-2509', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
  assert.strictEqual(cfg.storageBucket, KNOWN_PRODUCTION_BUCKET);
  assert.strictEqual(cfg.projectId, KNOWN_PRODUCTION_PROJECT);
});

// 15. Production mode fails closed without ALLOW_PRODUCTION_RESOURCES=true
test('15. Production mode fails closed if ALLOW_PRODUCTION_RESOURCES is missing', () => {
  process.env.NODE_ENV = 'production';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  assert.throws(() => getFirebaseConfig(), /ALLOW_PRODUCTION_RESOURCES is not 'true'/);
});

// 16. Production mode fails closed if project does not match production project
test('16. Production mode fails closed if GOOGLE_CLOUD_PROJECT does not match production', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'some-other-project-id';
  assert.throws(() => getFirebaseConfig(), /Production mode requires project 'echonote-2509'/);
});

// 17. Conflict: Production and Staging modes both indicated
test('17. Conflicting flags: NODE_ENV=production + STAGING_ISOLATION_REQUIRED=true fails closed', () => {
  process.env.NODE_ENV = 'production';
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  assert.throws(() => getFirebaseConfig(), /both production and staging modes are indicated/);
});

// 18. Conflict: ALLOW_PRODUCTION_RESOURCES=true with Staging mode
test('18. Conflicting flags: ALLOW_PRODUCTION_RESOURCES=true + STAGING_ISOLATION_REQUIRED=true fails closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-db';
  process.env.STORAGE_BUCKET = 'staging-bucket';
  assert.throws(() => getFirebaseConfig(), /cannot be combined with staging mode/);
});

// 19. Conflict: ALLOW_PRODUCTION_RESOURCES=true with Test mode
test('19. Conflicting flags: ALLOW_PRODUCTION_RESOURCES=true + NODE_ENV=test fails closed', () => {
  process.env.NODE_ENV = 'test';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  assert.throws(() => getFirebaseConfig(), /cannot be combined with test mode/);
});

// 20. Conflict: ALLOW_PRODUCTION_RESOURCES=true with Emulator
test('20. Conflicting flags: ALLOW_PRODUCTION_RESOURCES=true + FIRESTORE_EMULATOR_HOST fails closed', () => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  assert.throws(() => getFirebaseConfig(), /cannot be combined with active Firebase emulators/);
});

// 21. Production deploy script manifests include ALLOW_PRODUCTION_RESOURCES=true
test('21. Production deployment manifests explicitly include ALLOW_PRODUCTION_RESOURCES=true', () => {
  const deployScript = fs.readFileSync(path.join(process.cwd(), 'scripts', 'deploy-cloud-run.sh'), 'utf8');
  assert(deployScript.includes('ALLOW_PRODUCTION_RESOURCES=true'), 'scripts/deploy-cloud-run.sh must define ALLOW_PRODUCTION_RESOURCES=true');

  const b1aScript = fs.readFileSync(path.join(process.cwd(), 'deploy-cloud-run-B1A.sh'), 'utf8');
  assert(b1aScript.includes('ALLOW_PRODUCTION_RESOURCES=true'), 'deploy-cloud-run-B1A.sh must define ALLOW_PRODUCTION_RESOURCES=true');

  const declarativePrep = fs.readFileSync(path.join(process.cwd(), 'scripts', 'prepare-declarative-service.ts'), 'utf8');
  assert(declarativePrep.includes("ALLOW_PRODUCTION_RESOURCES: 'true'"), 'prepare-declarative-service.ts must define ALLOW_PRODUCTION_RESOURCES: true in DEFAULT_ORDINARY_ENV_VARS');
});

// 22. Staging mode rejects DEFAULT_LOCAL_DEV_BUCKET via STORAGE_BUCKET
test('22. Staging mode refuses configuration targeting local development bucket via STORAGE_BUCKET', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to local development bucket/);
});

// 23. Staging mode rejects DEFAULT_LOCAL_DEV_BUCKET via FIREBASE_STORAGE_BUCKET
test('23. Staging mode refuses configuration targeting local development bucket via FIREBASE_STORAGE_BUCKET', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  delete process.env.STORAGE_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to local development bucket/);
});

// 24. Staging mode with NODE_ENV=development rejects DEFAULT_LOCAL_DEV_BUCKET
test('24. Staging mode with NODE_ENV=development refuses local development bucket', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'development';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to local development bucket/);
});

// 25. Staging mode accepts valid staging bucket
test('25. Staging mode accepts legitimate non-production staging bucket', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.storageBucket, 'echonote-staging-recordings');
});

// 26. getAuthoritativeBucketName() in staging mode rejects DEFAULT_LOCAL_DEV_BUCKET
test('26. getAuthoritativeBucketName() in staging mode rejects DEFAULT_LOCAL_DEV_BUCKET fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.throws(
    () => getAuthoritativeBucketName(DEFAULT_LOCAL_DEV_BUCKET),
    /Staging isolation is required, but storage bucket is set to local development bucket/
  );
});

// 27. Staging mode + getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET) -> reject
test('27. getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET) in staging mode rejects production bucket fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Staging isolation is required, but storage bucket is set to production bucket/
  );
});

// 28. Staging mode + getAuthoritativeBucketName(DEFAULT_LOCAL_DEV_BUCKET) -> reject
test('28. getAuthoritativeBucketName(DEFAULT_LOCAL_DEV_BUCKET) in staging mode rejects local dev bucket fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.throws(
    () => getAuthoritativeBucketName(DEFAULT_LOCAL_DEV_BUCKET),
    /Staging isolation is required, but storage bucket is set to local development bucket/
  );
});

// 29. Staging mode + getAuthoritativeBucketName(custom staging bucket) -> accept
test('29. getAuthoritativeBucketName(custom staging bucket) in staging mode accepts valid staging bucket', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  const customBucket = 'echonote-staging-custom-records';
  const resolved = getAuthoritativeBucketName(customBucket);
  assert.strictEqual(resolved, customBucket);
});

// 30. Staging mode + production bucket via STORAGE_BUCKET -> reject
test('30. Staging mode rejects production bucket configured via STORAGE_BUCKET', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to the production bucket/);
});

// 31. Staging mode + production bucket via FIREBASE_STORAGE_BUCKET -> reject
test('31. Staging mode rejects production bucket configured via FIREBASE_STORAGE_BUCKET', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  delete process.env.STORAGE_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is set to the production bucket/);
});

// 32. Both variables set to same valid staging bucket -> accept
test('32. Both STORAGE_BUCKET and FIREBASE_STORAGE_BUCKET set to identical valid staging bucket -> accepts', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.storageBucket, 'echonote-staging-recordings');
});

// 33. Both variables set to different staging buckets -> reject
test('33. Both variables set to differing staging buckets -> rejects with conflict error', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-a';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-b';
  assert.throws(
    () => getFirebaseConfig(),
    /Conflicting storage bucket configuration: STORAGE_BUCKET='echonote-staging-a' and FIREBASE_STORAGE_BUCKET='echonote-staging-b' do not match/
  );
});

// 34. Staging variable + production variable conflict in either ordering -> reject
test('34a. STORAGE_BUCKET staging + FIREBASE_STORAGE_BUCKET production -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  assert.throws(
    () => getFirebaseConfig(),
    /Conflicting storage bucket configuration/
  );
});

test('34b. STORAGE_BUCKET production + FIREBASE_STORAGE_BUCKET staging -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.throws(
    () => getFirebaseConfig(),
    /Conflicting storage bucket configuration/
  );
});

// 35. Staging variable + local development variable conflict in either ordering -> reject
test('35a. STORAGE_BUCKET staging + FIREBASE_STORAGE_BUCKET local dev -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  assert.throws(
    () => getFirebaseConfig(),
    /Conflicting storage bucket configuration/
  );
});

test('35b. STORAGE_BUCKET local dev + FIREBASE_STORAGE_BUCKET staging -> rejects conflict', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.throws(
    () => getFirebaseConfig(),
    /Conflicting storage bucket configuration/
  );
});

// 36. Whitespace-only variable + valid second variable -> validate normal value
test('36a. STORAGE_BUCKET whitespace + FIREBASE_STORAGE_BUCKET valid staging -> accepts', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = '   ';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-recordings';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.storageBucket, 'echonote-staging-recordings');
});

test('36b. STORAGE_BUCKET valid staging + FIREBASE_STORAGE_BUCKET whitespace -> accepts', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  process.env.FIREBASE_STORAGE_BUCKET = '   ';
  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.storageBucket, 'echonote-staging-recordings');
});

// 37. Both variables unset in staging -> fails closed
test('37. Both variables unset in staging -> fails closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  assert.throws(() => getFirebaseConfig(), /STORAGE_BUCKET is missing or empty/);
});

// =========================================================================
// Step 2A-AA: Final SEC-08 Helper API Hardening Tests (38-49)
// =========================================================================

// 38. Development + production custom bucket -> reject
test('38. Development + production custom bucket is rejected fail-closed', () => {
  process.env.NODE_ENV = 'development';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Unauthorized selection of production storage bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 39. Test + production custom bucket -> reject
test('39. Test + production custom bucket is rejected fail-closed', () => {
  process.env.NODE_ENV = 'test';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Unauthorized selection of production storage bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 40. Emulator + production custom bucket -> reject
test('40. Emulator + production custom bucket is rejected fail-closed', () => {
  process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Unauthorized selection of production storage bucket 'echonote-2509\.firebasestorage\.app'/
  );
});

// 41. Staging + production custom bucket -> reject
test('41. Staging + production custom bucket is rejected fail-closed', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.FIRESTORE_DATABASE_ID = 'staging-test-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-recordings';
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Staging isolation is required, but storage bucket is set to production bucket/
  );
});

// 42. Unauthorized production + production custom bucket -> reject
test('42. Unauthorized production + production custom bucket is rejected fail-closed', () => {
  process.env.NODE_ENV = 'production';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  delete process.env.ALLOW_PRODUCTION_RESOURCES;
  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /ALLOW_PRODUCTION_RESOURCES is not 'true'/
  );
});

// 43. Explicitly authorized production + production custom bucket -> accept
test('43. Explicitly authorized production + production custom bucket preserves authorized behavior', () => {
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  const res = getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET);
  assert.strictEqual(res, KNOWN_PRODUCTION_BUCKET);
});

// 44. Staging + valid custom bucket + both environment variables unset -> accept
test('44. Staging + valid custom bucket + both environment variables unset -> accept', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  const customBucket = 'echonote-staging-custom-records';
  const res = getAuthoritativeBucketName(customBucket);
  assert.strictEqual(res, customBucket);
});

// 45. Staging + valid custom bucket + whitespace-only environment variables -> accept
test('45. Staging + valid custom bucket + whitespace-only environment variables -> accept', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = '    ';
  process.env.FIREBASE_STORAGE_BUCKET = '    ';

  const customBucket = 'echonote-staging-custom-records';
  const res = getAuthoritativeBucketName(customBucket);
  assert.strictEqual(res, customBucket);
});

// 46. Staging + production custom bucket + environment variables unset -> reject
test('46. Staging + production custom bucket + environment variables unset -> reject', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(
    () => getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET),
    /Staging isolation is required, but storage bucket is set to production bucket/
  );
});

// 47. Staging + local-development custom bucket + environment variables unset -> reject
test('47. Staging + local-development custom bucket + environment variables unset -> reject', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(
    () => getAuthoritativeBucketName(DEFAULT_LOCAL_DEV_BUCKET),
    /Staging isolation is required, but storage bucket is set to local development bucket/
  );
});

// 48. Staging + custom bucket + conflicting environment variables -> reject
test('48. Staging + custom bucket + conflicting environment variables -> reject', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-alpha';
  process.env.FIREBASE_STORAGE_BUCKET = 'echonote-staging-beta';

  assert.throws(
    () => getAuthoritativeBucketName('echonote-staging-custom-records'),
    /Conflicting storage bucket configuration: STORAGE_BUCKET='echonote-staging-alpha' and FIREBASE_STORAGE_BUCKET='echonote-staging-beta' do not match/
  );
});

// 49. Staging + no custom argument + missing environment bucket -> preserve fail-closed behavior
test('49. Staging + no custom argument + missing environment bucket -> preserve fail-closed behavior', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  delete process.env.STORAGE_BUCKET;
  delete process.env.FIREBASE_STORAGE_BUCKET;

  assert.throws(
    () => getAuthoritativeBucketName(),
    /Staging isolation is required, but STORAGE_BUCKET is missing or empty/
  );
});

// 50. Recording bucket resolver: staging requires RECORDING_STORAGE_BUCKET and never falls back to STORAGE_BUCKET
test('50. Recording bucket resolver fails closed in staging when RECORDING_STORAGE_BUCKET is missing', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  delete process.env.RECORDING_STORAGE_BUCKET;

  assert.throws(
    () => getAuthoritativeRecordingBucketName(),
    /RECORDING_STORAGE_BUCKET is missing or empty/
  );
});

// 51. Recording bucket resolver: staging rejects recording bucket equal to reports bucket
test('51. Recording bucket resolver rejects RECORDING_STORAGE_BUCKET equal to STORAGE_BUCKET in staging', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.RECORDING_STORAGE_BUCKET = 'echonote-staging-reports';

  assert.throws(
    () => getAuthoritativeRecordingBucketName(),
    /cannot be equal to the reports bucket/
  );
});

// 52. Recording bucket resolver: staging rejects production or local dev recording bucket
test('52. Recording bucket resolver rejects production and local dev buckets in staging', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.RECORDING_STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  assert.throws(
    () => getAuthoritativeRecordingBucketName(),
    /recording storage bucket is set to production bucket/
  );

  process.env.RECORDING_STORAGE_BUCKET = DEFAULT_LOCAL_DEV_BUCKET;
  assert.throws(
    () => getAuthoritativeRecordingBucketName(),
    /recording storage bucket is set to local development bucket/
  );
});

// 53. Recording bucket resolver: staging accepts isolated dedicated recording bucket and preserves reports bucket separation
test('53. Recording bucket resolver resolves dedicated recording bucket separately from reports bucket in staging', () => {
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = '(default)';
  process.env.STORAGE_BUCKET = 'echonote-staging-reports';
  process.env.RECORDING_STORAGE_BUCKET = 'echonote-staging-recordings';

  assert.strictEqual(getAuthoritativeBucketName(), 'echonote-staging-reports');
  assert.strictEqual(getAuthoritativeRecordingBucketName(), 'echonote-staging-recordings');
  assert.strictEqual(getAuthoritativeRecordingBucketName('echonote-staging-custom-rec'), 'echonote-staging-custom-rec');
  assert.strictEqual(getRecordingAdminBucket().name, 'echonote-staging-recordings');
});

// 54. Recording bucket resolver: non-staging compatibility falls back to getAuthoritativeBucketName() when RECORDING_STORAGE_BUCKET is unset
test('54. Recording bucket resolver preserves non-staging compatibility fallback', () => {
  delete process.env.STAGING_ISOLATION_REQUIRED;
  process.env.NODE_ENV = 'test';
  delete process.env.RECORDING_STORAGE_BUCKET;
  delete process.env.STORAGE_BUCKET;

  assert.strictEqual(getAuthoritativeRecordingBucketName(), DEFAULT_TEST_BUCKET);

  process.env.RECORDING_STORAGE_BUCKET = 'echonote-test-recordings';
  assert.strictEqual(getAuthoritativeRecordingBucketName(), 'echonote-test-recordings');
});

cleanEnv();
console.log(`\n======================================================`);
console.log(`✓ ALL ${passed}/${total} FIREBASE ADMIN ISOLATION TESTS PASSED!`);
console.log(`======================================================`);
