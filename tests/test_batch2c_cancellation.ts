/**
 * Batch 2C — Cancellation Propagation & External Work Interruption Test Suite
 *
 * Covers:
 * 1. raceWithAbort() unit invariants (pre-aborted signal, listener cleanup, late-rejection suppression)
 * 2. Heartbeat-owned AbortController (normal completion does not abort; invalidation aborts immediately & returns 409)
 * 3. GCS audio loading race (aborts immediately, discards late buffer, never calls Gemini)
 * 4. Gemini inline inference, File API polling/sleep/get cancellation, TRANSCRIPTION_ABORTED vs INFERENCE_TIMEOUT
 * 5. Condition 2: Race-safe late Gemini upload cleanup (upload resolves after abort, resolves just before abort,
 *    rejects after abort, cleanup runs at most once without aborted signal, cleanup failure never masks cancel)
 * 6. Staging & publication abort checks (pre-init, between batches, pre-tx, and pre-tx.set inside publishTranscriptVersion)
 * 7. Condition 1: Publication commit-RPC race + Step 1B cross-generation recovery & idempotency
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import type { AudioToTextRecord, IngestionJob } from '../types.js';
import {
  executeGeminiTranscription,
  raceWithAbort,
  TranscriptionServiceError,
} from '../lib/geminiTranscriptionService.js';
import {
  acquireIngestionJobLease,
  completeIngestionJobWithProvenance,
  markIngestionJobProcessing,
  type IngestionJobPersistenceAdapter,
} from '../lib/ingestionJobService.js';
import {
  registerIngestionWorkerRoutes,
  type HeartbeatScheduler,
  type HeartbeatTimerHandle,
} from '../lib/ingestionWorkerRoutes.js';
import { createTranscriptionIngestionProcessor } from '../lib/transcriptionIngestionProcessor.js';
import {
  buildStagedAttemptKey,
  createFirestoreTranscriptStagingAdapter,
} from '../lib/transcriptStagingFirestoreAdapter.js';
import {
  createInMemoryTranscriptStagingAdapter,
  prepareStagedChunks,
  publishStagedTranscript,
  stageTranscriptChunks,
  TranscriptStagingError,
  type StagingAttemptIdentity,
} from '../lib/transcriptStagingService.js';

function makeJob(overrides: Partial<IngestionJob> = {}): IngestionJob {
  return {
    jobId: 'job_b2c_1',
    schemaVersion: 1,
    organizationId: null,
    userId: 'usr_1',
    recordingId: 'rec_b2c_1',
    uploadSessionId: 'up_1',
    contentHash: '',
    jobType: 'audio_transcription',
    status: 'processing',
    dispatchStatus: 'dispatched',
    dispatchTaskId: 'task_job_b2c_1',
    dispatchTaskName: 'projects/p/locations/l/queues/q/tasks/t1',
    dispatchAttempts: 1,
    dispatchedAt: '2026-12-05T00:00:00.000Z',
    idempotencyKey: 'job_b2c_1:v1',
    attemptCount: 1,
    maxAttempts: 5,
    nextAttemptAt: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    startedAt: '2026-12-05T00:00:00.000Z',
    completedAt: null,
    leaseOwner: 'worker-1',
    leaseGeneration: 1,
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    lastHeartbeatAt: '2026-12-05T00:00:00.000Z',
    lastErrorCode: null,
    lastErrorMessage: null,
    ...overrides,
  };
}

class DeterministicClock {
  nowMs: number;
  private nextId = 1;
  readonly tasks: Array<{ id: number; runAtMs: number; fn: () => void; cancelled: boolean }> = [];

  constructor(startMs = Date.parse('2026-12-05T00:00:00.000Z')) {
    this.nowMs = startMs;
  }

  readonly scheduler: HeartbeatScheduler = {
    setTimeout: (fn, delayMs) => {
      const t = { id: this.nextId++, runAtMs: this.nowMs + Math.max(0, delayMs), fn, cancelled: false };
      this.tasks.push(t);
      return t as unknown as HeartbeatTimerHandle;
    },
    clearTimeout: (h) => {
      const t = h as any;
      if (t) t.cancelled = true;
    },
  };

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      const next = this.tasks
        .filter((t) => !t.cancelled && t.runAtMs <= target)
        .sort((a, b) => a.runAtMs - b.runAtMs)[0];
      if (!next) break;
      next.cancelled = true;
      this.nowMs = Math.max(this.nowMs, next.runAtMs);
      next.fn();
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
    this.nowMs = target;
  }
}

function makeOidcDeps() {
  return {
    oidcConfig: {
      expectedAudience: 'https://worker.example.com',
      allowedServiceAccountEmails: ['worker@proj.iam.gserviceaccount.com'],
    },
    oidcVerifier: {
      async verifyBearerToken() {
        return {
          iss: 'https://accounts.google.com',
          aud: 'https://worker.example.com',
          email: 'worker@proj.iam.gserviceaccount.com',
          email_verified: true,
          sub: 'svc_b2c',
        };
      },
    },
  };
}

// ============================================================================
// 1. raceWithAbort() Unit Tests
// ============================================================================

describe('Batch 2C · raceWithAbort() Invariants', () => {
  it('rejects immediately on already-aborted signal, removes listener on settlement, and suppresses late rejections', async () => {
    // 1. Already aborted
    const ac1 = new AbortController();
    ac1.abort(new Error('already_aborted'));
    await assert.rejects(
      () => raceWithAbort(new Promise(() => {}), ac1.signal),
      (err: any) => err?.name === 'AbortError' && err?.isUserCancel === true
    );

    // 2. Listener removal on normal settlement
    const ac2 = new AbortController();
    let addCount = 0;
    let removeCount = 0;
    const origAdd = ac2.signal.addEventListener.bind(ac2.signal);
    const origRemove = ac2.signal.removeEventListener.bind(ac2.signal);
    ac2.signal.addEventListener = ((...args: any[]) => {
      addCount++;
      return (origAdd as any)(...args);
    }) as any;
    ac2.signal.removeEventListener = ((...args: any[]) => {
      removeCount++;
      return (origRemove as any)(...args);
    }) as any;

    const val = await raceWithAbort(Promise.resolve('ok'), ac2.signal);
    assert.equal(val, 'ok');
    assert.equal(addCount, 1);
    assert.equal(removeCount, 1);

    // 3. Late rejection after abort does not trigger unhandledRejection
    const ac3 = new AbortController();
    let rejectUnderlying!: (e: Error) => void;
    const underlying = new Promise<string>((_res, rej) => {
      rejectUnderlying = rej;
    });

    let unhandledTriggered = false;
    const onUnhandled = () => {
      unhandledTriggered = true;
    };
    process.once('unhandledRejection', onUnhandled);
    try {
      const p = raceWithAbort(underlying, ac3.signal);
      ac3.abort(new Error('cancel_now'));
      await assert.rejects(() => p, (err: any) => err?.isUserCancel === true);

      rejectUnderlying(new Error('late_underlying_failure'));
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assert.equal(unhandledTriggered, false, 'Late rejection must not cause unhandledRejection');
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });
});

// ============================================================================
// 2. Heartbeat AbortController & Worker Route Propagation
// ============================================================================

describe('Batch 2C · Heartbeat AbortSignal & GCS/Processor Interruption', () => {
  it('heartbeat invalidation aborts processor abortSignal immediately and returns 409; normal completion does not abort', async () => {
    // Part A: Normal completion leaves abortSignal un-aborted
    {
      const clock = new DeterministicClock();
      const jobs = new Map<string, IngestionJob>([
        [
          'job_b2c_1',
          makeJob({
            status: 'queued',
            attemptCount: 0,
            leaseOwner: null,
            leaseGeneration: 0,
            leaseExpiresAt: null,
            lastHeartbeatAt: null,
          }),
        ],
      ]);
      const persistence: IngestionJobPersistenceAdapter = {
        async runTransaction(fn) {
          return fn({
            getJob: async (id) => (jobs.has(id) ? structuredClone(jobs.get(id)!) : null),
            saveJob: async (j) => {
              jobs.set(j.jobId, structuredClone(j));
            },
            getRecording: async () => null,
            saveRecording: async () => {},
          });
        },
      };

      let observedSignal: AbortSignal | undefined;
      const app = express();
      app.use(express.json());
      registerIngestionWorkerRoutes({
        app: app as any,
        persistence,
        workerId: 'worker-1',
        leaseDurationMs: 1_000,
        heartbeatRenewIntervalMs: 300,
        heartbeatSafetyMarginMs: 200,
        heartbeatScheduler: clock.scheduler,
        nowProvider: () => clock.nowMs,
        logger: () => {},
        ...makeOidcDeps(),
        processor: {
          isReady: () => true,
          async process({ abortSignal }) {
            observedSignal = abortSignal;
            assert.equal(abortSignal?.aborted, false);
            return { outcome: 'permanent_failure', errorCode: 'NOOP', errorMessage: 'done' };
          },
        },
      });
      const srv = await new Promise<http.Server>((r) => {
        const s = app.listen(0, () => r(s));
      });
      try {
        const res = await fetch(`http://127.0.0.1:${(srv.address() as any).port}/api/internal/workers/ingestion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ jobId: 'job_b2c_1' }),
        });
        assert.equal(res.status, 200);
        assert.equal(observedSignal?.aborted, false, 'Normal completion must not abort signal');
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    }

    // Part B: Watchdog invalidation aborts signal inside processor and returns 409
    {
      const clock = new DeterministicClock();
      const jobs = new Map<string, IngestionJob>([
        [
          'job_b2c_1',
          makeJob({
            status: 'queued',
            attemptCount: 0,
            leaseOwner: null,
            leaseGeneration: 0,
            leaseExpiresAt: null,
            lastHeartbeatAt: null,
          }),
        ],
      ]);
      const persistence: IngestionJobPersistenceAdapter = {
        async runTransaction(fn) {
          return fn({
            getJob: async (id) => (jobs.has(id) ? structuredClone(jobs.get(id)!) : null),
            saveJob: async (j) => {
              jobs.set(j.jobId, structuredClone(j));
            },
            getRecording: async () => null,
            saveRecording: async () => {},
          });
        },
      };

      let signalAbortedDuringWork = false;
      const app = express();
      app.use(express.json());
      registerIngestionWorkerRoutes({
        app: app as any,
        persistence,
        workerId: 'worker-1',
        leaseDurationMs: 1_000,
        heartbeatRenewIntervalMs: 300,
        heartbeatSafetyMarginMs: 200,
        heartbeatScheduler: clock.scheduler,
        nowProvider: () => clock.nowMs,
        logger: () => {},
        renewLeaseFn: async () => {
          throw new Error('TRANSIENT_ERR');
        },
        ...makeOidcDeps(),
        processor: {
          isReady: () => true,
          async process({ abortSignal }) {
            abortSignal?.addEventListener('abort', () => {
              signalAbortedDuringWork = true;
            });
            await clock.advanceBy(800);
            assert.equal(signalAbortedDuringWork, true);
            assert.equal(abortSignal?.aborted, true);
            return { outcome: 'retryable_failure', errorCode: 'ABORTED', errorMessage: 'aborted' };
          },
        },
      });
      const srv = await new Promise<http.Server>((r) => {
        const s = app.listen(0, () => r(s));
      });
      try {
        const res = await fetch(`http://127.0.0.1:${(srv.address() as any).port}/api/internal/workers/ingestion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ jobId: 'job_b2c_1' }),
        });
        assert.equal(res.status, 409);
        assert.equal(jobs.get('job_b2c_1')?.status, 'processing', 'Aborted worker must not transition job');
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    }
  });

  it('GCS loadAudio race aborts immediately without calling Gemini and discards late buffer', async () => {
    const audioBuf = Buffer.from('late-gcs-audio-bytes');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = makeJob({ contentHash: hash });
    const recording: AudioToTextRecord = {
      id: 'rec_b2c_1',
      userId: 'usr_1',
      date: '2026-12-05',
      textPreview: '',
      fullText: '',
      audioUrl: '',
      gender: 'male',
      group: 'default',
      storagePath: 'users/usr_1/rec.mp3',
      contentHash: hash,
    } as any;

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    let geminiCalled = false;
    let resolveGcs!: (val: any) => void;
    const gcsPromise = new Promise<any>((r) => {
      resolveGcs = r;
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        getJob: async () => job,
        getRecording: async () => recording,
      },
      audioLoader: {
        loadAudio: () => gcsPromise,
      },
      stagingAdapter,
      geminiClient: {
        models: {
          async generateContent() {
            geminiCalled = true;
            return {};
          },
        },
      },
      nowProvider: () => Date.parse('2026-12-05T00:01:00.000Z'),
    });

    const ac = new AbortController();
    const procPromise = processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
      abortSignal: ac.signal,
    });

    for (let i = 0; i < 6; i++) await Promise.resolve();
    ac.abort(new Error('lease_lost'));

    const res = await procPromise;
    assert.equal(res.errorCode, 'STALE_WORKER_LEASE');
    assert.equal(geminiCalled, false, 'Gemini must not be called after GCS abort');

    // Late GCS buffer arrives and is safely discarded
    resolveGcs({
      buffer: audioBuf,
      contentType: 'audio/mpeg',
      sizeBytes: audioBuf.length,
      sha256: hash,
      storagePath: 'users/usr_1/rec.mp3',
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(geminiCalled, false);
  });
});

// ============================================================================
// 3. Gemini Cancellation & Condition 2 Late Upload Cleanup
// ============================================================================

describe('Batch 2C · Gemini Cancellation & Race-Safe Late Upload Cleanup', () => {
  it('classifies inline generateContent abort as TRANSCRIPTION_ABORTED rather than INFERENCE_TIMEOUT', async () => {
    const ac = new AbortController();
    await assert.rejects(
      () =>
        executeGeminiTranscription({
          audioBuffer: Buffer.from('small-audio'),
          mimeType: 'audio/mpeg',
          targetLanguage: 'original',
          timeoutMs: 60_000,
          abortSignal: ac.signal,
          geminiClient: {
            models: {
              async generateContent(params) {
                assert.equal(params.config.abortSignal, ac.signal);
                ac.abort(new Error('watchdog'));
                const e: any = new Error('The operation was aborted');
                e.name = 'AbortError';
                throw e;
              },
            },
          },
        }),
      (err: any) => err instanceof TranscriptionServiceError && err.code === 'TRANSCRIPTION_ABORTED'
    );
  });

  it('aborts readiness polling sleepFn and files.get, and still runs files.delete without the aborted signal', async () => {
    const ac = new AbortController();
    let deleteCalled = false;
    let deleteHadSignal = false;
    let getReceivedSignal = false;

    await assert.rejects(
      () =>
        executeGeminiTranscription({
          audioBuffer: Buffer.alloc(1024),
          mimeType: 'audio/mpeg',
          targetLanguage: 'original',
          maxInlineBytes: 100, // Force File API path
          abortSignal: ac.signal,
          fileReadinessPollIntervalMs: 5_000,
          sleepFn: () => new Promise(() => {}),
          geminiClient: {
            models: {
              async generateContent() {
                throw new Error('Must not reach generateContent');
              },
            },
            files: {
              async upload() {
                // Trigger abort during readiness sleep
                queueMicrotask(() => ac.abort(new Error('lease_lost')));
                return { name: 'files/poll_abort_1', state: 'PROCESSING', uri: 'https://gemini/files/1' };
              },
              async get(p) {
                getReceivedSignal = Boolean(p.config?.abortSignal);
                return { name: 'files/poll_abort_1', state: 'ACTIVE', uri: 'https://gemini/files/1' };
              },
              async delete(p) {
                deleteCalled = true;
                deleteHadSignal = Boolean(p.config?.abortSignal);
                return {};
              },
            },
          },
        }),
      (err: any) => err instanceof TranscriptionServiceError && err.code === 'TRANSCRIPTION_ABORTED'
    );

    assert.equal(deleteCalled, true, 'Best-effort files.delete must run after polling abort');
    assert.equal(deleteHadSignal, false, 'Must NEVER pass aborted worker signal to files.delete');
    assert.equal(getReceivedSignal, false);
  });

  it('aborts in-flight files.get() via worker abortSignal without calling generateContent and runs files.delete without aborted signal', async () => {
    const ac = new AbortController();
    let getSignal: AbortSignal | undefined;
    let generateCalled = false;
    let deleteCalled = false;
    let deleteSignal: AbortSignal | undefined;

    await assert.rejects(
      () =>
        executeGeminiTranscription({
          audioBuffer: Buffer.alloc(1024),
          mimeType: 'audio/mpeg',
          targetLanguage: 'original',
          maxInlineBytes: 100,
          abortSignal: ac.signal,
          fileReadinessPollIntervalMs: 1,
          sleepFn: async () => {},
          geminiClient: {
            models: {
              async generateContent() {
                generateCalled = true;
                return {};
              },
            },
            files: {
              async upload() {
                return { name: 'files/get_abort_1', state: 'PROCESSING', uri: 'https://gemini/files/get_1' };
              },
              get(params) {
                getSignal = params.config?.abortSignal;
                return new Promise((_resolve, reject) => {
                  if (getSignal?.aborted) {
                    const e: any = new Error('Aborted');
                    e.name = 'AbortError';
                    reject(e);
                    return;
                  }
                  getSignal?.addEventListener(
                    'abort',
                    () => {
                      const e: any = new Error('Aborted');
                      e.name = 'AbortError';
                      reject(e);
                    },
                    { once: true }
                  );
                  queueMicrotask(() => ac.abort(new Error('lease_lost_during_get')));
                });
              },
              async delete(params) {
                deleteCalled = true;
                deleteSignal = params.config?.abortSignal;
                return {};
              },
            },
          },
        }),
      (err: any) => err instanceof TranscriptionServiceError && err.code === 'TRANSCRIPTION_ABORTED'
    );

    assert.equal(getSignal, ac.signal, 'files.get must receive the exact worker abortSignal');
    assert.equal(generateCalled, false, 'generateContent must never be called after files.get abort');
    assert.equal(deleteCalled, true, 'Best-effort files.delete must execute');
    assert.equal(deleteSignal, undefined, 'files.delete must NOT receive the aborted worker signal');
  });

  it('Condition 2: cleans up late-resolving Gemini upload at most once without aborted signal, and handles cleanup failure safely', async () => {
    // Case A: Upload resolves AFTER raceWithAbort rejects; delete fails -> must not mask abort or cause unhandledRejection
    {
      const ac = new AbortController();
      let resolveUpload!: (v: any) => void;
      let deleteCalls = 0;
      let deleteSignalPassed = false;
      let diagCaptured: any;
      let unhandled = false;
      const onUnhandled = () => {
        unhandled = true;
      };
      process.once('unhandledRejection', onUnhandled);

      try {
        const p = executeGeminiTranscription({
          audioBuffer: Buffer.alloc(1024),
          mimeType: 'audio/mpeg',
          targetLanguage: 'original',
          maxInlineBytes: 100,
          abortSignal: ac.signal,
          onCleanupDiagnostic: (d) => {
            diagCaptured = d;
          },
          geminiClient: {
            models: {
              async generateContent() {
                throw new Error('Must not resume transcription');
              },
            },
            files: {
              upload: () =>
                new Promise((r) => {
                  resolveUpload = r;
                }),
              get: async () => ({}),
              delete: async (params) => {
                deleteCalls++;
                deleteSignalPassed = Boolean(params.config?.abortSignal);
                throw new Error('DELETE_FAILED_500');
              },
            },
          },
        });

        for (let i = 0; i < 6; i++) await Promise.resolve();
        ac.abort(new Error('watchdog'));

        await assert.rejects(
          () => p,
          (err: any) => err instanceof TranscriptionServiceError && err.code === 'TRANSCRIPTION_ABORTED'
        );

        // Upload subsequently resolves with file name
        resolveUpload({ name: 'files/late_upload_1', state: 'ACTIVE', uri: 'https://gemini/files/late_1' });
        for (let i = 0; i < 10; i++) await Promise.resolve();

        assert.equal(deleteCalls, 1, 'Late upload cleanup must execute exactly once');
        assert.equal(deleteSignalPassed, false, 'Cleanup must never reuse aborted signal');
        assert.equal(diagCaptured?.success, false);
        assert.equal(unhandled, false);
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
      }
    }

    // Case B: Upload resolves right as signal aborts (just before abandonment listener runs) -> cleanup still runs once
    {
      const ac = new AbortController();
      let deleteCalls = 0;
      await assert.rejects(
        () =>
          executeGeminiTranscription({
            audioBuffer: Buffer.alloc(1024),
            mimeType: 'audio/mpeg',
            targetLanguage: 'original',
            maxInlineBytes: 100,
            abortSignal: ac.signal,
            geminiClient: {
              models: {
                async generateContent() {
                  throw new Error('Must not resume');
                },
              },
              files: {
                upload: async () => {
                  ac.abort(new Error('concurrent_abort'));
                  return { name: 'files/race_before_abandon', state: 'ACTIVE', uri: 'https://gemini/files/r' };
                },
                get: async () => ({}),
                delete: async () => {
                  deleteCalls++;
                  return {};
                },
              },
            },
          }),
        (err: any) => err instanceof TranscriptionServiceError && err.code === 'TRANSCRIPTION_ABORTED'
      );
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assert.equal(deleteCalls, 1, 'Cleanup must run at most once when upload resolves just before abandonment');
    }
  });
});

// ============================================================================
// 4. Staging/Publication Abort Checks & Condition 1 Recovery
// ============================================================================

describe('Batch 2C · Staging, Publication Abort Checks & Condition 1 Recovery', () => {
  const identity: StagingAttemptIdentity = {
    recordingId: 'rec_b2c_1',
    jobId: 'job_b2c_1',
    leaseOwner: 'worker-1',
    leaseGeneration: 1,
    transcriptionAttemptId: 'att_b2c_1',
    transcriptVersion: 1,
  };

  it('stageTranscriptChunks aborts between batches keeping earlier batch isolated, and publishTranscriptVersion aborts before tx.set', async () => {
    const jobs = new Map<string, IngestionJob>([['job_b2c_1', makeJob()]]);
    const recordings = new Map<string, any>([['rec_b2c_1', { id: 'rec_b2c_1', userId: 'usr_1', status: 'pending' }]]);
    const adapter = createInMemoryTranscriptStagingAdapter({ jobs, recordings });

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [
        { segmentId: 's1', speaker: 'A', text: 'One', startTime: 0, endTime: 1 },
        { segmentId: 's2', speaker: 'A', text: 'Two', startTime: 1, endTime: 2 },
        { segmentId: 's3', speaker: 'A', text: 'Three', startTime: 2, endTime: 3 },
      ],
      maxSegmentsPerChunk: 1,
    });
    assert.equal(prep.chunks.length, 3);

    const ac = new AbortController();
    let batchCount = 0;
    const wrappedAdapter = {
      ...adapter,
      async writeStagedChunkBatch(id: StagingAttemptIdentity, batch: any[], now?: any) {
        batchCount++;
        await adapter.writeStagedChunkBatch(id, batch, now);
        if (batchCount === 1) {
          ac.abort(new Error('abort_after_batch_1'));
        }
      },
    };

    await assert.rejects(
      () =>
        stageTranscriptChunks({
          identity,
          chunks: prep.chunks,
          adapter: wrappedAdapter,
          batchSize: 1,
          abortSignal: ac.signal,
          metadata: {
            totalSegments: prep.totalSegments,
            totalBytes: prep.totalBytes,
            storageMode: prep.storageMode,
            manifest: prep.manifest,
          },
        }),
      (err: any) => err instanceof TranscriptStagingError && err.code === 'STALE_WORKER_LEASE'
    );
    assert.equal(batchCount, 1, 'Must abort before batch 2');

    // Firestore adapter publishTranscriptVersion checks abortSignal right before tx.set writes
    const docs = new Map<string, any>();
    docs.set('ingestionJobs/job_b2c_1', makeJob());
    docs.set('recordings/rec_b2c_1', { id: 'rec_b2c_1', userId: 'usr_1', status: 'pending' });
    let txSetCalls = 0;
    let countingPublishWrites = false;
    const pubAc = new AbortController();

    const mockDb: any = {
      collection: (name: string) => ({
        doc: (id: string) => {
          const path = `${name}/${id}`;
          return {
            id,
            path,
            get: async () => ({ exists: docs.has(path), id, data: () => docs.get(path) }),
            collection: (sub: string) => mockDb.collection(`${path}/${sub}`),
          };
        },
      }),
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        const tx = {
          get: async (ref: any) => {
            const snap = await ref.get();
            // Simulate abort firing right after reading versionMeta (just before tx.set writes)
            if (countingPublishWrites && ref.path.includes('transcriptVersions')) {
              pubAc.abort(new Error('watchdog_fired_during_reads'));
            }
            return snap;
          },
          set: (ref: any, data: any) => {
            if (countingPublishWrites) {
              txSetCalls++;
            } else {
              docs.set(ref.path, data);
            }
          },
        };
        return fn(tx);
      },
    };

    const fsAdapter = createFirestoreTranscriptStagingAdapter(mockDb, {
      nowProvider: () => Date.parse('2026-12-05T00:01:00.000Z'),
    });
    await fsAdapter.initStagingAttempt(identity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    countingPublishWrites = true;

    await assert.rejects(
      () =>
        fsAdapter.publishTranscriptVersion({
          identity,
          userId: 'usr_1',
          contentHash: 'hash_b2c',
          now: Date.parse('2026-12-05T00:01:00.000Z'),
          abortSignal: pubAc.signal,
        }),
      (err: any) => err instanceof TranscriptStagingError && err.code === 'STALE_WORKER_LEASE'
    );
    assert.equal(txSetCalls, 0, 'Must abort before queuing any tx.set writes');
  });

  it('Condition 1: if publication commits right before watchdog 409, Step 1B recovery on next leaseGeneration completes idempotently', async () => {
    const audioBuf = Buffer.from('recovery-audio');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const jobs = new Map<string, IngestionJob>([
      [
        'job_b2c_1',
        makeJob({
          status: 'queued',
          attemptCount: 0,
          leaseOwner: null,
          leaseGeneration: 0,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          contentHash: hash,
        }),
      ],
    ]);
    const recordings = new Map<string, any>([
      [
        'rec_b2c_1',
        {
          id: 'rec_b2c_1',
          userId: 'usr_1',
          organizationId: null,
          status: 'pending',
          storagePath: 'users/usr_1/rec.mp3',
          contentHash: hash,
          activeTranscriptVersion: 0,
        },
      ],
    ]);
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({ jobs, recordings });

    const jobPersistence: IngestionJobPersistenceAdapter = {
      async runTransaction(fn) {
        return fn({
          getJob: async (id) => (jobs.has(id) ? structuredClone(jobs.get(id)!) : null),
          saveJob: async (j) => {
            jobs.set(j.jobId, structuredClone(j));
          },
          getRecording: async (id) => (recordings.has(id) ? structuredClone(recordings.get(id)!) : null),
          saveRecording: async (r) => {
            recordings.set(r.id, structuredClone(r));
          },
          getTranscriptVersionMetadata: async (recId, ver) => {
            const meta = await stagingAdapter.getPublishedVersionMetadata(recId, ver);
            return meta
              ? {
                  ...meta,
                  chunkSource: meta.chunkSource ?? 'staged_attempt',
                  stagedAttemptKey: meta.stagedAttemptKey ?? buildStagedAttemptKey(id1),
                }
              : null;
          },
          getStagingAttempt: async (_recId, _key) => stagingAdapter.getStagingAttempt(id1),
        });
      },
    };

    const startMs = Date.now();
    // Worker 1 acquires lease (gen 1) and publishes transcript version 1, then gets invalidated (e.g. watchdog 409)
    await acquireIngestionJobLease({ jobId: 'job_b2c_1', workerId: 'worker-1', leaseDurationMs: 60_000, persistence: jobPersistence, now: startMs });
    await markIngestionJobProcessing({ jobId: 'job_b2c_1', workerId: 'worker-1', leaseGeneration: 1, persistence: jobPersistence, now: startMs });

    const id1: StagingAttemptIdentity = {
      recordingId: 'rec_b2c_1',
      jobId: 'job_b2c_1',
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_w1',
      transcriptVersion: 1,
    };
    const prep1 = prepareStagedChunks({
      identity: id1,
      rawSegments: [{ segmentId: 's1', speaker: 'A', text: 'Recovered text', startTime: 0, endTime: 1 }],
    });
    await stageTranscriptChunks({
      identity: id1,
      chunks: prep1.chunks,
      adapter: stagingAdapter,
      metadata: {
        totalSegments: prep1.totalSegments,
        totalBytes: prep1.totalBytes,
        storageMode: prep1.storageMode,
        manifest: prep1.manifest,
      },
      now: startMs,
    });
    await publishStagedTranscript({
      identity: id1,
      userId: 'usr_1',
      contentHash: hash,
      targetLanguageStrategy: 'original',
      adapter: stagingAdapter,
      expectedChunkCount: prep1.chunks.length,
      totalSegments: prep1.totalSegments,
      totalBytes: prep1.totalBytes,
      now: startMs,
    });

    // Lease expires -> Worker 2 acquires gen 2
    const expiredMs = startMs + 65_000;
    await acquireIngestionJobLease({ jobId: 'job_b2c_1', workerId: 'worker-2', leaseDurationMs: 60_000, persistence: jobPersistence, now: expiredMs });
    const jobGen2 = await markIngestionJobProcessing({ jobId: 'job_b2c_1', workerId: 'worker-2', leaseGeneration: 2, persistence: jobPersistence, now: expiredMs });

    let geminiCalls = 0;
    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        getJob: async (id) => jobs.get(id) ?? null,
        getRecording: async (id) => recordings.get(id) ?? null,
      },
      audioLoader: {
        loadAudio: async () => {
          throw new Error('Should not load audio on Step 1B recovery');
        },
      },
      stagingAdapter,
      geminiClient: {
        models: {
          generateContent: async () => {
            geminiCalls++;
            return {};
          },
        },
      },
      nowProvider: () => expiredMs,
    });

    const recResult = await processor.process({
      job: jobGen2,
      workerId: 'worker-2',
      leaseGeneration: 2,
    });
    assert.equal(recResult.outcome, 'completed');
    assert.equal(geminiCalls, 0, 'Step 1B recovery must reuse already-published version without re-transcribing');
    assert.equal(recResult.result?.transcriptionAttemptId, 'att_w1');
    assert.equal(recResult.result?.transcriptVersion, 1);
    assert.equal(recResult.result?.alreadyPublished, true);

    const completed = await completeIngestionJobWithProvenance({
      jobId: 'job_b2c_1',
      workerId: 'worker-2',
      leaseGeneration: 2,
      result: recResult.result!,
      expectedProvenance: { requireProvenance: true, recordingId: 'rec_b2c_1', contentHash: hash },
      persistence: jobPersistence,
      now: expiredMs,
    });
    assert.equal(completed.status, 'completed');

    // Repeated recovery completion is idempotent
    const replay = await completeIngestionJobWithProvenance({
      jobId: 'job_b2c_1',
      workerId: 'worker-2',
      leaseGeneration: 2,
      result: recResult.result!,
      expectedProvenance: { requireProvenance: true, recordingId: 'rec_b2c_1', contentHash: hash },
      persistence: jobPersistence,
      now: expiredMs,
    });
    assert.equal(replay.status, 'completed');
  });

  it('stageTranscriptChunks aborts immediately after initial and per-batch validateWorkerLease when signal aborts during validation', async () => {
    const jobs = new Map<string, IngestionJob>([['job_b2c_1', makeJob()]]);
    const recordings = new Map<string, any>([['rec_b2c_1', { id: 'rec_b2c_1', userId: 'usr_1', status: 'pending' }]]);

    // Case A: Signal aborts during initial validateWorkerLease -> initStagingAttempt must not be called
    {
      const adapter = createInMemoryTranscriptStagingAdapter({ jobs, recordings });
      const prep = prepareStagedChunks({
        identity,
        rawSegments: [{ segmentId: 's1', speaker: 'A', text: 'One', startTime: 0, endTime: 1 }],
      });
      const ac = new AbortController();
      let initCalled = false;
      const wrapped = {
        ...adapter,
        async validateWorkerLease(jobId: string, owner: string, gen: number) {
          const ok = await adapter.validateWorkerLease(jobId, owner, gen);
          ac.abort(new Error('aborted_during_initial_lease_check'));
          return ok;
        },
        async initStagingAttempt(id: StagingAttemptIdentity, meta: any) {
          initCalled = true;
          return adapter.initStagingAttempt(id, meta);
        },
      };

      await assert.rejects(
        () =>
          stageTranscriptChunks({
            identity,
            chunks: prep.chunks,
            adapter: wrapped,
            abortSignal: ac.signal,
            metadata: {
              totalSegments: prep.totalSegments,
              totalBytes: prep.totalBytes,
              storageMode: prep.storageMode,
              manifest: prep.manifest,
            },
          }),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'STALE_WORKER_LEASE'
      );
      assert.equal(initCalled, false, 'initStagingAttempt must not be called if aborted during initial validation');
    }

    // Case B: Signal aborts during 2nd batch validateWorkerLease -> batch 1 committed, batch 2 not submitted
    {
      const adapter = createInMemoryTranscriptStagingAdapter({ jobs, recordings });
      const prep = prepareStagedChunks({
        identity,
        rawSegments: [
          { segmentId: 's1', speaker: 'A', text: 'One', startTime: 0, endTime: 1 },
          { segmentId: 's2', speaker: 'A', text: 'Two', startTime: 1, endTime: 2 },
        ],
        maxSegmentsPerChunk: 1,
      });
      assert.equal(prep.chunks.length, 2);

      const ac = new AbortController();
      let validateCalls = 0;
      let writeCalls = 0;
      const wrapped = {
        ...adapter,
        async validateWorkerLease(jobId: string, owner: string, gen: number) {
          validateCalls++;
          const ok = await adapter.validateWorkerLease(jobId, owner, gen);
          if (validateCalls === 3) {
            // 1 = initial, 2 = batch 0, 3 = batch 1
            ac.abort(new Error('aborted_during_batch_1_lease_check'));
          }
          return ok;
        },
        async writeStagedChunkBatch(id: StagingAttemptIdentity, batch: any[], now?: any) {
          writeCalls++;
          return adapter.writeStagedChunkBatch(id, batch, now);
        },
      };

      await assert.rejects(
        () =>
          stageTranscriptChunks({
            identity,
            chunks: prep.chunks,
            adapter: wrapped,
            batchSize: 1,
            abortSignal: ac.signal,
            metadata: {
              totalSegments: prep.totalSegments,
              totalBytes: prep.totalBytes,
              storageMode: prep.storageMode,
              manifest: prep.manifest,
            },
          }),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'STALE_WORKER_LEASE'
      );
      assert.equal(writeCalls, 1, 'Batch 1 must not be submitted after abort during batch lease validation');
      const attempt = await adapter.getStagingAttempt(identity);
      assert.equal(attempt?.persistedChunkCount, 1, 'Committed batch 0 remains isolated');
    }
  });

  it('Step 1B publication recovery provenance enforces published flag, contentHash, jobId, recordingId, and legacy compatibility', async () => {
    const hash = 'canonical_hash_abc';
    const job = makeJob({ contentHash: hash });
    const baseRecording: AudioToTextRecord = {
      id: 'rec_b2c_1',
      userId: 'usr_1',
      date: '2026-12-05',
      textPreview: '',
      fullText: '',
      audioUrl: '',
      gender: 'male',
      group: 'default',
      storagePath: 'users/usr_1/rec.mp3',
      contentHash: hash,
      activeTranscriptVersion: 1,
    } as any;

    const runStep1B = async (metaOverride: Record<string, any> | null) => {
      const stagingAdapter = createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, job]]),
        recordings: new Map([[baseRecording.id, baseRecording]]),
      });
      const wrappedAdapter = {
        ...stagingAdapter,
        async getPublishedVersionMetadata() {
          return metaOverride as any;
        },
      };
      const processor = createTranscriptionIngestionProcessor({
        entityLookup: {
          getJob: async () => job,
          getRecording: async () => baseRecording,
        },
        audioLoader: {
          loadAudio: async () => {
            throw new Error('Should not load audio on Step 1B');
          },
        },
        stagingAdapter: wrappedAdapter,
        geminiClient: {
          models: {
            generateContent: async () => {
              throw new Error('Should not call Gemini on Step 1B');
            },
          },
        },
      });
      return processor.process({ job, workerId: 'worker-1', leaseGeneration: 1 });
    };

    const validBaseMeta = {
      version: 1,
      recordingId: 'rec_b2c_1',
      userId: 'usr_1',
      jobId: 'job_b2c_1',
      transcriptionAttemptId: 'att_prev',
      leaseGeneration: 1,
      contentHash: hash,
      targetLanguageStrategy: 'original',
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 50,
      createdAt: '2026-12-05T00:00:00.000Z',
      published: true,
    };

    // 1. Explicit published: false -> rejected
    const unpublished = await runStep1B({ ...validBaseMeta, published: false });
    assert.equal(unpublished.outcome, 'permanent_failure');
    assert.equal(unpublished.errorCode, 'TRANSCRIPT_NOT_PUBLISHED');

    // 2. Missing contentHash when expectedHash exists -> rejected
    const missingHash = await runStep1B({ ...validBaseMeta, contentHash: undefined });
    assert.equal(missingHash.outcome, 'permanent_failure');
    assert.equal(missingHash.errorCode, 'PUBLISHED_CONTENT_HASH_CONFLICT');

    // 3. Mismatched contentHash -> rejected
    const mismatchedHash = await runStep1B({ ...validBaseMeta, contentHash: 'other_hash' });
    assert.equal(mismatchedHash.outcome, 'permanent_failure');
    assert.equal(mismatchedHash.errorCode, 'PUBLISHED_CONTENT_HASH_CONFLICT');

    // 4. Wrong jobId -> rejected
    const wrongJob = await runStep1B({ ...validBaseMeta, jobId: 'job_other' });
    assert.equal(wrongJob.outcome, 'permanent_failure');
    assert.equal(wrongJob.errorCode, 'CONFLICTING_ACTIVE_VERSION');

    // 5. Wrong recordingId -> rejected
    const wrongRec = await runStep1B({ ...validBaseMeta, recordingId: 'rec_other' });
    assert.equal(wrongRec.outcome, 'permanent_failure');
    assert.equal(wrongRec.errorCode, 'CONFLICTING_ACTIVE_VERSION');

    // 6. Missing transcriptionAttemptId -> rejected
    const incompleteProvenance = await runStep1B({
      ...validBaseMeta,
      transcriptionAttemptId: undefined,
    });
    assert.equal(incompleteProvenance.outcome, 'permanent_failure');
    assert.equal(
      incompleteProvenance.errorCode,
      'INCOMPLETE_PUBLICATION_PROVENANCE',
    );

    // 7. Valid legacy metadata (published: undefined) -> accepted
    const legacyMeta = { ...validBaseMeta };
    delete (legacyMeta as any).published;
    const legacyOk = await runStep1B(legacyMeta);
    assert.equal(legacyOk.outcome, 'completed');
    assert.equal(legacyOk.result?.alreadyPublished, true);

    // 8. Valid current metadata (published: true) + repeated idempotent recovery -> accepted
    const currentOk1 = await runStep1B(validBaseMeta);
    const currentOk2 = await runStep1B(validBaseMeta);
    assert.equal(currentOk1.outcome, 'completed');
    assert.equal(currentOk2.outcome, 'completed');
    assert.deepEqual(currentOk1.result, currentOk2.result);
  });
});
