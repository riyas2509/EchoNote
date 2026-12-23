import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  evaluateOperationRecoveryContract,
  formatPurgeAuditEventId,
  formatPurgeCheckpointId,
  hashPurgeLeaseToken,
  isValidOutcomeCombination,
  isValidPurgeCheckpointRecord,
  PurgeCleanupError,
  recordPurgeAuditEvent,
  verifyStoragePrefixesEmptyNonDestructive,
} from '../lib/recordingPurgeCleanupService.ts';
import type { DurablePurgeExecutionRecord, PurgeManifestEntry } from '../types.ts';

function makeEntry(overrides: Partial<PurgeManifestEntry> = {}): PurgeManifestEntry {
  return {
    entryKey: 'comments:firestore:comments/c1',
    category: 'comments',
    storageSystem: 'firestore',
    collectionOrBucket: 'comments',
    resourceId: 'c1',
    resourcePath: 'comments/c1',
    action: 'redact_and_detach',
    lifecycleId: crypto.randomUUID(),
    lifecycleVerification: 'direct_match',
    ownerUserId: 'user-1',
    organizationId: null,
    ...overrides,
  };
}

test('1. Operation recovery contracts enforce distinct semantics for all 5 types', () => {
  // Deletion: absent => verified, present => failed
  const delEntry = makeEntry({
    entryKey: 'ingestion_jobs:firestore:ingestionJobs/j1',
    category: 'ingestion_jobs',
    collectionOrBucket: 'ingestionJobs',
    resourceId: 'j1',
    resourcePath: 'ingestionJobs/j1',
    action: 'delete',
  });
  assert.equal(evaluateOperationRecoveryContract({ entry: delEntry, exists: false }).verified, true);
  assert.equal(evaluateOperationRecoveryContract({ entry: delEntry, exists: true, data: {} }).verified, false);

  // Redaction (comments): absent doc is NEVER proof of redaction
  const commentEntry = makeEntry();
  const absentComment = evaluateOperationRecoveryContract({ entry: commentEntry, exists: false });
  assert.equal(absentComment.verified, false);
  assert.equal(absentComment.operationKind, 'redaction');

  const unredactedComment = evaluateOperationRecoveryContract({
    entry: commentEntry,
    exists: true,
    data: { recordingId: 'rec-1', content: 'hello' },
  });
  assert.equal(unredactedComment.verified, false);

  // Comment with recordingPurged=true but unredacted content MUST fail
  const partialComment = evaluateOperationRecoveryContract({
    entry: commentEntry,
    exists: true,
    data: { recordingId: null, recordingPurged: true, content: 'unredacted secret' },
  });
  assert.equal(partialComment.verified, false);

  const redactedComment = evaluateOperationRecoveryContract({
    entry: commentEntry,
    exists: true,
    data: { recordingId: null, recordingLifecycleId: null, recordingPurged: true, content: '[REDACTED]' },
  });
  assert.equal(redactedComment.verified, true);

  // Decision history (redact_and_detach): inputText redacted, output preserved, links detached
  const decEntry = makeEntry({
    entryKey: 'decision_history:firestore:decisionHistory/dec1',
    category: 'decision_history',
    collectionOrBucket: 'decisionHistory',
    resourceId: 'dec1',
    resourcePath: 'decisionHistory/dec1',
    action: 'redact_and_detach',
  });
  assert.equal(evaluateOperationRecoveryContract({ entry: decEntry, exists: false }).verified, false);
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: decEntry,
      exists: true,
      data: { recordingId: null, recordingPurged: true, inputText: 'raw transcript', output: { summary: 'ok' } },
    }).verified,
    false
  );
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: decEntry,
      exists: true,
      data: { recordingId: null, recordingLifecycleId: null, recordingPurged: true, inputText: '[REDACTED]', output: { summary: 'ok' } },
    }).verified,
    true
  );

  // Detachment (monitored_source_discoveries): absent doc is NEVER proof of detachment
  const discEntry = makeEntry({
    entryKey: 'monitored_source_discoveries:firestore:monitoredSourceDiscoveries/d1',
    category: 'monitored_source_discoveries',
    collectionOrBucket: 'monitoredSourceDiscoveries',
    resourceId: 'd1',
    resourcePath: 'monitoredSourceDiscoveries/d1',
    action: 'redact_and_detach',
  });
  assert.equal(evaluateOperationRecoveryContract({ entry: discEntry, exists: false }).verified, false);
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: discEntry,
      exists: true,
      data: { status: 'imported', canonicalRecordingId: 'rec-1', sourceId: 's1', providerArtifactId: 'p1' },
    }).verified,
    false
  );
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: discEntry,
      exists: true,
      data: {
        status: 'purged_recording',
        canonicalRecordingId: null,
        recordingId: null,
        recordingLifecycleId: null,
        activeImportKey: null,
        sourceId: 's1',
        providerArtifactId: 'p1',
      },
    }).verified,
    true
  );

  // Outcome combination matrix
  assert.equal(isValidOutcomeCombination('delete', 'planned', 'verified'), false);
  assert.equal(isValidOutcomeCombination('delete', 'failed', 'verified'), false);
  assert.equal(isValidOutcomeCombination('delete', 'redacted_and_detached', 'verified'), false);
  assert.equal(isValidOutcomeCombination('redact_and_detach', 'deleted', 'verified'), false);
  assert.equal(isValidOutcomeCombination('preserve', 'deleted', 'verified'), false);
  assert.equal(isValidOutcomeCombination('delete', 'planned', 'unverified'), true);
  assert.equal(isValidOutcomeCombination('delete', 'deleted', 'verified'), true);
  assert.equal(isValidOutcomeCombination('redact_and_detach', 'redacted_and_detached', 'verified'), true);
  assert.equal(isValidOutcomeCombination('preserve', 'preserved', 'verified'), true);

  // Preservation (TTS): absent doc is NEVER proof of preservation
  const ttsEntry = makeEntry({
    entryKey: 'transcriptions:firestore:transcriptions/tts1',
    category: 'transcriptions',
    collectionOrBucket: 'transcriptions',
    resourceId: 'tts1',
    resourcePath: 'transcriptions/tts1',
    action: 'preserve',
  });
  assert.equal(evaluateOperationRecoveryContract({ entry: ttsEntry, exists: false }).verified, false);
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: ttsEntry,
      exists: true,
      data: { isTts: true, fullText: 'hello', audioUrl: 'https://x/a.mp3' },
    }).verified,
    true
  );

  // Storage object: absent => verified, present => failed
  const gcsEntry = makeEntry({
    entryKey: 'audio_storage_objects:gcs:recordings/user-1/rec-1/audio.mp3',
    category: 'audio_storage_objects',
    storageSystem: 'gcs',
    collectionOrBucket: 'bucket',
    resourceId: 'recordings/user-1/rec-1/audio.mp3',
    resourcePath: 'recordings/user-1/rec-1/audio.mp3',
    action: 'delete',
  });
  assert.equal(evaluateOperationRecoveryContract({ entry: gcsEntry, exists: false }).verified, true);
  assert.equal(evaluateOperationRecoveryContract({ entry: gcsEntry, exists: true }).verified, false);
});

test('2. Checkpoint validation hashes lease token and rejects raw token or mismatched bindings', () => {
  const leaseToken = `lease_${crypto.randomUUID()}`;
  const tokenHash = hashPurgeLeaseToken(leaseToken);
  assert.notEqual(tokenHash, leaseToken);
  assert.equal(tokenHash.length, 64);

  const recordingId = 'rec-1';
  const lifecycleId = crypto.randomUUID();
  const executionId = `purge_${crypto.randomUUID()}`;
  const manifestId = `manifest_${crypto.randomUUID()}`;
  const manifestChecksum = crypto.createHash('sha256').update('manifest').digest('hex');

  const validCp = {
    checkpointId: formatPurgeCheckpointId('comments', 1, 0),
    recordingId,
    lifecycleId,
    executionId,
    executionGeneration: 2,
    manifestId,
    manifestChecksum,
    workerId: 'worker-1',
    leaseTokenHash: tokenHash,
    fencingGeneration: 1,
    category: 'comments' as const,
    pageIndex: 1,
    resourceIndex: 0,
    entryKey: 'comments:firestore:comments/c1',
    intendedAction: 'redact_and_detach' as const,
    operationOutcome: 'planned' as const,
    verificationOutcome: 'verified' as const,
    timestamp: new Date().toISOString(),
  };

  assert.equal(
    isValidPurgeCheckpointRecord(validCp, {
      recordingId,
      lifecycleId,
      executionId,
      executionGeneration: 2,
      manifestId,
      manifestChecksum,
    }),
    true
  );

  // Reject raw lease token in leaseTokenHash
  assert.equal(
    isValidPurgeCheckpointRecord({ ...validCp, leaseTokenHash: leaseToken }),
    false
  );
  // Reject mismatched executionGeneration
  assert.equal(
    isValidPurgeCheckpointRecord(validCp, { executionGeneration: 3 }),
    false
  );
});

test('3. Mocked Storage prefix verification handles pagination, empty-pageToken fail-closed, and remaining objects', async () => {
  // Multi-page empty listing
  let callCount = 0;
  const cleanBucket = {
    async getFiles(opts: any) {
      callCount++;
      if (opts.prefix === 'recordings/user-1/rec-1/' && !opts.pageToken) {
        return [[], undefined];
      }
      return [[], undefined];
    },
  };
  const cleanRes = await verifyStoragePrefixesEmptyNonDestructive({
    bucket: cleanBucket,
    recordingId: 'rec-1',
    ownerUserId: 'user-1',
    organizationId: null,
  });
  assert.equal(cleanRes.verifiedEmpty, true);
  assert.equal(callCount, 2);

  // Empty page with pageToken -> fail closed
  const brokenPaginationBucket = {
    async getFiles() {
      return [[], { pageToken: 'next-tok' }];
    },
  };
  await assert.rejects(
    () =>
      verifyStoragePrefixesEmptyNonDestructive({
        bucket: brokenPaginationBucket,
        recordingId: 'rec-1',
        ownerUserId: 'user-1',
        organizationId: null,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'STORAGE_VERIFICATION_FAILED'
  );

  // Remaining object -> verifiedEmpty: false
  const nonEmptyBucket = {
    async getFiles(opts: any) {
      if (opts.prefix === 'recordings/user-1/rec-1/') {
        return [[{ name: 'recordings/user-1/rec-1/audio.mp3' }], undefined];
      }
      return [[], undefined];
    },
  };
  const dirtyRes = await verifyStoragePrefixesEmptyNonDestructive({
    bucket: nonEmptyBucket,
    recordingId: 'rec-1',
    ownerUserId: 'user-1',
    organizationId: null,
  });
  assert.equal(dirtyRes.verifiedEmpty, false);
  assert.deepEqual(dirtyRes.remainingObjectPaths, ['recordings/user-1/rec-1/audio.mp3']);

  // 1. Object with no name or path -> STORAGE_VERIFICATION_FAILED
  await assert.rejects(
    () =>
      verifyStoragePrefixesEmptyNonDestructive({
        bucket: { async getFiles() { return [[{}], undefined]; } },
        recordingId: 'rec-1',
        ownerUserId: 'user-1',
        organizationId: null,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'STORAGE_VERIFICATION_FAILED'
  );

  // 2. Malformed/non-canonical object name -> STORAGE_VERIFICATION_FAILED
  await assert.rejects(
    () =>
      verifyStoragePrefixesEmptyNonDestructive({
        bucket: { async getFiles() { return [[{ name: 'recordings/user-1/../rec-1/audio.mp3' }], undefined]; } },
        recordingId: 'rec-1',
        ownerUserId: 'user-1',
        organizationId: null,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'STORAGE_VERIFICATION_FAILED'
  );

  // 3. Matching recordingId but wrong organization -> TENANT_MISMATCH
  await assert.rejects(
    () =>
      verifyStoragePrefixesEmptyNonDestructive({
        bucket: { async getFiles() { return [[{ name: 'orgs/org-other/recordings/rec-1/audio.mp3' }], undefined]; } },
        recordingId: 'rec-1',
        ownerUserId: 'user-1',
        organizationId: 'org-expected',
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'TENANT_MISMATCH'
  );

  // 4. Matching recordingId but wrong owner for personal storage -> TENANT_MISMATCH
  await assert.rejects(
    () =>
      verifyStoragePrefixesEmptyNonDestructive({
        bucket: { async getFiles() { return [[{ name: 'recordings/user-other/rec-1/audio.mp3' }], undefined]; } },
        recordingId: 'rec-1',
        ownerUserId: 'user-1',
        organizationId: null,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'TENANT_MISMATCH'
  );

  // 4b. Org-owned recording with valid user-scoped path belonging to the correct owner -> succeeds
  const orgUserMatch = await verifyStoragePrefixesEmptyNonDestructive({
    bucket: {
      async getFiles(opts: any) {
        if (opts.prefix === 'recordings/user-1/rec-1/') {
          return [[{ name: 'recordings/user-1/rec-1/legacy-user-path.mp3' }], undefined];
        }
        return [[], undefined];
      },
    },
    recordingId: 'rec-1',
    ownerUserId: 'user-1',
    organizationId: 'org-1',
  });
  assert.equal(orgUserMatch.verifiedEmpty, false);
  assert.deepEqual(orgUserMatch.remainingObjectPaths, ['recordings/user-1/rec-1/legacy-user-path.mp3']);

  // 4c. Org-owned recording with user-scoped path belonging to a DIFFERENT user -> TENANT_MISMATCH
  await assert.rejects(
    () =>
      verifyStoragePrefixesEmptyNonDestructive({
        bucket: {
          async getFiles(opts: any) {
            if (opts.prefix === 'recordings/user-1/rec-1/') {
              return [[{ name: 'recordings/user-other/rec-1/audio.mp3' }], undefined];
            }
            return [[], undefined];
          },
        },
        recordingId: 'rec-1',
        ownerUserId: 'user-1',
        organizationId: 'org-1',
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'TENANT_MISMATCH'
  );

  // 5. Valid objects detected across multi-page prefixes
  const multiPageBucket = {
    async getFiles(opts: any) {
      if (opts.prefix === 'recordings/user-1/rec-1/' && !opts.pageToken) {
        return [[{ name: 'recordings/user-1/rec-1/a.mp3' }], { pageToken: 'p2' }];
      }
      if (opts.prefix === 'recordings/user-1/rec-1/' && opts.pageToken === 'p2') {
        return [[{ name: 'recordings/user-1/rec-1/b.mp3' }], undefined];
      }
      if (opts.prefix === 'recordings/rec-1/') {
        return [[{ name: 'recordings/rec-1/c.mp3' }], undefined];
      }
      return [[], undefined];
    },
  };
  const multiRes = await verifyStoragePrefixesEmptyNonDestructive({
    bucket: multiPageBucket,
    recordingId: 'rec-1',
    ownerUserId: 'user-1',
    organizationId: null,
  });
  assert.equal(multiRes.verifiedEmpty, false);
  assert.deepEqual(multiRes.remainingObjectPaths, [
    'recordings/user-1/rec-1/a.mp3',
    'recordings/user-1/rec-1/b.mp3',
    'recordings/rec-1/c.mp3',
  ]);
});

test('5. MonitoredSourceDiscoveryStatus purged_recording accepted by runtime validator and protected as terminal', async () => {
  const { mergeDiscoveryRecord, validateMonitoredSourceDiscovery } = await import(
    '../lib/monitoredSourceFirestoreAdapter.ts'
  );
  const now = new Date().toISOString();
  const purgedDisc = {
    id: 'disc-1',
    sourceId: 'src-1',
    organizationId: null,
    userId: 'user-1',
    providerArtifactId: 'file-1',
    providerRevision: 'rev-1',
    fileName: 'meeting.mp3',
    mimeType: 'audio/mpeg',
    fileSize: 1024,
    providerModifiedAt: now,
    status: 'purged_recording' as const,
    canonicalRecordingId: null,
    recordingLifecycleId: null,
    activeImportKey: null,
    discoveredAt: now,
    updatedAt: now,
  };
  assert.equal(validateMonitoredSourceDiscovery(purgedDisc).valid, true);

  // Sync merge cannot regress purged_recording back to discovered
  const merged = mergeDiscoveryRecord(purgedDisc, {
    ...purgedDisc,
    status: 'discovered',
  });
  assert.equal(merged.status, 'purged_recording');

  // Recovery contract rejects missing sourceId/providerArtifactId or remaining activeImportKey
  const discEntry = makeEntry({
    entryKey: 'monitored_source_discoveries:firestore:monitoredSourceDiscoveries/disc-1',
    category: 'monitored_source_discoveries',
    collectionOrBucket: 'monitoredSourceDiscoveries',
    resourceId: 'disc-1',
    resourcePath: 'monitoredSourceDiscoveries/disc-1',
    action: 'redact_and_detach',
  });
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: discEntry,
      exists: true,
      data: { ...purgedDisc, activeImportKey: 'imp-1' },
    }).verified,
    false
  );
  assert.equal(
    evaluateOperationRecoveryContract({
      entry: discEntry,
      exists: true,
      data: { ...purgedDisc, providerArtifactId: '' },
    }).verified,
    false
  );
});

test('4. Part A audit writer rejects PURGE_COMPLETED and formats deterministic event IDs', async () => {
  const exec: DurablePurgeExecutionRecord = {
    executionId: `purge_${crypto.randomUUID()}`,
    recordingId: 'rec-1',
    lifecycleId: crypto.randomUUID(),
    organizationId: null,
    ownerUserId: 'user-1',
    state: 'failed',
    generation: 2,
    initiatedBy: 'user-1',
    authorizedMode: 'manual',
    legalHoldBlocked: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  assert.equal(
    formatPurgeAuditEventId({
      eventType: 'PURGE_FAILED',
      recordingId: exec.recordingId,
      executionId: exec.executionId,
      executionGeneration: exec.generation,
    }),
    `purge_failed_rec-1_${exec.executionId}_g2`
  );

  const dummyDb = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: async (fn: any) => fn({ get: async () => ({ exists: false }) }),
  };

  await assert.rejects(
    () =>
      recordPurgeAuditEvent({
        db: dummyDb,
        eventType: 'PURGE_COMPLETED' as any,
        execution: exec,
        guardStatus: 'frozen',
        actorOrWorkerId: 'worker-1',
        fencingGeneration: 1,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'PART_B_NOT_IMPLEMENTED'
  );
});
