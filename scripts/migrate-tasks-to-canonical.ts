import { initializeApp, applicationDefault, deleteApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  readMigrationDiagnosticsPage,
  runControlledTaskMigration,
  verifyTaskMigrationParity,
  type DiagnosticKind,
} from '../lib/taskMigrationService';

const KNOWN_PRODUCTION_PROJECT = 'echonote-2509';
const KNOWN_PRODUCTION_DB = 'ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5';
const KNOWN_STAGING_PROJECT = 'echonote-staging';
const PROTECTED_STAGING_DATABASES = new Set(['(default)', 'echonote-synthetic-db']);

function parseArg(args: string[], prefix: string): string | undefined {
  const match = args.find((a) => a.startsWith(`${prefix}=`));
  return match ? match.slice(prefix.length + 1).trim() : undefined;
}

/**
 * Strictly validates that a FIRESTORE_EMULATOR_HOST string refers to a local loopback
 * host:port endpoint (`localhost`, `127.0.0.1`, or `[::1]`) without URL schemes, paths,
 * queries, fragments, or user credentials.
 */
export function isTrustedFirestoreEmulatorHost(rawHost: string | undefined | null): boolean {
  if (typeof rawHost !== 'string') return false;
  if (rawHost.length === 0 || /\s/.test(rawHost)) return false;
  if (
    rawHost.includes('://') ||
    rawHost.includes('/') ||
    rawHost.includes('?') ||
    rawHost.includes('#') ||
    rawHost.includes('@')
  ) {
    return false;
  }

  let normalizedHost = '';
  let portStr = '';

  if (rawHost.startsWith('[')) {
    const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(rawHost);
    if (!ipv6Match) return false;
    const rawIpv6 = ipv6Match[1];
    portStr = ipv6Match[2];
    try {
      const parsedUrl = new URL(`http://[${rawIpv6}]`);
      if (parsedUrl.hostname.toLowerCase() !== '[::1]') return false;
      normalizedHost = '::1';
    } catch {
      return false;
    }
  } else {
    const hostPortMatch = /^([^:]+):(\d+)$/.exec(rawHost);
    if (!hostPortMatch) return false;
    normalizedHost = hostPortMatch[1].toLowerCase();
    portStr = hostPortMatch[2];
    if (normalizedHost !== 'localhost' && normalizedHost !== '127.0.0.1') {
      return false;
    }
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== portStr) {
    return false;
  }

  return normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1';
}

export function assertSafeMigrationCliTarget(params: {
  projectId?: string;
  databaseId?: string;
  envProjectId?: string;
  envDatabaseId?: string;
  environment: string;
  emulatorHost?: string;
  hasExecute: boolean;
  isDryRun: boolean;
  isEmulator?: boolean;
}): { projectId: string; databaseId: string; isEmulator: boolean } {
  const {
    projectId,
    databaseId,
    envProjectId,
    envDatabaseId,
    environment,
    emulatorHost,
    hasExecute,
    isDryRun,
  } = params;

  if (!projectId) {
    throw new Error('[Migration Safety Error]: --project=<projectId> (or GOOGLE_CLOUD_PROJECT) is required.');
  }
  if (!databaseId) {
    throw new Error('[Migration Safety Error]: --database=<databaseId> (or FIRESTORE_DATABASE_ID) is required.');
  }
  if (envProjectId && projectId !== envProjectId) {
    throw new Error(
      `[Migration Safety Error]: Ambiguous project target (--project='${projectId}' conflicts with GOOGLE_CLOUD_PROJECT='${envProjectId}').`
    );
  }
  if (envDatabaseId && databaseId !== envDatabaseId) {
    throw new Error(
      `[Migration Safety Error]: Ambiguous database target (--database='${databaseId}' conflicts with FIRESTORE_DATABASE_ID='${envDatabaseId}').`
    );
  }

  const hasNonEmptyEmulatorEnv = typeof emulatorHost === 'string' && emulatorHost.trim().length > 0;
  let isEmulator = false;
  if (hasNonEmptyEmulatorEnv) {
    if (!isTrustedFirestoreEmulatorHost(emulatorHost)) {
      throw new Error(
        `[Migration Safety Error]: Untrusted or malformed FIRESTORE_EMULATOR_HOST '${emulatorHost}'. Only local loopback host:port endpoints (localhost, 127.0.0.1, [::1]) are permitted.`
      );
    }
    isEmulator = true;
  } else if (params.isEmulator === true) {
    throw new Error(
      '[Migration Safety Error]: Emulator mode requested without a validated FIRESTORE_EMULATOR_HOST endpoint.'
    );
  }

  const normalizedEnvironment = environment.trim().toLowerCase();

  // Hard safety guard: never --execute against production, staging/(default), or staging/echonote-synthetic-db outside validated local Emulator
  if (hasExecute && !isDryRun && !isEmulator) {
    if (
      projectId === KNOWN_PRODUCTION_PROJECT ||
      databaseId === KNOWN_PRODUCTION_DB ||
      normalizedEnvironment === 'production'
    ) {
      throw new Error(
        `[Migration Safety Error]: Refusing --execute against production target (${projectId}/${databaseId}, env=${normalizedEnvironment}).`
      );
    }
    if (projectId === KNOWN_STAGING_PROJECT && PROTECTED_STAGING_DATABASES.has(databaseId)) {
      throw new Error(
        `[Migration Safety Error]: Refusing --execute against protected staging database ${projectId}/${databaseId} without dedicated authorization.`
      );
    }
  }

  return { projectId, databaseId, isEmulator };
}

export async function runCli(argv: string[] = process.argv.slice(2)) {
  const hasExecute = argv.includes('--execute');
  const isDryRun = argv.includes('--dry-run') || !hasExecute;
  const isVerifyOnly = argv.includes('--verify');
  const isDiagnostics = argv.includes('--diagnostics');
  const isResume = argv.includes('--resume');
  const runId = parseArg(argv, '--run-id');
  const diagKind = (parseArg(argv, '--kind') || 'conflicts') as DiagnosticKind;
  const diagCursor = parseArg(argv, '--cursor') || null;
  const pageSizeRaw = parseArg(argv, '--page-size');
  const pageSize = pageSizeRaw ? Number(pageSizeRaw) : 100;

  const cliProjectId = parseArg(argv, '--project');
  const envProjectId = process.env.GOOGLE_CLOUD_PROJECT?.trim() || undefined;
  const cliDatabaseId = parseArg(argv, '--database');
  const envDatabaseId = process.env.FIRESTORE_DATABASE_ID?.trim() || undefined;
  const environment = parseArg(argv, '--environment') || process.env.NODE_ENV?.trim() || 'development';
  const rawEmulatorHost = process.env.FIRESTORE_EMULATOR_HOST;

  const { projectId, databaseId, isEmulator } = assertSafeMigrationCliTarget({
    projectId: cliProjectId ?? envProjectId,
    databaseId: cliDatabaseId ?? envDatabaseId,
    envProjectId: cliProjectId ? envProjectId : undefined,
    envDatabaseId: cliDatabaseId ? envDatabaseId : undefined,
    environment,
    emulatorHost: rawEmulatorHost,
    hasExecute,
    isDryRun,
  });

  const appName = `task-migration-cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const app =
    getApps().find((a) => a.name === appName) ||
    initializeApp(
      isEmulator ? { projectId } : { projectId, credential: applicationDefault() },
      appName
    );

  try {
    const db = getFirestore(app, databaseId);
    // Verify live client identity matches validated target before any Firestore call
    if (app.options.projectId !== projectId || db.databaseId !== databaseId) {
      throw new Error(
        `[Migration Safety Error]: Verified client identity (${app.options.projectId}/${db.databaseId}) does not match requested target (${projectId}/${databaseId}).`
      );
    }
    if (hasExecute && !isDryRun && !isEmulator) {
      if (
        app.options.projectId === KNOWN_PRODUCTION_PROJECT ||
        db.databaseId === KNOWN_PRODUCTION_DB ||
        environment.trim().toLowerCase() === 'production' ||
        (app.options.projectId === KNOWN_STAGING_PROJECT && PROTECTED_STAGING_DATABASES.has(db.databaseId))
      ) {
        throw new Error(
          `[Migration Safety Error]: Refusing --execute against verified protected client (${app.options.projectId}/${db.databaseId}).`
        );
      }
    }

    if (isDiagnostics) {
      if (!runId) {
        throw new Error('[Migration Diagnostics Error]: --run-id=<runId> is required with --diagnostics.');
      }
      const diagPage = await readMigrationDiagnosticsPage({
        db,
        runId,
        kind: diagKind,
        pageSize,
        cursor: diagCursor,
      });
      console.log(JSON.stringify(diagPage, null, 2));
      return diagPage;
    }

    if (isVerifyOnly) {
      const parity = await verifyTaskMigrationParity({ db, pageSize });
      console.log(JSON.stringify(parity, null, 2));
      if (!parity.parityPassed) {
        process.exitCode = 2;
      }
      return parity;
    }

    const report = await runControlledTaskMigration({
      db,
      runId,
      dryRun: isDryRun,
      execute: hasExecute && !isDryRun,
      resume: isResume,
      pageSize,
    });
    console.log(JSON.stringify(report, null, 2));
    return report;
  } finally {
    await deleteApp(app).catch(() => {});
  }
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/migrate-tasks-to-canonical.ts')) {
  runCli()
    .then(() => process.exit(process.exitCode ?? 0))
    .catch((err) => {
      console.error('❌ Task migration failed:', err?.message || err);
      process.exit(1);
    });
}
