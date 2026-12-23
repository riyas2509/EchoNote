import { createRequire } from 'node:module';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import React, { useState } from 'react';
import {
  mapIngestionJobStatus,
  useDurableJobPolling,
} from '../services/durableIngestionStatus';
import { cleanupExpiredUploadSession } from '../lib/uploadSessionCleanupService';
import {
  finalizeResumableUpload,
  initiateResumableUpload,
  type ResumableStorageAdapter,
  type UploadAuthorizationAdapter,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService';
import type { AudioToTextRecord, ContentDedupIndexRecord, UploadSessionRecord } from '../types';

const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
(globalThis as any).window = dom.window;
(globalThis as any).document = dom.window.document;
(globalThis as any).navigator = dom.window.navigator;
(globalThis as any).HTMLElement = dom.window.HTMLElement;

const { render, cleanup, act } = req('@testing-library/react');

function createCleanupStores() {
  const sessions = new Map<string, UploadSessionRecord>();
  const idmp = new Map<string, string>();
  const dedup = new Map<string, ContentDedupIndexRecord>();
  const recordings = new Map<string, AudioToTextRecord>();
  const activeWriters = new Map<string, any>();
  const objects = new Map<string, { bytes: Buffer; contentType: string; generation: string }>();
  const deleteCalls: Array<{ path: string; ifGenerationMatch?: string | number }> = [];
  let forceDeleteFail: Error | null = null;
  let onBeforeDelete: (() => Promise<void>) | null = null;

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
      if (onBeforeDelete) {
        await onBeforeDelete();
      }
      deleteCalls.push({ path: storagePath, ifGenerationMatch: opts?.ifGenerationMatch });
      if (forceDeleteFail) {
        throw forceDeleteFail;
      }
      const o = objects.get(storagePath);
      if (
        o &&
        opts?.ifGenerationMatch !== undefined &&
        String(o.generation) !== String(opts.ifGenerationMatch)
      ) {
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
    setOnBeforeDelete: (fn: (() => Promise<void>) | null) => {
      onBeforeDelete = fn;
    },
    persistence,
    authAdapter,
    storageAdapter,
  };
}

describe('Batch 3C.1.2.1 · React Polling Lifecycle & Cleanup Concurrency', () => {
  afterEach(() => {
    cleanup();
  });

  it('1-6: React useDurableJobPolling does not restart on UI/history updates, respects interval, stops on terminal/unmount/account switch', async () => {
    const requestedForUser: Array<{ account: string; jobId: string; ts: number }> = [];
    let currentBackendStatus: 'queued' | 'processing' | 'retry_wait' | 'completed' = 'queued';

    const FirstValueLikeHarness: React.FC<{ account: string; enabled: boolean }> = ({
      account,
      enabled,
    }) => {
      const [record, setRecord] = useState<{
        id: string;
        ingestionJobId: string;
        status: string;
        step: string;
      }>({
        id: 'rec_fv_1',
        ingestionJobId: 'job_fv_1',
        status: 'processing',
        step: 'init',
      });

      const activeId =
        record.status !== 'completed' && record.status !== 'error' ? record.ingestionJobId : null;

      useDurableJobPolling({
        jobIds: activeId ? [activeId] : [],
        enabled: enabled && Boolean(activeId),
        accountKey: account,
        intervalMs: 80,
        fetchStatus: async (jobId) => {
          requestedForUser.push({ account, jobId, ts: Date.now() });
          return {
            jobId,
            recordingId: 'rec_fv_1',
            status: currentBackendStatus,
            dispatchStatus: 'dispatched',
            attemptCount: 1,
            publishedTranscriptVersion: currentBackendStatus === 'completed' ? 1 : null,
            lastErrorCode: null,
            lastErrorMessage: null,
            updatedAt: new Date().toISOString(),
          };
        },
        onUpdate: (st, presentation) => {
          setRecord((prev) => ({
            ...prev,
            status: presentation.recordingStatus,
            step: `${presentation.label}:${Math.random()}`,
          }));
        },
      });

      return React.createElement('div', { 'data-testid': 'fv-status' }, `${record.status}|${record.step}`);
    };

    const { rerender, unmount } = render(
      React.createElement(FirstValueLikeHarness, { account: 'usr_a', enabled: true })
    );

    // Wait ~190ms with intervalMs=80 -> initial tick + ~2 interval ticks (never hammered on every setRecord)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 110));
      currentBackendStatus = 'processing';
      await new Promise((r) => setTimeout(r, 90));
    });
    const countBeforeTerminal = requestedForUser.length;
    assert.ok(
      countBeforeTerminal >= 2 && countBeforeTerminal <= 4,
      `Expected 2-4 polls over ~200ms at 80ms interval, got ${countBeforeTerminal}`
    );

    // Account switch stops usr_a polling and starts usr_b
    currentBackendStatus = 'retry_wait';
    rerender(React.createElement(FirstValueLikeHarness, { account: 'usr_b', enabled: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.ok(requestedForUser.some((r) => r.account === 'usr_b'));
    const usrACountAfterSwitch = requestedForUser.filter((r) => r.account === 'usr_a').length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    assert.equal(
      requestedForUser.filter((r) => r.account === 'usr_a').length,
      usrACountAfterSwitch,
      'Old user polling must stop on account switch'
    );

    // Terminal status stops polling
    currentBackendStatus = 'completed';
    await act(async () => {
      await new Promise((r) => setTimeout(r, 110));
    });
    const countAtCompleted = requestedForUser.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 140));
    });
    assert.equal(
      requestedForUser.length,
      countAtCompleted,
      'Terminal status must stop polling'
    );

    unmount();

    // App.tsx history array mutation test (repeated audioHistory updates do not restart poller)
    let appPolls = 0;
    const AppHistoryHarness: React.FC = () => {
      const [history, setHistory] = useState([
        { id: 'r1', ingestionJobId: 'job_app_1', status: 'processing', step: 'q' },
      ]);
      const pendingIds = history
        .filter((h) => h.status !== 'completed' && h.status !== 'error')
        .map((h) => h.ingestionJobId);

      useDurableJobPolling({
        jobIds: pendingIds,
        enabled: true,
        accountKey: 'usr_app',
        intervalMs: 80,
        fetchStatus: async (jobId) => {
          appPolls++;
          return {
            jobId,
            recordingId: 'r1',
            status: 'processing',
            dispatchStatus: 'dispatched',
            attemptCount: 1,
            publishedTranscriptVersion: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            updatedAt: new Date().toISOString(),
          };
        },
        onUpdate: (st, presentation) => {
          // Mutate history array every tick
          setHistory((prev) =>
            prev.map((h) => ({ ...h, step: `${presentation.label}_${appPolls}` }))
          );
        },
      });
      return React.createElement('div', null, history[0].step);
    };

    const appRendered = render(React.createElement(AppHistoryHarness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 190));
    });
    assert.ok(
      appPolls >= 2 && appPolls <= 4,
      `Expected 2-4 polls on App history updates over ~190ms, got ${appPolls}`
    );
    appRendered.unmount();
    const pollsAfterUnmount = appPolls;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    assert.equal(appPolls, pollsAfterUnmount, 'Unmount must stop polling');
    assert.equal(mapIngestionJobStatus('completed').isTerminal, true);
  });

  it('7-8: expired finalization does not delete objects unguardedly, and newer object generation cannot be deleted by expired session', async () => {
    const stores = createCleanupStores();
    const actor = { uid: 'usr_exp', orgId: null };
    const audio = Buffer.from('expired-audio');
    const sha256 = crypto.createHash('sha256').update(audio).digest('hex');

    const init = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'exp.webm',
        mimeType: 'audio/webm',
        fileSize: audio.length,
        sha256,
        idempotencyKey: 'exp_no_del',
      },
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      options: { now: 1_000_000, sessionTtlMs: 60_000 },
    });
    stores.objects.set(init.session.storagePath, {
      bytes: audio,
      contentType: 'audio/webm',
      generation: '100',
    });

    // 7. finalizeResumableUpload on expired session does NOT call deleteObject
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor,
          sessionId: init.session.sessionId,
          authAdapter: stores.authAdapter,
          storageAdapter: stores.storageAdapter,
          persistence: stores.persistence,
          now: 1_100_000,
        }),
      /has expired/
    );
    assert.equal(stores.deleteCalls.length, 0);
    assert.equal(stores.objects.has(init.session.storagePath), true);

    // 8. If object is replaced with newer generation ('200') between metadata check and delete, ifGenerationMatch('100') blocks deletion
    stores.setOnBeforeDelete(async () => {
      stores.objects.set(init.session.storagePath, {
        bytes: Buffer.from('newer-object-bytes'),
        contentType: 'audio/webm',
        generation: '200',
      });
    });

    const cleanupRes = await cleanupExpiredUploadSession({
      sessionId: init.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      now: 1_200_000,
    });
    assert.equal(cleanupRes.outcome, 'failed');
    assert.equal(stores.deleteCalls[0].ifGenerationMatch, '100');
    assert.equal(stores.objects.get(init.session.storagePath)?.generation, '200');
    assert.equal(stores.sessions.get(init.session.sessionId)?.cleanupStatus, 'delete_failed');
  });

  it('9-12: exclusive cleanup ownership blocks concurrent worker, recovers expired lease, fences stale owner, and keeps failure recoverable', async () => {
    const stores = createCleanupStores();
    const actor = { uid: 'usr_cln', orgId: null };
    const audio = Buffer.from('cleanup-concurrency');
    const sha256 = crypto.createHash('sha256').update(audio).digest('hex');

    const init = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'conc.webm',
        mimeType: 'audio/webm',
        fileSize: audio.length,
        sha256,
        idempotencyKey: 'cln_conc',
      },
      authAdapter: stores.authAdapter,
      storageAdapter: stores.storageAdapter,
      persistence: stores.persistence,
      options: { now: 2_000_000, sessionTtlMs: 60_000 },
    });
    stores.objects.set(init.session.storagePath, {
      bytes: audio,
      contentType: 'audio/webm',
      generation: '500',
    });

    // 9 & 11: Worker 1 claims cleanup and pauses before deleteObject; Worker 2 is blocked while lease is active
    let worker1EnteredDelete!: () => void;
    const worker1EnteredPromise = new Promise<void>((r) => {
      worker1EnteredDelete = r;
    });
    let releaseWorker1!: () => void;
    const worker1HoldPromise = new Promise<void>((r) => {
      releaseWorker1 = r;
    });
    let secondAttemptOutcome = '';

    stores.setOnBeforeDelete(async () => {
      worker1EnteredDelete();
      await worker1HoldPromise;
    });

    const w1Promise = cleanupExpiredUploadSession({
      sessionId: init.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      ownerToken: 'worker_1',
      leaseDurationMs: 30_000,
      now: 2_100_000,
    });

    await worker1EnteredPromise;

    // Concurrent Worker 2 while lease is active -> blocked!
    const w2Blocked = await cleanupExpiredUploadSession({
      sessionId: init.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      ownerToken: 'worker_2',
      leaseDurationMs: 30_000,
      now: 2_110_000,
    });
    secondAttemptOutcome = w2Blocked.outcome;
    assert.equal(secondAttemptOutcome, 'skipped_active_cleanup_lease');

    // 10 & 11: After Worker 1's lease expires (2_135_000 >= 2_130_000), Worker 3 recovers the lease & completes cleanup;
    // then Worker 1 resumes and is fenced (skipped_stale_cleanup_owner) without overwriting Worker 3's cleaned state!
    stores.setOnBeforeDelete(null);
    const w3Recovered = await cleanupExpiredUploadSession({
      sessionId: init.session.sessionId,
      persistence: stores.persistence,
      storageAdapter: stores.storageAdapter,
      ownerToken: 'worker_3',
      leaseDurationMs: 30_000,
      now: 2_135_000,
    });
    assert.equal(w3Recovered.outcome, 'cleaned');
    assert.equal(stores.sessions.get(init.session.sessionId)?.cleanupStatus, 'cleaned');

    releaseWorker1();
    const w1Fenced = await w1Promise;
    assert.equal(w1Fenced.outcome, 'skipped_stale_cleanup_owner');
    assert.equal(stores.sessions.get(init.session.sessionId)?.cleanupStatus, 'cleaned');
  });
});
