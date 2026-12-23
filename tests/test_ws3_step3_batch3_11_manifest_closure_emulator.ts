/**
 * EchoNote — Workstream 3, Step 3, Batch 3.11: Real Firestore Emulator Verification
 *
 * Verifies:
 * 1. Upload idempotency tombstones, orphaned index fail-closed, concurrent initiation serialization,
 *    and finalizeResumableUpload replay integrity checks.
 * 2. Task mirror discovery (tasks, projectTasks, projects/{pid}/tasks), deduplication by physical path,
 *    missing/conflicting/unreadable mirrors, and selective sourceDecisionId detachment.
 * 3. Zoom tombstones (ordinary completed vs valid tombstone vs malformed/surviving fields) with 0 external calls.
 * 4. Independent uploadIdempotencyIndex discovery, session cross-check, and historical orphan preservation.
 * 5. Nested ingestionJobs/{jobId}/attempts streaming pagination, distinct entryKeys, and fail-closed checks.
 *
 * Strictly isolated to local Firestore Emulator (127.0.0.1:8088, demo-echonote-test).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import {
  createFirestoreUploadAuthorizationAdapter,
  createFirestoreUploadPersistenceAdapter,
} from '../lib/monitoredSourceFactory.ts';
import {
  finalizeResumableUpload,
  initiateResumableUpload,
  isValidUploadIdempotencyIndexState,
  UploadSessionError,
  type ResumableStorageAdapter,
} from '../lib/uploadSessionService.ts';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';
import {
  classifyZoomImportJobTombstone,
  computeZoomImportJobId,
  enqueueZoomImportJob,
  importZoomRecording,
} from '../lib/zoomRecordingImportService.ts';
import {
  buildRecordingPurgeManifestInventory,
  DEFAULT_REQUIRED_MANIFEST_CATEGORIES,
  isValidPurgeManifestEntry,
  PROBEABLE_UNRESOLVED_CATEGORIES,
  PurgeManifestError,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  RECORDING_PURGE_MANIFEST_ENTRY_KEYS_SUBCOLLECTION,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
} from '../lib/recordingPurgeManifestService.ts';
import { initializeDurablePurgeExecution } from '../lib/recordingPurgeExecutionService.ts';
import { resetFirebaseAdminInstancesForTesting } from '../lib/firebaseAdmin.ts';
import type { RetentionActorContext } from '../lib/retentionPolicyService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'emu_ws3_b311_org';
const OWNER_ID = 'emu_ws3_b311_owner';
const OTHER_USER_ID = 'emu_ws3_b311_other';

const adminActor: RetentionActorContext = {
  uid: OWNER_ID,
  orgId: ORG_ID,
  orgRole: 'org_admin',
  platform_admin: true,
};

function createMockBucket(paths: string[], bucketName = 'emu-bucket') {
  const sorted = [...paths].sort();
  return {
    name: bucketName,
    file: (p: string) => ({
      exists: async () => [sorted.includes(p)],
      getMetadata: async () => [{ generation: '1001' }],
    }),
    getFiles: async (opts: { prefix: string; maxResults?: number; pageToken?: string }) => {
      const matching = sorted.filter((p) => p.startsWith(opts.prefix));
      const startIdx = opts.pageToken ? Number(opts.pageToken) : 0;
      const max = opts.maxResults ?? 100;
      const slice = matching.slice(startIdx, startIdx + max).map((name) => ({
        name,
        metadata: { generation: '1001' },
      }));
      const nextIdx = startIdx + slice.length;
      const nextQuery = nextIdx < matching.length ? { pageToken: String(nextIdx) } : undefined;
      return [slice, nextQuery];
    },
  };
}

function createStubStorageAdapter(sha256: string, size: number): ResumableStorageAdapter {
  return {
    async createResumableUploadUrl({ storagePath }) {
      return { uploadUrl: `https://storage.example.test/resumable/${encodeURIComponent(storagePath)}` };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size,
        contentType: 'audio/mp3',
        generation: '1001',
        sha256,
      };
    },
  };
}

async function seedRecordingWithLifecycle(db: any, recordingId: string, opts?: {
  userId?: string;
  organizationId?: string | null;
  projectId?: string | null;
  contentHash?: string;
  purgeState?: string;
}) {
  const lifecycleId = generateLifecycleId();
  const nowIso = new Date().toISOString();
  await db.collection('recordings').doc(recordingId).set({
    id: recordingId,
    userId: opts?.userId ?? OWNER_ID,
    organizationId: opts?.organizationId !== undefined ? opts.organizationId : ORG_ID,
    ...(opts?.projectId ? { projectId: opts.projectId } : {}),
    lifecycleId,
    fileName: `${recordingId}.mp3`,
    storagePath: `orgs/${opts?.organizationId ?? ORG_ID}/recordings/${recordingId}/${recordingId}.mp3`,
    status: 'completed',
    ...(opts?.contentHash ? { contentHash: opts.contentHash } : {}),
    ...(opts?.purgeState ? { purgeState: opts.purgeState } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  return lifecycleId;
}

async function loadAllManifestEntries(db: any, manifestId: string) {
  const pagesSnap = await db
    .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
    .doc(manifestId)
    .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
    .get();
  const entries: any[] = [];
  for (const p of pagesSnap.docs) {
    const data = p.data();
    if (Array.isArray(data.entries)) entries.push(...data.entries);
  }
  return entries;
}

async function runTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Firestore emulator JAR not found at ${DEFAULT_JAR_PATH}`);
  }

  console.log('Starting local Firestore Emulator for Batch 3.11 verification...');
  const emulator = await startLocalEmulator();
  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
  process.env.GOOGLE_CLOUD_PROJECT = DEMO_PROJECT_ID;
  process.env.GCLOUD_PROJECT = DEMO_PROJECT_ID;
  resetFirebaseAdminInstancesForTesting();

  if (admin.apps.length === 0) {
    admin.initializeApp({ projectId: DEMO_PROJECT_ID });
  }
  const db = admin.firestore();

  try {
    const uploadPersistence = createFirestoreUploadPersistenceAdapter(db);
    const uploadAuth = createFirestoreUploadAuthorizationAdapter(db);
    const shaA = 'a'.repeat(64);
    const storageAdapter = createStubStorageAdapter(shaA, 2048);

    // =========================================================================
    // 1. UPLOAD IDEMPOTENCY TOMBSTONES & REPLAY PROTECTION
    // =========================================================================
    console.log('\n[1] Testing Upload Idempotency Tombstones & Replay Protection...');

    // 1a. Purged tombstone blocks fresh session creation
    const purgedRecId = 'rec_b311_purged_1';
    const purgedLcId = generateLifecycleId();
    const actorScope = `org:${ORG_ID}:${OWNER_ID}`;
    const purgedKey = 'key_b311_purged_1';
    const purgedIdxDocId = Buffer.from(`${actorScope}:${purgedKey}`, 'utf8').toString('base64url');
    await db.collection('uploadIdempotencyIndex').doc(purgedIdxDocId).set({
      sessionId: null,
      actorScopeKey: actorScope,
      idempotencyKey: purgedKey,
      tombstoneState: 'purged_recording',
      purgedRecordingId: purgedRecId,
      purgedLifecycleId: purgedLcId,
    });
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: adminActor,
          input: {
            fileName: 'purged.mp3',
            mimeType: 'audio/mp3',
            fileSize: 2048,
            sha256: shaA,
            idempotencyKey: purgedKey,
          },
          authAdapter: uploadAuth,
          storageAdapter,
          persistence: uploadPersistence,
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
    );
    console.log('  PASS: 1a. Purged tombstone prevents fresh session creation');

    // 1b. Orphaned index without session fails closed
    const orphanKey = 'key_b311_orphan_1';
    const orphanIdxDocId = Buffer.from(`${actorScope}:${orphanKey}`, 'utf8').toString('base64url');
    await db.collection('uploadIdempotencyIndex').doc(orphanIdxDocId).set({
      sessionId: 'upl_missing_session_1',
      actorScopeKey: actorScope,
      idempotencyKey: orphanKey,
    });
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor: adminActor,
          input: {
            fileName: 'orphan.mp3',
            mimeType: 'audio/mp3',
            fileSize: 2048,
            sha256: shaA,
            idempotencyKey: orphanKey,
          },
          authAdapter: uploadAuth,
          storageAdapter,
          persistence: uploadPersistence,
        }),
      (err: any) => err instanceof UploadSessionError && err.code === 'IDEMPOTENCY_CONFLICT'
    );
    console.log('  PASS: 1b. Orphaned index without session fails closed');

    // 1c. Concurrent identical initiation requests are serialized
    const concKey = 'key_b311_concurrent_1';
    const concSha = 'b'.repeat(64);
    const [conc1, conc2] = await Promise.all([
      initiateResumableUpload({
        actor: adminActor,
        input: {
          fileName: 'concurrent.mp3',
          mimeType: 'audio/mp3',
          fileSize: 2048,
          sha256: concSha,
          idempotencyKey: concKey,
        },
        authAdapter: uploadAuth,
        storageAdapter: createStubStorageAdapter(concSha, 2048),
        persistence: uploadPersistence,
      }),
      initiateResumableUpload({
        actor: adminActor,
        input: {
          fileName: 'concurrent.mp3',
          mimeType: 'audio/mp3',
          fileSize: 2048,
          sha256: concSha,
          idempotencyKey: concKey,
        },
        authAdapter: uploadAuth,
        storageAdapter: createStubStorageAdapter(concSha, 2048),
        persistence: uploadPersistence,
      }),
    ]);
    assert.equal(conc1.session.sessionId, conc2.session.sessionId);
    assert.equal(conc1.session.recordingId, conc2.session.recordingId);
    assert.ok(conc1.idempotentReplay !== conc2.idempotentReplay, 'Exactly one replay and one fresh');
    console.log('  PASS: 1c. Concurrent identical initiation requests are serialized');

    // 1d. Valid finalization + valid replay + frozen/missing/mismatched/wrong-tenant replay rejection
    const finRes1 = await finalizeResumableUpload({
      actor: adminActor,
      sessionId: conc1.session.sessionId,
      authAdapter: uploadAuth,
      storageAdapter: createStubStorageAdapter(concSha, 2048),
      persistence: uploadPersistence,
    });
    assert.equal(finRes1.idempotentReplay, false);

    const finReplayValid = await finalizeResumableUpload({
      actor: adminActor,
      sessionId: conc1.session.sessionId,
      authAdapter: uploadAuth,
      storageAdapter: createStubStorageAdapter(concSha, 2048),
      persistence: uploadPersistence,
    });
    assert.equal(finReplayValid.idempotentReplay, true);
    assert.equal(finReplayValid.recording.id, conc1.session.recordingId);

    // Freeze recording -> replay must reject
    await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: conc1.session.recordingId,
      actorId: OWNER_ID,
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: adminActor,
          sessionId: conc1.session.sessionId,
          authAdapter: uploadAuth,
          storageAdapter: createStubStorageAdapter(concSha, 2048),
          persistence: uploadPersistence,
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
    );

    // Missing recording -> replay must reject
    const missSessId = 'upl_b311_missing_rec';
    await db.collection('uploadSessions').doc(missSessId).set({
      sessionId: missSessId,
      userId: OWNER_ID,
      organizationId: ORG_ID,
      projectId: null,
      recordingId: 'rec_does_not_exist_b311',
      recordingLifecycleId: generateLifecycleId(),
      expectedFileName: 'm.mp3',
      expectedMimeType: 'audio/mp3',
      expectedFileSize: 100,
      expectedSha256: 'c'.repeat(64),
      storagePath: `orgs/${ORG_ID}/recordings/rec_does_not_exist_b311/m.mp3`,
      idempotencyKey: 'k_miss',
      state: 'completed',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: adminActor,
          sessionId: missSessId,
          authAdapter: uploadAuth,
          storageAdapter,
          persistence: uploadPersistence,
        }),
      (err: any) => err instanceof UploadSessionError && err.code === 'CANONICAL_RECORDING_MISSING'
    );

    // Lifecycle mismatch on replay -> reject
    const mismatchRecId = 'rec_b311_lc_mismatch';
    await seedRecordingWithLifecycle(db, mismatchRecId);
    const mismatchSessId = 'upl_b311_lc_mismatch';
    await db.collection('uploadSessions').doc(mismatchSessId).set({
      sessionId: mismatchSessId,
      userId: OWNER_ID,
      organizationId: ORG_ID,
      projectId: null,
      recordingId: mismatchRecId,
      recordingLifecycleId: generateLifecycleId(),
      expectedFileName: 'm.mp3',
      expectedMimeType: 'audio/mp3',
      expectedFileSize: 100,
      expectedSha256: 'd'.repeat(64),
      storagePath: `orgs/${ORG_ID}/recordings/${mismatchRecId}/m.mp3`,
      idempotencyKey: 'k_lc',
      state: 'completed',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: adminActor,
          sessionId: mismatchSessId,
          authAdapter: uploadAuth,
          storageAdapter,
          persistence: uploadPersistence,
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_MISMATCH'
    );

    // Wrong-tenant replay -> reject
    const wrongTenantRecId = 'rec_b311_wrong_tenant';
    const wrongTenantLc = await seedRecordingWithLifecycle(db, wrongTenantRecId, {
      organizationId: 'other_org_b311',
    });
    const wrongTenantSessId = 'upl_b311_wrong_tenant';
    await db.collection('uploadSessions').doc(wrongTenantSessId).set({
      sessionId: wrongTenantSessId,
      userId: OWNER_ID,
      organizationId: ORG_ID,
      projectId: null,
      recordingId: wrongTenantRecId,
      recordingLifecycleId: wrongTenantLc,
      expectedFileName: 'm.mp3',
      expectedMimeType: 'audio/mp3',
      expectedFileSize: 100,
      expectedSha256: 'e'.repeat(64),
      storagePath: `orgs/${ORG_ID}/recordings/${wrongTenantRecId}/m.mp3`,
      idempotencyKey: 'k_wt',
      state: 'completed',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: adminActor,
          sessionId: wrongTenantSessId,
          authAdapter: uploadAuth,
          storageAdapter,
          persistence: uploadPersistence,
        }),
      (err: any) => err instanceof UploadSessionError && err.code === 'TENANT_MISMATCH'
    );
    console.log('  PASS: 1d. Valid replay works; frozen, missing, lifecycle-mismatched & wrong-tenant fail closed');

    // =========================================================================
    // 2. ZOOM TOMBSTONES
    // =========================================================================
    console.log('\n[2] Testing Zoom Import Tombstones...');

    let externalCalls = 0;
    const countingFetch = async () => {
      externalCalls += 1;
      throw new Error('EXTERNAL_FETCH_MUST_NOT_RUN');
    };
    const countingBucket = {
      file: () => ({
        save: async () => {
          externalCalls += 1;
          throw new Error('GCS_SAVE_MUST_NOT_RUN');
        },
      }),
    };

    // 2a. Ordinary completed job is NOT treated as a purge tombstone
    const ordJobId = computeZoomImportJobId('mtg_ord_1', 'uuid_ord_1', 'file_1');
    await db.collection('zoom_import_jobs').doc(ordJobId).set({
      id: ordJobId,
      meetingSessionId: 'zoom_sess_ord_1',
      externalMeetingId: 'mtg_ord_1',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      status: 'completed',
      userId: OWNER_ID,
      recordingId: 'rec_ord_1',
      storagePath: `recordings/${OWNER_ID}/rec_ord_1/audio.m4a`,
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    assert.equal(
      classifyZoomImportJobTombstone((await db.collection('zoom_import_jobs').doc(ordJobId).get()).data()).kind,
      'not_tombstone'
    );
    const ordImportRes = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_ord_1',
        meetingInstanceUuid: 'uuid_ord_1',
        recordingFiles: [{ id: 'file_1', downloadUrl: 'https://zoom.us/rec/1', fileType: 'M4A' }],
      },
      { customStorageBucket: countingBucket, customFetch: countingFetch as any }
    );
    assert.equal(ordImportRes.status, 'completed');
    assert.equal(ordImportRes.recordingId, 'rec_ord_1');
    assert.equal(externalCalls, 0);

    // 2b. Valid tombstone blocks re-import with 0 external calls
    const tombJobId = computeZoomImportJobId('mtg_tomb_1', 'uuid_tomb_1', 'file_1');
    await db.collection('zoom_import_jobs').doc(tombJobId).set({
      id: tombJobId,
      meetingSessionId: 'zoom_sess_tomb_1',
      externalMeetingId: 'mtg_tomb_1',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      status: 'completed',
      recordingPurged: true,
      userId: OWNER_ID,
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const tombEnq = await enqueueZoomImportJob(db, {
      externalMeetingId: 'mtg_tomb_1',
      meetingInstanceUuid: 'uuid_tomb_1',
      recordingFiles: [{ id: 'file_1', downloadUrl: 'https://zoom.us/rec/2', fileType: 'M4A' }],
      userId: OWNER_ID,
    });
    assert.equal(tombEnq.deduplicated, true);
    assert.equal(tombEnq.status, 'completed');
    assert.equal(tombEnq.tombstoneBlocked, true);
    const tombImp = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_tomb_1',
        meetingInstanceUuid: 'uuid_tomb_1',
        recordingFiles: [{ id: 'file_1', downloadUrl: 'https://zoom.us/rec/2', fileType: 'M4A' }],
      },
      { customStorageBucket: countingBucket, customFetch: countingFetch as any }
    );
    assert.equal(tombImp.status, 'completed');
    assert.equal(tombImp.recordingId, undefined);
    assert.equal(externalCalls, 0);

    // 2c. Malformed tombstones (surviving recordingId, surviving storagePath, bad status, non-string types) fail closed
    const badTombCases = [
      { id: 'bad_rec', status: 'completed', recordingPurged: true, recordingId: 'rec_leaked' },
      { id: 'bad_path', status: 'completed', recordingPurged: true, storagePath: 'recordings/u/r/a.m4a' },
      { id: 'bad_status', status: 'pending', recordingPurged: true },
      { id: 'bad_num', status: 'completed', recordingPurged: true, recordingId: 12345 },
      { id: 'bad_obj', status: 'completed', recordingPurged: true, storagePath: { p: 'x' } },
      { id: 'bad_arr', status: 'completed', recordingPurged: true, downloadUrl: ['https://zoom.us/x'] },
    ];
    for (const tc of badTombCases) {
      const jid = computeZoomImportJobId(tc.id, tc.id, 'f1');
      await db.collection('zoom_import_jobs').doc(jid).set({
        id: jid,
        meetingSessionId: `zoom_sess_${tc.id}`,
        externalMeetingId: tc.id,
        fileId: 'f1',
        fileType: 'M4A',
        fileExtension: 'm4a',
        userId: OWNER_ID,
        attempts: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...tc,
      });
      await assert.rejects(
        () =>
          importZoomRecording(
            db,
            {
              externalMeetingId: tc.id,
              meetingInstanceUuid: tc.id,
              recordingFiles: [{ id: 'f1', downloadUrl: 'https://zoom.us/rec/bad', fileType: 'M4A' }],
            },
            { customStorageBucket: countingBucket, customFetch: countingFetch as any }
          ),
        (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
      );
      assert.equal(externalCalls, 0);
    }
    console.log('  PASS: 2a-2c. Zoom ordinary completed, valid tombstone, and malformed tombstones verified');

    // =========================================================================
    // 3. MANIFEST CLOSURE: TASK MIRRORS, UPLOAD INDEX, INGESTION ATTEMPTS, DEDUP
    // =========================================================================
    console.log('\n[3] Testing Manifest Closure (Tasks, Upload Index, Dedup, Ingestion Attempts, Zoom, Meetings, Monitored)...');

    const fullRecId = 'rec_b311_manifest_full';
    const fullSha = 'f'.repeat(64);
    const fullLcId = await seedRecordingWithLifecycle(db, fullRecId, {
      contentHash: fullSha,
      projectId: 'proj_b311_1',
    });

    // Seed contentDedupIndex
    const dedupScope = `org:${ORG_ID}:${fullSha}`;
    const dedupDocId = Buffer.from(dedupScope, 'utf8').toString('base64url');
    await db.collection('contentDedupIndex').doc(dedupDocId).set({
      scopeKey: dedupScope,
      scopeType: 'organization',
      organizationId: ORG_ID,
      userId: OWNER_ID,
      sha256: fullSha,
      canonicalRecordingId: fullRecId,
      recordingLifecycleId: fullLcId,
      storagePath: `orgs/${ORG_ID}/recordings/${fullRecId}/${fullRecId}.mp3`,
      storageGeneration: '1',
      createdAt: new Date().toISOString(),
      createdBySessionId: 'upl_full_1',
    });

    // Seed uploadSessions + uploadIdempotencyIndex
    const fullKey = 'key_b311_full_1';
    const fullIdxId = Buffer.from(`${actorScope}:${fullKey}`, 'utf8').toString('base64url');
    await db.collection('uploadSessions').doc('upl_full_1').set({
      sessionId: 'upl_full_1',
      userId: OWNER_ID,
      organizationId: ORG_ID,
      projectId: 'proj_b311_1',
      recordingId: fullRecId,
      recordingLifecycleId: fullLcId,
      expectedFileName: `${fullRecId}.mp3`,
      expectedMimeType: 'audio/mp3',
      expectedFileSize: 1024,
      expectedSha256: fullSha,
      storagePath: `orgs/${ORG_ID}/recordings/${fullRecId}/${fullRecId}.mp3`,
      idempotencyKey: fullKey,
      state: 'completed',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await db.collection('uploadIdempotencyIndex').doc(fullIdxId).set({
      sessionId: 'upl_full_1',
      actorScopeKey: actorScope,
      idempotencyKey: fullKey,
      recordingId: fullRecId,
      linkedCanonicalRecordingId: null,
    });

    // Seed unattributable historical orphan index (must remain untouched / unclaimed)
    await db.collection('uploadIdempotencyIndex').doc('historical_orphan_idx').set({
      sessionId: 'upl_gone_long_ago',
      actorScopeKey: actorScope,
      idempotencyKey: 'old_key',
    });

    // Seed decisionHistory: one deleted (no projectId) and one preserved (with projectId)
    await db.collection('decisionHistory').doc('dec_b311_del').set({
      id: 'dec_b311_del',
      recordingId: fullRecId,
      userId: OWNER_ID,
      organizationId: ORG_ID,
    });
    await db.collection('decisionHistory').doc('dec_b311_keep').set({
      id: 'dec_b311_keep',
      recordingId: fullRecId,
      projectId: 'proj_b311_1',
      userId: OWNER_ID,
      organizationId: ORG_ID,
    });

    // Seed consistent task mirrors across all 3 physical paths + second task linked to preserved decision
    await db.collection('tasks').doc('task_m1').set({
      id: 'task_m1',
      projectId: 'proj_b311_1',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: fullRecId,
      recordingId: fullRecId,
      sourceDecisionId: 'dec_b311_del',
    });
    await db.collection('projectTasks').doc('task_m1').set({
      id: 'task_m1',
      projectId: 'proj_b311_1',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: fullRecId,
      recordingId: fullRecId,
      sourceDecisionId: 'dec_b311_del',
    });
    await db.collection('projects').doc('proj_b311_1').collection('tasks').doc('task_m1').set({
      id: 'task_m1',
      projectId: 'proj_b311_1',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: fullRecId,
      recordingId: fullRecId,
      sourceDecisionId: 'dec_b311_del',
    });
    await db.collection('tasks').doc('task_m2_keep').set({
      id: 'task_m2_keep',
      projectId: 'proj_b311_1',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: fullRecId,
      sourceDecisionId: 'dec_b311_keep',
    });
    await db.collection('projectTasks').doc('task_m2_keep').set({
      id: 'task_m2_keep',
      projectId: 'proj_b311_1',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: fullRecId,
      sourceDecisionId: 'dec_b311_keep',
    });

    // Seed ingestionJobs + 3 nested attempts (to span multiple pages with pageSize=2)
    await db.collection('ingestionJobs').doc('job_b311_1').set({
      jobId: 'job_b311_1',
      recordingId: fullRecId,
      recordingLifecycleId: fullLcId,
      userId: OWNER_ID,
      organizationId: ORG_ID,
      status: 'completed',
    });
    for (const attId of ['att_1', 'att_2', 'att_3']) {
      await db.collection('ingestionJobs').doc('job_b311_1').collection('attempts').doc(attId).set({
        attemptId: attId,
        recordingId: fullRecId,
      });
    }

    // Freeze & initialize execution
    await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: fullRecId,
      actorId: OWNER_ID,
    });
    const execRes = await initializeDurablePurgeExecution({
      db,
      recordingId: fullRecId,
      actor: adminActor,
      authorizedMode: 'manual',
    });

    const buildRes = await buildRecordingPurgeManifestInventory({
      db,
      bucket: createMockBucket([`orgs/${ORG_ID}/recordings/${fullRecId}/${fullRecId}.mp3`]),
      recordingId: fullRecId,
      executionId: execRes.execution.executionId,
      expectedLifecycleId: fullLcId,
      expectedGeneration: execRes.execution.generation,
      actor: adminActor,
      pageSize: 2,
    });
    assert.equal(buildRes.manifest.status, 'sealed');
    const entries = await loadAllManifestEntries(db, buildRes.manifest.manifestId);

    for (const e of entries) {
      assert.ok(isValidPurgeManifestEntry(e), `Invalid manifest entry: ${JSON.stringify(e)}`);
    }

    // Verify task mirrors: distinct physical paths, deduplicated, selective decision detach
    const taskEntries = entries.filter((e) => e.category === 'tasks_and_mirrors');
    const taskPaths = taskEntries.map((e) => e.resourcePath).sort();
    assert.deepEqual(taskPaths, [
      'projectTasks/task_m1',
      'projectTasks/task_m2_keep',
      'projects/proj_b311_1/tasks/task_m1',
      'tasks/task_m1',
      'tasks/task_m2_keep',
    ]);
    const tasksAuthEntry = taskEntries.find((e) => e.resourcePath === 'tasks/task_m1');
    const tasksKeepEntry = taskEntries.find((e) => e.resourcePath === 'tasks/task_m2_keep');
    assert.equal(tasksAuthEntry.metadata?.detachDecision, true);
    assert.equal(tasksAuthEntry.metadata?.mirrorConflict, false);
    assert.equal(tasksKeepEntry.metadata?.detachDecision, false);

    // Verify upload_idempotency_index: fullIdxId discovered, historical_orphan_idx NOT claimed
    const idxEntries = entries.filter((e) => e.category === 'upload_idempotency_index');
    assert.equal(idxEntries.length, 1);
    assert.equal(idxEntries[0].resourceId, fullIdxId);
    assert.equal(idxEntries[0].action, 'redact_and_detach');

    // Verify ingestion_job_attempts: all 3 attempts discovered with distinct keys from parent
    const jobAttemptEntries = entries.filter((e) => e.category === 'ingestion_job_attempts');
    assert.deepEqual(
      jobAttemptEntries.map((e) => e.resourcePath).sort(),
      [
        'ingestionJobs/job_b311_1/attempts/att_1',
        'ingestionJobs/job_b311_1/attempts/att_2',
        'ingestionJobs/job_b311_1/attempts/att_3',
      ]
    );
    const jobEntries = entries.filter((e) => e.category === 'ingestion_jobs');
    assert.equal(jobEntries.length, 1);
    assert.notEqual(jobEntries[0].entryKey, jobAttemptEntries[0].entryKey);

    console.log('  PASS: 3. Full manifest closure verified for all new categories');

    // =========================================================================
    // 4. NEGATIVE FAIL-CLOSED MANIFEST CHECKS
    // =========================================================================
    console.log('\n[4] Testing Negative Fail-Closed Manifest Checks...');

    // 4a. Missing uploadIdempotencyIndex for session with idempotencyKey fails closed
    const badIdxRec = 'rec_b311_missing_idx';
    const badIdxLc = await seedRecordingWithLifecycle(db, badIdxRec, { contentHash: '9'.repeat(64) });
    await db.collection('uploadSessions').doc('upl_missing_idx_1').set({
      sessionId: 'upl_missing_idx_1',
      userId: OWNER_ID,
      organizationId: ORG_ID,
      projectId: null,
      recordingId: badIdxRec,
      recordingLifecycleId: badIdxLc,
      expectedFileName: 'a.mp3',
      expectedMimeType: 'audio/mp3',
      expectedFileSize: 100,
      expectedSha256: '1'.repeat(64),
      storagePath: `orgs/${ORG_ID}/recordings/${badIdxRec}/a.mp3`,
      idempotencyKey: 'missing_idx_key',
      state: 'completed',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: badIdxRec, actorId: OWNER_ID });
    const badIdxExec = await initializeDurablePurgeExecution({ db, recordingId: badIdxRec, actor: adminActor, authorizedMode: 'manual' });
    await assert.rejects(
      () =>
        buildRecordingPurgeManifestInventory({
          db,
          bucket: createMockBucket([]),
          recordingId: badIdxRec,
          executionId: badIdxExec.execution.executionId,
          expectedLifecycleId: badIdxLc,
          expectedGeneration: badIdxExec.execution.generation,
          actor: adminActor,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'MALFORMED_MANIFEST'
    );
    console.log('  PASS: 4a. Missing uploadIdempotencyIndex fails closed');

    // 4b. Inaccessible child attempts collection blocks manifest completion
    const badAttRec = 'rec_b311_bad_att';
    const badAttLc = await seedRecordingWithLifecycle(db, badAttRec, { contentHash: '8'.repeat(64) });
    await db.collection('ingestionJobs').doc('job_bad_att').set({
      jobId: 'job_bad_att',
      recordingId: badAttRec,
      recordingLifecycleId: badAttLc,
      userId: OWNER_ID,
      organizationId: ORG_ID,
      status: 'completed',
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: badAttRec, actorId: OWNER_ID });
    const badAttExec = await initializeDurablePurgeExecution({ db, recordingId: badAttRec, actor: adminActor, authorizedMode: 'manual' });
    const failingDbProxy = new Proxy(db, {
      get(target, prop) {
        if (prop === 'collection') {
          return (name: string) => {
            const col = target.collection(name);
            if (name !== 'ingestionJobs') return col;
            return new Proxy(col, {
              get(cTarget, cProp) {
                if (cProp === 'doc') {
                  return (id: string) => {
                    const docRef = cTarget.doc(id);
                    return new Proxy(docRef, {
                      get(dTarget, dProp) {
                        if (dProp === 'collection') {
                          return (sub: string) => {
                            if (sub === 'attempts') {
                              return {
                                orderBy: () => ({
                                  limit: () => ({
                                    get: async () => {
                                      throw new Error('SIMULATED_ATTEMPTS_PERMISSION_DENIED');
                                    },
                                  }),
                                }),
                              };
                            }
                            return dTarget.collection(sub);
                          };
                        }
                        const v = dTarget[dProp];
                        return typeof v === 'function' ? v.bind(dTarget) : v;
                      },
                    });
                  };
                }
                const v = cTarget[cProp];
                return typeof v === 'function' ? v.bind(cTarget) : v;
              },
            });
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    await assert.rejects(
      () =>
        buildRecordingPurgeManifestInventory({
          db: failingDbProxy,
          bucket: createMockBucket([]),
          recordingId: badAttRec,
          executionId: badAttExec.execution.executionId,
          expectedLifecycleId: badAttLc,
          expectedGeneration: badAttExec.execution.generation,
          actor: adminActor,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
    );
    console.log('  PASS: 4b. Inaccessible ingestionJobs/attempts blocks manifest completion');

    // =========================================================================
    // 5. CORRECTIVE PASS 1: STRICT SCHEMA, MIRROR SOURCES, DEDUP COMPLETENESS
    // =========================================================================
    console.log('\n[5] Testing Corrective Pass 1 Cases...');

    // 5a. Strict uploadIdempotencyIndex schema validation
    assert.equal(
      isValidUploadIdempotencyIndexState({
        sessionId: 'upl_1',
        actorScopeKey: actorScope,
        idempotencyKey: 'k1',
      }),
      true
    );
    assert.equal(
      isValidUploadIdempotencyIndexState({
        sessionId: null,
        actorScopeKey: actorScope,
        idempotencyKey: 'k2',
        tombstoneState: 'purged_recording',
        purgedRecordingId: 'rec_1',
        purgedLifecycleId: purgedLcId,
      }),
      true
    );
    for (const badIdx of [
      { sessionId: 'upl_1', idempotencyKey: 'k1' }, // missing actorScopeKey
      { sessionId: 'upl_1', actorScopeKey: actorScope }, // missing idempotencyKey
      { sessionId: null, actorScopeKey: actorScope, idempotencyKey: 'k', tombstoneState: 'purged_recording', purgedRecordingId: 'rec_1' }, // missing purgedLifecycleId
      { sessionId: null, actorScopeKey: actorScope, idempotencyKey: 'k', tombstoneState: 'purged_recording', purgedRecordingId: 'rec_1', purgedLifecycleId: purgedLcId, recordingId: 'rec_other' }, // contradictory recordingId
      { sessionId: 'upl_1', actorScopeKey: actorScope, idempotencyKey: 'k', purgedLifecycleId: purgedLcId }, // ordinary with purgedLifecycleId
    ]) {
      assert.equal(isValidUploadIdempotencyIndexState(badIdx), false, `Expected invalid: ${JSON.stringify(badIdx)}`);
    }
    console.log('  PASS: 5a. Strict uploadIdempotencyIndex schema positive & negative cases');

    // 5b. Project-scoped-only legacy task mirror discovery + unreadable mirror
    const mirrorRecId = 'rec_b311_mirror_sources';
    const mirrorLc = await seedRecordingWithLifecycle(db, mirrorRecId, {
      contentHash: '7'.repeat(64),
      projectId: 'proj_b311_m',
    });
    await db.collection('projects').doc('proj_b311_m').collection('tasks').doc('task_sub_only').set({
      id: 'task_sub_only',
      projectId: 'proj_b311_m',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: mirrorRecId,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: mirrorRecId, actorId: OWNER_ID });
    const mirrorExec = await initializeDurablePurgeExecution({
      db,
      recordingId: mirrorRecId,
      actor: adminActor,
      authorizedMode: 'manual',
    });
    const mirrorBuild = await buildRecordingPurgeManifestInventory({
      db,
      bucket: createMockBucket([]),
      recordingId: mirrorRecId,
      executionId: mirrorExec.execution.executionId,
      expectedLifecycleId: mirrorLc,
      expectedGeneration: mirrorExec.execution.generation,
      actor: adminActor,
    });
    const mirrorEntries = (await loadAllManifestEntries(db, mirrorBuild.manifest.manifestId)).filter(
      (e) => e.category === 'tasks_and_mirrors'
    );
    assert.deepEqual(
      mirrorEntries.map((e) => e.resourcePath).sort(),
      ['projects/proj_b311_m/tasks/task_sub_only']
    );
    assert.equal(mirrorEntries[0].metadata?.missingMirror, true);

    // Unreadable mirror counterpart fails closed
    const failingMirrorDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'collection') {
          return (name: string) => {
            const col = target.collection(name);
            if (name !== 'projectTasks') return col;
            return new Proxy(col, {
              get(cTarget, cProp) {
                if (cProp === 'doc') {
                  return () => ({
                    get: async () => {
                      throw new Error('SIMULATED_MIRROR_READ_ERROR');
                    },
                  });
                }
                const v = cTarget[cProp];
                return typeof v === 'function' ? v.bind(cTarget) : v;
              },
            });
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const unreachRec = 'rec_b311_mirror_unreach';
    const unreachLc = await seedRecordingWithLifecycle(db, unreachRec, {
      contentHash: '6'.repeat(64),
      projectId: 'proj_b311_m',
    });
    await db.collection('tasks').doc('task_unreach').set({
      id: 'task_unreach',
      projectId: 'proj_b311_m',
      organizationId: ORG_ID,
      createdBy: OWNER_ID,
      sourceRecordingId: unreachRec,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: unreachRec, actorId: OWNER_ID });
    const unreachExec = await initializeDurablePurgeExecution({
      db,
      recordingId: unreachRec,
      actor: adminActor,
      authorizedMode: 'manual',
    });
    await assert.rejects(
      () =>
        buildRecordingPurgeManifestInventory({
          db: failingMirrorDb,
          bucket: createMockBucket([]),
          recordingId: unreachRec,
          executionId: unreachExec.execution.executionId,
          expectedLifecycleId: unreachLc,
          expectedGeneration: unreachExec.execution.generation,
          actor: adminActor,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
    );
    console.log('  PASS: 5b. All 3 task mirror entry points + unreadable mirror fail-closed verified');

    // 5c. contentDedupIndex completeness: missing hash, malformed hash, wrong tenant, direct disagreement, multi-page
    for (const [label, hashVal] of [
      ['missing_hash', undefined],
      ['malformed_hash', 'not-a-sha256'],
    ] as const) {
      const rId = `rec_b311_dedup_${label}`;
      const lc = await seedRecordingWithLifecycle(db, rId, hashVal ? { contentHash: hashVal } : {});
      await freezeRecordingLifecycleForDeletion({ db, recordingId: rId, actorId: OWNER_ID });
      const ex = await initializeDurablePurgeExecution({
        db,
        recordingId: rId,
        actor: adminActor,
        authorizedMode: 'manual',
      });
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            bucket: createMockBucket([]),
            recordingId: rId,
            executionId: ex.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: ex.execution.generation,
            actor: adminActor,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'MALFORMED_MANIFEST'
      );
    }

    // Direct-lookup disagreement (hash matches scopeKey, but canonicalRecordingId points elsewhere)
    const disHash = '5'.repeat(64);
    const disRecId = 'rec_b311_dedup_disagree';
    const disLc = await seedRecordingWithLifecycle(db, disRecId, { contentHash: disHash });
    const disScope = `org:${ORG_ID}:${disHash}`;
    const disDocId = Buffer.from(disScope, 'utf8').toString('base64url');
    await db.collection('contentDedupIndex').doc(disDocId).set({
      scopeKey: disScope,
      scopeType: 'organization',
      organizationId: ORG_ID,
      userId: OWNER_ID,
      sha256: disHash,
      canonicalRecordingId: 'rec_someone_else',
      createdAt: new Date().toISOString(),
      createdBySessionId: 'upl_other',
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: disRecId, actorId: OWNER_ID });
    const disExec = await initializeDurablePurgeExecution({
      db,
      recordingId: disRecId,
      actor: adminActor,
      authorizedMode: 'manual',
    });
    await assert.rejects(
      () =>
        buildRecordingPurgeManifestInventory({
          db,
          bucket: createMockBucket([]),
          recordingId: disRecId,
          executionId: disExec.execution.executionId,
          expectedLifecycleId: disLc,
          expectedGeneration: disExec.execution.generation,
          actor: adminActor,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'MALFORMED_MANIFEST'
    );

    // Multi-page contentDedupIndex (pageSize=1 with 2 valid docs)
    const mpHash = '4'.repeat(64);
    const mpHash2 = '3'.repeat(64);
    const mpRecId = 'rec_b311_dedup_multipage';
    const mpLc = await seedRecordingWithLifecycle(db, mpRecId, { contentHash: mpHash });
    const mpScope1 = `org:${ORG_ID}:${mpHash}`;
    const mpDoc1 = Buffer.from(mpScope1, 'utf8').toString('base64url');
    const mpScope2 = `org:${ORG_ID}:${mpHash2}`;
    const mpDoc2 = Buffer.from(mpScope2, 'utf8').toString('base64url');
    await db.collection('contentDedupIndex').doc(mpDoc1).set({
      scopeKey: mpScope1,
      scopeType: 'organization',
      organizationId: ORG_ID,
      userId: OWNER_ID,
      sha256: mpHash,
      canonicalRecordingId: mpRecId,
      recordingLifecycleId: mpLc,
      createdAt: new Date().toISOString(),
      createdBySessionId: 'upl_mp1',
    });
    await db.collection('contentDedupIndex').doc(mpDoc2).set({
      scopeKey: mpScope2,
      scopeType: 'organization',
      organizationId: ORG_ID,
      userId: OWNER_ID,
      sha256: mpHash2,
      canonicalRecordingId: mpRecId,
      recordingLifecycleId: mpLc,
      createdAt: new Date().toISOString(),
      createdBySessionId: 'upl_mp2',
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: mpRecId, actorId: OWNER_ID });
    const mpExec = await initializeDurablePurgeExecution({
      db,
      recordingId: mpRecId,
      actor: adminActor,
      authorizedMode: 'manual',
    });
    const mpBuild = await buildRecordingPurgeManifestInventory({
      db,
      bucket: createMockBucket([]),
      recordingId: mpRecId,
      executionId: mpExec.execution.executionId,
      expectedLifecycleId: mpLc,
      expectedGeneration: mpExec.execution.generation,
      actor: adminActor,
      pageSize: 1,
    });
    const mpEntries = (await loadAllManifestEntries(db, mpBuild.manifest.manifestId)).filter(
      (e) => e.category === 'content_dedup_index'
    );
    assert.equal(mpEntries.length, 2);
    console.log('  PASS: 5c. contentDedupIndex missing/malformed hash, direct disagreement, and multi-page verified');

    // =========================================================================
    // 6. FINAL CORRECTIVE PASS 2: BASELINE, TASK IDENTITY & STRICT DEDUP MATRIX
    // =========================================================================
    console.log('\n[6] Testing Final Corrective Pass 2 Cases...');

    // 6a. Unresolved baseline reconciled (all Batch 3.12 categories resolved -> empty baseline)
    assert.deepEqual([...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES], []);
    assert.equal(PROBEABLE_UNRESOLVED_CATEGORIES.size, 0);
    console.log('  PASS: 6a. Unresolved-resource baseline reconciled');

    // 6b. Task mirror negative matrix (missing owner, missing org, conflicting owner, conflicting org,
    //     path/project mismatch, missing required counterpart, conflicting duplicate physical records)
    const runTaskFailureCase = async (
      suffix: string,
      seedFn: (rId: string) => Promise<void>,
      expectedCode: string
    ) => {
      const rId = `rec_b311_tf_${suffix}`;
      const lc = await seedRecordingWithLifecycle(db, rId, {
        contentHash: '2'.repeat(64),
        projectId: 'proj_b311_tf',
      });
      await seedFn(rId);
      await freezeRecordingLifecycleForDeletion({ db, recordingId: rId, actorId: OWNER_ID });
      const ex = await initializeDurablePurgeExecution({
        db,
        recordingId: rId,
        actor: adminActor,
        authorizedMode: 'manual',
      });
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            bucket: createMockBucket([]),
            recordingId: rId,
            executionId: ex.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: ex.execution.generation,
            actor: adminActor,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === expectedCode,
        `Task failure case "${suffix}" should fail with ${expectedCode}`
      );
    };

    await runTaskFailureCase(
      'missing_owner',
      async (rId) => {
        await db.collection('tasks').doc('t_no_owner').set({
          id: 't_no_owner',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          sourceRecordingId: rId,
        });
        await db.collection('projectTasks').doc('t_no_owner').set({
          id: 't_no_owner',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          sourceRecordingId: rId,
        });
      },
      'TENANT_MISMATCH'
    );

    await runTaskFailureCase(
      'missing_org',
      async (rId) => {
        await db.collection('tasks').doc('t_no_org').set({
          id: 't_no_org',
          projectId: 'proj_b311_tf',
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
        await db.collection('projectTasks').doc('t_no_org').set({
          id: 't_no_org',
          projectId: 'proj_b311_tf',
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
      },
      'TENANT_MISMATCH'
    );

    await runTaskFailureCase(
      'conflict_owner',
      async (rId) => {
        await db.collection('tasks').doc('t_co').set({
          id: 't_co',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
        await db.collection('projectTasks').doc('t_co').set({
          id: 't_co',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          createdBy: OTHER_USER_ID,
          sourceRecordingId: rId,
        });
      },
      'TENANT_MISMATCH'
    );

    await runTaskFailureCase(
      'conflict_org',
      async (rId) => {
        await db.collection('tasks').doc('t_corg').set({
          id: 't_corg',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
        await db.collection('projectTasks').doc('t_corg').set({
          id: 't_corg',
          projectId: 'proj_b311_tf',
          organizationId: 'other_org',
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
      },
      'TENANT_MISMATCH'
    );

    await runTaskFailureCase(
      'path_proj_mismatch',
      async (rId) => {
        await db.collection('projects').doc('proj_b311_tf').collection('tasks').doc('t_pm').set({
          id: 't_pm',
          projectId: 'proj_different',
          organizationId: ORG_ID,
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
      },
      'TENANT_MISMATCH'
    );

    await runTaskFailureCase(
      'missing_req_counterpart',
      async (rId) => {
        await db.collection('tasks').doc('t_no_pt').set({
          id: 't_no_pt',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
      },
      'MALFORMED_MANIFEST'
    );

    await runTaskFailureCase(
      'conflict_rec_ref',
      async (rId) => {
        await db.collection('tasks').doc('t_cref').set({
          id: 't_cref',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
        });
        await db.collection('projectTasks').doc('t_cref').set({
          id: 't_cref',
          projectId: 'proj_b311_tf',
          organizationId: ORG_ID,
          createdBy: OWNER_ID,
          sourceRecordingId: rId,
          sourceDecisionId: 'dec_mismatch',
        });
      },
      'MALFORMED_MANIFEST'
    );
    console.log('  PASS: 6b. Task mirror identity, counterpart, and conflict matrix verified');

    // 6c. Strict contentDedupIndex matrix (valid user-scoped + all negative cases)
    const userActor: RetentionActorContext = { uid: OWNER_ID, orgId: null, orgRole: null, platform_admin: false };
    const uHash = '1'.repeat(64);
    const uRecId = 'rec_b311_dedup_user_ok';
    const uLc = await seedRecordingWithLifecycle(db, uRecId, {
      userId: OWNER_ID,
      organizationId: null,
      contentHash: uHash,
    });
    const uScope = `user:${OWNER_ID}:${uHash}`;
    const uDocId = Buffer.from(uScope, 'utf8').toString('base64url');
    await db.collection('contentDedupIndex').doc(uDocId).set({
      scopeKey: uScope,
      scopeType: 'personal',
      organizationId: null,
      userId: OWNER_ID,
      sha256: uHash,
      canonicalRecordingId: uRecId,
      recordingLifecycleId: uLc,
      createdAt: new Date().toISOString(),
      createdBySessionId: 'upl_u_ok',
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: uRecId, actorId: OWNER_ID });
    const uExec = await initializeDurablePurgeExecution({
      db,
      recordingId: uRecId,
      actor: userActor,
      authorizedMode: 'manual',
    });
    const uBuild = await buildRecordingPurgeManifestInventory({
      db,
      bucket: createMockBucket([]),
      recordingId: uRecId,
      executionId: uExec.execution.executionId,
      expectedLifecycleId: uLc,
      expectedGeneration: uExec.execution.generation,
      actor: userActor,
    });
    const uEntries = (await loadAllManifestEntries(db, uBuild.manifest.manifestId)).filter(
      (e) => e.category === 'content_dedup_index'
    );
    assert.equal(uEntries.length, 1);

    const runDedupFailureCase = async (
      suffix: string,
      docId: string,
      docData: Record<string, any>,
      expectedCode: string
    ) => {
      const rId = `rec_b311_df_${suffix}`;
      const rHash = 'a'.repeat(64);
      const lc = await seedRecordingWithLifecycle(db, rId, { contentHash: rHash });
      await db.collection('contentDedupIndex').doc(docId).set({
        canonicalRecordingId: rId,
        ...docData,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: rId, actorId: OWNER_ID });
      const ex = await initializeDurablePurgeExecution({
        db,
        recordingId: rId,
        actor: adminActor,
        authorizedMode: 'manual',
      });
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            bucket: createMockBucket([]),
            recordingId: rId,
            executionId: ex.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: ex.execution.generation,
            actor: adminActor,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === expectedCode,
        `Dedup failure case "${suffix}" should fail with ${expectedCode}`
      );
    };

    const negHash = 'b'.repeat(64);
    const negScope = `org:${ORG_ID}:${negHash}`;
    const negDocId = Buffer.from(negScope, 'utf8').toString('base64url');
    await runDedupFailureCase('missing_sha', 'd_missing_sha', { scopeKey: negScope, scopeType: 'organization', organizationId: ORG_ID, userId: OWNER_ID }, 'MALFORMED_MANIFEST');
    await runDedupFailureCase('bad_sha', 'd_bad_sha', { sha256: 'xyz', scopeKey: negScope, scopeType: 'organization', organizationId: ORG_ID, userId: OWNER_ID }, 'MALFORMED_MANIFEST');
    await runDedupFailureCase('missing_scopeKey', 'd_no_sk', { sha256: negHash, scopeType: 'organization', organizationId: ORG_ID, userId: OWNER_ID }, 'MALFORMED_MANIFEST');
    await runDedupFailureCase('wrong_scopeKey', negDocId, { sha256: negHash, scopeKey: 'org:wrong:key', scopeType: 'organization', organizationId: ORG_ID, userId: OWNER_ID }, 'MALFORMED_MANIFEST');
    await runDedupFailureCase('missing_scopeType', 'd_no_st', { sha256: negHash, scopeKey: negScope, organizationId: ORG_ID, userId: OWNER_ID }, 'MALFORMED_MANIFEST');
    await runDedupFailureCase('wrong_org', 'd_w_org', { sha256: negHash, scopeKey: negScope, scopeType: 'organization', organizationId: 'other_org', userId: OWNER_ID }, 'TENANT_MISMATCH');
    await runDedupFailureCase('lifecycle_mismatch', negDocId, { sha256: negHash, scopeKey: negScope, scopeType: 'organization', organizationId: ORG_ID, userId: OWNER_ID, recordingLifecycleId: generateLifecycleId() }, 'LIFECYCLE_MISMATCH');
    console.log('  PASS: 6c. Strict contentDedupIndex matrix verified');

    console.log(`\nALL BATCH 3.11 EMULATOR TESTS PASSED (${DEFAULT_REQUIRED_MANIFEST_CATEGORIES.length} manifest categories verified)!`);
  } finally {
    emulator.process.kill();
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('BATCH 3.11 EMULATOR TEST FAILED:', err);
  process.exit(1);
});
