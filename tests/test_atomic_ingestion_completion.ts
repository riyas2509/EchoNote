/**
 * EchoNote Mandatory Worker Provenance & Staging Attempt Verification Tests
 *
 * Phase 2, Step 2.2.4E: Verifies that an ingestion job can become completed only
 * when its authoritative published transcript version AND underlying staging attempt
 * are verified within the same Firestore transaction that completes the job.
 */

import assert from 'node:assert/strict';
import {
  createFirestoreIngestionJobPersistenceAdapter,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreLike,
} from '../lib/ingestionJobFirestoreAdapter';
import {
  buildIngestionJobId,
  completeIngestionJob,
  completeIngestionJobWithProvenance,
  IngestionJobError,
  type IngestionJobTransactionContext,
} from '../lib/ingestionJobService';
import type { StagingAttemptRecord } from '../lib/transcriptStagingService';
import type {
  AudioToTextRecord,
  IngestionJob,
  TranscriptVersionMetadata,
} from '../types';

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();
  writeLog: Array<{ type: 'set'; path: string; data: Record<string, any> }> = [];

  collection(name: string) {
    const collName = name;
    return {
      doc: (id: string): FirestoreDocRefLike => {
        const path = `${collName}/${id}`;
        return {
          id,
          path,
          collection: (subName: string) => {
            return this.collection(`${path}/${subName}`);
          },
          get: async (): Promise<FirestoreDocSnapshotLike> => {
            const data = this.docs.get(path);
            return {
              exists: Boolean(data),
              data: () => (data ? structuredClone(data) : undefined),
            };
          },
        };
      },
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const pendingWrites = new Map<string, Record<string, any>>();
    const tx = {
      get: async (docRef: { path: string }) => {
        const data = this.docs.get(docRef.path);
        return {
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: (docRef: { path: string }, data: Record<string, any>) => {
        pendingWrites.set(docRef.path, structuredClone(data));
      },
    };

    const result = await fn(tx);

    for (const [path, data] of pendingWrites.entries()) {
      this.docs.set(path, data);
      this.writeLog.push({ type: 'set', path, data });
    }

    return result;
  }
}

const DEFAULT_ORG_ID = 'org_corp';
const DEFAULT_USER_ID = 'user_abc';
const DEFAULT_REC_ID = 'rec_canonical_456';
const DEFAULT_LIFECYCLE_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_JOB_TYPE = 'audio_transcription';
const CANONICAL_JOB_ID = buildIngestionJobId({
  organizationId: DEFAULT_ORG_ID,
  userId: DEFAULT_USER_ID,
  recordingId: DEFAULT_REC_ID,
  jobType: DEFAULT_JOB_TYPE,
});

function createCanonicalJob(overrides: Partial<IngestionJob> = {}): IngestionJob {
  const orgId = overrides.organizationId !== undefined ? overrides.organizationId : DEFAULT_ORG_ID;
  const userId = overrides.userId ?? DEFAULT_USER_ID;
  const recordingId = overrides.recordingId ?? DEFAULT_REC_ID;
  const jobType = overrides.jobType ?? DEFAULT_JOB_TYPE;
  const jobId =
    overrides.jobId ??
    buildIngestionJobId({
      organizationId: orgId,
      userId,
      recordingId,
      jobType,
    });

  return {
    jobId,
    schemaVersion: 1,
    recordingId,
    recordingLifecycleId:
      'recordingLifecycleId' in overrides ? overrides.recordingLifecycleId : DEFAULT_LIFECYCLE_ID,
    uploadSessionId: 'sess_789',
    userId,
    organizationId: orgId,
    jobType,
    status: 'processing',
    dispatchStatus: 'dispatched',
    idempotencyKey: `${jobId}:v1`,
    contentHash: 'a'.repeat(64),
    attemptCount: 1,
    maxAttempts: 5,
    nextAttemptAt: null,
    createdAt: '2026-03-30T10:00:00.000Z',
    updatedAt: '2026-03-30T10:05:00.000Z',
    startedAt: '2026-03-30T10:05:00.000Z',
    completedAt: null,
    leaseOwner: 'worker_1',
    leaseGeneration: 1,
    leaseExpiresAt: '2026-03-30T10:20:00.000Z',
    lastHeartbeatAt: '2026-03-30T10:05:00.000Z',
    lastErrorCode: null,
    lastErrorMessage: null,
    cancellation: null,
    result: null,
    ...overrides,
  };
}

function createCanonicalRecording(overrides: Partial<AudioToTextRecord> = {}): AudioToTextRecord {
  return {
    id: DEFAULT_REC_ID,
    lifecycleId: 'lifecycleId' in overrides ? overrides.lifecycleId : DEFAULT_LIFECYCLE_ID,
    userId: DEFAULT_USER_ID,
    organizationId: DEFAULT_ORG_ID,
    date: '2026-03-30',
    fileName: 'meeting.mp3',
    sourceType: 'recorded',
    transcript: [],
    status: 'processing',
    readStatus: 'read',
    bookmarks: [],
    ownerEmail: 'user@example.com',
    speakerMap: {},
    collaborators: [],
    group: 'General',
    contentHash: 'a'.repeat(64),
    activeTranscriptVersion: 1,
    transcriptStorageMode: 'chunked_v2',
    ...overrides,
  };
}

function createPublishedVersionMetadata(
  overrides: Partial<TranscriptVersionMetadata> = {}
): TranscriptVersionMetadata {
  return {
    version: 1,
    recordingId: DEFAULT_REC_ID,
    userId: DEFAULT_USER_ID,
    sourceLanguage: 'en',
    storageMode: 'chunked_v2',
    segmentCount: 10,
    chunkCount: 2,
    totalBytes: 5000,
    createdAt: '2026-03-30T10:08:00.000Z',
    createdBy: 'worker_1',
    jobId: CANONICAL_JOB_ID,
    transcriptionAttemptId: 'att_123',
    leaseGeneration: 1,
    contentHash: 'a'.repeat(64),
    targetLanguageStrategy: 'original',
    published: true,
    stagedAttemptKey: `${DEFAULT_REC_ID}_att_att_123_gen_1`,
    chunkSource: 'staged_attempt',
    chunkPathPattern: `recordings/${DEFAULT_REC_ID}/stagedAttempts/${DEFAULT_REC_ID}_att_att_123_gen_1/chunks/{chunkId}`,
    ...overrides,
  };
}

function createCanonicalStagingAttempt(
  overrides: Partial<StagingAttemptRecord> = {}
): StagingAttemptRecord {
  return {
    identity: {
      recordingId: DEFAULT_REC_ID,
      jobId: CANONICAL_JOB_ID,
      leaseOwner: 'worker_1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_123',
      transcriptVersion: 1,
    },
    status: 'published',
    expectedChunkCount: 2,
    persistedChunkCount: 2,
    totalSegments: 10,
    totalBytes: 5000,
    sourceLanguage: 'en',
    storageMode: 'chunked_v2',
    createdAt: '2026-03-30T10:06:00.000Z',
    updatedAt: '2026-03-30T10:08:00.000Z',
    publishedAt: '2026-03-30T10:08:00.000Z',
    manifest: {
      identity: {
        recordingId: DEFAULT_REC_ID,
        jobId: CANONICAL_JOB_ID,
        leaseOwner: 'worker_1',
        leaseGeneration: 1,
        transcriptionAttemptId: 'att_123',
        transcriptVersion: 1,
      },
      expectedChunkCount: 2,
      totalSegments: 10,
      totalBytes: 5000,
      orderedChunkIndexes: [0, 1],
      chunkManifest: [
        { chunkIndex: 0, segmentCount: 5, byteLength: 2500, checksum: 'chk0_hash' },
        { chunkIndex: 1, segmentCount: 5, byteLength: 2500, checksum: 'chk1_hash' },
      ],
      transcriptChecksum: 'full_hash',
      storageMode: 'chunked_v2',
      createdAt: '2026-03-30T10:06:00.000Z',
    },
    ...overrides,
  };
}

function setupHarness() {
  const db = new MockFirestore();
  const persistence = createFirestoreIngestionJobPersistenceAdapter(db, {
    serverTimestampProvider: () => 'SERVER_TIMESTAMP_SENTINEL',
  });

  const job = createCanonicalJob();
  const recording = createCanonicalRecording();
  const versionMeta = createPublishedVersionMetadata();
  const stagingAttempt = createCanonicalStagingAttempt();

  db.docs.set(`ingestionJobs/${job.jobId}`, structuredClone(job));
  db.docs.set(`recordings/${recording.id}`, structuredClone(recording));
  db.docs.set(
    `recordings/${recording.id}/transcriptVersions/${versionMeta.version}`,
    structuredClone(versionMeta)
  );
  db.docs.set(
    `recordings/${recording.id}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
    structuredClone(stagingAttempt)
  );

  return { db, persistence, job, recording, versionMeta, stagingAttempt };
}

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 MANDATORY WORKER PROVENANCE & STAGING ATTEMPT TESTS (Step 2.2.4E)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed += 1;
    } catch (err: any) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(err);
      failed += 1;
    }
  }

  // 1. Missing staging-attempt document
  await test('1. Missing staging-attempt document', async () => {
    const { db, persistence, job, versionMeta } = setupHarness();
    db.docs.delete(`recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`);

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'STAGING_ATTEMPT_NOT_FOUND'
    );
  });

  // 2. Wrong staging-attempt status
  await test('2. Wrong staging-attempt status', async () => {
    const { db, persistence, job, versionMeta, stagingAttempt } = setupHarness();
    stagingAttempt.status = 'staging';
    db.docs.set(
      `recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
      stagingAttempt
    );

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'STAGING_ATTEMPT_NOT_PUBLISHED'
    );
  });

  // 3. Wrong recording ID on staging attempt
  await test('3. Wrong recording ID on staging attempt', async () => {
    const { db, persistence, job, versionMeta, stagingAttempt } = setupHarness();
    stagingAttempt.identity.recordingId = 'rec_other_999';
    db.docs.set(
      `recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
      stagingAttempt
    );

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'RECORDING_MISMATCH'
    );
  });

  // 4. Wrong job ID on staging attempt
  await test('4. Wrong job ID on staging attempt', async () => {
    const { db, persistence, job, versionMeta, stagingAttempt } = setupHarness();
    stagingAttempt.identity.jobId = 'job_other_999';
    db.docs.set(
      `recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
      stagingAttempt
    );

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'PROVENANCE_MISMATCH'
    );
  });

  // 5. Wrong transcription attempt ID on staging attempt
  await test('5. Wrong transcription attempt ID on staging attempt', async () => {
    const { db, persistence, job, versionMeta, stagingAttempt } = setupHarness();
    stagingAttempt.identity.transcriptionAttemptId = 'att_other_divergence';
    db.docs.set(
      `recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
      stagingAttempt
    );

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'PROVENANCE_MISMATCH'
    );
  });

  // 6. Wrong original lease generation on staging attempt
  await test('6. Wrong original lease generation on staging attempt', async () => {
    const { db, persistence, job, versionMeta, stagingAttempt } = setupHarness();
    stagingAttempt.identity.leaseGeneration = 99;
    db.docs.set(
      `recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
      stagingAttempt
    );

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'PROVENANCE_MISMATCH'
    );
  });

  // 7. Wrong manifest or transcript version provenance
  await test('7. Wrong manifest or transcript version provenance', async () => {
    const { db, persistence, job, versionMeta, stagingAttempt } = setupHarness();
    stagingAttempt.identity.transcriptVersion = 2; // Version mismatch
    db.docs.set(
      `recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`,
      stagingAttempt
    );

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'PROVENANCE_MISMATCH'
    );
  });

  // 8. Direct-chunk completion rejected for ingestion jobs
  await test('8. Direct-chunk completion rejected for ingestion jobs', async () => {
    const { db, persistence, job, versionMeta } = setupHarness();
    versionMeta.chunkSource = 'direct_chunks' as any;
    db.docs.set(`recordings/${job.recordingId}/transcriptVersions/1`, versionMeta);

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: job.contentHash,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) =>
        err instanceof IngestionJobError &&
        err.code === 'INVALID_CHUNK_SOURCE' &&
        err.message.includes('direct_chunks is not a valid completion source')
    );
  });

  // 9. Missing completion provenance rejected
  await test('9. Missing completion provenance rejected', async () => {
    const { persistence, job } = setupHarness();

    // Call with empty contentHash
    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            contentHash: '', // empty content hash
          },
          expectedProvenance: {
            requireProvenance: true,
            contentHash: '',
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'CONTENT_HASH_MISMATCH'
    );
  });

  // 10. Processor result omitting transcriptionAttemptId cannot complete the job
  await test('10. Processor result omitting transcriptionAttemptId cannot complete the job', async () => {
    const { persistence, job } = setupHarness();

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            // transcriptionAttemptId deliberately omitted
            segmentCount: 10,
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) =>
        err instanceof IngestionJobError &&
        err.code === 'PROVENANCE_MISMATCH' &&
        err.message.includes('transcriptionAttemptId is required')
    );
  });

  // 11. Valid normal completion
  await test('11. Valid normal completion', async () => {
    const { db, persistence, job } = setupHarness();

    const completed = await completeIngestionJobWithProvenance({
      jobId: job.jobId,
      workerId: 'worker_1',
      leaseGeneration: 1,
      result: {
        recordingId: job.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_123',
        contentHash: job.contentHash,
        chunkCount: 2,
        segmentCount: 10,
      },
      persistence,
      now: '2026-03-30T10:10:00.000Z',
    });

    assert.strictEqual(completed.status, 'completed');
    assert.strictEqual(completed.leaseOwner, null);
    assert.strictEqual(completed.leaseExpiresAt, null);
    assert.strictEqual(completed.result?.transcriptVersion, 1);
    assert.strictEqual(completed.result?.transcriptionAttemptId, 'att_123');
    assert.strictEqual(completed.result?.leaseGeneration, 1);

    const stored = db.docs.get(`ingestionJobs/${job.jobId}`) as IngestionJob;
    assert.strictEqual(stored.status, 'completed');
    assert.strictEqual(stored.leaseOwner, null);
    assert.strictEqual((stored as any).serverCompletedAt, 'SERVER_TIMESTAMP_SENTINEL');
  });

  // 12. Valid recovery completion with a newer worker lease generation
  await test('12. Valid recovery completion with a newer worker lease generation', async () => {
    const { db, persistence, job } = setupHarness();

    // Worker 1 published at generation 1.
    // Worker 2 takes over the lease with generation 2.
    job.leaseOwner = 'worker_2';
    job.leaseGeneration = 2;
    job.attemptCount = 2;
    job.status = 'processing';
    job.leaseExpiresAt = '2026-03-30T10:30:00.000Z';
    db.docs.set(`ingestionJobs/${job.jobId}`, job);

    const recovered = await completeIngestionJobWithProvenance({
      jobId: job.jobId,
      workerId: 'worker_2',
      leaseGeneration: 2,
      result: {
        recordingId: job.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_123',
        leaseGeneration: 1, // original publication generation
        alreadyPublished: true,
        chunkCount: 2,
        segmentCount: 10,
      },
      persistence,
      now: '2026-03-30T10:22:00.000Z',
    });

    assert.strictEqual(recovered.status, 'completed');
    assert.strictEqual(recovered.result?.transcriptVersion, 1);
    assert.strictEqual(recovered.result?.transcriptionAttemptId, 'att_123');
    // Crucial: original publication generation (1) is NEVER overwritten with recovery worker generation (2)
    assert.strictEqual(recovered.result?.leaseGeneration, 1);
    assert.strictEqual(recovered.leaseOwner, null);
  });

  // 13. Stale recovery worker rejected
  await test('13. Stale recovery worker rejected', async () => {
    const { db, persistence, job } = setupHarness();

    // Job was reassigned to worker_3 at generation 3
    job.leaseOwner = 'worker_3';
    job.leaseGeneration = 3;
    db.docs.set(`ingestionJobs/${job.jobId}`, job);

    // Stale worker_2 with generation 2 attempts to complete
    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_2',
          leaseGeneration: 2,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
            alreadyPublished: true,
          },
          persistence,
          now: '2026-03-30T10:22:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'STALE_WORKER_LEASE'
    );
  });

  // 14. Conflicting replay rejected
  await test('14. Conflicting replay rejected', async () => {
    const { persistence, job } = setupHarness();

    // Complete job first
    await completeIngestionJobWithProvenance({
      jobId: job.jobId,
      workerId: 'worker_1',
      leaseGeneration: 1,
      result: {
        recordingId: job.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_123',
        chunkCount: 2,
        segmentCount: 10,
      },
      persistence,
      now: '2026-03-30T10:10:00.000Z',
    });

    // Conflicting repeated completion with different version fails closed
    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 2, // Conflicting version
            transcriptionAttemptId: 'att_123',
          },
          persistence,
          now: '2026-03-30T10:12:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'COMPLETED_JOB_IMMUTABLE'
    );
  });

  // 15. No job completion write after any staging/provenance failure
  await test('15. No job completion write after any staging/provenance failure', async () => {
    const { db, persistence, job, versionMeta } = setupHarness();

    // Reset write log
    db.writeLog = [];

    // Delete staging attempt so completion fails
    db.docs.delete(`recordings/${job.recordingId}/stagedAttempts/${versionMeta.stagedAttemptKey}`);

    await assert.rejects(
      () =>
        completeIngestionJobWithProvenance({
          jobId: job.jobId,
          workerId: 'worker_1',
          leaseGeneration: 1,
          result: {
            recordingId: job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att_123',
          },
          persistence,
          now: '2026-03-30T10:10:00.000Z',
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'STAGING_ATTEMPT_NOT_FOUND'
    );

    // Assert zero writes occurred
    assert.strictEqual(db.writeLog.length, 0);

    // Assert job document in database is unchanged and still in processing
    const jobInDb = db.docs.get(`ingestionJobs/${job.jobId}`) as IngestionJob;
    assert.strictEqual(jobInDb.status, 'processing');
    assert.strictEqual(jobInDb.leaseOwner, 'worker_1');
    assert.strictEqual(jobInDb.completedAt, null);
  });

  // 16. Valid completion reconciles recording status from pending to completed
  await test('16. Valid completion reconciles recording status from pending to completed', async () => {
    const { db, persistence, job } = setupHarness();

    const completedJob = await completeIngestionJobWithProvenance({
      jobId: job.jobId,
      workerId: 'worker_1',
      leaseGeneration: 1,
      result: {
        recordingId: job.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_123',
      },
      persistence,
      now: '2026-03-30T10:10:00.000Z',
    });

    assert.strictEqual(completedJob.status, 'completed');
    const recInDb = db.docs.get(`recordings/${job.recordingId}`) as any;
    assert.strictEqual(recInDb.status, 'completed');
    assert.strictEqual(recInDb.updatedAt, '2026-03-30T10:10:00.000Z');
  });

  // 17. Idempotent completion replay heals pending recording status to completed
  await test('17. Idempotent completion replay heals pending recording status to completed', async () => {
    const { db, persistence, job } = setupHarness();

    // First complete the job
    await completeIngestionJobWithProvenance({
      jobId: job.jobId,
      workerId: 'worker_1',
      leaseGeneration: 1,
      result: {
        recordingId: job.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_123',
      },
      persistence,
      now: '2026-03-30T10:10:00.000Z',
    });

    // Simulate legacy recording left at 'pending'
    const recBefore = db.docs.get(`recordings/${job.recordingId}`) as any;
    db.docs.set(`recordings/${job.recordingId}`, { ...recBefore, status: 'pending' });

    // Replay completion
    await completeIngestionJobWithProvenance({
      jobId: job.jobId,
      workerId: 'worker_1',
      leaseGeneration: 1,
      result: {
        recordingId: job.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_123',
      },
      persistence,
      now: '2026-03-30T10:12:00.000Z',
    });

    const recAfter = db.docs.get(`recordings/${job.recordingId}`) as any;
    assert.strictEqual(recAfter.status, 'completed');
  });

  console.log('\n======================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Test suite runner crashed:', err);
  process.exit(1);
});
