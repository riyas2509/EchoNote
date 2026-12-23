import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupExpiredUploadSession } from '../lib/uploadSessionCleanupService.ts';
import {
  buildServerStoragePath,
  type ResumableStorageAdapter,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService.ts';
import type { UploadSessionRecord } from '../types.ts';

function createInMemoryPersistence(initial: UploadSessionRecord): {
  persistence: UploadPersistenceAdapter;
  sessions: Map<string, UploadSessionRecord>;
} {
  const sessions = new Map<string, UploadSessionRecord>([[initial.sessionId, { ...initial }]]);
  const persistence: UploadPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      const tx: UploadTransactionContext = {
        async getSession(id) {
          const s = sessions.get(id);
          return s ? { ...s } : null;
        },
        async getSessionByIdempotencyKey() {
          return null;
        },
        async saveSession(session) {
          sessions.set(session.sessionId, { ...session });
        },
        async getDedupRecord() {
          return null;
        },
        async createDedupRecordIfAbsent() {
          return { created: true };
        },
        async getRecording() {
          return null;
        },
        async saveRecording() {},
        async getPurgeGuard() {
          return null;
        },
        async getActiveWriter() {
          return null;
        },
        async saveActiveWriter() {},
      };
      return fn(tx);
    },
  };
  return { persistence, sessions };
}

function makeExpiredSession(sessionId: string): UploadSessionRecord {
  return {
    sessionId,
    organizationId: 'org-3d11',
    userId: 'user-3d11',
    projectId: null,
    recordingId: `rec-${sessionId}`,
    storagePath: buildServerStoragePath({
      organizationId: 'org-3d11',
      userId: 'user-3d11',
      recordingId: `rec-${sessionId}`,
      fileName: 'audio.mp3',
    }),
    expectedFileName: 'audio.mp3',
    expectedMimeType: 'audio/mpeg',
    expectedFileSize: 512,
    expectedSha256: 'b'.repeat(64),
    state: 'uploading',
    idempotencyKey: `idemp-${sessionId}`,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    expiresAt: '2026-12-06T01:00:00.000Z',
  };
}

test('Batch 3D.1.1 (in-memory): timeout preserves lease, blocks duplicate worker, and recovers when original operation settles', async () => {
  const session = makeExpiredSession('sess-settle');
  const { persistence, sessions } = createInMemoryPersistence(session);

  let nowMs = Date.parse('2026-12-06T02:00:00.000Z');
  let resolveSlowDelete!: () => void;
  let deleteCallCount = 0;

  const slowStorage: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 512,
        contentType: 'audio/mpeg',
        generation: '777',
      };
    },
    async deleteObject() {
      deleteCallCount += 1;
      await new Promise<void>((resolve) => {
        resolveSlowDelete = resolve;
      });
    },
  };

  // 1. Worker 1 times out while deleteObject is still in flight
  const res1 = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: slowStorage,
    ownerToken: 'worker-1',
    leaseDurationMs: 30_000,
    operationTimeoutMs: 30,
    nowProvider: () => nowMs,
  });

  assert.equal(res1.outcome, 'failed');
  assert.equal(deleteCallCount, 1);
  const afterTimeout = sessions.get(session.sessionId)!;
  assert.equal(afterTimeout.cleanupStatus, 'pending');
  assert.equal(afterTimeout.cleanupOwnerToken, 'worker-1');

  // 2. Worker 2 cannot submit a duplicate deletion while Worker 1's lease is active
  const res2 = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: slowStorage,
    ownerToken: 'worker-2',
    leaseDurationMs: 30_000,
    operationTimeoutMs: 30,
    nowProvider: () => nowMs + 5_000,
  });
  assert.equal(res2.outcome, 'skipped_active_cleanup_lease');
  assert.equal(deleteCallCount, 1);

  // 3. Original operation settles within the lease -> background completion marks cleaned
  resolveSlowDelete();
  await new Promise((r) => setTimeout(r, 20));
  const afterSettle = sessions.get(session.sessionId)!;
  assert.equal(afterSettle.cleanupStatus, 'cleaned');
  assert.equal(afterSettle.cleanupOwnerToken, null);
  assert.equal(afterSettle.cleanedObjectGeneration, '777');
});

test('Batch 3D.1.1 (in-memory): stale worker settling after lease expiry and ownership change cannot overwrite new owner', async () => {
  const session = makeExpiredSession('sess-stale-late');
  const { persistence, sessions } = createInMemoryPersistence(session);

  let nowMs = Date.parse('2026-12-06T03:00:00.000Z');
  let rejectSlowDelete!: (err: Error) => void;
  let deleteCallCount = 0;

  const slowFailStorage: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 512,
        contentType: 'audio/mpeg',
        generation: '888',
      };
    },
    async deleteObject() {
      deleteCallCount += 1;
      if (deleteCallCount === 1) {
        await new Promise<void>((_, reject) => {
          rejectSlowDelete = reject;
        });
      }
    },
  };

  // Worker 1 times out
  const res1 = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: slowFailStorage,
    ownerToken: 'worker-1',
    leaseDurationMs: 10_000,
    operationTimeoutMs: 30,
    nowProvider: () => nowMs,
  });
  assert.equal(res1.outcome, 'failed');
  assert.equal(sessions.get(session.sessionId)?.cleanupOwnerToken, 'worker-1');

  // Lease expires (e.g. process interruption / hung socket); Worker 2 reclaims and cleans
  nowMs += 15_000;
  const res2 = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: slowFailStorage,
    ownerToken: 'worker-2',
    leaseDurationMs: 10_000,
    operationTimeoutMs: 200,
    nowProvider: () => nowMs,
  });
  assert.equal(res2.outcome, 'cleaned');
  assert.equal(sessions.get(session.sessionId)?.cleanupStatus, 'cleaned');

  // Worker 1's hung request finally rejects late -> must NOT overwrite Worker 2's 'cleaned' state
  rejectSlowDelete(new Error('Late socket reset'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sessions.get(session.sessionId)?.cleanupStatus, 'cleaned');
  assert.equal(sessions.get(session.sessionId)?.cleanupOwnerToken, null);
});

test('Batch 3D.1.1 (in-memory): generation mismatch cannot delete replacement object and clears lease for recovery', async () => {
  const session = makeExpiredSession('sess-gen-mismatch');
  const { persistence, sessions } = createInMemoryPersistence(session);

  const storage: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 512,
        contentType: 'audio/mpeg',
        generation: '901',
      };
    },
    async deleteObject(_path, opts) {
      assert.equal(opts?.ifGenerationMatch, '901');
      const err: any = new Error('Precondition Failed');
      err.code = 412;
      throw err;
    },
  };

  const res = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storage,
    ownerToken: 'worker-gen',
  });
  assert.equal(res.outcome, 'failed');
  assert.equal(sessions.get(session.sessionId)?.cleanupStatus, 'delete_failed');
  assert.equal(sessions.get(session.sessionId)?.cleanupOwnerToken, null);
});
