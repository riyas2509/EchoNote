import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import http from 'node:http';
import {
  uploadDurableAudioOnly,
  uploadAndEnqueueDurableIngestion,
  DurableUploadClientError,
} from '../services/durableUploadClient.js';
import { uploadAudioToStorage } from '../services/recordingService.js';
import { registerDurableUploadRoutes } from '../lib/durableUploadRoutes.js';
import type {
  UploadAuthorizationAdapter,
  UploadPersistenceAdapter,
  UploadTransactionContext,
} from '../lib/uploadSessionService.js';

async function runTests() {
  console.log('Running WS3-STEP-03 Batch 3.4 Legacy Direct Upload Cutover Tests...');

  // 1. Legacy direct upload helper is retired and fails closed
  await assert.rejects(
    () => uploadAudioToStorage(new Blob(['abc'], { type: 'audio/mp3' }), 'user_1', 'rec_1', 'test.mp3'),
    /LEGACY_DIRECT_UPLOAD_RETIRED/
  );
  console.log('  PASS: 1. Legacy uploadAudioToStorage fails closed with LEGACY_DIRECT_UPLOAD_RETIRED');

  // 2. Source-level cutover verification: no active direct Firebase Storage calls in AudioToTextView / TextToAudioView
  const audioToTextSrc = fs.readFileSync(path.resolve('components/AudioToTextView.tsx'), 'utf8');
  const textToAudioSrc = fs.readFileSync(path.resolve('components/TextToAudioView.tsx'), 'utf8');
  const recordingServiceSrc = fs.readFileSync(path.resolve('services/recordingService.ts'), 'utf8');

  assert.equal(audioToTextSrc.includes('uploadAudioToStorage'), false, 'AudioToTextView must not reference uploadAudioToStorage');
  assert.equal(textToAudioSrc.includes('uploadAudioToStorage'), false, 'TextToAudioView must not reference uploadAudioToStorage');
  assert.equal(audioToTextSrc.includes('isDurableUploadIngestionEnabled()'), false, 'AudioToTextView must not gate logged-in durable upload behind feature flag');
  assert.equal(recordingServiceSrc.includes('uploadBytesResumable'), false, 'recordingService must not import/use uploadBytesResumable');
  assert.ok(audioToTextSrc.includes("startsWith('blob:')"), 'AudioToTextView must reject ephemeral blob: URLs for logged-in recordings');
  assert.ok(textToAudioSrc.includes('uploadDurableAudioOnly('), 'TextToAudioView must use uploadDurableAudioOnly');
  assert.ok(textToAudioSrc.includes('URL.revokeObjectURL('), 'TextToAudioView must revoke temporary object URLs');
  console.log('  PASS: 2. Static cutover invariants verified across AudioToTextView, TextToAudioView, and recordingService');

  // 3. uploadDurableAudioOnly passes skipIngestionJob: true and preserves TTS metadata
  const calls: Array<{ url: string; body: any }> = [];
  let uploadedContentType = '';
  const ttsBlob = new Blob(['fake-mp3-bytes'], { type: 'audio/mpeg' });
  const ttsResult = await uploadDurableAudioOnly({
    file: ttsBlob,
    fileName: 'synthesis_abc123.mp3',
    mimeType: 'audio/mpeg',
    projectId: 'proj_1',
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      calls.push({ url, body: parsed });
      if (url.endsWith('/initiate')) {
        return new Response(
          JSON.stringify({
            sessionId: 'sess_tts_1',
            recordingId: 'rec_tts_1',
            state: 'uploading',
            uploadUrl: 'https://storage.googleapis.com/upload/fake-session',
            expectedMimeType: 'audio/mpeg',
          }),
          { status: 201 }
        );
      }
      return new Response(
        JSON.stringify({
          recordingId: 'rec_tts_1',
          sessionId: 'sess_tts_1',
          state: 'verified',
          deduplicated: false,
          idempotentReplay: false,
          jobId: null,
          jobStatus: 'skipped_storage_only',
          taskEnqueued: false,
          audioUrl: '/api/recordings/rec_tts_1/audio',
        }),
        { status: 200 }
      );
    },
    uploadImpl: async ({ contentType }) => {
      uploadedContentType = contentType;
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.fileName, 'synthesis_abc123.mp3');
  assert.equal(calls[0].body.mimeType, 'audio/mpeg');
  assert.equal(calls[0].body.projectId, 'proj_1');
  assert.equal(calls[0].body.skipIngestionJob, true);
  assert.equal(calls[1].body.skipIngestionJob, true);
  assert.equal(uploadedContentType, 'audio/mpeg');
  assert.equal(ttsResult.recordingId, 'rec_tts_1');
  assert.equal(ttsResult.taskEnqueued, false);
  assert.equal(ttsResult.audioUrl, '/api/recordings/rec_tts_1/audio');
  console.log('  PASS: 3. uploadDurableAudioOnly preserves TTS metadata and skipIngestionJob contract');

  // 4. Failed initiation, transfer, and finalization throw DurableUploadClientError with stage
  await assert.rejects(
    () =>
      uploadDurableAudioOnly({
        file: ttsBlob,
        fileName: 'synthesis_fail_init.mp3',
        mimeType: 'audio/mpeg',
        fetchImpl: async () => new Response(JSON.stringify({ code: 'DURABLE_UPLOAD_DISABLED', message: 'Disabled' }), { status: 503 }),
      }),
    (err: any) => err instanceof DurableUploadClientError && err.stage === 'initiate' && err.status === 503
  );

  await assert.rejects(
    () =>
      uploadAndEnqueueDurableIngestion({
        file: ttsBlob,
        fileName: 'audio_fail_transfer.webm',
        mimeType: 'audio/webm',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ sessionId: 'sess_2', state: 'uploading', uploadUrl: 'https://storage.googleapis.com/upload/s2' }),
            { status: 201 }
          ),
        uploadImpl: async () => {
          throw new Error('HTTP 500');
        },
      }),
    (err: any) => err instanceof DurableUploadClientError && err.stage === 'upload' && err.sessionId === 'sess_2'
  );

  await assert.rejects(
    () =>
      uploadDurableAudioOnly({
        file: ttsBlob,
        fileName: 'synthesis_fail_fin.mp3',
        mimeType: 'audio/mpeg',
        fetchImpl: async (url) => {
          if (url.endsWith('/initiate')) {
            return new Response(
              JSON.stringify({ sessionId: 'sess_3', state: 'uploading', uploadUrl: 'https://storage.googleapis.com/upload/s3' }),
              { status: 201 }
            );
          }
          return new Response(JSON.stringify({ code: 'GENERATION_MISMATCH', message: 'Gen mismatch' }), { status: 409 });
        },
        uploadImpl: async () => {},
      }),
    (err: any) => err instanceof DurableUploadClientError && err.stage === 'finalize' && err.status === 409
  );
  console.log('  PASS: 4. Initiation, transfer, and finalization failures fail closed with DurableUploadClientError');

  // 5. Server route /api/uploads/resumable/initiate + finalize with skipIngestionJob: true
  const sessions = new Map<string, any>();
  const idempotency = new Map<string, string>();
  const dedup = new Map<string, any>();
  const recordings = new Map<string, any>();
  const activeWriters = new Map<string, any>();

  const uploadPersistence: UploadPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      const tx: UploadTransactionContext = {
        async getSession(id) {
          const s = sessions.get(id);
          return s ? structuredClone(s) : null;
        },
        async getSessionByIdempotencyKey(scope, key) {
          const id = idempotency.get(`${scope}::${key}`);
          if (!id) return null;
          const s = sessions.get(id);
          return s ? structuredClone(s) : null;
        },
        async saveSession(s) {
          sessions.set(s.sessionId, structuredClone(s));
          idempotency.set(
            `${s.organizationId ? `org:${s.organizationId}:${s.userId}` : `user:${s.userId}`}::${s.idempotencyKey}`,
            s.sessionId
          );
        },
        async getDedupRecord(scopeKey) {
          const d = dedup.get(scopeKey);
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
  const uploadAuthAdapter: UploadAuthorizationAdapter = {
    async canAccessProject() {
      return true;
    },
    async canAccessRecording() {
      return true;
    },
  };
  const sha = await (await import('../services/durableUploadClient.js')).computeFileSha256Hex(ttsBlob);
  const shaIngest = await (await import('../services/durableUploadClient.js')).computeFileSha256Hex(new Blob(['ingest-audio-1'], { type: 'audio/webm' }));
  const jobs = new Map<string, any>();
  let trustedMetadataCallCount = 0;

  const app = express();
  app.use(express.json());
  registerDurableUploadRoutes({
    app,
    requireAuth: (req: any, _res, next) => {
      req.user = { uid: 'user_tts_1', orgId: null, orgRole: null };
      next();
    },
    isEnabled: () => true,
    verifyManualTranscriptionEntitlement: async () => ({ allowed: true }),
    resolveDependencies: () => ({
      uploadPersistence,
      uploadAuthAdapter,
      storageAdapter: {
        createResumableUploadUrl: async ({ storagePath }) => ({
          uploadUrl: `https://storage.googleapis.com/upload/mock/${encodeURIComponent(storagePath)}`,
        }),
        getTrustedObjectMetadata: async (storagePath) => {
          trustedMetadataCallCount++;
          const isTts = storagePath.endsWith('.mp3');
          return {
            exists: true,
            storagePath,
            size: isTts ? ttsBlob.size : 14,
            contentType: isTts ? 'audio/mpeg' : 'audio/webm',
            generation: '987654321',
            sha256: isTts ? sha : shaIngest,
          };
        },
      },
      ingestionPersistence: {
        async runTransaction(fn: any) {
          return fn({
            async getJob(id: string) {
              return jobs.get(id) ?? null;
            },
            async getJobBySessionId(sid: string) {
              for (const j of jobs.values()) {
                if (j.uploadSessionId === sid) return j;
              }
              return null;
            },
            async saveJob(j: any) {
              jobs.set(j.jobId, structuredClone(j));
            },
            async getRecording(id: string) {
              return recordings.get(id) ?? null;
            },
            async saveRecording(r: any) {
              recordings.set(r.id, structuredClone(r));
            },
            async getPurgeGuard() {
              return null;
            },
          });
        },
      } as any,
      queueAdapter: {
        provider: 'in_memory_mock',
        enqueueTask: async () => ({ taskId: 'mock-task', alreadyExisted: false }),
      } as any,
    }),
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Case D: Valid storage-only session + skipIngestionJob: true
    const metaBeforeD = trustedMetadataCallCount;
    const res = await uploadDurableAudioOnly({
      file: ttsBlob,
      fileName: 'synthesis_srv_1.mp3',
      mimeType: 'audio/mpeg',
      fetchImpl: (url, init) => fetch(`${baseUrl}${url}`, init),
      uploadImpl: async () => {},
    });
    assert.equal(res.taskEnqueued, false);
    assert.equal(res.jobId, null);
    assert.equal(res.jobStatus, 'skipped_storage_only');
    assert.ok(res.recordingId);
    assert.equal(res.audioUrl, `/api/recordings/${res.recordingId}/audio`);
    assert.equal(trustedMetadataCallCount, metaBeforeD + 1);
    assert.equal(jobs.size, 0, 'Storage-only finalize must not create an ingestion job');

    const savedRec = await uploadPersistence.runTransaction((tx) => tx.getRecording(res.recordingId));
    assert.ok(savedRec, 'Recording metadata must be published after finalize');
    assert.equal(savedRec.storageGeneration, '987654321');
    assert.ok(savedRec.lifecycleId, 'lifecycleId must be assigned');

    // Case F1: Idempotent replay with matching storage-only purpose succeeds without extra GCS metadata check
    const replaySameStorage = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: res.sessionId, skipIngestionJob: true }),
    });
    assert.equal(replaySameStorage.status, 200);
    const replaySameJson = (await replaySameStorage.json()) as any;
    assert.equal(replaySameJson.idempotentReplay, true);
    assert.equal(replaySameJson.recordingId, res.recordingId);
    assert.equal(trustedMetadataCallCount, metaBeforeD + 1);

    // Case F2: Mismatched-purpose replay on already-finalized storage-only session is rejected (400 UPLOAD_PURPOSE_MISMATCH)
    const replayMismatchStorage = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: res.sessionId }),
    });
    assert.equal(replayMismatchStorage.status, 400);
    assert.equal(((await replayMismatchStorage.json()) as any).code, 'UPLOAD_PURPOSE_MISMATCH');
    assert.equal(jobs.size, 0);

    // Case A: Ingestion-enabled session + skipIngestionJob: true -> 400 UPLOAD_PURPOSE_MISMATCH, zero mutations
    const initIngest = await fetch(`${baseUrl}/api/uploads/resumable/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'audio_tx_1.webm',
        mimeType: 'audio/webm',
        fileSize: 14,
        sha256: shaIngest,
        idempotencyKey: 'upl_tx_mismatch_test_1',
      }),
    });
    assert.equal(initIngest.status, 201);
    const initIngestJson = (await initIngest.json()) as any;
    const metaBeforeA = trustedMetadataCallCount;
    const recCountBeforeA = recordings.size;

    const finMismatchA = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: initIngestJson.sessionId, skipIngestionJob: true }),
    });
    assert.equal(finMismatchA.status, 400);
    assert.equal(((await finMismatchA.json()) as any).code, 'UPLOAD_PURPOSE_MISMATCH');
    assert.equal(trustedMetadataCallCount, metaBeforeA, 'Mismatch must not verify GCS object');
    assert.equal(recordings.size, recCountBeforeA, 'Mismatch must not publish recording metadata');
    assert.equal(jobs.size, 0, 'Mismatch must not create ingestion job');
    assert.equal(sessions.get(initIngestJson.sessionId)?.state, 'uploading', 'Session must remain in pre-finalization state');

    // Case E: Valid ingestion-enabled session + omitted skipIngestionJob -> succeeds & creates ingestion job
    const finValidE = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: initIngestJson.sessionId }),
    });
    assert.equal(finValidE.status, 200);
    const finValidEJson = (await finValidE.json()) as any;
    assert.equal(finValidEJson.taskEnqueued, true);
    assert.ok(finValidEJson.jobId);
    assert.equal(jobs.size, 1);

    // Case F3: Mismatched-purpose replay on already-finalized ingestion session (skipIngestionJob: true) -> 400 UPLOAD_PURPOSE_MISMATCH
    const replayMismatchIngest = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: initIngestJson.sessionId, skipIngestionJob: true }),
    });
    assert.equal(replayMismatchIngest.status, 400);
    assert.equal(((await replayMismatchIngest.json()) as any).code, 'UPLOAD_PURPOSE_MISMATCH');

    // Cases B & C: Storage-only session finalized with skipIngestionJob: false OR omitted -> 400 UPLOAD_PURPOSE_MISMATCH, zero mutations
    const initStorageOnly = await fetch(`${baseUrl}/api/uploads/resumable/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'synthesis_mismatch_bc.mp3',
        mimeType: 'audio/mpeg',
        fileSize: ttsBlob.size,
        sha256: sha,
        idempotencyKey: 'upl_storage_mismatch_bc_1',
        skipIngestionJob: true,
      }),
    });
    assert.equal(initStorageOnly.status, 201);
    const initStorageJson = (await initStorageOnly.json()) as any;
    const metaBeforeBC = trustedMetadataCallCount;
    const recCountBeforeBC = recordings.size;

    const finMismatchB = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: initStorageJson.sessionId, skipIngestionJob: false }),
    });
    assert.equal(finMismatchB.status, 400);
    assert.equal(((await finMismatchB.json()) as any).code, 'UPLOAD_PURPOSE_MISMATCH');

    const finMismatchC = await fetch(`${baseUrl}/api/uploads/resumable/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: initStorageJson.sessionId }),
    });
    assert.equal(finMismatchC.status, 400);
    assert.equal(((await finMismatchC.json()) as any).code, 'UPLOAD_PURPOSE_MISMATCH');

    assert.equal(trustedMetadataCallCount, metaBeforeBC, 'Cases B & C must not verify GCS object');
    assert.equal(recordings.size, recCountBeforeBC, 'Cases B & C must not publish recording metadata');
    assert.equal(jobs.size, 1, 'Cases B & C must not create extra ingestion jobs');
    assert.equal(sessions.get(initStorageJson.sessionId)?.state, 'uploading', 'Storage-only session must remain in pre-finalization state');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log('  PASS: 5. Server durable upload route verifies generation, publishes lifecycle-bound metadata, and skips ingestion job for TTS/storage-only');

  console.log('\nAll Batch 3.4 cutover tests passed!');
}

runTests().catch((err) => {
  console.error('Batch 3.4 test failed:', err);
  process.exit(1);
});
