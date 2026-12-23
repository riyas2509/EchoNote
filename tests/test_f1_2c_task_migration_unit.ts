import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateMigrationReportFromResults,
  classifyMigrationFailure,
  deduplicateActivityHistory,
  deriveSourceRecordId,
  encodeOwnershipDiagnosticsCursor,
  parseDiagnosticsCursor,
  validateDiscoveredSourceMetadata,
  type StoredTaskMigrationRecord,
} from '../lib/taskMigrationService';
import {
  assertSafeMigrationCliTarget,
  isTrustedFirestoreEmulatorHost,
  runCli,
} from '../scripts/migrate-tasks-to-canonical';

test('deduplicateActivityHistory preserves order and deduplicates by id, idempotencyKey, and signature', () => {
  const primary = [
    { id: 'a1', action: 'created', performedBy: 'u1', timestamp: '2026-01-01T00:00:00Z' },
    { idempotencyKey: 'k1', action: 'tagged', performedBy: 'ai', timestamp: '2026-01-02T00:00:00Z' },
  ];
  const secondary = [
    { id: 'a1', action: 'created', performedBy: 'u1', timestamp: '2026-01-01T00:00:00Z' },
    { id: 'other', idempotencyKey: 'k1', action: 'tagged', performedBy: 'ai', timestamp: '2026-01-02T00:00:00Z' },
    { id: 'a2', action: 'updated', performedBy: 'u2', timestamp: '2026-01-03T00:00:00Z' },
  ];

  const { merged, addedCount } = deduplicateActivityHistory(primary, secondary);
  assert.equal(addedCount, 1);
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((m) => m.id || m.idempotencyKey),
    ['a1', 'k1', 'a2']
  );
});

test('classifyMigrationFailure separates transient retryable errors from permanent failures', () => {
  assert.equal(classifyMigrationFailure({ code: 10, message: 'ABORTED' }).retryable, true);
  assert.equal(classifyMigrationFailure({ code: 14, message: 'UNAVAILABLE' }).retryable, true);
  assert.equal(classifyMigrationFailure({ code: 'ETIMEDOUT', message: 'timed out' }).retryable, true);
  assert.equal(classifyMigrationFailure({ code: 'PERMISSION_DENIED', message: 'denied' }).retryable, false);
  assert.equal(classifyMigrationFailure({ retryable: false, code: 10, message: 'forced perm' }).retryable, false);
});

test('deriveSourceRecordId is deterministic and collision-resistant across distinct source paths', () => {
  const idA = deriveSourceRecordId('projects/proj_a/tasks/task_1');
  const idB = deriveSourceRecordId('projects/proj_b/tasks/task_1');
  const idC = deriveSourceRecordId('projectTasks/task_1');
  assert.match(idA, /^src_[0-9a-f]{40}$/);
  assert.equal(idA, deriveSourceRecordId('projects/proj_a/tasks/task_1'));
  assert.notEqual(idA, idB);
  assert.notEqual(idA, idC);
  assert.notEqual(idB, idC);
});

test('validateDiscoveredSourceMetadata enforces strict path, hash, type, taskId, and expectedProjectId invariants', () => {
  const cfg = { projectTasksCol: 'projectTasks', projectsCol: 'projects', subcollectionTasksName: 'tasks' };
  const validPtPath = 'projectTasks/t1';
  const validSubPath = 'projects/p1/tasks/t2';

  // F: Valid projectTasks
  assert.deepEqual(
    validateDiscoveredSourceMetadata(
      { sourceRecordId: deriveSourceRecordId(validPtPath), sourcePath: validPtPath, taskId: 't1', sourceType: 'projectTasks' },
      cfg
    ),
    { valid: true }
  );
  // G: Valid projectSubcollection
  assert.deepEqual(
    validateDiscoveredSourceMetadata(
      {
        sourceRecordId: deriveSourceRecordId(validSubPath),
        sourcePath: validSubPath,
        taskId: 't2',
        sourceType: 'projectSubcollection',
        expectedProjectId: 'p1',
      },
      cfg
    ),
    { valid: true }
  );
  // A: Tampered sourceRecordId
  assert.equal(
    validateDiscoveredSourceMetadata(
      { sourceRecordId: 'src_tampered', sourcePath: validPtPath, taskId: 't1', sourceType: 'projectTasks' },
      cfg
    ).valid,
    false
  );
  // B: Unexpected path structure / arbitrary document path
  assert.equal(
    validateDiscoveredSourceMetadata(
      { sourceRecordId: deriveSourceRecordId('users/u1'), sourcePath: 'users/u1', taskId: 'u1', sourceType: 'projectTasks' },
      cfg
    ).valid,
    false
  );
  // C: sourceType inconsistent with path
  assert.equal(
    validateDiscoveredSourceMetadata(
      { sourceRecordId: deriveSourceRecordId(validPtPath), sourcePath: validPtPath, taskId: 't1', sourceType: 'projectSubcollection', expectedProjectId: 'p1' },
      cfg
    ).valid,
    false
  );
  // D: taskId inconsistent with final path segment
  assert.equal(
    validateDiscoveredSourceMetadata(
      { sourceRecordId: deriveSourceRecordId(validPtPath), sourcePath: validPtPath, taskId: 'other_t', sourceType: 'projectTasks' },
      cfg
    ).valid,
    false
  );
  // E: expectedProjectId inconsistent with subcollection path (and forbidden on projectTasks)
  assert.equal(
    validateDiscoveredSourceMetadata(
      {
        sourceRecordId: deriveSourceRecordId(validSubPath),
        sourcePath: validSubPath,
        taskId: 't2',
        sourceType: 'projectSubcollection',
        expectedProjectId: 'p_wrong',
      },
      cfg
    ).valid,
    false
  );
  assert.equal(
    validateDiscoveredSourceMetadata(
      {
        sourceRecordId: deriveSourceRecordId(validPtPath),
        sourcePath: validPtPath,
        taskId: 't1',
        sourceType: 'projectTasks',
        expectedProjectId: 'p1',
      },
      cfg
    ).valid,
    false
  );
});

test('aggregateMigrationReportFromResults bounds diagnostic arrays while preserving exact total counts', async () => {
  const total = 150;
  const records: StoredTaskMigrationRecord[] = Array.from({ length: total }, (_, i) => {
    const taskId = `t_${String(i).padStart(4, '0')}`;
    const isConflict = i < 100;
    return {
      taskId,
      sourceCount: 1,
      sourcePathsSample: [`projectTasks/${taskId}`],
      sourcePathsTruncated: false,
      outcome: isConflict ? 'conflict' : 'invalid',
      examinedCanonical: isConflict,
      attemptCount: 1,
      retryState: 'none',
      ...(isConflict
        ? { conflict: { taskId, reason: 'diff', sourcesPresent: ['tasks', 'projectTasks'], fieldDiffs: [] } }
        : { invalid: { taskId, source: `projectTasks/${taskId}`, reasons: ['bad'] } }),
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  });

  const report = await aggregateMigrationReportFromResults({
    checkpoint: {
      schemaVersion: 2,
      runId: 'run_bounded',
      status: 'completed',
      dryRun: false,
      phase: 'done',
      lastProjectTasksDocId: null,
      lastSubcollectionProjectId: null,
      lastSubcollectionTaskDocId: null,
      lastAppliedTaskId: null,
      pagesProcessed: 2,
      config: { pageSize: 50, maxTaskRetries: 3, retryBackoffMs: 25 },
      scanned: { projectTasks: total, projectSubcollections: 0, canonicalExamined: 100 },
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      completedAt: '2026-01-01T00:01:00.000Z',
    },
    dryRun: false,
    resumed: false,
    migrationCompleted: true,
    sourceCollections: { projectTasks: 'projectTasks', projects: 'projects', subcollectionName: 'tasks' },
    destinationCollection: 'tasks',
    checkpointCollection: 'taskMigrationCheckpoints',
    pageSize: 50,
    diagnosticSampleLimit: 10,
    readResultsPage: async (cursor, limit) => {
      const idx = cursor ? records.findIndex((r) => r.taskId > cursor) : 0;
      return idx === -1 ? [] : records.slice(idx, idx + limit);
    },
  });

  assert.equal(report.reportVersion, 2);
  assert.equal(report.outcomes.conflict, 100);
  assert.equal(report.outcomes.invalid, 50);
  assert.equal(report.diagnosticCounts.conflicts, 100);
  assert.equal(report.diagnosticCounts.invalidRecords, 50);
  assert.equal(report.conflicts.length, 10);
  assert.equal(report.invalidRecords.length, 10);
  assert.equal(report.diagnosticsTruncated.conflicts, true);
  assert.equal(report.diagnosticsTruncated.invalidRecords, true);
});

test('CLI safety guards fail closed on missing/ambiguous targets and refuse production, staging default, and synthetic-db execution', async () => {
  const prevEmu = process.env.FIRESTORE_EMULATOR_HOST;
  const prevProj = process.env.GOOGLE_CLOUD_PROJECT;
  const prevDb = process.env.FIRESTORE_DATABASE_ID;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.FIRESTORE_DATABASE_ID;
  try {
    // Missing project / database
    await assert.rejects(
      () => runCli(['--database=echonote-synthetic-db']),
      /project/i
    );
    await assert.rejects(
      () => runCli(['--project=echonote-staging']),
      /database/i
    );

    // Ambiguous project / database
    process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
    await assert.rejects(
      () => runCli(['--project=echonote-staging', '--database=(default)']),
      /Ambiguous project target/i
    );
    delete process.env.GOOGLE_CLOUD_PROJECT;

    process.env.FIRESTORE_DATABASE_ID = 'other-db';
    await assert.rejects(
      () => runCli(['--project=echonote-staging', '--database=(default)']),
      /Ambiguous database target/i
    );
    delete process.env.FIRESTORE_DATABASE_ID;

    // Production execution rejection
    await assert.rejects(
      () =>
        runCli([
          '--execute',
          '--project=echonote-2509',
          '--database=ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5',
        ]),
      /Refusing --execute against production/
    );
    await assert.rejects(
      () =>
        runCli([
          '--execute',
          '--environment=production',
          '--project=custom-proj',
          '--database=custom-db',
        ]),
      /Refusing --execute against production/
    );

    // Staging default execution rejection
    await assert.rejects(
      () =>
        runCli([
          '--execute',
          '--project=echonote-staging',
          '--database=(default)',
        ]),
      /Refusing --execute against protected staging database echonote-staging\/\(default\)/
    );

    // Enterprise synthetic database execution rejection
    await assert.rejects(
      () =>
        runCli([
          '--execute',
          '--project=echonote-staging',
          '--database=echonote-synthetic-db',
        ]),
      /Refusing --execute against protected staging database echonote-staging\/echonote-synthetic-db/
    );

    // Case-insensitive production environment rejection
    for (const envVal of ['Production', 'PRODUCTION', ' production ']) {
      await assert.rejects(
        () =>
          runCli([
            '--execute',
            `--environment=${envVal}`,
            '--project=custom-proj',
            '--database=custom-db',
          ]),
        /Refusing --execute against production/
      );
    }

    // Production target cannot bypass protection using a remote or malformed FIRESTORE_EMULATOR_HOST
    for (const badHost of ['evil.com:8080', '8.8.8.8:8080', 'http://localhost:8080', 'user:pass@localhost:8080']) {
      process.env.FIRESTORE_EMULATOR_HOST = badHost;
      await assert.rejects(
        () =>
          runCli([
            '--execute',
            '--project=echonote-2509',
            '--database=ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5',
          ]),
        /Untrusted or malformed FIRESTORE_EMULATOR_HOST/
      );
    }
    delete process.env.FIRESTORE_EMULATOR_HOST;

    // Emulator-specific permitted test execution (with validated loopback endpoint)
    assert.deepEqual(
      assertSafeMigrationCliTarget({
        projectId: 'echonote-2509',
        databaseId: '(default)',
        environment: 'development',
        emulatorHost: '127.0.0.1:8080',
        hasExecute: true,
        isDryRun: false,
      }),
      { projectId: 'echonote-2509', databaseId: '(default)', isEmulator: true }
    );

    // Dry-run remains permitted against protected databases
    assert.deepEqual(
      assertSafeMigrationCliTarget({
        projectId: 'echonote-2509',
        databaseId: 'ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5',
        environment: 'production',
        hasExecute: false,
        isDryRun: true,
      }),
      {
        projectId: 'echonote-2509',
        databaseId: 'ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5',
        isEmulator: false,
      }
    );
    assert.deepEqual(
      assertSafeMigrationCliTarget({
        projectId: 'echonote-staging',
        databaseId: 'echonote-synthetic-db',
        environment: 'staging',
        hasExecute: true,
        isDryRun: true,
      }),
      {
        projectId: 'echonote-staging',
        databaseId: 'echonote-synthetic-db',
        isEmulator: false,
      }
    );
  } finally {
    if (prevEmu !== undefined) process.env.FIRESTORE_EMULATOR_HOST = prevEmu;
    if (prevProj !== undefined) process.env.GOOGLE_CLOUD_PROJECT = prevProj;
    if (prevDb !== undefined) process.env.FIRESTORE_DATABASE_ID = prevDb;
  }
});

test('isTrustedFirestoreEmulatorHost validates loopback endpoints and rejects remote, malformed, or URL-style hosts', () => {
  // Accepted loopback endpoints
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:8080'), true);
  assert.equal(isTrustedFirestoreEmulatorHost('LOCALHOST:8080'), true);
  assert.equal(isTrustedFirestoreEmulatorHost('127.0.0.1:8080'), true);
  assert.equal(isTrustedFirestoreEmulatorHost('[::1]:8080'), true);
  assert.equal(isTrustedFirestoreEmulatorHost('[0:0:0:0:0:0:0:1]:8080'), true);

  // Rejected empty / undefined / whitespace
  assert.equal(isTrustedFirestoreEmulatorHost(undefined), false);
  assert.equal(isTrustedFirestoreEmulatorHost(null), false);
  assert.equal(isTrustedFirestoreEmulatorHost(''), false);
  assert.equal(isTrustedFirestoreEmulatorHost('   '), false);
  assert.equal(isTrustedFirestoreEmulatorHost(' localhost:8080 '), false);

  // Rejected remote hostnames and public IPs
  assert.equal(isTrustedFirestoreEmulatorHost('emulator.internal:8080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('evil.com:8080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('8.8.8.8:8080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('[fe80::1]:8080'), false);

  // Rejected malformed hosts and invalid ports
  assert.equal(isTrustedFirestoreEmulatorHost('localhost'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('::1:8080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:0'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:65536'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:08080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:abc'), false);

  // Rejected URL schemes, paths, queries, and credentials
  assert.equal(isTrustedFirestoreEmulatorHost('http://localhost:8080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('https://127.0.0.1:8080'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:8080/foo'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:8080?x=1'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('localhost:8080#frag'), false);
  assert.equal(isTrustedFirestoreEmulatorHost('user:pass@localhost:8080'), false);
});

test('parseDiagnosticsCursor and encodeOwnershipDiagnosticsCursor handle versioned, legacy, and invalid cursors', () => {
  // Null / undefined
  assert.equal(parseDiagnosticsCursor(null, 'ownershipIssues'), null);
  assert.equal(parseDiagnosticsCursor(undefined, 'conflicts'), null);

  // Versioned ownership cursor round-trip (including docId with colons)
  const atCursor = encodeOwnershipDiagnosticsCursor({
    docId: 'task:with:colons',
    mode: 'at',
    issueIndex: 3,
  });
  assert.equal(atCursor.startsWith('v2:ownership:'), true);
  assert.deepEqual(parseDiagnosticsCursor(atCursor, 'ownershipIssues'), {
    docId: 'task:with:colons',
    mode: 'at',
    issueIndex: 3,
  });

  const afterCursor = encodeOwnershipDiagnosticsCursor({
    docId: 'task-010',
    mode: 'after',
    issueIndex: 0,
  });
  assert.deepEqual(parseDiagnosticsCursor(afterCursor, 'ownershipIssues'), {
    docId: 'task-010',
    mode: 'after',
    issueIndex: 0,
  });

  // Legacy plain docId cursor compatibility
  assert.deepEqual(parseDiagnosticsCursor('task-legacy-01', 'ownershipIssues'), {
    docId: 'task-legacy-01',
    mode: 'after',
    issueIndex: 0,
  });
  assert.deepEqual(parseDiagnosticsCursor('task-legacy-01', 'conflicts'), {
    docId: 'task-legacy-01',
    mode: 'after',
    issueIndex: 0,
  });

  // Incompatible kind rejection
  assert.throws(
    () => parseDiagnosticsCursor(atCursor, 'conflicts'),
    /Incompatible diagnostics cursor/i
  );

  // Malformed / invalid cursors
  assert.throws(() => parseDiagnosticsCursor('', 'ownershipIssues'), /Malformed diagnostics cursor/i);
  assert.throws(() => parseDiagnosticsCursor('  task-1 ', 'ownershipIssues'), /Malformed diagnostics cursor/i);
  assert.throws(() => parseDiagnosticsCursor('doc/slash', 'ownershipIssues'), /cannot contain "\/"/i);
  assert.throws(() => parseDiagnosticsCursor('v1:ownership:abc', 'ownershipIssues'), /Unsupported or malformed/i);
  assert.throws(() => parseDiagnosticsCursor('v2:ownership:!!!', 'ownershipIssues'), /Malformed ownershipIssues cursor/i);
  assert.throws(
    () =>
      parseDiagnosticsCursor(
        `v2:ownership:${Buffer.from(
          JSON.stringify({ v: 2, kind: 'ownershipIssues', docId: 't1', mode: 'after', issueIndex: 2 }),
          'utf8'
        ).toString('base64url')}`,
        'ownershipIssues'
      ),
    /Invalid ownershipIssues cursor fields/i
  );
  assert.throws(
    () => encodeOwnershipDiagnosticsCursor({ docId: 'bad/id', mode: 'at', issueIndex: 0 }),
    /Invalid cursor docId/i
  );
  assert.throws(
    () => encodeOwnershipDiagnosticsCursor({ docId: 't1', mode: 'at', issueIndex: -1 }),
    /Invalid cursor issueIndex/i
  );
  assert.throws(
    () => encodeOwnershipDiagnosticsCursor({ docId: 't1', mode: 'after', issueIndex: 1 }),
    /"after" cursor must have issueIndex 0/i
  );
});
