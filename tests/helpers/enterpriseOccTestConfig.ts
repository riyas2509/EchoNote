import { initializeApp, getApps, applicationDefault, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

export const EXPECTED_ENTERPRISE_TEST_PROJECT_ID = 'echonote-staging';
export const EXPECTED_ENTERPRISE_TEST_DATABASE_ID = 'echonote-synthetic-db';

const FORBIDDEN_PROJECT_IDS = new Set(['echonote-2509']);
const FORBIDDEN_DATABASE_IDS = new Set([
  'ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5',
  '(default)',
]);

export interface IsolatedEnterpriseTestClients {
  projectId: string;
  databaseId: string;
  primaryApp: App;
  independentApp: App;
  primaryDb: Firestore;
  independentDb: Firestore;
}

/**
 * Fails closed unless the caller explicitly targets the isolated
 * `echonote-staging` / `echonote-synthetic-db` Enterprise/Optimistic database
 * without Firestore Emulator overrides.
 */
export function assertIsolatedEnterpriseTestEnv(): { projectId: string; databaseId: string } {
  if (process.env.FIRESTORE_EMULATOR_HOST?.trim()) {
    throw new Error(
      `[Enterprise Test Isolation Error]: FIRESTORE_EMULATOR_HOST is set ('${process.env.FIRESTORE_EMULATOR_HOST}'). Refusing to run real Enterprise/Optimistic Firestore tests against the emulator.`
    );
  }

  const projectId = process.env.ENTERPRISE_TEST_PROJECT_ID?.trim();
  const databaseId = process.env.ENTERPRISE_TEST_DATABASE_ID?.trim();

  if (!projectId) {
    throw new Error(
      `[Enterprise Test Isolation Error]: ENTERPRISE_TEST_PROJECT_ID is missing. Expected '${EXPECTED_ENTERPRISE_TEST_PROJECT_ID}'. Fail-closed.`
    );
  }
  if (!databaseId) {
    throw new Error(
      `[Enterprise Test Isolation Error]: ENTERPRISE_TEST_DATABASE_ID is missing. Expected '${EXPECTED_ENTERPRISE_TEST_DATABASE_ID}'. Fail-closed.`
    );
  }
  if (FORBIDDEN_PROJECT_IDS.has(projectId) || projectId !== EXPECTED_ENTERPRISE_TEST_PROJECT_ID) {
    throw new Error(
      `[Enterprise Test Isolation Error]: Unexpected project ID '${projectId}'. Only '${EXPECTED_ENTERPRISE_TEST_PROJECT_ID}' is permitted.`
    );
  }
  if (FORBIDDEN_DATABASE_IDS.has(databaseId) || databaseId !== EXPECTED_ENTERPRISE_TEST_DATABASE_ID) {
    throw new Error(
      `[Enterprise Test Isolation Error]: Unexpected database ID '${databaseId}'. Only '${EXPECTED_ENTERPRISE_TEST_DATABASE_ID}' is permitted.`
    );
  }

  return { projectId, databaseId };
}

function getOrCreateNamedApp(appName: string, projectId: string): App {
  const existing = getApps().find((a) => a.name === appName);
  if (existing) {
    if (existing.options.projectId !== projectId) {
      throw new Error(
        `[Enterprise Test Isolation Error]: Existing app '${appName}' targets '${existing.options.projectId}' instead of '${projectId}'.`
      );
    }
    return existing;
  }

  return initializeApp(
    {
      projectId,
      credential: applicationDefault(),
    },
    appName
  );
}

/**
 * Verifies the live Firestore client instance identity before any test writes.
 */
export function assertFirestoreClientIdentity(
  app: App,
  db: Firestore,
  expectedProjectId: string,
  expectedDatabaseId: string
): void {
  const actualProjectId = app.options.projectId;
  const actualDatabaseId = db.databaseId;

  if (actualProjectId !== expectedProjectId || FORBIDDEN_PROJECT_IDS.has(actualProjectId || '')) {
    throw new Error(
      `[Enterprise Test Isolation Error]: Firestore client projectId mismatch: got '${actualProjectId}', expected '${expectedProjectId}'.`
    );
  }
  if (actualDatabaseId !== expectedDatabaseId || FORBIDDEN_DATABASE_IDS.has(actualDatabaseId)) {
    throw new Error(
      `[Enterprise Test Isolation Error]: Firestore client databaseId mismatch: got '${actualDatabaseId}', expected '${expectedDatabaseId}'.`
    );
  }
}

/**
 * Returns two independent Firebase Admin Firestore clients targeting
 * `echonote-staging` / `echonote-synthetic-db` (credentials via ADC / GOOGLE_APPLICATION_CREDENTIALS outside source control).
 */
export function createIsolatedEnterpriseTestClients(): IsolatedEnterpriseTestClients {
  const { projectId, databaseId } = assertIsolatedEnterpriseTestEnv();

  const primaryApp = getOrCreateNamedApp('echonote-enterprise-occ-primary', projectId);
  const independentApp = getOrCreateNamedApp('echonote-enterprise-occ-independent', projectId);

  const primaryDb = getFirestore(primaryApp, databaseId);
  const independentDb = getFirestore(independentApp, databaseId);

  assertFirestoreClientIdentity(primaryApp, primaryDb, projectId, databaseId);
  assertFirestoreClientIdentity(independentApp, independentDb, projectId, databaseId);

  return {
    projectId,
    databaseId,
    primaryApp,
    independentApp,
    primaryDb,
    independentDb,
  };
}
