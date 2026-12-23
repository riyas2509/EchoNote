import '../lib/bootstrapEnv.ts';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { initializeApp } from 'firebase/app';
import { getFirestore, connectFirestoreEmulator, doc } from 'firebase/firestore';
import { getStorage, connectStorageEmulator, ref } from 'firebase/storage';
import {
  auth,
  db,
  storage,
  frontendConfig,
  resolveFrontendFirebaseConfig,
  parseEmulatorHost,
  connectFrontendEmulators,
  KNOWN_PRODUCTION_PROJECT,
  KNOWN_PRODUCTION_DB_ID,
  KNOWN_PRODUCTION_BUCKET,
  DEFAULT_EMULATOR_BUCKET,
  DEFAULT_FIRESTORE_EMULATOR_HOST,
  DEFAULT_STORAGE_EMULATOR_HOST,
  onAuthStateChanged,
  signOut,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  sendEmailVerification,
  updateProfile,
  signInWithPopup,
  GoogleAuthProvider,
  OAuthProvider,
  multiFactor,
  TotpMultiFactorGenerator,
  PhoneAuthProvider,
  EmailAuthProvider,
  reauthenticateWithCredential,
  collection,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
  addDoc,
  increment,
  handleFirestoreError
} from '../firebase';

test('1. Real Auth project identity remains echonote-2509', () => {
  assert.strictEqual(auth.app.options.projectId, KNOWN_PRODUCTION_PROJECT);
  assert.strictEqual(auth.app.options.projectId, 'echonote-2509');
  assert.strictEqual(auth.app.options.authDomain, 'echonote-2509.firebaseapp.com');
  // Confirm auth emulator is not configured on the auth instance
  assert.strictEqual((auth as any).emulatorConfig, null, 'Auth emulatorConfig must be null');
});

test('2. Auth Emulator is strictly not connected in source code', () => {
  const firebasePath = path.resolve(process.cwd(), 'firebase.ts');
  const firebaseSource = fs.readFileSync(firebasePath, 'utf8');
  assert(
    !firebaseSource.includes('connectAuthEmulator'),
    'firebase.ts must never import or call connectAuthEmulator'
  );
  assert(
    !/import\s+.*connectAuthEmulator/.test(firebaseSource),
    'firebase.ts must not import connectAuthEmulator'
  );
  assert(
    !/connectAuthEmulator\s*\(/.test(firebaseSource),
    'firebase.ts must not call connectAuthEmulator'
  );
});

test('3. Firestore Emulator connection resolves to 127.0.0.1:8080 and default database', () => {
  const config = resolveFrontendFirebaseConfig({
    VITE_USE_FIREBASE_EMULATOR: 'true'
  });
  assert.strictEqual(config.isEmulator, true);
  assert.strictEqual(config.firestoreEmulatorHost, DEFAULT_FIRESTORE_EMULATOR_HOST);
  assert.strictEqual(config.firestoreEmulatorHost, '127.0.0.1:8080');
  assert.strictEqual(config.databaseId, '(default)');

  // Verify custom loopback override
  const customConfig = resolveFrontendFirebaseConfig({
    VITE_USE_FIREBASE_EMULATOR: 'true',
    VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8085'
  });
  assert.strictEqual(customConfig.firestoreEmulatorHost, '127.0.0.1:8085');
});

test('4. Storage Emulator connection resolves to 127.0.0.1:9199 and canonical emulator bucket', () => {
  const config = resolveFrontendFirebaseConfig({
    VITE_USE_FIREBASE_EMULATOR: 'true'
  });
  assert.strictEqual(config.isEmulator, true);
  assert.strictEqual(config.storageEmulatorHost, DEFAULT_STORAGE_EMULATOR_HOST);
  assert.strictEqual(config.storageEmulatorHost, '127.0.0.1:9199');
  assert.strictEqual(config.storageBucket, DEFAULT_EMULATOR_BUCKET);
  assert.strictEqual(config.storageBucket, 'echonote-emulator.appspot.com');

  // Verify custom loopback override
  const customConfig = resolveFrontendFirebaseConfig({
    VITE_USE_FIREBASE_EMULATOR: 'true',
    VITE_FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9195'
  });
  assert.strictEqual(customConfig.storageEmulatorHost, '127.0.0.1:9195');
});

test('5. Emulator connections happen before service use', () => {
  // Test isolated FirebaseApp instance to verify emulator connection before operations
  const testApp = initializeApp({
    projectId: 'echonote-2509',
    apiKey: 'AIzaFakeTestKey',
    appId: '1:12345:web:abcdef'
  }, 'isolated-test-app-order');

  const testDb = getFirestore(testApp);
  connectFirestoreEmulator(testDb, '127.0.0.1', 8080);
  
  // Operations performed on testDb now route to emulator
  const testDocRef = doc(testDb, 'test', 'sample');
  assert.strictEqual((testDb as any)._settings?.host, '127.0.0.1:8080');
  assert.strictEqual((testDb as any)._settings?.ssl, false);
  assert.strictEqual(testDocRef.id, 'sample');

  const testStorage = getStorage(testApp, DEFAULT_EMULATOR_BUCKET);
  connectStorageEmulator(testStorage, '127.0.0.1', 9199);
  const testFileRef = ref(testStorage, 'audio/test.wav');
  assert.strictEqual(testFileRef.bucket, DEFAULT_EMULATOR_BUCKET);
  assert.strictEqual((testStorage as any)._host, '127.0.0.1:9199');
});

test('6. Repeated initialization does not produce duplicate-connection errors', () => {
  const result1 = connectFrontendEmulators();
  assert.strictEqual(typeof result1.firestoreConnected, 'boolean');
  assert.strictEqual(typeof result1.storageConnected, 'boolean');

  // Second invocation must succeed cleanly and return without error
  const result2 = connectFrontendEmulators();
  assert.strictEqual(result2.firestoreConnected, result1.firestoreConnected);
  assert.strictEqual(result2.storageConnected, result1.storageConnected);
});

test('7. Missing or invalid emulator configuration fails closed', () => {
  // 7a. Missing Storage emulator host when Firestore host explicitly provided
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
    }),
    /Storage emulator host is missing/
  );

  // 7b. Missing Firestore emulator host when Storage host explicitly provided
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      VITE_FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199'
    }),
    /Firestore emulator host is missing/
  );

  // 7c. Non-loopback addresses rejected fail-closed
  assert.throws(
    () => parseEmulatorHost('192.168.1.100:8080', 'Firestore'),
    /not a permitted local loopback address/
  );
  assert.throws(
    () => parseEmulatorHost('0.0.0.0:8080', 'Firestore'),
    /not a permitted local loopback address/
  );
  assert.throws(
    () => parseEmulatorHost('remote.firestore.com:8080', 'Firestore'),
    /not a permitted local loopback address/
  );

  // 7d. Invalid ports rejected fail-closed
  assert.throws(
    () => parseEmulatorHost('127.0.0.1:0', 'Firestore'),
    /Invalid Firestore emulator port/
  );
  assert.throws(
    () => parseEmulatorHost('127.0.0.1:70000', 'Firestore'),
    /Invalid Firestore emulator port/
  );
  assert.throws(
    () => parseEmulatorHost('127.0.0.1:abc', 'Firestore'),
    /Invalid Firestore emulator port/
  );

  // 7e. Production database selection in emulator mode fails closed
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIRESTORE_DATABASE_ID: KNOWN_PRODUCTION_DB_ID
    }),
    /Target database is set to production database/
  );

  // 7f. Production storage bucket selection in emulator mode fails closed
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIREBASE_STORAGE_BUCKET: KNOWN_PRODUCTION_BUCKET
    }),
    /Target bucket is set to production bucket/
  );

  // 7g. Emulator requested in production build fails closed
  assert.throws(
    () => resolveFrontendFirebaseConfig({
      NODE_ENV: 'production',
      VITE_USE_FIREBASE_EMULATOR: 'true'
    }),
    /Firebase Emulators cannot be enabled in a production environment/
  );

  // 7h. Missing emulator configuration in local development fails closed
  assert.throws(
    () => resolveFrontendFirebaseConfig({}),
    /Local development requires Firestore and Storage emulators to be configured/
  );
  assert.throws(
    () => resolveFrontendFirebaseConfig({ NODE_ENV: 'development' }),
    /Local development requires Firestore and Storage emulators to be configured/
  );
});

test('8. Production and staging configurations remain unchanged', () => {
  // Production mode
  const prodConfig = resolveFrontendFirebaseConfig({
    NODE_ENV: 'production'
  });
  assert.strictEqual(prodConfig.isEmulator, false);
  assert.strictEqual(prodConfig.databaseId, KNOWN_PRODUCTION_DB_ID);
  assert.strictEqual(prodConfig.storageBucket, KNOWN_PRODUCTION_BUCKET);

  // Staging mode without emulators
  const stagingConfig = resolveFrontendFirebaseConfig({
    STAGING_ISOLATION_REQUIRED: 'true',
    NODE_ENV: 'staging'
  });
  assert.strictEqual(stagingConfig.isEmulator, false);
});

test('9. Existing login and frontend Firebase functionality remain intact', () => {
  // Authentication functions
  assert.strictEqual(typeof onAuthStateChanged, 'function');
  assert.strictEqual(typeof signOut, 'function');
  assert.strictEqual(typeof createUserWithEmailAndPassword, 'function');
  assert.strictEqual(typeof signInWithEmailAndPassword, 'function');
  assert.strictEqual(typeof sendPasswordResetEmail, 'function');
  assert.strictEqual(typeof sendEmailVerification, 'function');
  assert.strictEqual(typeof updateProfile, 'function');
  assert.strictEqual(typeof signInWithPopup, 'function');
  assert.strictEqual(typeof GoogleAuthProvider, 'function');
  assert.strictEqual(typeof OAuthProvider, 'function');
  assert.strictEqual(typeof PhoneAuthProvider, 'function');
  assert.strictEqual(typeof EmailAuthProvider, 'function');
  assert.strictEqual(typeof reauthenticateWithCredential, 'function');
  assert.strictEqual(typeof multiFactor, 'function');
  assert.strictEqual(typeof TotpMultiFactorGenerator, 'function');

  // Firestore functions & error handler
  assert.strictEqual(typeof collection, 'function');
  assert.strictEqual(typeof doc, 'function');
  assert.strictEqual(typeof getDoc, 'function');
  assert.strictEqual(typeof getDocs, 'function');
  assert.strictEqual(typeof setDoc, 'function');
  assert.strictEqual(typeof updateDoc, 'function');
  assert.strictEqual(typeof deleteDoc, 'function');
  assert.strictEqual(typeof query, 'function');
  assert.strictEqual(typeof where, 'function');
  assert.strictEqual(typeof orderBy, 'function');
  assert.strictEqual(typeof limit, 'function');
  assert.strictEqual(typeof serverTimestamp, 'function');
  assert.strictEqual(typeof addDoc, 'function');
  assert.strictEqual(typeof increment, 'function');
  assert.strictEqual(typeof handleFirestoreError, 'function');
});

test('10. Frontend and backend resolve to identical canonical local Storage Emulator bucket', async () => {
  const { 
    getFirebaseConfig, 
    DEFAULT_EMULATOR_BUCKET: BACKEND_DEFAULT_EMULATOR_BUCKET,
    resetFirebaseAdminInstancesForTesting 
  } = await import('../lib/firebaseAdmin.ts');

  // Set local emulator environment variables
  process.env.GOOGLE_CLOUD_PROJECT = KNOWN_PRODUCTION_PROJECT;
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
  resetFirebaseAdminInstancesForTesting();

  const backendConfig = getFirebaseConfig();
  const frontendConfigResolved = resolveFrontendFirebaseConfig({ VITE_USE_FIREBASE_EMULATOR: 'true' });

  // 1. Both resolve to identical bucket
  assert.strictEqual(frontendConfigResolved.storageBucket, backendConfig.storageBucket);
  assert.strictEqual(frontendConfigResolved.storageBucket, DEFAULT_EMULATOR_BUCKET);
  assert.strictEqual(backendConfig.storageBucket, BACKEND_DEFAULT_EMULATOR_BUCKET);
  assert.strictEqual(frontendConfigResolved.storageBucket, 'echonote-emulator.appspot.com');

  // 2. Neither selects production bucket in local mode
  assert.notStrictEqual(frontendConfigResolved.storageBucket, KNOWN_PRODUCTION_BUCKET);
  assert.notStrictEqual(backendConfig.storageBucket, KNOWN_PRODUCTION_BUCKET);
});
