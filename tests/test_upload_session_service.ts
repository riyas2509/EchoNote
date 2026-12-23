import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  UploadSessionError,
  finalizeResumableUpload,
  initiateResumableUpload,
  transitionUploadSessionState,
  type ResumableStorageAdapter,
  type TrustedStorageObjectMetadata,
  type UploadAuthorizationAdapter,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService';
import type { RetentionActorContext } from '../lib/retentionPolicyService';
import { resolveTranscriptForRead } from '../lib/transcriptChunkService';
import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  UploadSessionRecord,
} from '../types';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

class InMemoryUploadHarness {
  sessions = new Map<string, UploadSessionRecord>();
  idempotencyIndex = new Map<string, string>();
  dedupIndex = new Map<string, ContentDedupIndexRecord>();
  recordings = new Map<string, AudioToTextRecord>();
  storageObjects = new Map<string, TrustedStorageObjectMetadata>();
  projectAcl = new Set<string>(); // `${uid}:${orgId ?? 'personal'}:${projectId}`
  recordingAcl = new Set<string>(); // `${uid}:${recordingId}`
  idSeq = 0;

  nextId = () => `id-${++this.idSeq}`;

  authAdapter: UploadAuthorizationAdapter = {
    canAccessProject: async (actor, projectId, organizationId) =>
      this.projectAcl.has(`${actor.uid}:${organizationId ?? 'personal'}:${projectId}`),
    canAccessRecording: async (actor, recordingId) => {
      if (this.recordingAcl.has(`${actor.uid}:${recordingId}`)) return true;
      const rec = this.recordings.get(recordingId);
      return Boolean(rec && rec.userId === actor.uid);
    },
  };

  storageAdapter: ResumableStorageAdapter = {
    createResumableUploadUrl: async ({ storagePath, expiresAt }) => ({
      uploadUrl: `https://storage.local/resumable?path=${encodeURIComponent(storagePath)}&exp=${encodeURIComponent(expiresAt)}`,
    }),
    getTrustedObjectMetadata: async (storagePath) => this.storageObjects.get(storagePath) ?? null,
  };

  // Serializes transactions deterministically to simulate atomic Firestore transactions
  private activeWriters = new Map<string, any>();
  private txChain: Promise<unknown> = Promise.resolve();

  persistence: UploadPersistenceAdapter = {
    runTransaction: async <T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> => {
      const run = this.txChain.then(async () => {
        const tx: UploadTransactionContext = {
          getSession: async (sessionId) => {
            const s = this.sessions.get(sessionId);
            return s ? structuredClone(s) : null;
          },
          getSessionByIdempotencyKey: async (actorScopeKey, idempotencyKey) => {
            const sid = this.idempotencyIndex.get(`${actorScopeKey}:${idempotencyKey}`);
            if (!sid) return null;
            const s = this.sessions.get(sid);
            return s ? structuredClone(s) : null;
          },
          saveSession: async (session) => {
            this.sessions.set(session.sessionId, structuredClone(session));
            const actorScopeKey = session.organizationId
              ? `org:${session.organizationId}:${session.userId}`
              : `user:${session.userId}`;
            this.idempotencyIndex.set(
              `${actorScopeKey}:${session.idempotencyKey}`,
              session.sessionId
            );
          },
          getDedupRecord: async (scopeKey) => {
            const d = this.dedupIndex.get(scopeKey);
            return d ? structuredClone(d) : null;
          },
          createDedupRecordIfAbsent: async (record) => {
            if (this.dedupIndex.has(record.scopeKey)) {
              return { created: false };
            }
            this.dedupIndex.set(record.scopeKey, structuredClone(record));
            return { created: true };
          },
          getRecording: async (recordingId) => {
            const r = this.recordings.get(recordingId);
            return r ? structuredClone(r) : null;
          },
          saveRecording: async (recording) => {
            this.recordings.set(recording.id, structuredClone(recording));
          },
          getPurgeGuard: async () => null,
          getActiveWriter: async (recId, wId) => {
            const w = this.activeWriters.get(`${recId}::${wId}`);
            return w ? structuredClone(w) : null;
          },
          saveActiveWriter: async (w) => {
            this.activeWriters.set(`${w.recordingId}::${w.writerId}`, structuredClone(w));
          },
        };
        return fn(tx);
      });
      this.txChain = run.catch(() => undefined);
      return run;
    },
  };
}

const actorOrg1A: RetentionActorContext = { uid: 'user-a', orgId: 'org-1', orgRole: 'member' };
const actorOrg1B: RetentionActorContext = { uid: 'user-b', orgId: 'org-1', orgRole: 'member' };
const actorOrg2A: RetentionActorContext = { uid: 'user-c', orgId: 'org-2', orgRole: 'member' };
const actorPersonal: RetentionActorContext = { uid: 'user-a' };

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

async function run() {
  console.log('Running Step 2.1.3 Upload Session & Deduplication Tests...');

  await test('1. Authenticated upload initiation creates uploading session and server path', async () => {
    const h = new InMemoryUploadHarness();
    h.projectAcl.add('user-a:org-1:proj-1');
    const res = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'meeting.webm',
        mimeType: 'audio/webm;codecs=opus',
        fileSize: 1024,
        sha256: SHA_A,
        projectId: 'proj-1',
        idempotencyKey: 'idem-1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z' },
    });
    assert.equal(res.idempotentReplay, false);
    assert.equal(res.session.state, 'uploading');
    assert.equal(res.session.organizationId, 'org-1');
    assert.equal(res.session.expectedMimeType, 'audio/webm');
    assert.ok(res.session.storagePath.startsWith('orgs/org-1/recordings/'));
    assert.ok(res.uploadUrl.includes(encodeURIComponent(res.session.storagePath)));
  });

  await test('2. Unauthenticated initiation is rejected', async () => {
    const h = new InMemoryUploadHarness();
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: null,
          input: {
            fileName: 'a.webm',
            mimeType: 'audio/webm',
            fileSize: 100,
            sha256: SHA_A,
            idempotencyKey: 'k1',
          },
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'UNAUTHENTICATED'
    );
  });

  await test('3. Cross-tenant and unauthorized-project initiation are rejected', async () => {
    const h = new InMemoryUploadHarness();
    h.projectAcl.add('user-a:org-1:proj-1');
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: actorOrg2A,
          input: {
            fileName: 'a.webm',
            mimeType: 'audio/webm',
            fileSize: 100,
            sha256: SHA_A,
            projectId: 'proj-1',
            idempotencyKey: 'k1',
          },
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'PROJECT_FORBIDDEN'
    );
  });

  await test('4. Invalid MIME and oversized file (>100 MB) are rejected', async () => {
    const h = new InMemoryUploadHarness();
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: actorOrg1A,
          input: {
            fileName: 'bad.exe',
            mimeType: 'application/x-msdownload',
            fileSize: 100,
            sha256: SHA_A,
            idempotencyKey: 'k1',
          },
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'INVALID_MIME_TYPE'
    );

    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: actorOrg1A,
          input: {
            fileName: 'huge.wav',
            mimeType: 'audio/wav',
            fileSize: DEFAULT_MAX_UPLOAD_BYTES + 1,
            sha256: SHA_A,
            idempotencyKey: 'k2',
          },
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'FILE_TOO_LARGE'
    );
  });

  await test('5. Server-generated storage path enforcement rejects path traversal / client paths', async () => {
    const h = new InMemoryUploadHarness();
    const res = await initiateResumableUpload({
      actor: actorPersonal,
      input: {
        fileName: '../../etc/passwd.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 512,
        sha256: SHA_A,
        idempotencyKey: 'k-path',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    assert.ok(res.session.storagePath.startsWith('recordings/user-a/'));
    assert.equal(res.session.storagePath.includes('..'), false);
  });

  await test('6. Idempotent initiation returns existing session without duplicating', async () => {
    const h = new InMemoryUploadHarness();
    const first = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'call.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        sha256: SHA_A,
        idempotencyKey: 'idem-same',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    const second = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'call.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        sha256: SHA_A,
        idempotencyKey: 'idem-same',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    assert.equal(first.idempotentReplay, false);
    assert.equal(second.idempotentReplay, true);
    assert.equal(first.session.sessionId, second.session.sessionId);
    assert.equal(h.sessions.size, 1);
  });

  await test('7. Upload session expiration rejects finalization and marks expired', async () => {
    const h = new InMemoryUploadHarness();
    const init = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'call.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        sha256: SHA_A,
        idempotencyKey: 'idem-exp',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z', sessionTtlMs: 60_000 },
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1A,
          sessionId: init.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
          now: '2026-05-01T00:05:00.000Z',
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'SESSION_EXPIRED'
    );
    assert.equal(h.sessions.get(init.session.sessionId)?.state, 'expired');
  });

  await test('8. Finalization with valid trusted object metadata creates canonical recording', async () => {
    const h = new InMemoryUploadHarness();
    const init = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'call.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        sha256: SHA_A,
        idempotencyKey: 'idem-ok',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z' },
    });
    h.storageObjects.set(init.session.storagePath, {
      exists: true,
      storagePath: init.session.storagePath,
      size: 2048,
      contentType: 'audio/mpeg',
      generation: '1700001',
      sha256: SHA_A,
    });
    const fin = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: init.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      expectedGeneration: '1700001',
      now: '2026-05-01T00:01:00.000Z',
    });
    assert.equal(fin.deduplicated, false);
    assert.equal(fin.session.state, 'verified');
    assert.equal(fin.session.verifiedGeneration, '1700001');
    assert.equal(fin.recording.storageGeneration, '1700001');
    assert.equal(fin.recording.schemaVersion, 2);
    assert.equal(fin.recording.transcriptStorageMode, 'inline_v1');
    assert.equal(fin.recording.activeTranscriptVersion, undefined);
    assert.deepEqual(fin.recording.transcript, []);
    const dualRead = resolveTranscriptForRead({ recording: fin.recording });
    assert.equal(dualRead.source, 'legacy_inline');
    assert.deepEqual(dualRead.segments, []);
    assert.equal(Object.prototype.hasOwnProperty.call(fin.recording, 'projectId'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(fin.recording, 'projectIds'), false);
    const persistedNoProject = h.recordings.get(fin.recording.id)!;
    assert.equal(Object.prototype.hasOwnProperty.call(persistedNoProject, 'projectId'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(persistedNoProject, 'projectIds'), false);
  });

  await test('8b. Finalization with valid project association retains projectId and projectIds', async () => {
    const h = new InMemoryUploadHarness();
    h.projectAcl.add('user-a:org-1:proj-alpha');
    const init = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'project-call.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        sha256: SHA_A,
        projectId: 'proj-alpha',
        idempotencyKey: 'idem-proj-ok',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z' },
    });
    h.storageObjects.set(init.session.storagePath, {
      exists: true,
      storagePath: init.session.storagePath,
      size: 2048,
      contentType: 'audio/mpeg',
      generation: '1700002',
      sha256: SHA_A,
    });
    const fin = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: init.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      expectedGeneration: '1700002',
      now: '2026-05-01T00:01:00.000Z',
    });
    assert.equal(fin.deduplicated, false);
    assert.equal(fin.session.state, 'verified');
    assert.equal(fin.recording.projectId, 'proj-alpha');
    assert.deepEqual(fin.recording.projectIds, ['proj-alpha']);
    assert.equal(Object.prototype.hasOwnProperty.call(fin.recording, 'projectId'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(fin.recording, 'projectIds'), true);
    const persisted = h.recordings.get(fin.recording.id)!;
    assert.equal(persisted.projectId, 'proj-alpha');
    assert.deepEqual(persisted.projectIds, ['proj-alpha']);
  });

  await test('9, 10, 11. Missing object, size/checksum mismatch, and wrong generation are rejected', async () => {
    const h = new InMemoryUploadHarness();
    const makeSession = async (key: string) =>
      initiateResumableUpload({
        actor: actorOrg1A,
        input: {
          fileName: 'a.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1000,
          sha256: SHA_A,
          idempotencyKey: key,
        },
        authAdapter: h.authAdapter,
        storageAdapter: h.storageAdapter,
        persistence: h.persistence,
        options: { idGenerator: h.nextId },
      });

    // 9. Missing object
    const sMissing = await makeSession('missing');
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1A,
          sessionId: sMissing.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'OBJECT_NOT_FOUND'
    );

    // 10a. Size mismatch
    const sSize = await makeSession('size');
    h.storageObjects.set(sSize.session.storagePath, {
      exists: true,
      storagePath: sSize.session.storagePath,
      size: 999,
      contentType: 'audio/mpeg',
      generation: '1',
      sha256: SHA_A,
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1A,
          sessionId: sSize.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'SIZE_MISMATCH'
    );

    // 10b. Checksum mismatch
    const sSha = await makeSession('sha');
    h.storageObjects.set(sSha.session.storagePath, {
      exists: true,
      storagePath: sSha.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: '1',
      sha256: SHA_B,
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1A,
          sessionId: sSha.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'CHECKSUM_MISMATCH'
    );

    // 11. Wrong object generation
    const sGen = await makeSession('gen');
    h.storageObjects.set(sGen.session.storagePath, {
      exists: true,
      storagePath: sGen.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: '999',
      sha256: SHA_A,
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1A,
          sessionId: sGen.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
          expectedGeneration: '111',
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'GENERATION_MISMATCH'
    );
  });

  await test('12. Client metadata tampering is rejected on initiation and finalization', async () => {
    const h = new InMemoryUploadHarness();
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: actorOrg1A,
          input: {
            fileName: 'a.mp3',
            mimeType: 'audio/mpeg',
            fileSize: 1000,
            sha256: SHA_A,
            idempotencyKey: 'tamp-1',
            storagePath: 'orgs/other/hijack.mp3',
          },
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'TAMPERED_CLIENT_METADATA'
    );

    const ok = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'a.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'tamp-2',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1A,
          sessionId: ok.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
          clientPayload: { verifiedGeneration: 'forged-gen' },
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'TAMPERED_CLIENT_METADATA'
    );
  });

  await test('13. Repeated finalization is idempotent', async () => {
    const h = new InMemoryUploadHarness();
    const init = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'a.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'rep-fin',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(init.session.storagePath, {
      exists: true,
      storagePath: init.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: '10',
      sha256: SHA_A,
    });
    const fin1 = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: init.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });
    const fin2 = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: init.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(fin1.idempotentReplay, false);
    assert.equal(fin2.idempotentReplay, true);
    assert.equal(fin1.recording.id, fin2.recording.id);
  });

  await test('14, 15, 16, 18, 19. Org & user deduplication, cross-tenant isolation, ACL check, and non-destructive canonical linking', async () => {
    const h = new InMemoryUploadHarness();
    // Upload 1 in org-1 by user-a
    const u1 = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'orig.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'o1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(u1.session.storagePath, {
      exists: true,
      storagePath: u1.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-canon',
      sha256: SHA_A,
    });
    const fin1 = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: u1.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });

    // 18. User-b in org-1 without ACL to canonical recording is rejected
    const u2 = await initiateResumableUpload({
      actor: actorOrg1B,
      input: {
        fileName: 'dup.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'o2',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(u2.session.storagePath, {
      exists: true,
      storagePath: u2.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-dup',
      sha256: SHA_A,
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: actorOrg1B,
          sessionId: u2.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: h.persistence,
        }),
      (e: unknown) => e instanceof UploadSessionError && e.code === 'CANONICAL_ACCESS_DENIED'
    );

    // 14 & 19. Grant ACL to user-b -> duplicate_linked without overwriting canonical audio/generation
    h.recordingAcl.add(`user-b:${fin1.recording.id}`);
    const fin2 = await finalizeResumableUpload({
      actor: actorOrg1B,
      sessionId: u2.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(fin2.deduplicated, true);
    assert.equal(fin2.session.state, 'duplicate_linked');
    assert.equal(fin2.recording.id, fin1.recording.id);
    assert.equal(h.recordings.get(fin1.recording.id)?.storagePath, u1.session.storagePath);
    assert.equal(h.recordings.get(fin1.recording.id)?.storageGeneration, 'gen-canon');

    // 16. Same SHA in org-2 creates its own canonical recording (cross-tenant isolation)
    const uOrg2 = await initiateResumableUpload({
      actor: actorOrg2A,
      input: {
        fileName: 'org2.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'o3',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(uOrg2.session.storagePath, {
      exists: true,
      storagePath: uOrg2.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-org2',
      sha256: SHA_A,
    });
    const finOrg2 = await finalizeResumableUpload({
      actor: actorOrg2A,
      sessionId: uOrg2.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(finOrg2.deduplicated, false);
    assert.notEqual(finOrg2.recording.id, fin1.recording.id);

    // 15. Personal scope for user-a does NOT deduplicate with org-1 scope, but DOES deduplicate within personal scope
    const uPers1 = await initiateResumableUpload({
      actor: actorPersonal,
      input: {
        fileName: 'pers1.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'p1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(uPers1.session.storagePath, {
      exists: true,
      storagePath: uPers1.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-p1',
      sha256: SHA_A,
    });
    const finPers1 = await finalizeResumableUpload({
      actor: actorPersonal,
      sessionId: uPers1.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(finPers1.deduplicated, false);

    const uPers2 = await initiateResumableUpload({
      actor: actorPersonal,
      input: {
        fileName: 'pers2.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'p2',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(uPers2.session.storagePath, {
      exists: true,
      storagePath: uPers2.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-p2',
      sha256: SHA_A,
    });
    const finPers2 = await finalizeResumableUpload({
      actor: actorPersonal,
      sessionId: uPers2.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(finPers2.deduplicated, true);
    assert.equal(finPers2.recording.id, finPers1.recording.id);
  });

  await test('17. Concurrent duplicate requests create only one canonical recording', async () => {
    const h = new InMemoryUploadHarness();
    const s1 = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'c1.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'c1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    const s2 = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'c2.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'c2',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(s1.session.storagePath, {
      exists: true,
      storagePath: s1.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'g1',
      sha256: SHA_A,
    });
    h.storageObjects.set(s2.session.storagePath, {
      exists: true,
      storagePath: s2.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'g2',
      sha256: SHA_A,
    });

    const [r1, r2] = await Promise.all([
      finalizeResumableUpload({
        actor: actorOrg1A,
        sessionId: s1.session.sessionId,
        authAdapter: h.authAdapter,
        storageAdapter: h.storageAdapter,
        persistence: h.persistence,
      }),
      finalizeResumableUpload({
        actor: actorOrg1A,
        sessionId: s2.session.sessionId,
        authAdapter: h.authAdapter,
        storageAdapter: h.storageAdapter,
        persistence: h.persistence,
      }),
    ]);

    assert.equal(h.recordings.size, 1);
    assert.equal(r1.recording.id, r2.recording.id);
    assert.equal([r1.deduplicated, r2.deduplicated].filter(Boolean).length, 1);
  });

  await test('20. Failed session can recover on retry; expired session allows new session with same idempotencyKey', async () => {
    const h = new InMemoryUploadHarness();
    const init = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'rec.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'recover-1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z', sessionTtlMs: 60_000 },
    });

    // Fail once because object is missing
    await assert.rejects(() =>
      finalizeResumableUpload({
        actor: actorOrg1A,
        sessionId: init.session.sessionId,
        authAdapter: h.authAdapter,
        storageAdapter: h.storageAdapter,
        persistence: h.persistence,
        now: '2026-05-01T00:00:10.000Z',
      })
    );
    assert.equal(h.sessions.get(init.session.sessionId)?.state, 'failed');

    // Upload completes, retry finalization recovers to verified -> queued -> completed
    h.storageObjects.set(init.session.storagePath, {
      exists: true,
      storagePath: init.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-ok',
      sha256: SHA_A,
    });
    const recovered = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: init.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      now: '2026-05-01T00:00:20.000Z',
    });
    assert.equal(recovered.session.state, 'verified');
    const queued = transitionUploadSessionState(
      recovered.session,
      'queued',
      '2026-05-01T00:00:21.000Z'
    );
    const completed = transitionUploadSessionState(
      queued,
      'completed',
      '2026-05-01T00:00:25.000Z',
      { completedAt: '2026-05-01T00:00:25.000Z' }
    );
    assert.equal(completed.state, 'completed');

    // Expired session recovery: re-initiating with same idempotencyKey creates a fresh session
    const expInit = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'exp.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_B,
        idempotencyKey: 'recover-exp',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z', sessionTtlMs: 1000 },
    });
    await assert.rejects(() =>
      finalizeResumableUpload({
        actor: actorOrg1A,
        sessionId: expInit.session.sessionId,
        authAdapter: h.authAdapter,
        storageAdapter: h.storageAdapter,
        persistence: h.persistence,
        now: '2026-05-01T00:01:00.000Z',
      })
    );
    const freshAfterExpiry = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'exp.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_B,
        idempotencyKey: 'recover-exp',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:02:00.000Z' },
    });
    assert.notEqual(freshAfterExpiry.session.sessionId, expInit.session.sessionId);
    assert.equal(freshAfterExpiry.session.state, 'uploading');
  });

  await test('21. Step 2.1.3A: Uniqueness race recovery links losing upload to winner without creating duplicate canonical recording', async () => {
    const h = new InMemoryUploadHarness();
    // Pre-seed a winning canonical recording in org-1
    const winnerInit = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'winner.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'race-win',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(winnerInit.session.storagePath, {
      exists: true,
      storagePath: winnerInit.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-winner',
      sha256: SHA_A,
    });
    const winnerFin = await finalizeResumableUpload({
      actor: actorOrg1A,
      sessionId: winnerInit.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
    });

    // Loser session initiated by user-b (with ACL to winner)
    h.recordingAcl.add(`user-b:${winnerFin.recording.id}`);
    const loserInit = await initiateResumableUpload({
      actor: actorOrg1B,
      input: {
        fileName: 'loser.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        sha256: SHA_A,
        idempotencyKey: 'race-lose',
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId },
    });
    h.storageObjects.set(loserInit.session.storagePath, {
      exists: true,
      storagePath: loserInit.session.storagePath,
      size: 1000,
      contentType: 'audio/mpeg',
      generation: 'gen-loser',
      sha256: SHA_A,
    });

    // Simulate a true read-before-write race: first tx sees getDedupRecord -> null, then createDedupRecordIfAbsent -> created: false
    let simulateStaleRead = true;
    const racingPersistence: UploadPersistenceAdapter = {
      runTransaction: (fn) =>
        h.persistence.runTransaction(async (tx) => {
          const wrappedTx: UploadTransactionContext = {
            ...tx,
            getDedupRecord: async (scopeKey) => {
              if (simulateStaleRead) {
                simulateStaleRead = false;
                return null;
              }
              return tx.getDedupRecord(scopeKey);
            },
          };
          return fn(wrappedTx);
        }),
    };

    const loserFin = await finalizeResumableUpload({
      actor: actorOrg1B,
      sessionId: loserInit.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: racingPersistence,
    });

    assert.equal(loserFin.deduplicated, true);
    assert.equal(loserFin.session.state, 'duplicate_linked');
    assert.equal(loserFin.session.linkedCanonicalRecordingId, winnerFin.recording.id);
    assert.equal(loserFin.recording.id, winnerFin.recording.id);
    assert.equal(h.recordings.size, 1);
    assert.equal(h.recordings.get(winnerFin.recording.id)?.storagePath, winnerInit.session.storagePath);
    assert.equal(h.recordings.get(winnerFin.recording.id)?.storageGeneration, 'gen-winner');
  });

  await test('22. Failed session does not replay during new initiation; creates fresh replacement session under same idempotencyKey', async () => {
    const h = new InMemoryUploadHarness();
    const actorScopeKey = 'org:org-1:user-a';
    const idemKey = 'failed-recovery-key-1';

    // 1. Initiate initial session
    const init1 = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'failed_recording.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2000,
        sha256: SHA_A,
        idempotencyKey: idemKey,
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:00.000Z' },
    });
    assert.equal(init1.session.state, 'uploading');
    const firstSessionId = init1.session.sessionId;
    const firstStoragePath = init1.session.storagePath;

    // 2. Transition or fail session
    await assert.rejects(() =>
      finalizeResumableUpload({
        actor: actorOrg1A,
        sessionId: firstSessionId,
        authAdapter: h.authAdapter,
        storageAdapter: h.storageAdapter,
        persistence: h.persistence,
        now: '2026-05-01T00:00:10.000Z',
      })
    );
    const failedSession = h.sessions.get(firstSessionId);
    assert.ok(failedSession);
    assert.equal(failedSession.state, 'failed');

    // 3. Initiate another upload with the same actor scope and idempotency key
    const init2 = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'failed_recording.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2000,
        sha256: SHA_A,
        idempotencyKey: idemKey,
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:20.000Z' },
    });

    // 4. Verify:
    // - A new session ID is created
    assert.notEqual(init2.session.sessionId, firstSessionId);
    assert.equal(init2.idempotentReplay, false);
    // - The new session is in 'uploading' state
    assert.equal(init2.session.state, 'uploading');
    // - The old session remains in 'failed' state
    assert.equal(h.sessions.get(firstSessionId)?.state, 'failed');
    // - The new session has a fresh storage path
    assert.notEqual(init2.session.storagePath, firstStoragePath);
    // - The idempotency index points to the new session
    assert.equal(h.idempotencyIndex.get(`${actorScopeKey}:${idemKey}`), init2.session.sessionId);

    // - A subsequent initiation reuses the new valid session rather than creating a third one
    const init3 = await initiateResumableUpload({
      actor: actorOrg1A,
      input: {
        fileName: 'failed_recording.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2000,
        sha256: SHA_A,
        idempotencyKey: idemKey,
      },
      authAdapter: h.authAdapter,
      storageAdapter: h.storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: h.nextId, now: '2026-05-01T00:00:30.000Z' },
    });
    assert.equal(init3.idempotentReplay, true);
    assert.equal(init3.session.sessionId, init2.session.sessionId);
    assert.equal(init3.session.storagePath, init2.session.storagePath);
  });

  await test('23. Adapter missing mandatory getPurgeGuard fails closed and persists zero upload sessions', async () => {
    const h = new InMemoryUploadHarness();
    const brokenPersistence: UploadPersistenceAdapter = {
      runTransaction: (fn) =>
        h.persistence.runTransaction(async (tx) => {
          const { getPurgeGuard: _omitted, ...rest } = tx as any;
          return fn(rest);
        }),
    };
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: actorOrg1A,
          input: {
            fileName: 'no_guard.mp3',
            mimeType: 'audio/mpeg',
            fileSize: 1024,
            sha256: SHA_A,
            idempotencyKey: 'idem-no-guard',
          },
          authAdapter: h.authAdapter,
          storageAdapter: h.storageAdapter,
          persistence: brokenPersistence,
          options: { idGenerator: h.nextId, now: '2026-05-01T00:01:00.000Z' },
        }),
      (e: any) => e?.code === 'MISSING_TRANSACTION_READ'
    );
    assert.equal(h.sessions.size, 0);
  });

  console.log(`All ${passed} Step 2.1.3 / 2.1.3A test blocks passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

