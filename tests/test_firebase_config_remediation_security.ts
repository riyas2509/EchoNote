import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import '../lib/bootstrapEnv.ts';
import {
  getFirebaseConfig,
  getFirebaseAdminApp,
  getAuthoritativeBucketName,
  resetFirebaseAdminInstancesForTesting,
  KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB,
  KNOWN_PRODUCTION_BUCKET,
  DEFAULT_EMULATOR_PROJECT,
  DEFAULT_EMULATOR_DB,
  DEFAULT_EMULATOR_BUCKET,
  DEFAULT_LOCAL_DEV_PROJECT,
  DEFAULT_LOCAL_DEV_DB,
  DEFAULT_LOCAL_DEV_BUCKET,
} from '../lib/firebaseAdmin.ts';

import {
  auth,
  resolveFrontendFirebaseConfig,
  KNOWN_PRODUCTION_PROJECT as FRONTEND_KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB_ID as FRONTEND_KNOWN_PRODUCTION_DB_ID,
  KNOWN_PRODUCTION_BUCKET as FRONTEND_KNOWN_PRODUCTION_BUCKET,
  DEFAULT_EMULATOR_BUCKET as FRONTEND_DEFAULT_EMULATOR_BUCKET,
  DEFAULT_FIRESTORE_EMULATOR_HOST,
  DEFAULT_STORAGE_EMULATOR_HOST,
} from '../firebase.ts';

function clearBackendEnv() {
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

test.beforeEach(clearBackendEnv);
test.afterEach(clearBackendEnv);

// 1. Backend Admin Auth project resolves to echonote-2509
test('1. Backend Admin Auth project resolves to echonote-2509', () => {
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, 'echonote-2509');
  assert.strictEqual(cfg.authDomain, 'echonote-2509.firebaseapp.com');

  const app = getFirebaseAdminApp();
  assert.strictEqual(app.options.projectId, 'echonote-2509');
});

// 2. Local Firestore emulator configuration is required
test('2. Local Firestore emulator configuration is required', () => {
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  delete process.env.FIRESTORE_EMULATOR_HOST;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';

  assert.throws(
    () => getFirebaseConfig(),
    /FIRESTORE_EMULATOR_HOST to be set/
  );
});

// 3. Local Storage emulator configuration is required
test('3. Local Storage emulator configuration is required', () => {
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;

  assert.throws(
    () => getFirebaseConfig(),
    /FIREBASE_STORAGE_EMULATOR_HOST to be set/
  );
});

// 4. Missing backend emulator variables fail closed
test('4. Missing backend emulator variables fail closed', () => {
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;

  assert.throws(
    () => getFirebaseConfig(),
    /FIRESTORE_EMULATOR_HOST to be set/
  );
});

// 5. Missing frontend emulator variables fail closed during local development
test('5. Missing frontend emulator variables fail closed during local development', () => {
  assert.throws(
    () => resolveFrontendFirebaseConfig({}),
    /Local development requires Firestore and Storage emulators to be configured/
  );
  assert.throws(
    () => resolveFrontendFirebaseConfig({ NODE_ENV: 'development' }),
    /Local development requires Firestore and Storage emulators to be configured/
  );
  assert.throws(
    () => resolveFrontendFirebaseConfig({ VITE_USE_FIREBASE_EMULATOR: 'false' }),
    /Local development requires Firestore and Storage emulators to be configured/
  );
  assert.throws(
    () => resolveFrontendFirebaseConfig({ VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }),
    /Storage emulator host is missing/
  );
  assert.throws(
    () => resolveFrontendFirebaseConfig({ VITE_FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199' }),
    /Firestore emulator host is missing/
  );
});

// 6. Production database selection remains blocked in local mode
test('6. Production database selection remains blocked in local mode', () => {
  // Backend rejection
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;

  assert.throws(
    () => getFirebaseConfig(),
    /Implicit or unauthenticated production resource selection is prohibited/
  );

  // Frontend rejection
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIRESTORE_DATABASE_ID: FRONTEND_KNOWN_PRODUCTION_DB_ID,
    }),
    /Target database is set to production database/
  );
});

// 7. Production bucket selection remains blocked in local mode
test('7. Production bucket selection remains blocked in local mode', () => {
  // Backend rejection
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
  process.env.STORAGE_BUCKET = KNOWN_PRODUCTION_BUCKET;

  assert.throws(
    () => getFirebaseConfig(),
    /Implicit or unauthenticated production resource selection is prohibited/
  );

  // Frontend rejection
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIREBASE_STORAGE_BUCKET: FRONTEND_KNOWN_PRODUCTION_BUCKET,
    }),
    /Target bucket is set to production bucket/
  );
});

// 8. Local development connects Auth Emulator on configured loopback port without affecting production
test('8. Local development connects Auth Emulator on configured loopback port', () => {
  assert.strictEqual(process.env.VITE_USE_FIREBASE_AUTH_EMULATOR, 'true');

  const emuCfg = (auth as any).emulatorConfig;
  assert.ok(emuCfg, 'Frontend Auth instance must connect to local Auth Emulator');
  assert.strictEqual(emuCfg.host, '127.0.0.1');
  assert.strictEqual(emuCfg.port, 9099);
  assert.strictEqual(auth.app.options.projectId, 'echonote-2509');
});

// 9. Frontend and backend use the same local Storage bucket
test('9. Frontend and backend use the same local Storage bucket', () => {
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';

  const backendCfg = getFirebaseConfig();
  const frontendCfg = resolveFrontendFirebaseConfig({ VITE_USE_FIREBASE_EMULATOR: 'true' });

  assert.strictEqual(backendCfg.storageBucket, 'echonote-emulator.appspot.com');
  assert.strictEqual(frontendCfg.storageBucket, 'echonote-emulator.appspot.com');
  assert.strictEqual(backendCfg.storageBucket, frontendCfg.storageBucket);
  assert.notStrictEqual(backendCfg.storageBucket, KNOWN_PRODUCTION_BUCKET);
  assert.notStrictEqual(frontendCfg.storageBucket, FRONTEND_KNOWN_PRODUCTION_BUCKET);
});

// 10. Production configuration remains unchanged
test('10. Production configuration remains unchanged', () => {
  // Backend production mode requires explicit authorization
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';

  const backendProd = getFirebaseConfig();
  assert.strictEqual(backendProd.projectId, KNOWN_PRODUCTION_PROJECT);
  assert.strictEqual(backendProd.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
  assert.strictEqual(backendProd.storageBucket, KNOWN_PRODUCTION_BUCKET);

  // Frontend production mode
  const frontendProd = resolveFrontendFirebaseConfig({ NODE_ENV: 'production' });
  assert.strictEqual(frontendProd.isEmulator, false);
  assert.strictEqual(frontendProd.databaseId, FRONTEND_KNOWN_PRODUCTION_DB_ID);
  assert.strictEqual(frontendProd.storageBucket, FRONTEND_KNOWN_PRODUCTION_BUCKET);
});

// 11. Staging configuration remains unchanged
test('11. Staging configuration remains unchanged', () => {
  // Backend staging mode
  process.env.STAGING_ISOLATION_REQUIRED = 'true';
  process.env.NODE_ENV = 'staging';
  process.env.FIRESTORE_DATABASE_ID = 'echonote-staging-db';
  process.env.STORAGE_BUCKET = 'echonote-staging-bucket.appspot.com';

  const backendStaging = getFirebaseConfig();
  assert.strictEqual(backendStaging.firestoreDatabaseId, 'echonote-staging-db');
  assert.strictEqual(backendStaging.storageBucket, 'echonote-staging-bucket.appspot.com');
  assert.notStrictEqual(backendStaging.firestoreDatabaseId, KNOWN_PRODUCTION_DB);
  assert.notStrictEqual(backendStaging.storageBucket, KNOWN_PRODUCTION_BUCKET);

  // Frontend staging mode
  const frontendStaging = resolveFrontendFirebaseConfig({
    STAGING_ISOLATION_REQUIRED: 'true',
    NODE_ENV: 'staging',
  });
  assert.strictEqual(frontendStaging.isEmulator, false);
  assert.notStrictEqual(frontendStaging.databaseId, FRONTEND_KNOWN_PRODUCTION_DB_ID);
  assert.notStrictEqual(frontendStaging.storageBucket, FRONTEND_KNOWN_PRODUCTION_BUCKET);
});

// 12. Environment variables are loaded before Firebase singleton initialization
test('12. Environment variables are loaded before Firebase singleton initialization', () => {
  const serverPath = path.resolve(process.cwd(), 'server.ts');
  const serverContent = fs.readFileSync(serverPath, 'utf8');

  // Verify server.ts imports bootstrapEnv.ts as line 1 before any other imports
  const lines = serverContent.split(/\r?\n/).filter(line => line.trim().length > 0);
  assert(
    lines[0].includes('bootstrapEnv.ts'),
    `server.ts first non-empty line must import bootstrapEnv.ts, got: ${lines[0]}`
  );
});

// 13. No startup path silently defaults to production persistence
test('13. No startup path silently defaults to production persistence', () => {
  // Backend without explicit production mode
  process.env.NODE_ENV = 'development';
  process.env.FIRESTORE_DATABASE_ID = KNOWN_PRODUCTION_DB;
  assert.throws(
    () => getFirebaseConfig(),
    /Implicit or unauthenticated production resource selection is prohibited/
  );

  // Frontend without explicit production mode
  assert.throws(
    () => resolveFrontendFirebaseConfig({ NODE_ENV: 'development' }),
    /Local development requires Firestore and Storage emulators to be configured/
  );
});

// 14. No startup path silently initializes Auth under echonote-local-dev when configured for echonote-2509
test('14. No startup path silently initializes Auth under echonote-local-dev when configured for echonote-2509', () => {
  // Configured with echonote-2509 and emulators -> resolves strictly to echonote-2509
  process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';

  const cfg = getFirebaseConfig();
  assert.strictEqual(cfg.projectId, 'echonote-2509');
  assert.notStrictEqual(cfg.projectId, DEFAULT_LOCAL_DEV_PROJECT);

  // If emulator hosts are missing when configured for echonote-2509 -> fails closed, never falls back to echonote-local-dev
  delete process.env.FIRESTORE_EMULATOR_HOST;
  resetFirebaseAdminInstancesForTesting();
  assert.throws(
    () => getFirebaseConfig(),
    /FIRESTORE_EMULATOR_HOST to be set/
  );
});
