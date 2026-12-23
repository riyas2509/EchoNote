import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  isTerminalIngestionJobStatus,
  mapIngestionJobStatus,
  startDurableJobPolling,
} from '../services/durableIngestionStatus';
import { executeSaveAudioRecord } from '../lib/archiveSessionManager';
import { cleanupExpiredUploadSession } from '../lib/uploadSessionCleanupService';
import {
  buildServerStoragePath,
  finalizeResumableUpload,
  initiateResumableUpload,
  type ResumableStorageAdapter,
  type UploadAuthorizationAdapter,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService';
import { AuthStatus, type AudioToTextRecord, type ContentDedupIndexRecord, type UploadSessionRecord } from '../types';

function createMockStores() {
  const sessions = new Map<string, UploadSessionRecord>();
  const idmp = new Map<string, string>();
  const dedup = new Map<string, ContentDedupIndexRecord>();
  const recordings = new Map<string, AudioToTextRecord>();
  const activeWriters = new Map<string, any>();
  const objects = new Map<string, { bytes: Buffer; contentType: string; generation: string }>();
  const deleteCalls: Array<{ path: string; ifGenerationMatch?: string | number }> = [];
  let forceDeleteFail: Error | null = null;

  const persistence: UploadPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      const tx: UploadTransactionContext = {
        async getSession(id) {
          const s = sessions.get(id);
          return s ? structuredClone(s) : null;
        },
        async getSessionByIdempotencyKey(scope, key) {
          const id = idmp.get(`${scope}::${key}`);
          const s = id ? sessions.get(id) : undefined;
          return s ? structuredClone(s) : null;
        },
        async saveSession(s) {
          sessions.set(s.sessionId, structuredClone(s));
          const scope = s.organizationId ? `org:${s.organizationId}:${s.userId}` : `user:${s.userId}`;
          idmp.set(`${scope}::${s.idempotencyKey}`, s.sessionId);
        },
        async getDedupRecord(k) {
          const d = dedup.get(k);
          return d ? structuredClone(d) : null;
        },
        async createDedupRecordIfAbsent(rec) {
          if (dedup.has(rec.scopeKey)) return { created: false };
          dedup.set(rec.scopeKey, structuredClone(rec));
          return { created: true };
        },
        async getRecording(id) {
          const r = recordings.get(id);
          return r ? structuredClone(r) : null;
        },
        async saveRecording(rec) {
          recordings.set(rec.id, structuredClone(rec));
        },
        async getPurgeGuard() {
          return null;
        },
        async getActiveWriter(recId, wId) {
          const w = activeWriters.get(`${recId}::${wId}`);
          return w ? structuredClone(w) : null;
        },
        async saveActiveWriter(w) {
          activeWriters.set(`${w.recordingId}::${w.writerId}`, structuredClone(w));
        },
      };
      return fn(tx);
    },
  };

  const authAdapter: UploadAuthorizationAdapter = {
    async canAccessProject() {
      return true;
    },
    async canAccessRecording() {
      return true;
    },
  };

  const storageAdapter: ResumableStorageAdapter = {
    async createResumableUploadUrl({ storagePath }) {
      return { uploadUrl: `https://mock-gcs.test/${storagePath}` };
    },
    async getTrustedObjectMetadata(storagePath) {
      const o = objects.get(storagePath);
      if (!o) return null;
      return {
        exists: true,
        storagePath,
        size: o.bytes.length,
        contentType: o.contentType,
        generation: o.generation,
        sha256: null,
      };
    },
    async computeObjectSha256(storagePath) {
      const o = objects.get(storagePath);
      return o ? crypto.createHash('sha256').update(o.bytes).digest('hex') : null;
    },
    async deleteObject(storagePath, opts) {
      deleteCalls.push({ path: storagePath, ifGenerationMatch: opts?.ifGenerationMatch });
      if (forceDeleteFail) {
        throw forceDeleteFail;
      }
      const o = objects.get(storagePath);
      if (o && opts?.ifGenerationMatch !== undefined && String(o.generation) !== String(opts.ifGenerationMatch)) {
        throw new Error('412 Precondition Failed: generation mismatch');
      }
      objects.delete(storagePath);
    },
  };

  return {
    sessions,
    recordings,
    objects,
    deleteCalls,
    setForceDeleteFail: (e: Error | null) => {
      forceDeleteFail = e;
    },
    persistence,
    authAdapter,
    storageAdapter,
  };
}

describe('Batch 3C.1.2 · Job Continuity, Shared Status Lifecycle & Cleanup', () => {
  it('1: mapIngestionJobStatus covers every backend state and unknown future states safely', () => {
    assert.equal(mapIngestionJobStatus('queued').category, 'waiting');
    assert.equal(mapIngestionJobStatus('queued').isTerminal, false);

    assert.equal(mapIngestionJobStatus('leased').category, 'processing');
    assert.equal(mapIngestionJobStatus('leased').isTerminal, false);

    assert.equal(mapIngestionJobStatus('processing').category, 'processing');
    assert.equal(mapIngestionJobStatus('processing').isTerminal, false);

    assert.equal(mapIngestionJobStatus('retry_wait').category, 'retrying');
    assert.equal(mapIngestionJobStatus('retry_wait').isTerminal, false);

    assert.equal(mapIngestionJobStatus('completed').category, 'completed');
    assert.equal(mapIngestionJobStatus('completed').isTerminal, true);
    assert.equal(mapIngestionJobStatus('completed').recordingStatus, 'completed');

    assert.equal(mapIngestionJobStatus('failed', 'bad audio').category, 'failed');
    assert.equal(mapIngestionJobStatus('failed', 'bad audio').isTerminal, true);
    assert.equal(mapIngestionJobStatus('failed', 'bad audio').recordingStatus, 'error');

    assert.equal(mapIngestionJobStatus('cancelled').category, 'cancelled');
    assert.equal(mapIngestionJobStatus('cancelled').isTerminal, true);

    assert.equal(mapIngestionJobStatus('expired').category, 'failed');
    assert.equal(mapIngestionJobStatus('expired').isTerminal, true);

    assert.equal(mapIngestionJobStatus('future_pending_stage').category, 'processing');
    assert.equal(mapIngestionJobStatus('future_pending_stage').isTerminal, false);

    assert.equal(isTerminalIngestionJobStatus('completed'), true);
    assert.equal(isTerminalIngestionJobStatus('retry_wait'), false);
  });

  it('2: startDurableJobPolling handles lifecycle transitions, prevents overlapping requests, and stops on terminal or unmount', async () => {
    const statuses = ['queued', 'processing', 'retry_wait', 'processing', 'completed'] as const;
    let idx = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    const observed: string[] = [];

    await new Promise<void>((resolve) => {
      const stop = startDurableJobPolling({
        jobIds: ['job_poll_1'],
        intervalMs: 10,
        fetchStatus: async (jobId) => {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await new Promise((r) => setTimeout(r, 15));
          const st = statuses[Math.min(idx++, statuses.length - 1)];
          concurrent--;
          return {
            jobId,
            recordingId: 'rec_1',
            status: st as any,
            dispatchStatus: 'dispatched',
            attemptCount: 1,
            publishedTranscriptVersion: st === 'completed' ? 1 : null,
            lastErrorCode: null,
            lastErrorMessage: null,
            updatedAt: '2026-12-06T00:00:00.000Z',
          };
        },
        onUpdate: (st) => {
          observed.push(st.status);
          if (st.status === 'completed') {
            stop();
            resolve();
          }
        },
      });
    });

    assert.equal(maxConcurrent, 1);
    assert.deepEqual(observed, ['queued', 'processing', 'retry_wait', 'processing', 'completed']);

    // Empty / null jobIds do not poll
    let calledEmpty = 0;
    const stopEmpty = startDurableJobPolling({
      jobIds: [],
      fetchStatus: async () => {
        calledEmpty++;
        throw new Error('should not be called');
      },
      onUpdate: () => {},
    });
    stopEmpty();
    assert.equal(calledEmpty, 0);

    // Unmount stops polling immediately
    let callsBeforeStop = 0;
    const stopUnmount = startDurableJobPolling({
      jobIds: ['job_unmount'],
      intervalMs: 15,
      fetchStatus: async (jobId) => {
        callsBeforeStop++;
        return {
          jobId,
          recordingId: 'rec_2',
          status: 'queued',
          dispatchStatus: 'dispatched',
          attemptCount: 0,
          publishedTranscriptVersion: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: '2026-12-06T00:00:00.000Z',
        };
      },
      onUpdate: () => {},
    });
    await new Promise((r) => setTimeout(r, 20));
    stopUnmount();
    const countAtUnmount = callsBeforeStop;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(callsBeforeStop, countAtUnmount);
  });

  it('3: executeSaveAudioRecord preserves durable job metadata and status without clobbering server recording to completed', async () => {
    const persisted = new Map<string, any>();
    let history: AudioToTextRecord[] = [];

    const res = await executeSaveAudioRecord({
      record: {
        id: 'rec_dur_1',
        userId: 'usr_1',
        date: '2026-12-06T00:00:00.000Z',
        createdAt: '2026-12-06T00:00:00.000Z',
        fileName: 'meeting.webm',
        sourceType: 'recorded',
        originalAudioUrl: '/api/recordings/rec_dur_1/audio',
        storagePath: 'users/usr_1/recordings/rec_dur_1/raw/meeting.webm',
        transcript: [],
        status: 'processing',
        ingestionJobId: 'job_dur_1',
        uploadSessionId: 'upl_dur_1',
        ingestionStatus: 'queued',
        readStatus: 'read',
        bookmarks: [],
        speakerMap: {},
        ownerEmail: 'u@test.com',
        collaborators: [],
        group: 'General',
      },
      authStatus: AuthStatus.LOGGED_IN,
      user: { uid: 'usr_1', email: 'u@test.com' } as any,
      userProfile: null,
      currentOrg: null,
      archiveSession: {
        getSessionGen: () => 1,
        mutateAudioHistory: (_uid, _gen, fn) => {
          history = fn(history);
          return true;
        },
        setAudioHistory: (fn) => {
          history = typeof fn === 'function' ? fn(history) : fn;
        },
      },
      persistRecord: async (id, data) => {
        persisted.set(id, data);
      },
    });

    assert.equal(res.applied, true);
    const saved = persisted.get('rec_dur_1');
    assert.equal(saved.status, 'processing');
    assert.equal(saved.ingestionJobId, 'job_dur_1');
    assert.equal(saved.uploadSessionId, 'upl_dur_1');
    assert.equal(saved.ingestionStatus, 'queued');
    assert.equal(saved.storagePath, 'users/usr_1/recordings/rec_dur_1/raw/meeting.webm');
    assert.equal(history[0].ingestionJobId, 'job_dur_1');
  });

  it('4: cleanupExpiredUploadSession safely cleans expired objects with generation preconditions, protects finalized/canonical sessions, and prevents concurrent finalization races', async () => {
    const stores = createMockStores();
    const actor = { uid: 'usr_c1', orgId: null };
    const audio = Buffer.from('cleanup-audio-bytes');
    const sha256 = crypto.createHash('sha256').update(audio).digest('hex');

    // A. Expired session without object -> no_object & cleanupStatus='cleaned'
    const initA = await initiateResumableUpload({
      actor,
      input: { fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio.length, sha256, idempotencyKey: 'c_a' },
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      options: { now: 1_000_000, sessionTtlMs: 60_000 },
    });
    const resA = await cleanupExpiredUploadSession({
      sessionId: initA.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 1_100_000,
    });
    assert.equal(resA.outcome, 'no_object');
    assert.equal(stores.sessions.get(initA.session.sessionId)?.cleanupStatus, 'cleaned');

    // Repeated cleanup is idempotent
    const resA2 = await cleanupExpiredUploadSession({
      sessionId: initA.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 1_200_000,
    });
    assert.equal(resA2.outcome, 'already_cleaned');

    // B. Expired session WITH orphaned object -> deleted with ifGenerationMatch
    const initB = await initiateResumableUpload({
      actor,
      input: { fileName: 'b.webm', mimeType: 'audio/webm', fileSize: audio.length, sha256, idempotencyKey: 'c_b' },
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      options: { now: 2_000_000, sessionTtlMs: 60_000 },
    });
    stores.objects.set(initB.session.storagePath, { bytes: audio, contentType: 'audio/webm', generation: '777' });
    const resB = await cleanupExpiredUploadSession({
      sessionId: initB.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 2_100_000,
    });
    assert.equal(resB.outcome, 'cleaned');
    assert.equal(resB.generation, '777');
    assert.equal(stores.objects.has(initB.session.storagePath), false);
    assert.equal(stores.deleteCalls[0].ifGenerationMatch, '777');

    // Concurrent/subsequent finalization after cleanup fails with SESSION_EXPIRED
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor,
          sessionId: initB.session.sessionId,
          authAdapter: stores.authAdapter,
          storageAdapter: stores.storageAdapter,
          persistence: stores.persistence,
          now: 2_100_001,
        }),
      /has expired/
    );

    // C. Finalized & duplicate_linked sessions are NEVER deleted
    const initC = await initiateResumableUpload({
      actor,
      input: { fileName: 'c.webm', mimeType: 'audio/webm', fileSize: audio.length, sha256, idempotencyKey: 'c_c' },
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      options: { now: 3_000_000, sessionTtlMs: 60_000 },
    });
    stores.objects.set(initC.session.storagePath, { bytes: audio, contentType: 'audio/webm', generation: '888' });
    await finalizeResumableUpload({
      actor,
      sessionId: initC.session.sessionId,
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      now: 3_010_000,
    });
    const resC = await cleanupExpiredUploadSession({
      sessionId: initC.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 9_999_999,
    });
    assert.equal(resC.outcome, 'skipped_protected_state');
    assert.equal(stores.objects.has(initC.session.storagePath), true);

    // D. Failed deletion is observable & recoverable
    const initD = await initiateResumableUpload({
      actor,
      input: { fileName: 'd.webm', mimeType: 'audio/webm', fileSize: audio.length, sha256, idempotencyKey: 'c_d' },
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      options: { now: 4_000_000, sessionTtlMs: 60_000 },
    });
    stores.objects.set(initD.session.storagePath, { bytes: audio, contentType: 'audio/webm', generation: '999' });
    stores.setForceDeleteFail(new Error('412 Precondition Failed'));
    const resDFail = await cleanupExpiredUploadSession({
      sessionId: initD.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 4_100_000,
    });
    assert.equal(resDFail.outcome, 'failed');
    assert.equal(stores.sessions.get(initD.session.sessionId)?.cleanupStatus, 'delete_failed');

    stores.setForceDeleteFail(null);
    const resDRetry = await cleanupExpiredUploadSession({
      sessionId: initD.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 4_200_000,
    });
    assert.equal(resDRetry.outcome, 'cleaned');
    assert.equal(stores.objects.has(initD.session.storagePath), false);
    assert.ok(buildServerStoragePath({ organizationId: null, userId: 'usr_c1', recordingId: 'r', fileName: 'd.webm' }).includes('usr_c1'));
  });
});
