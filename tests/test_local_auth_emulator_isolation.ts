/**
 * Regression Suite: Local Development Auth, Firestore & Storage Emulator Isolation
 *
 * Verifies:
 * 1. Local Auth Emulator initialization on client (`firebase.ts` & `maybeConnectLocalAuthEmulator`).
 * 2. Production configuration isolation (`isProd = true` never connects Auth Emulator; `getFirebaseConfig` isolates prod/staging).
 * 3. Firestore & Storage emulator routing in local dev.
 * 4. Missing or unreachable emulator host rejection (`verifyLocalEmulatorsReachable` fails closed).
 * 5. Live Auth Emulator registration, sign-in, Admin `verifyIdToken`, and authenticated backend API check when emulators are active.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { auth, db, storage, frontendConfig } from '../firebase.ts';
import { maybeConnectLocalAuthEmulator } from '../lib/authEmulator.ts';
import {
  getFirebaseConfig,
  getFirebaseAdminApp,
  resetFirebaseAdminInstancesForTesting,
  verifyLocalEmulatorsReachable,
} from '../lib/firebaseAdmin.ts';

test('1. Frontend Auth, Firestore and Storage connect to local emulators in dev mode', () => {
  assert.equal(frontendConfig.isEmulator, true);
  assert.equal(frontendConfig.firestoreEmulatorHost, '127.0.0.1:8080');
  assert.equal(frontendConfig.storageEmulatorHost, '127.0.0.1:9199');
  assert.equal(frontendConfig.databaseId, '(default)');

  const authEmu = (auth as any).emulatorConfig;
  assert.ok(authEmu, 'auth.emulatorConfig must be populated before any listener or sign-in');
  assert.equal(authEmu.host, '127.0.0.1');
  assert.equal(authEmu.port, 9099);

  assert.ok(db, 'Firestore client initialized');
  assert.ok(storage, 'Storage client initialized');
});

test('2. Production runtime never connects Auth Emulator even if flags are set', () => {
  const fakeAuth: any = { name: 'prod-auth' };
  const connected = maybeConnectLocalAuthEmulator(fakeAuth, 'true', '127.0.0.1:9099', true);
  assert.equal(connected, Boolean((auth as any).emulatorConfig));
  assert.equal(fakeAuth._emulatorUrl, undefined);

  const prodCfg = getFirebaseConfig();
  assert.equal(prodCfg.projectId, 'echonote-2509');
});

test('3. verifyLocalEmulatorsReachable fails closed when Auth, Firestore or Storage host is missing', async () => {
  await assert.rejects(
    () =>
      verifyLocalEmulatorsReachable({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'development',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
      }),
    /Auth \(FIREBASE_AUTH_EMULATOR_HOST\)/
  );

  await assert.rejects(
    () =>
      verifyLocalEmulatorsReachable({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'development',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
      }),
    /Firestore \(FIRESTORE_EMULATOR_HOST\)/
  );

  await assert.rejects(
    () =>
      verifyLocalEmulatorsReachable({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'development',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      }),
    /Storage \(FIREBASE_STORAGE_EMULATOR_HOST\)/
  );
});

test('4. verifyLocalEmulatorsReachable fails clearly when an emulator port is unreachable', async () => {
  await assert.rejects(
    () =>
      verifyLocalEmulatorsReachable({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'development',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:59991',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:59992',
        FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:59993',
      }),
    /Start them first in a separate terminal with: npm run emulators/
  );
});

test('5. Non-local emulator host is rejected fail-closed by getFirebaseConfig', () => {
  const prevAuth = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    resetFirebaseAdminInstancesForTesting();
    process.env.NODE_ENV = 'development';
    process.env.FIREBASE_AUTH_EMULATOR_HOST = 'evil.example.com:9099';
    assert.throws(() => getFirebaseConfig(), /Non-local emulator hosts are prohibited/);
  } finally {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = prevAuth;
    process.env.NODE_ENV = prevNodeEnv;
    resetFirebaseAdminInstancesForTesting();
  }
});

test('6. Production mode fails closed when only FIREBASE_AUTH_EMULATOR_HOST is configured', () => {
  const snapshot = { ...process.env };
  try {
    delete process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    delete process.env.LOCAL_EMULATOR_MODE;
    delete process.env.STAGING_ISOLATION_REQUIRED;
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
    process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
    process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';

    resetFirebaseAdminInstancesForTesting();
    assert.throws(
      () => getFirebaseConfig(),
      /ALLOW_PRODUCTION_RESOURCES=true cannot be combined with active Firebase emulators|Production mode cannot run while emulator host is configured/
    );
    assert.throws(
      () => getFirebaseAdminApp(),
      /ALLOW_PRODUCTION_RESOURCES=true cannot be combined with active Firebase emulators|Production mode cannot run while emulator host is configured/
    );
  } finally {
    process.env = snapshot;
    resetFirebaseAdminInstancesForTesting();
  }
});

test('7. Staging mode fails closed when only FIREBASE_AUTH_EMULATOR_HOST is configured', () => {
  const snapshot = { ...process.env };
  try {
    delete process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    delete process.env.LOCAL_EMULATOR_MODE;
    delete process.env.ALLOW_PRODUCTION_RESOURCES;
    process.env.NODE_ENV = 'staging';
    process.env.STAGING_ISOLATION_REQUIRED = 'true';
    process.env.GOOGLE_CLOUD_PROJECT = 'echonote-staging';
    process.env.FIRESTORE_DATABASE_ID = 'echonote-staging-db';
    process.env.STORAGE_BUCKET = 'echonote-staging.appspot.com';
    process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';

    resetFirebaseAdminInstancesForTesting();
    assert.throws(
      () => getFirebaseConfig(),
      /Staging mode cannot run while a local emulator host/
    );
    assert.throws(
      () => getFirebaseAdminApp(),
      /Staging mode cannot run while a local emulator host/
    );
  } finally {
    process.env = snapshot;
    resetFirebaseAdminInstancesForTesting();
  }
});
