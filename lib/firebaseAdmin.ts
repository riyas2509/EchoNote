import fs from "fs";
import path from "path";
import admin from "firebase-admin";
import { initializeApp, getApps, deleteApp, App } from "firebase-admin/app";
import { getFirestore, Firestore } from "firebase-admin/firestore";
import { getStorage, Storage } from "firebase-admin/storage";

export interface FirebaseAppletConfig {
  projectId?: string;
  appId?: string;
  apiKey?: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

export const KNOWN_PRODUCTION_PROJECT = "echonote-2509";
export const KNOWN_PRODUCTION_DB = "ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5";
export const KNOWN_PRODUCTION_BUCKET = "echonote-2509.firebasestorage.app";
export const KNOWN_PRODUCTION_AUTH_DOMAIN = "echonote-2509.firebaseapp.com";

export const DEFAULT_TEST_PROJECT = "echonote-test";
export const DEFAULT_TEST_DB = "echonote-test-db";
export const DEFAULT_TEST_BUCKET = "echonote-test.appspot.com";
export const DEFAULT_TEST_AUTH_DOMAIN = "echonote-test.firebaseapp.com";

export const DEFAULT_EMULATOR_PROJECT = "echonote-emulator";
export const DEFAULT_EMULATOR_DB = "(default)";
export const DEFAULT_EMULATOR_BUCKET = "echonote-emulator.appspot.com";
export const DEFAULT_EMULATOR_AUTH_DOMAIN = "echonote-emulator.firebaseapp.com";

export const DEFAULT_LOCAL_DEV_PROJECT = "echonote-local-dev";
export const DEFAULT_LOCAL_DEV_DB = "echonote-local-dev-db";
export const DEFAULT_LOCAL_DEV_BUCKET = "echonote-local-dev.appspot.com";
export const DEFAULT_LOCAL_DEV_AUTH_DOMAIN = "echonote-local-dev.firebaseapp.com";

export function isLocalHost(hostString?: string): boolean {
  if (!hostString) return false;
  const trimmed = hostString.trim();
  const clean = trimmed.replace(/^https?:\/\//i, "");
  const hostPart = clean.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  // Strictly allow local loopback destinations; wildcard bind addresses (e.g. 0.0.0.0) are rejected for client routing
  return hostPart === "127.0.0.1" || hostPart === "localhost" || hostPart === "::1";
}

export async function verifyLocalEmulatorsReachable(
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  if (
    env.LOCAL_EMULATOR_MODE !== "true" ||
    env.NODE_ENV === "production" ||
    env.NODE_ENV === "test"
  ) {
    return;
  }

  const net = await import("node:net");
  const requiredHosts: Array<{ name: string; envKey: string; rawHost: string | undefined }> = [
    { name: "Auth", envKey: "FIREBASE_AUTH_EMULATOR_HOST", rawHost: env.FIREBASE_AUTH_EMULATOR_HOST?.trim() },
    { name: "Firestore", envKey: "FIRESTORE_EMULATOR_HOST", rawHost: env.FIRESTORE_EMULATOR_HOST?.trim() },
    { name: "Storage", envKey: "FIREBASE_STORAGE_EMULATOR_HOST", rawHost: env.FIREBASE_STORAGE_EMULATOR_HOST?.trim() },
  ];

  const missing = requiredHosts.filter((t) => !t.rawHost).map((t) => `${t.name} (${t.envKey})`);
  if (missing.length > 0) {
    throw new Error(
      `[Startup Error] Firebase Emulator mode is active (LOCAL_EMULATOR_MODE=true), but required emulator host configuration is missing: ${missing.join(", ")}. Refusing silent fallback to production Firebase.`
    );
  }

  const unreachable: string[] = [];
  await Promise.all(
    requiredHosts.map(async ({ name, rawHost }) => {
      const clean = rawHost!.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const lastColon = clean.lastIndexOf(":");
      const host = lastColon > 0 ? clean.slice(0, lastColon).replace(/^\[|\]$/g, "") : clean;
      const port = lastColon > 0 ? parseInt(clean.slice(lastColon + 1), 10) : NaN;
      if (!host || !isLocalHost(host) || isNaN(port) || port <= 0) {
        unreachable.push(`${name} (invalid local host "${rawHost}")`);
        return;
      }
      const ok = await new Promise<boolean>((resolve) => {
        const socket = net.createConnection({ host, port });
        const timer = setTimeout(() => {
          socket.destroy();
          resolve(false);
        }, 1500);
        socket.once("connect", () => {
          clearTimeout(timer);
          socket.destroy();
          resolve(true);
        });
        socket.once("error", () => {
          clearTimeout(timer);
          socket.destroy();
          resolve(false);
        });
      });
      if (!ok) {
        unreachable.push(`${name} (${host}:${port})`);
      }
    })
  );

  if (unreachable.length > 0) {
    throw new Error(
      `[Startup Error] Firebase Emulator mode is active (LOCAL_EMULATOR_MODE=true), but required local emulator(s) are not running: ${unreachable.join(", ")}. Start them first in a separate terminal with: npm run emulators`
    );
  }
}

export function getFirestoreRestBaseUrl(): string | null {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST?.trim();
  if (emulatorHost) {
    if (!isLocalHost(emulatorHost)) {
      throw new Error(
        `[Firebase Admin Security]: External emulator endpoint '${emulatorHost}' rejected for Firestore REST operations.`
      );
    }
    const cleanHost = emulatorHost.replace(/^https?:\/\//i, "");
    return `http://${cleanHost}/v1`;
  }
  const nodeEnv = process.env.NODE_ENV?.trim();
  const allowProduction = process.env.ALLOW_PRODUCTION_RESOURCES === "true";
  if (nodeEnv === "production" && allowProduction) {
    return "https://firestore.googleapis.com/v1";
  }
  return null;
}

let cachedConfig: FirebaseAppletConfig | null = null;

/**
 * Loads the Firebase configuration with strict environment isolation.
 *
 * Requirements:
 * 1. Local development, tests, and unspecified environments must not silently select the production Firestore database or storage bucket.
 * 2. Explicit, validated environment configuration required for production access (NODE_ENV=production, ALLOW_PRODUCTION_RESOURCES=true).
 * 3. Conflicting environment settings (e.g., ALLOW_PRODUCTION_RESOURCES with staging, test, or emulator) fail closed.
 * 4. Staging isolation requires explicit non-production FIRESTORE_DATABASE_ID and STORAGE_BUCKET, failing closed on missing/production values.
 * 5. Emulator mode prefers emulator resources and strictly rejects production overrides.
 */
export function getFirebaseConfig(options?: { customBucketName?: string }): FirebaseAppletConfig {
  const customBucket = options?.customBucketName?.trim();
  if (cachedConfig && !customBucket) return cachedConfig;

  let fileConfig: FirebaseAppletConfig = {};
  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(configPath)) {
      fileConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch (e) {
    console.warn("⚠️ Failed to load firebase-applet-config.json in firebaseAdmin:", e);
  }

  const nodeEnv = process.env.NODE_ENV?.trim();
  const isProductionMode = nodeEnv === "production";
  const isStagingMode =
    process.env.STAGING_ISOLATION_REQUIRED === "true" ||
    nodeEnv === "staging";
  const isTestMode = nodeEnv === "test";
  const hasEmulator = Boolean(
    process.env.FIRESTORE_EMULATOR_HOST?.trim() ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim() ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()
  );
  const allowProduction = process.env.ALLOW_PRODUCTION_RESOURCES === "true";

  const firestoreDbEnv = process.env.FIRESTORE_DATABASE_ID?.trim();
  const rawStorageBucket = process.env.STORAGE_BUCKET?.trim();
  const rawFirebaseStorageBucket = process.env.FIREBASE_STORAGE_BUCKET?.trim();
  if (rawStorageBucket && rawFirebaseStorageBucket && rawStorageBucket !== rawFirebaseStorageBucket) {
    throw new Error(
      `[Storage Configuration Conflict]: Conflicting storage bucket configuration: STORAGE_BUCKET='${rawStorageBucket}' and FIREBASE_STORAGE_BUCKET='${rawFirebaseStorageBucket}' do not match. When both are configured, their values must be identical.`
    );
  }
  const storageBucketEnv = rawStorageBucket || rawFirebaseStorageBucket;
  const gcpProjectEnv = process.env.GOOGLE_CLOUD_PROJECT?.trim();
  const authDomainEnv = process.env.FIREBASE_AUTH_DOMAIN?.trim();

  // --- 1. Conflicting Environment Settings ---
  if (isProductionMode && isStagingMode) {
    throw new Error(
      "[Firebase Admin Conflict]: Conflicting environment configuration: both production and staging modes are indicated."
    );
  }

  if (allowProduction && isStagingMode) {
    throw new Error(
      "[Firebase Admin Conflict]: ALLOW_PRODUCTION_RESOURCES=true cannot be combined with staging mode."
    );
  }

  if (allowProduction && isTestMode) {
    throw new Error(
      "[Firebase Admin Conflict]: ALLOW_PRODUCTION_RESOURCES=true cannot be combined with test mode."
    );
  }

  if (allowProduction && hasEmulator) {
    throw new Error(
      "[Firebase Admin Conflict]: ALLOW_PRODUCTION_RESOURCES=true cannot be combined with active Firebase emulators."
    );
  }

  const targetsProductionDb = firestoreDbEnv === KNOWN_PRODUCTION_DB;
  const targetsProductionBucket = storageBucketEnv === KNOWN_PRODUCTION_BUCKET;
  const targetsProductionProject = gcpProjectEnv === KNOWN_PRODUCTION_PROJECT;
  const targetsProductionAuthDomain = authDomainEnv === KNOWN_PRODUCTION_AUTH_DOMAIN;

  // --- 2. Staging Mode Isolation ---
  if (isStagingMode) {
    if (hasEmulator) {
      throw new Error(
        "[Firebase Configuration Error]: Staging mode cannot run while a local emulator host (FIRESTORE_EMULATOR_HOST, FIREBASE_STORAGE_EMULATOR_HOST, or FIREBASE_AUTH_EMULATOR_HOST) is configured."
      );
    }
    if (!firestoreDbEnv) {
      throw new Error(
        "[Firebase Configuration Error]: Staging isolation is required, but FIRESTORE_DATABASE_ID is missing or empty. Fail-closed: refusing fallback to production database."
      );
    }
    if (targetsProductionDb) {
      throw new Error(
        `[Firebase Configuration Error]: Staging isolation is required, but FIRESTORE_DATABASE_ID is set to the production database '${KNOWN_PRODUCTION_DB}'. Refusing to proceed.`
      );
    }
    const effectiveBucket = storageBucketEnv || customBucket;
    if (!effectiveBucket) {
      throw new Error(
        "[Firebase Configuration Error]: Staging isolation is required, but STORAGE_BUCKET is missing or empty. Fail-closed: refusing fallback to production storage bucket."
      );
    }
    if (effectiveBucket === KNOWN_PRODUCTION_BUCKET) {
      throw new Error(
        `[Firebase Configuration Error]: Staging isolation is required, but STORAGE_BUCKET is set to the production bucket '${KNOWN_PRODUCTION_BUCKET}'. Refusing to proceed.`
      );
    }
    if (effectiveBucket === DEFAULT_LOCAL_DEV_BUCKET) {
      throw new Error(
        `[Firebase Configuration Error]: Staging isolation is required, but STORAGE_BUCKET is set to local development bucket '${DEFAULT_LOCAL_DEV_BUCKET}'. An authoritative staging storage bucket must be explicitly configured.`
      );
    }
    if (targetsProductionProject) {
      throw new Error(
        `[Firebase Configuration Error]: Staging isolation is required, but GOOGLE_CLOUD_PROJECT is set to production project '${KNOWN_PRODUCTION_PROJECT}'. Refusing to proceed.`
      );
    }
    if (targetsProductionAuthDomain) {
      throw new Error(
        `[Firebase Configuration Error]: Staging isolation is required, but FIREBASE_AUTH_DOMAIN is set to the production auth domain '${KNOWN_PRODUCTION_AUTH_DOMAIN}'. Refusing to proceed.`
      );
    }

    const resolvedStagingProjectId =
      gcpProjectEnv ||
      (fileConfig.projectId && fileConfig.projectId !== KNOWN_PRODUCTION_PROJECT ? fileConfig.projectId : undefined) ||
      "echonote-staging";

    const resolvedStagingAuthDomain =
      authDomainEnv ||
      (fileConfig.authDomain && !fileConfig.authDomain.includes(KNOWN_PRODUCTION_PROJECT) ? fileConfig.authDomain : undefined) ||
      `${resolvedStagingProjectId}.firebaseapp.com`;

    const config: FirebaseAppletConfig = {
      ...fileConfig,
      projectId: resolvedStagingProjectId,
      firestoreDatabaseId: firestoreDbEnv,
      storageBucket: effectiveBucket,
      authDomain: resolvedStagingAuthDomain,
    };
    if (!customBucket) {
      cachedConfig = config;
    }
    return config;
  }

  // --- 3. Explicit Production Mode ---
  if (isProductionMode) {
    if (!allowProduction) {
      throw new Error(
        "[Firebase Configuration Error]: NODE_ENV is set to production, but ALLOW_PRODUCTION_RESOURCES is not 'true'. Fail-closed: explicit authorization required."
      );
    }
    if (hasEmulator) {
      throw new Error(
        "[Firebase Configuration Error]: Production mode cannot run while emulator host is configured."
      );
    }
    if (gcpProjectEnv && gcpProjectEnv !== KNOWN_PRODUCTION_PROJECT) {
      throw new Error(
        `[Firebase Configuration Error]: Production mode requires project '${KNOWN_PRODUCTION_PROJECT}', but got '${gcpProjectEnv}'.`
      );
    }

    cachedConfig = {
      ...fileConfig,
      projectId: gcpProjectEnv || KNOWN_PRODUCTION_PROJECT,
      firestoreDatabaseId: firestoreDbEnv || fileConfig.firestoreDatabaseId || KNOWN_PRODUCTION_DB,
      storageBucket: storageBucketEnv || fileConfig.storageBucket || KNOWN_PRODUCTION_BUCKET,
      authDomain: authDomainEnv || fileConfig.authDomain || KNOWN_PRODUCTION_AUTH_DOMAIN,
    };
    return cachedConfig;
  }

  // --- 4. Guard: Non-Production Prohibited From Touching Production Persistence Resources ---
  // Production Firestore DB and production Cloud Storage bucket are NEVER permitted in non-production,
  // even if emulators are configured or present.
  if (targetsProductionDb || targetsProductionBucket) {
    throw new Error(
      `[Firebase Admin Security]: Implicit or unauthenticated production resource selection is prohibited in non-production environments (NODE_ENV='${nodeEnv || "unspecified"}'). Explicit production mode with ALLOW_PRODUCTION_RESOURCES=true is required.`
    );
  }

  const fsEmulatorHost = process.env.FIRESTORE_EMULATOR_HOST?.trim();
  const storageEmulatorHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim();
  const authEmulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim();

  // Validate emulator hosts across any emulator configuration: non-local endpoints are strictly rejected
  if (fsEmulatorHost && !isLocalHost(fsEmulatorHost)) {
    throw new Error(
      `[Firebase Admin Security]: FIRESTORE_EMULATOR_HOST must target a local address (127.0.0.1 or localhost), but got '${fsEmulatorHost}'. Non-local emulator hosts are prohibited.`
    );
  }
  if (storageEmulatorHost && !isLocalHost(storageEmulatorHost)) {
    throw new Error(
      `[Firebase Admin Security]: FIREBASE_STORAGE_EMULATOR_HOST must target a local address (127.0.0.1 or localhost), but got '${storageEmulatorHost}'. Non-local emulator hosts are prohibited.`
    );
  }
  if (authEmulatorHost && !isLocalHost(authEmulatorHost)) {
    throw new Error(
      `[Firebase Admin Security]: FIREBASE_AUTH_EMULATOR_HOST must target a local address (127.0.0.1 or localhost), but got '${authEmulatorHost}'. Non-local emulator hosts are prohibited.`
    );
  }

  const isExplicitEmulatorMode = process.env.LOCAL_EMULATOR_MODE === "true";
  const wantsEchonote2509Auth =
    (targetsProductionProject || isExplicitEmulatorMode) &&
    !isProductionMode &&
    !isStagingMode &&
    !isTestMode;

  // Local development with echonote-2509 authentication requires both local persistence emulators (fail-closed)
  if (isExplicitEmulatorMode || wantsEchonote2509Auth) {
    if (!fsEmulatorHost) {
      throw new Error(
        `[Firebase Admin Security]: Local emulator mode with project '${KNOWN_PRODUCTION_PROJECT}' requires FIRESTORE_EMULATOR_HOST to be set. Fail-closed: refusing production Firestore access.`
      );
    }
    if (!storageEmulatorHost) {
      throw new Error(
        `[Firebase Admin Security]: Local emulator mode with project '${KNOWN_PRODUCTION_PROJECT}' requires FIREBASE_STORAGE_EMULATOR_HOST to be set. Fail-closed: refusing production Storage access.`
      );
    }
    if (gcpProjectEnv && gcpProjectEnv !== KNOWN_PRODUCTION_PROJECT && gcpProjectEnv !== DEFAULT_EMULATOR_PROJECT) {
      throw new Error(
        `[Firebase Admin Security]: Unrecognized or unauthorized project ID '${gcpProjectEnv}'. Local emulator mode only permits '${KNOWN_PRODUCTION_PROJECT}' or '${DEFAULT_EMULATOR_PROJECT}'.`
      );
    }

    const resolvedProjectId = gcpProjectEnv || KNOWN_PRODUCTION_PROJECT;
    cachedConfig = {
      ...fileConfig,
      projectId: resolvedProjectId,
      firestoreDatabaseId: firestoreDbEnv || DEFAULT_EMULATOR_DB,
      storageBucket: storageBucketEnv || DEFAULT_EMULATOR_BUCKET,
      authDomain:
        authDomainEnv ||
        fileConfig.authDomain ||
        `${resolvedProjectId}.firebaseapp.com`,
    };
    return cachedConfig;
  }

  // If not in local emulator mode, production project or auth domain in non-production is strictly prohibited
  if (targetsProductionProject || targetsProductionAuthDomain) {
    throw new Error(
      `[Firebase Admin Security]: Implicit or unauthenticated production resource selection is prohibited in non-production environments (NODE_ENV='${nodeEnv || "unspecified"}'). Explicit production mode with ALLOW_PRODUCTION_RESOURCES=true is required.`
    );
  }

  // --- 5. Emulator Mode (Generic / test suites without echonote-2509 auth requirement) ---
  if (hasEmulator) {
    if (gcpProjectEnv && gcpProjectEnv !== KNOWN_PRODUCTION_PROJECT && gcpProjectEnv !== DEFAULT_EMULATOR_PROJECT) {
      throw new Error(
        `[Firebase Admin Security]: Unrecognized or unauthorized project ID '${gcpProjectEnv}'. Local emulator mode only permits '${KNOWN_PRODUCTION_PROJECT}' or '${DEFAULT_EMULATOR_PROJECT}'.`
      );
    }
    const resolvedEmulatorProjectId = gcpProjectEnv || DEFAULT_EMULATOR_PROJECT;
    cachedConfig = {
      ...fileConfig,
      projectId: resolvedEmulatorProjectId,
      firestoreDatabaseId: firestoreDbEnv || DEFAULT_EMULATOR_DB,
      storageBucket: storageBucketEnv || DEFAULT_EMULATOR_BUCKET,
      authDomain:
        authDomainEnv ||
        (fileConfig.authDomain && !fileConfig.authDomain.includes(KNOWN_PRODUCTION_PROJECT) ? fileConfig.authDomain : undefined) ||
        DEFAULT_EMULATOR_AUTH_DOMAIN,
    };
    return cachedConfig;
  }

  // --- 6. Test Mode ---
  if (isTestMode) {
    const resolvedTestProjectId = gcpProjectEnv || DEFAULT_TEST_PROJECT;
    cachedConfig = {
      ...fileConfig,
      projectId: resolvedTestProjectId,
      firestoreDatabaseId: firestoreDbEnv || DEFAULT_TEST_DB,
      storageBucket: storageBucketEnv || DEFAULT_TEST_BUCKET,
      authDomain:
        authDomainEnv ||
        (fileConfig.authDomain && !fileConfig.authDomain.includes(KNOWN_PRODUCTION_PROJECT) ? fileConfig.authDomain : undefined) ||
        DEFAULT_TEST_AUTH_DOMAIN,
    };
    return cachedConfig;
  }

  // --- 7. Local Development / Unspecified Mode ---
  const resolvedDevProjectId = gcpProjectEnv || DEFAULT_LOCAL_DEV_PROJECT;
  cachedConfig = {
    ...fileConfig,
    projectId: resolvedDevProjectId,
    firestoreDatabaseId: firestoreDbEnv || DEFAULT_LOCAL_DEV_DB,
    storageBucket: storageBucketEnv || DEFAULT_LOCAL_DEV_BUCKET,
    authDomain:
      authDomainEnv ||
      (fileConfig.authDomain && !fileConfig.authDomain.includes(KNOWN_PRODUCTION_PROJECT) ? fileConfig.authDomain : undefined) ||
      DEFAULT_LOCAL_DEV_AUTH_DOMAIN,
  };
  return cachedConfig;
}

export const firebaseConfig = getFirebaseConfig();
export const FIRESTORE_DATABASE_ID = firebaseConfig.firestoreDatabaseId || DEFAULT_LOCAL_DEV_DB;

let appAdminInstance: App | null = null;

/**
 * Returns or initializes the canonical Firebase Admin App singleton.
 */
export function getFirebaseAdminApp(): App {
  if (appAdminInstance) return appAdminInstance;

  const config = getFirebaseConfig();

  const existingApps = getApps();
  if (existingApps.length > 0) {
    appAdminInstance = existingApps[0];
    return appAdminInstance;
  }

  try {
    appAdminInstance = initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId: config.projectId,
      storageBucket: config.storageBucket
    });
  } catch (err) {
    appAdminInstance = initializeApp({
      projectId: config.projectId,
      storageBucket: config.storageBucket
    });
  }

  return appAdminInstance;
}

export const appAdmin = getFirebaseAdminApp();

let dbInstance: Firestore | null = null;

/**
 * Returns the canonical Firestore instance targeting the authoritative named database.
 * Never defaults to '(default)' unless explicitly configured for the emulator.
 */
export function getAdminFirestore(): Firestore {
  if (dbInstance) return dbInstance;

  const app = getFirebaseAdminApp();
  const config = getFirebaseConfig();
  const databaseId = config.firestoreDatabaseId || DEFAULT_LOCAL_DEV_DB;

  dbInstance = getFirestore(app, databaseId);
  return dbInstance;
}

export const db: Firestore = getAdminFirestore();

let storageInstance: Storage | null = null;

/**
 * Returns the canonical Firebase Admin Storage instance configured for the environment bucket.
 */
export function getAdminStorage(): Storage {
  if (storageInstance) return storageInstance;
  const app = getFirebaseAdminApp();
  storageInstance = getStorage(app);
  return storageInstance;
}

/**
 * Returns a Google Cloud Storage Bucket reference targeting the configured storage bucket.
 */
/**
 * Resolves the configured storage bucket name or fails closed if no bucket is configured.
 */
export function getAuthoritativeBucketName(customBucketName?: string): string {
  const customBucket = customBucketName?.trim();
  const nodeEnv = process.env.NODE_ENV?.trim();
  const isStaging = process.env.STAGING_ISOLATION_REQUIRED === "true" || nodeEnv === "staging";

  // 1. In staging mode, reject prohibited custom bucket names immediately
  if (isStaging && customBucket) {
    if (customBucket === KNOWN_PRODUCTION_BUCKET) {
      throw new Error(
        `[Storage Configuration Error]: Staging isolation is required, but storage bucket is set to production bucket '${KNOWN_PRODUCTION_BUCKET}'. Refusing to target production resources in staging mode.`
      );
    }
    if (customBucket === DEFAULT_LOCAL_DEV_BUCKET) {
      throw new Error(
        `[Storage Configuration Error]: Staging isolation is required, but storage bucket is set to local development bucket '${DEFAULT_LOCAL_DEV_BUCKET}'. An authoritative staging storage bucket must be explicitly configured.`
      );
    }
  }

  // 2. Resolve configuration (enforces env conflict checks and environment-specific constraints)
  const config = getFirebaseConfig({ customBucketName: customBucket });
  const bucketName = (customBucket || config.storageBucket || DEFAULT_LOCAL_DEV_BUCKET)?.trim();
  if (!bucketName) {
    throw new Error(
      "[Storage Configuration Error]: Storage bucket is not configured. Fail-closed: refusing fallback to production storage bucket."
    );
  }

  // 3. Authoritative validation on final resolved bucket name in staging
  if (isStaging) {
    if (bucketName === KNOWN_PRODUCTION_BUCKET) {
      throw new Error(
        `[Storage Configuration Error]: Staging isolation is required, but storage bucket is set to production bucket '${KNOWN_PRODUCTION_BUCKET}'. Refusing to target production resources in staging mode.`
      );
    }
    if (bucketName === DEFAULT_LOCAL_DEV_BUCKET) {
      throw new Error(
        `[Storage Configuration Error]: Staging isolation is required, but storage bucket is set to local development bucket '${DEFAULT_LOCAL_DEV_BUCKET}'. An authoritative staging storage bucket must be explicitly configured.`
      );
    }
  }

  // 4. Authoritative validation on production bucket selection across ALL environments
  if (bucketName === KNOWN_PRODUCTION_BUCKET) {
    const isProduction = nodeEnv === "production";
    const allowProduction = process.env.ALLOW_PRODUCTION_RESOURCES === "true";
    const hasEmulator = Boolean(
      process.env.FIRESTORE_EMULATOR_HOST?.trim() ||
      process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim() ||
      process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()
    );
    const gcpProject = process.env.GOOGLE_CLOUD_PROJECT?.trim();
    const validProject = !gcpProject || gcpProject === KNOWN_PRODUCTION_PROJECT;

    if (!isProduction || !allowProduction || hasEmulator || !validProject || isStaging) {
      throw new Error(
        `[Storage Configuration Error]: Unauthorized selection of production storage bucket '${KNOWN_PRODUCTION_BUCKET}' is prohibited in non-production environments (NODE_ENV='${nodeEnv || "unspecified"}'). Explicit production mode with ALLOW_PRODUCTION_RESOURCES=true and project '${KNOWN_PRODUCTION_PROJECT}' is required.`
      );
    }
  }

  return bucketName;
}

/**
 * Resolves the configured recording storage bucket name.
 *
 * Resolution contract:
 * 1. Explicit customBucketName argument, when supplied.
 * 2. RECORDING_STORAGE_BUCKET, when configured.
 * 3. In staging (STAGING_ISOLATION_REQUIRED=true or NODE_ENV=staging), fails closed if the
 *    recording bucket is missing, invalid (production/local-dev), or equal to the reports bucket.
 *    Never falls back to STORAGE_BUCKET in staging.
 * 4. In non-staging environments, delegates to getAuthoritativeBucketName() for compatibility.
 */
export function getAuthoritativeRecordingBucketName(customBucketName?: string): string {
  const customBucket = customBucketName?.trim();
  const recordingBucketEnv = process.env.RECORDING_STORAGE_BUCKET?.trim();
  const nodeEnv = process.env.NODE_ENV?.trim();
  const isStaging = process.env.STAGING_ISOLATION_REQUIRED === "true" || nodeEnv === "staging";

  if (isStaging) {
    // Enforce core staging environment & conflict checks first (including STORAGE_BUCKET vs FIREBASE_STORAGE_BUCKET)
    const config = getFirebaseConfig({ customBucketName: customBucket || recordingBucketEnv });
    const reportsBucket = (process.env.STORAGE_BUCKET?.trim() || process.env.FIREBASE_STORAGE_BUCKET?.trim() || config.storageBucket)?.trim();
    const candidateBucket = customBucket || recordingBucketEnv;

    if (!candidateBucket) {
      throw new Error(
        "[Recording Storage Configuration Error]: Staging isolation is required, but RECORDING_STORAGE_BUCKET is missing or empty. Fail-closed: refusing fallback to STORAGE_BUCKET or production storage bucket."
      );
    }
    if (candidateBucket === KNOWN_PRODUCTION_BUCKET) {
      throw new Error(
        `[Recording Storage Configuration Error]: Staging isolation is required, but recording storage bucket is set to production bucket '${KNOWN_PRODUCTION_BUCKET}'. Refusing to target production resources in staging mode.`
      );
    }
    if (candidateBucket === DEFAULT_LOCAL_DEV_BUCKET) {
      throw new Error(
        `[Recording Storage Configuration Error]: Staging isolation is required, but recording storage bucket is set to local development bucket '${DEFAULT_LOCAL_DEV_BUCKET}'. An authoritative staging recording storage bucket must be explicitly configured.`
      );
    }
    if (reportsBucket && candidateBucket === reportsBucket) {
      throw new Error(
        `[Recording Storage Configuration Error]: Staging isolation is required, but recording storage bucket '${candidateBucket}' cannot be equal to the reports bucket '${reportsBucket}'.`
      );
    }
    return candidateBucket;
  }

  // Non-staging environments: prefer explicit customBucket, then RECORDING_STORAGE_BUCKET,
  // falling back to getAuthoritativeBucketName() while preserving all production/emulator guards.
  if (customBucket) {
    return getAuthoritativeBucketName(customBucket);
  }
  if (recordingBucketEnv) {
    return getAuthoritativeBucketName(recordingBucketEnv);
  }
  return getAuthoritativeBucketName();
}

/**
 * Returns a Google Cloud Storage Bucket reference targeting the configured recording storage bucket.
 */
export function getRecordingAdminBucket(customBucketName?: string) {
  const bucketName = getAuthoritativeRecordingBucketName(customBucketName);
  return getAdminStorage().bucket(bucketName);
}

/**
 * Returns a Google Cloud Storage Bucket reference targeting the configured storage bucket.
 */
export function getAdminBucket(customBucketName?: string) {
  const bucketName = getAuthoritativeBucketName(customBucketName);
  return getAdminStorage().bucket(bucketName);
}

/** Resets the cached configuration and singleton instances (for testing & isolation) */
export function resetFirebaseAdminInstancesForTesting() {
  cachedConfig = null;
  dbInstance = null;
  storageInstance = null;
  appAdminInstance = null;
  for (const app of getApps()) {
    try {
      deleteApp(app).catch?.(() => {});
    } catch {}
  }
}

export default {
  appAdmin,
  db,
  getAdminFirestore,
  getAdminStorage,
  getAdminBucket,
  getAuthoritativeBucketName,
  getRecordingAdminBucket,
  getAuthoritativeRecordingBucketName,
  getFirebaseAdminApp,
  getFirebaseConfig,
  getFirestoreRestBaseUrl,
  isLocalHost,
  resetFirebaseAdminInstancesForTesting,
  firebaseConfig,
  FIRESTORE_DATABASE_ID,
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
  DEFAULT_LOCAL_DEV_DB,
  DEFAULT_LOCAL_DEV_BUCKET,
  DEFAULT_LOCAL_DEV_AUTH_DOMAIN,
};
