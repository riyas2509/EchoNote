
import { initializeApp } from 'firebase/app';
import { getAuth, initializeRecaptchaConfig, onAuthStateChanged, User } from 'firebase/auth';
import { 
  getFirestore, 
  connectFirestoreEmulator,
  doc, 
  getDocFromServer, 
  collection, 
  getDocs, 
  onSnapshot, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  query, 
  where, 
  orderBy, 
  limit, 
  DocumentReference, 
  CollectionReference, 
  Query, 
  getDoc 
} from 'firebase/firestore';
import { getStorage, connectStorageEmulator } from 'firebase/storage';
import { getFunctions } from 'firebase/functions';
import { maybeConnectLocalAuthEmulator } from './lib/authEmulator';

// Import the Firebase configuration
import firebaseConfig from './firebase-applet-config.json';

// Authoritative production resource constants
export const KNOWN_PRODUCTION_PROJECT = 'echonote-2509';
export const KNOWN_PRODUCTION_DB_ID = 'ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5';
export const KNOWN_PRODUCTION_BUCKET = 'echonote-2509.firebasestorage.app';

// Safe local development defaults
export const DEFAULT_EMULATOR_BUCKET = 'echonote-emulator.appspot.com';
export const DEFAULT_FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
export const DEFAULT_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';

export interface FrontendEmulatorConfig {
  isEmulator: boolean;
  firestoreEmulatorHost?: string;
  storageEmulatorHost?: string;
  databaseId: string;
  storageBucket: string;
}

/**
 * Reads frontend environment variables across Vite runtime (import.meta.env) and Node.js (process.env).
 */
export function getFrontendEnvVar(key: string, envOverrides?: Record<string, string | undefined>): string | undefined {
  if (envOverrides !== undefined) {
    const val = envOverrides[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'boolean') return String(val);
    return undefined;
  }
  if (typeof import.meta !== 'undefined' && (import.meta as any)?.env) {
    const val = (import.meta as any).env[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'boolean') return String(val);
  }
  if (typeof process !== 'undefined' && process.env) {
    const val = process.env[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

/**
 * Strictly parses and validates a local emulator host:port string.
 * Enforces loopback addresses (127.0.0.1, localhost, ::1) and rejects external or wildcard addresses.
 */
export function parseEmulatorHost(rawHost: string, serviceName: string): { host: string; port: number } {
  if (!rawHost || typeof rawHost !== 'string') {
    throw new Error(`[Firebase Configuration Error]: Missing ${serviceName} emulator host.`);
  }
  const trimmed = rawHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const parts = trimmed.split(':');
  if (parts.length !== 2) {
    throw new Error(`[Firebase Configuration Error]: Invalid ${serviceName} emulator host "${rawHost}". Must be in format "host:port".`);
  }
  const host = parts[0].trim().toLowerCase();
  const port = parseInt(parts[1].trim(), 10);
  if (isNaN(port) || port <= 0 || port > 65535) {
    throw new Error(`[Firebase Configuration Error]: Invalid ${serviceName} emulator port in "${rawHost}". Must be a valid port number (1-65535).`);
  }
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopback) {
    throw new Error(`[Firebase Configuration Error]: ${serviceName} emulator host "${host}" is not a permitted local loopback address. Only 127.0.0.1, localhost, or ::1 are allowed.`);
  }
  return { host, port };
}

/**
 * Resolves the frontend Firebase configuration and enforces emulator isolation boundaries.
 * Fails closed if emulator configuration is incomplete, conflicting, or attempting to target production resources.
 */
export function resolveFrontendFirebaseConfig(envOverrides?: Record<string, string | undefined>): FrontendEmulatorConfig {
  const nodeEnv = getFrontendEnvVar('NODE_ENV', envOverrides);
  const isProd = nodeEnv === 'production' || 
    ((typeof import.meta !== 'undefined' && (import.meta as any)?.env?.PROD === true) && !envOverrides);
  const isStaging = getFrontendEnvVar('STAGING_ISOLATION_REQUIRED', envOverrides) === 'true' || nodeEnv === 'staging';

  const useEmulatorFlag = getFrontendEnvVar('VITE_USE_FIREBASE_EMULATOR', envOverrides) || 
                          getFrontendEnvVar('VITE_FIREBASE_EMULATOR', envOverrides);
  const rawFirestoreHost = getFrontendEnvVar('VITE_FIRESTORE_EMULATOR_HOST', envOverrides) || 
                           getFrontendEnvVar('FIRESTORE_EMULATOR_HOST', envOverrides);
  const rawStorageHost = getFrontendEnvVar('VITE_FIREBASE_STORAGE_EMULATOR_HOST', envOverrides) || 
                         getFrontendEnvVar('FIREBASE_STORAGE_EMULATOR_HOST', envOverrides);

  const emulatorRequested = useEmulatorFlag === 'true' || Boolean(rawFirestoreHost) || Boolean(rawStorageHost);

  // 1. Fail-closed: emulator mode must never be activated in a production environment
  if (isProd && emulatorRequested) {
    throw new Error(
      '[Firebase Configuration Error]: Firebase Emulators cannot be enabled in a production environment.'
    );
  }

  // 2. Production Mode: Returns production resources ONLY when explicitly in production
  if (isProd) {
    return {
      isEmulator: false,
      databaseId: firebaseConfig.firestoreDatabaseId,
      storageBucket: firebaseConfig.storageBucket
    };
  }

  // 3. Staging Mode: Requires non-production database and bucket, rejects production targets
  if (isStaging) {
    if (emulatorRequested) {
      throw new Error(
        '[Firebase Configuration Error]: Firebase Emulators cannot be enabled in staging mode.'
      );
    }
    const stagingDb = getFrontendEnvVar('VITE_FIRESTORE_DATABASE_ID', envOverrides) || 
                      getFrontendEnvVar('FIRESTORE_DATABASE_ID', envOverrides);
    const stagingBucket = getFrontendEnvVar('VITE_FIREBASE_STORAGE_BUCKET', envOverrides) || 
                         getFrontendEnvVar('STORAGE_BUCKET', envOverrides);
    if (stagingDb === KNOWN_PRODUCTION_DB_ID) {
      throw new Error(`[Firebase Configuration Error]: Staging cannot target production database '${KNOWN_PRODUCTION_DB_ID}'.`);
    }
    if (stagingBucket === KNOWN_PRODUCTION_BUCKET) {
      throw new Error(`[Firebase Configuration Error]: Staging cannot target production storage bucket '${KNOWN_PRODUCTION_BUCKET}'.`);
    }
    return {
      isEmulator: false,
      databaseId: stagingDb || 'echonote-staging-db',
      storageBucket: stagingBucket || 'echonote-staging.appspot.com'
    };
  }

  // 4. Local Development / Non-Production Fail-Closed Guard:
  // Never silently fall back to production persistence in local development.
  if (!emulatorRequested) {
    throw new Error(
      '[Firebase Configuration Error]: Local development requires Firestore and Storage emulators to be configured. Missing VITE_USE_FIREBASE_EMULATOR or emulator hosts. Refusing silent fallback to production Firestore and Storage.'
    );
  }

  // 5. Emulator Mode Validation & Fail-Closed Rules
  // Both Firestore and Storage emulator configuration are required
  if (rawFirestoreHost && !rawStorageHost && useEmulatorFlag !== 'true') {
    throw new Error(
      '[Firebase Configuration Error]: Firestore emulator host was specified but Storage emulator host is missing. Local emulator mode requires both Firestore and Storage emulator configuration.'
    );
  }
  if (rawStorageHost && !rawFirestoreHost && useEmulatorFlag !== 'true') {
    throw new Error(
      '[Firebase Configuration Error]: Storage emulator host was specified but Firestore emulator host is missing. Local emulator mode requires both Firestore and Storage emulator configuration.'
    );
  }

  const firestoreHost = rawFirestoreHost || DEFAULT_FIRESTORE_EMULATOR_HOST;
  const storageHost = rawStorageHost || DEFAULT_STORAGE_EMULATOR_HOST;

  // Validate loopback addresses
  parseEmulatorHost(firestoreHost, 'Firestore');
  parseEmulatorHost(storageHost, 'Storage');

  // Reject production database and bucket selection in local emulator mode
  const explicitDb = getFrontendEnvVar('FIRESTORE_DATABASE_ID', envOverrides) || 
                     getFrontendEnvVar('VITE_FIRESTORE_DATABASE_ID', envOverrides);
  if (explicitDb && explicitDb === KNOWN_PRODUCTION_DB_ID) {
    throw new Error(
      `[Firestore Configuration Error]: Target database is set to production database '${KNOWN_PRODUCTION_DB_ID}' in local emulator mode. Refusing to connect emulator to production database.`
    );
  }

  const explicitBucket = getFrontendEnvVar('STORAGE_BUCKET', envOverrides) || 
                        getFrontendEnvVar('VITE_FIREBASE_STORAGE_BUCKET', envOverrides);
  if (explicitBucket && explicitBucket === KNOWN_PRODUCTION_BUCKET) {
    throw new Error(
      `[Storage Configuration Error]: Target bucket is set to production bucket '${KNOWN_PRODUCTION_BUCKET}' in local emulator mode. Refusing to connect emulator to production bucket.`
    );
  }

  return {
    isEmulator: true,
    firestoreEmulatorHost: firestoreHost,
    storageEmulatorHost: storageHost,
    databaseId: '(default)',
    storageBucket: DEFAULT_EMULATOR_BUCKET
  };
}

// Initialize Firebase SDK with real project identity echonote-2509
const app = initializeApp(firebaseConfig);

// Real Auth project identity echonote-2509 (Auth emulator must NOT be used)
export const auth = getAuth(app);

/**
 * Loads Identity Platform's server-managed reCAPTCHA Enterprise configuration
 * before email/password auth operations. This is separate from EchoNote's
 * visible checkbox, whose token is verified by our own API.
 */
let firebaseRecaptchaConfigPromise: Promise<void> | null = null;

export function ensureFirebaseRecaptchaConfig(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (!firebaseRecaptchaConfigPromise) {
    firebaseRecaptchaConfigPromise = initializeRecaptchaConfig(auth).catch((error) => {
      firebaseRecaptchaConfigPromise = null;
      throw error;
    });
  }
  return firebaseRecaptchaConfigPromise;
}

// Authoritative configuration resolution
export const frontendConfig = resolveFrontendFirebaseConfig();

// Initialize Firestore: in emulator mode, use (default) database; in production, use named database
export const db = getFirestore(app, frontendConfig.isEmulator ? '(default)' : firebaseConfig.firestoreDatabaseId);

// Initialize Storage: in emulator mode, use DEFAULT_EMULATOR_BUCKET; in production, use production bucket
export const storage = getStorage(
  app,
  frontendConfig.isEmulator ? DEFAULT_EMULATOR_BUCKET : firebaseConfig.storageBucket
);

export const functions = getFunctions(app);

// Idempotent emulator connection state tracking
export let isFirestoreEmulatorConnected = false;
export let isStorageEmulatorConnected = false;

/**
 * Connects the initialized Firestore and Storage SDK instances to their local emulators.
 * Ensures connection occurs exactly once and before any client operations.
 */
export function connectFrontendEmulators(): { firestoreConnected: boolean; storageConnected: boolean } {
  if (!frontendConfig.isEmulator) {
    return { firestoreConnected: false, storageConnected: false };
  }

  if (!isFirestoreEmulatorConnected && frontendConfig.firestoreEmulatorHost) {
    const parsedFs = parseEmulatorHost(frontendConfig.firestoreEmulatorHost, 'Firestore');
    connectFirestoreEmulator(db, parsedFs.host, parsedFs.port);
    isFirestoreEmulatorConnected = true;
  }

  if (!isStorageEmulatorConnected && frontendConfig.storageEmulatorHost) {
    const parsedStorage = parseEmulatorHost(frontendConfig.storageEmulatorHost, 'Storage');
    connectStorageEmulator(storage, parsedStorage.host, parsedStorage.port);
    isStorageEmulatorConnected = true;
  }

  return {
    firestoreConnected: isFirestoreEmulatorConnected,
    storageConnected: isStorageEmulatorConnected
  };
}

// Connect emulators immediately upon module load if in emulator mode, strictly before any Firestore/Storage requests
if (frontendConfig.isEmulator) {
  connectFrontendEmulators();
  const isProdRuntime =
    getFrontendEnvVar('NODE_ENV') === 'production' ||
    (typeof import.meta !== 'undefined' && (import.meta as any)?.env?.PROD === true);
  maybeConnectLocalAuthEmulator(
    auth,
    getFrontendEnvVar('VITE_USE_FIREBASE_AUTH_EMULATOR'),
    getFrontendEnvVar('VITE_FIREBASE_AUTH_EMULATOR_HOST') || getFrontendEnvVar('FIREBASE_AUTH_EMULATOR_HOST'),
    isProdRuntime
  );
}

// Error Handling Spec for Firestore Operations
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null, shouldThrow: boolean = true) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo: auth?.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  if (shouldThrow) {
    throw new Error(JSON.stringify(errInfo));
  }
}

// Connection test
async function testConnection() {
  if (!db) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error("Please check your Firebase configuration. The client is offline.");
    }
  }
}

if (db && !frontendConfig.isEmulator && typeof window !== 'undefined') {
  testConnection();
}

export { 
  onAuthStateChanged, 
  signOut, 
  createUserWithEmailAndPassword, 
  signInWithEmailAndPassword, 
  sendPasswordResetEmail, 
  sendEmailVerification, 
  updateProfile, 
  signInWithPopup, 
  signInWithRedirect, 
  getRedirectResult, 
  GoogleAuthProvider, 
  OAuthProvider, 
  SAMLAuthProvider,
  multiFactor,
  TotpMultiFactorGenerator,
  TotpSecret,
  getMultiFactorResolver,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  EmailAuthProvider,
  reauthenticateWithCredential
} from 'firebase/auth';
export { getFunctions, httpsCallable } from 'firebase/functions';
export { 
  collection, 
  doc, 
  getDoc, 
  getDocFromServer,
  getDocs, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  onSnapshot, 
  query, 
  where, 
  orderBy, 
  limit, 
  serverTimestamp,
  addDoc,
  increment
} from 'firebase/firestore';
export type { User };
