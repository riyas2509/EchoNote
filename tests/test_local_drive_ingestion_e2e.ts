import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import {
  resolveMonitoredSourceBridge,
  createLocalHttpIngestionQueueAdapter,
} from '../lib/monitoredSourceFactory.ts';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createOrEnqueueIngestionJob } from '../lib/ingestionJobService.ts';
import { importDiscoveredAudioRecord } from '../lib/monitoredSourceConsumer.ts';
import { FieldValue } from 'firebase-admin/firestore';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'echonote-2509' });
}
const db = admin.firestore();

function createRealSpokenWavBuffer(): Buffer {
  const tmpPath = path.join(os.tmpdir(), `echonote_e2e_${Date.now()}.wav`);
  try {
    const psScript = `
      Add-Type -AssemblyName System.Speech;
      $s = New-Object System.Speech.Synthesis.SpeechSynthesizer;
      $s.SetOutputToWaveFile('${tmpPath.replace(/'/g, "''")}');
      $s.Speak('Hello team, this is a real engineering review meeting for EchoNote. Action item: finalize the release checklist by Friday.');
      $s.Dispose();
    `;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: 'ignore',
    });
    return fs.readFileSync(tmpPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

async function runTests() {
  console.log('=================================================================');
  console.log('E2E TEST: LOCAL DRIVE INGESTION DISPATCH -> WORKER -> TRANSCRIPT');
  console.log('=================================================================');

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      console.log(`  PASS: ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  FAIL: ${name} ->`, err?.message || err);
      failed++;
    }
  }

  // 1. Production Cloud Tasks behavior remains unchanged
  await test('Production mode does NOT use local_http adapter and fails closed without Cloud Tasks', () => {
    const prevLocal = process.env.LOCAL_EMULATOR_MODE;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTasksProject = process.env.CLOUD_TASKS_PROJECT;
    const prevTasksQueue = process.env.CLOUD_TASKS_QUEUE;
    try {
      process.env.LOCAL_EMULATOR_MODE = 'false';
      process.env.NODE_ENV = 'production';
      delete process.env.CLOUD_TASKS_PROJECT;
      delete process.env.CLOUD_TASKS_QUEUE;

      const res = resolveMonitoredSourceBridge({ envVal: 'true', logger: () => {} });
      assert.equal(res.enabled, false);
      assert.equal(res.status, 'bridge_construction_failed');
      assert.ok(res.errorMessage && res.errorMessage.length > 0);
    } finally {
      process.env.LOCAL_EMULATOR_MODE = prevLocal;
      process.env.NODE_ENV = prevNodeEnv;
      if (prevTasksProject !== undefined) process.env.CLOUD_TASKS_PROJECT = prevTasksProject;
      if (prevTasksQueue !== undefined) process.env.CLOUD_TASKS_QUEUE = prevTasksQueue;
    }
  });

  // 2. Local adapter fails closed on missing secret & records dispatch failure cleanly
  await test('Local HTTP queue adapter refuses missing INTERNAL_WORKER_SECRET and records HTTP dispatch failures', async () => {
    const adapterMissingSecret = createLocalHttpIngestionQueueAdapter({ workerSecret: '' });
    await assert.rejects(
      () =>
        adapterMissingSecret.enqueueTask({
          jobId: 'job_missing_secret',
          taskId: 'task_missing_secret',
          recordingId: 'rec_1',
          organizationId: null,
          userId: 'user_1',
          jobType: 'audio_transcription',
          dispatchEpoch: 1,
          idempotencyKey: 'idem_missing_secret',
        }),
      /INTERNAL_WORKER_SECRET is required/
    );

    const jobPersistence = createFirestoreIngestionJobPersistenceAdapter(db as any, {
      serverTimestampProvider: () => FieldValue.serverTimestamp(),
    });
    const ts = Date.now();
    const failSessionId = `sess_fail_${ts}`;
    const failRecId = `rec_fail_${ts}`;
    const failingAdapter = createLocalHttpIngestionQueueAdapter({
      workerUrl: 'http://127.0.0.1:3000/api/internal/workers/ingestion',
      workerSecret: process.env.INTERNAL_WORKER_SECRET,
      awaitDispatch: true,
      persistence: jobPersistence,
      fetchFn: async () => new Response('Simulated 503 failure', { status: 503 }),
      logger: () => {},
    });

    const failUploadSession = {
      sessionId: failSessionId,
      recordingId: failRecId,
      userId: `u_fail_${ts}`,
      organizationId: null,
      storagePath: `users/u_fail_${ts}/recordings/${failRecId}/audio.wav`,
      storageBucket: 'echonote-2509.appspot.com',
      mimeType: 'audio/wav',
      expectedSizeBytes: 100,
      actualSizeBytes: 100,
      state: 'verified',
      contentHash: crypto.randomBytes(32).toString('hex'),
      idempotencyKey: `idem_fail_${ts}`,
      createdAt: new Date(ts).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    };
    await db.collection('uploadSessions').doc(failSessionId).set(failUploadSession);

    const enqueueRes = await createOrEnqueueIngestionJob({
      actor: { uid: `u_fail_${ts}` },
      uploadSession: failUploadSession as any,
      persistence: jobPersistence,
      queueAdapter: failingAdapter,
      now: ts,
    });

    assert.equal(enqueueRes.job.dispatchStatus, 'failed');
    assert.equal(enqueueRes.job.lastErrorCode, 'QUEUE_ENQUEUE_FAILED');
    await db.collection('uploadSessions').doc(failSessionId).delete().catch(() => {});
    await db.collection('ingestionJobs').doc(enqueueRes.job.jobId).delete().catch(() => {});
  });

  // 3. Full E2E against running npm run dev server + Firebase Emulators
  const ts = Date.now();
  const testEmail = `drive.e2e.${ts}@echonote.local`;
  const testPass = 'DriveE2E!2026';
  const sourceId = `src_gdrive_e2e_${ts}`;
  const providerFileId = `gdrive_file_${ts}`;
  const discoveryId = `${sourceId}__${providerFileId}`;
  const wavBuffer = createRealSpokenWavBuffer();

  const userRec = await admin.auth().createUser({
    email: testEmail,
    password: testPass,
    displayName: 'Drive E2E User',
    emailVerified: true,
  });

  const outsiderEmail = `drive.e2e.outsider.${ts}@echonote.local`;
  const outsiderUser = await admin.auth().createUser({
    email: outsiderEmail,
    password: testPass,
    displayName: 'Drive E2E Outsider',
    emailVerified: true,
  });

  await db.collection('users').doc(userRec.uid).set({
    uid: userRec.uid,
    email: testEmail,
    displayName: 'Drive E2E User',
    role: 'user',
    plan: 'pro',
    monthlyLimitMinutes: 300,
    minutesUsedThisMonth: 0,
    createdAt: new Date(ts).toISOString(),
  });

  const sourceDoc = {
    id: sourceId,
    sourceType: 'google_drive',
    provider: 'google_drive',
    userId: userRec.uid,
    organizationId: null,
    providerSourceId: `folder_${ts}`,
    folderId: `folder_${ts}`,
    displayName: 'E2E Test Audio Folder',
    folderName: 'E2E Test Audio Folder',
    status: 'active',
    version: 1,
    createdAt: new Date(ts).toISOString(),
    updatedAt: new Date(ts).toISOString(),
  };
  await db.collection('monitoredSources').doc(sourceId).set(sourceDoc);
  await db.collection('sourceSyncSchedules').doc(sourceId).set({
    id: sourceId,
    sourceId,
    organizationId: null,
    userId: userRec.uid,
    status: 'active',
    intervalMinutes: 15,
    nextSyncAt: new Date(ts + 900_000).toISOString(),
    dispatchFencingToken: 1,
    activeDispatchId: null,
    dispatchClaimOwner: null,
    dispatchClaimExpiresAt: null,
    version: 1,
    createdAt: new Date(ts).toISOString(),
    updatedAt: new Date(ts).toISOString(),
  });

  const discoveryDoc = {
    id: discoveryId,
    sourceId,
    organizationId: null,
    userId: userRec.uid,
    provider: 'google_drive',
    providerArtifactId: providerFileId,
    providerRevision: 'rev_1',
    fileName: `meeting_e2e_${ts}.wav`,
    fileSize: wavBuffer.length,
    mimeType: 'audio/wav',
    status: 'ready',
    discoveredAt: new Date(ts).toISOString(),
    updatedAt: new Date(ts).toISOString(),
  };
  await db.collection('monitoredSourceDiscoveries').doc(discoveryId).set(discoveryDoc);

  const clientApp = initializeApp(
    {
      apiKey: 'demo-api-key',
      authDomain: 'echonote-2509.firebaseapp.com',
      projectId: 'echonote-2509',
    },
    `drive-e2e-${ts}`
  );
  const clientAuth = getAuth(clientApp);
  connectAuthEmulator(clientAuth, 'http://127.0.0.1:9099', { disableWarnings: true });

  let createdRecordingId = '';
  let createdJobId = '';
  let createdTranscriptId = '';

  try {
    const activation = resolveMonitoredSourceBridge({ envVal: 'true', logger: () => {} });
    assert.equal(activation.enabled, true);
    assert.ok(activation.bridge, 'Expected monitored source bridge to initialize');

    const monitoredPersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);

    await test('E2E: importDiscoveredAudioRecord creates ingestionJob, dispatches to local worker, and completes discovery + transcript', async () => {
      const importResult = await importDiscoveredAudioRecord(
        {
          bridge: activation.bridge!,
          persistence: monitoredPersistence,
        },
        {
          actor: { uid: userRec.uid },
          source: sourceDoc as any,
          discovery: discoveryDoc as any,
          openStream: async () => Readable.from(wavBuffer),
        }
      );

      createdRecordingId = importResult.recordingId;
      createdJobId = (importResult as any).jobId || '';
      assert.ok(createdRecordingId, 'Expected canonicalRecordingId from import');

      // Wait for local worker dispatch -> processing -> completion
      const deadline = Date.now() + 45_000;
      let finalDiscovery: any = null;
      let finalJob: any = null;
      const observedJobStatuses = new Set<string>();

      while (Date.now() < deadline) {
        const discSnap = await db.collection('monitoredSourceDiscoveries').doc(discoveryId).get();
        finalDiscovery = discSnap.data();

        const jobsSnap = await db
          .collection('ingestionJobs')
          .where('recordingId', '==', createdRecordingId)
          .get();
        if (!jobsSnap.empty) {
          finalJob = jobsSnap.docs[0].data();
          createdJobId = finalJob.jobId;
          observedJobStatuses.add(finalJob.status);
          if (finalJob.status === 'completed' && finalDiscovery?.status === 'completed') {
            break;
          }
          if (finalJob.status === 'failed') {
            throw new Error(
              `Ingestion job failed: ${finalJob.lastErrorCode} - ${finalJob.lastErrorMessage}`
            );
          }
        }
        await new Promise((r) => setTimeout(r, 350));
      }

      assert.ok(finalJob, 'Expected Firestore ingestionJobs document to be created');
      assert.ok(
        typeof finalJob.dispatchTaskName === 'string' &&
          finalJob.dispatchTaskName.startsWith('local-http-task-'),
        `Expected local-http-task-* dispatchTaskName, got ${finalJob.dispatchTaskName}`
      );
      assert.equal(
        finalJob.status,
        'completed',
        `Expected ingestionJob status completed, got ${finalJob.status} (observed: ${Array.from(observedJobStatuses).join(',')})`
      );
      assert.equal(
        finalDiscovery?.status,
        'completed',
        `Expected monitoredSourceDiscoveries status completed, got ${finalDiscovery?.status}`
      );
      assert.equal(finalDiscovery?.canonicalRecordingId, createdRecordingId);
      assert.ok(finalDiscovery?.processedAt, 'Expected processedAt on completed discovery');

      const recSnap = await db.collection('recordings').doc(createdRecordingId).get();
      assert.equal(recSnap.exists, true, 'Expected recording document in Firestore');
      const recData = recSnap.data() || {};
      const versionsSnap = await db
        .collection('recordings')
        .doc(createdRecordingId)
        .collection('transcriptVersions')
        .get();
      assert.ok(versionsSnap.size >= 1, `Expected >=1 transcriptVersions doc on recording, got ${versionsSnap.size} (rec keys: ${Object.keys(recData).join(',')})`);
      const firstVerDoc = versionsSnap.docs[0];
      const verData = firstVerDoc.data() || {};
      const directChunksSnap = await firstVerDoc.ref.collection('chunks').get();
      let hasChunks = directChunksSnap.size >= 1;
      if (!hasChunks && verData.stagedAttemptKey) {
        const stagedChunksSnap = await db
          .collection('recordings')
          .doc(createdRecordingId)
          .collection('stagedAttempts')
          .doc(verData.stagedAttemptKey)
          .collection('chunks')
          .get();
        hasChunks = stagedChunksSnap.size >= 1;
      }
      assert.ok(hasChunks, `Expected >=1 transcript chunk for transcriptVersions/${firstVerDoc.id}`);
    });

    await test('E2E: Dashboard analytics & files API show Transcribed=1, In Pipeline=0, Failed=0 and transcript is retrievable', async () => {
      const cred = await signInWithEmailAndPassword(clientAuth, testEmail, testPass);
      const idToken = await cred.user.getIdToken();

      const filesRes = await fetch(
        `http://127.0.0.1:3000/api/integrations/google-drive/folders/${encodeURIComponent(sourceId)}/files`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      assert.equal(filesRes.status, 200, `Files endpoint returned ${filesRes.status}`);
      const filesJson: any = await filesRes.json();
      assert.equal(filesJson.files?.length, 1);
      assert.equal(
        filesJson.files[0].status,
        'completed',
        `Expected completed file status, got ${filesJson.files[0].status} (error=${filesJson.files[0].error})`
      );
      assert.equal(
        filesJson.files[0].recordingId ?? filesJson.files[0].recording?.id,
        createdRecordingId
      );

      const recSnap2 = await db.collection('recordings').doc(createdRecordingId).get();
      const recData2 = recSnap2.data() || {};
      assert.ok(
        typeof recData2.activeTranscriptVersion === 'number' && recData2.activeTranscriptVersion >= 1,
        `Expected activeTranscriptVersion >= 1 on recording, got ${recData2.activeTranscriptVersion}`
      );
      const verDoc = await db
        .collection('recordings')
        .doc(createdRecordingId)
        .collection('transcriptVersions')
        .doc(String(recData2.activeTranscriptVersion))
        .get();
      assert.equal(verDoc.exists, true, 'Expected active transcriptVersions metadata doc');
      const verMeta: any = verDoc.data() || {};
      assert.equal(verMeta.published, true, 'Expected published === true on version metadata');
      assert.ok(verMeta.chunkCount >= 1, 'Expected chunkCount >= 1 on version metadata');

      // Verify GET /api/recordings/:id/transcript returns 200 with real segments
      const txRes = await fetch(
        `http://127.0.0.1:3000/api/recordings/${encodeURIComponent(createdRecordingId)}/transcript?pageSize=1`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      assert.equal(txRes.status, 200, `Transcript retrieval endpoint returned ${txRes.status}`);
      const txJson: any = await txRes.json();
      assert.ok(Array.isArray(txJson.segments) && txJson.segments.length >= 1, 'Expected >=1 transcript segment');
      assert.ok(
        typeof txJson.segments[0]?.text === 'string' && txJson.segments[0].text.trim().length > 0,
        'Expected non-empty transcribed text in returned segment'
      );

      if (txJson.hasMore && txJson.nextCursor) {
        const page2Res = await fetch(
          `http://127.0.0.1:3000/api/recordings/${encodeURIComponent(createdRecordingId)}/transcript?pageSize=1&cursor=${encodeURIComponent(txJson.nextCursor)}`,
          { headers: { Authorization: `Bearer ${idToken}` } }
        );
        assert.equal(page2Res.status, 200, `Next page transcript retrieval returned ${page2Res.status}`);
      }

      // Tampered cursor must still be rejected (400)
      const tamperedRes = await fetch(
        `http://127.0.0.1:3000/api/recordings/${encodeURIComponent(createdRecordingId)}/transcript?cursor=tampered.cursor`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      assert.equal(tamperedRes.status, 400, `Expected 400 for tampered cursor, got ${tamperedRes.status}`);

      // Unauthenticated request must be rejected (401)
      const unauthRes = await fetch(
        `http://127.0.0.1:3000/api/recordings/${encodeURIComponent(createdRecordingId)}/transcript`
      );
      assert.equal(unauthRes.status, 401, `Expected 401 for unauthenticated transcript request, got ${unauthRes.status}`);

      await signOut(clientAuth);

      // Cross-tenant / unauthorized user must be rejected (403 or 404)
      const outsiderCred = await signInWithEmailAndPassword(clientAuth, outsiderEmail, testPass);
      const outsiderToken = await outsiderCred.user.getIdToken();
      const crossTenantRes = await fetch(
        `http://127.0.0.1:3000/api/recordings/${encodeURIComponent(createdRecordingId)}/transcript`,
        { headers: { Authorization: `Bearer ${outsiderToken}` } }
      );
      assert.ok(
        crossTenantRes.status === 403 || crossTenantRes.status === 404,
        `Expected 403 or 404 for unauthorized user, got ${crossTenantRes.status}`
      );

      const analyticsRes = await fetch(
        `http://127.0.0.1:3000/api/integrations/google-drive/folders/${encodeURIComponent(sourceId)}/analytics`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      assert.equal(analyticsRes.status, 200, `Analytics endpoint returned ${analyticsRes.status}`);
      const analyticsJson: any = await analyticsRes.json();
      assert.equal(analyticsJson.completedFiles, 1);
      assert.equal(analyticsJson.processingFiles, 0);
      assert.equal(analyticsJson.enqueuedFiles, 0);
      assert.equal(analyticsJson.failedFiles, 0);

      await signOut(clientAuth);
    });

    await test('E2E: Repeated dispatch to local worker is idempotent and does not create duplicate transcripts', async () => {
      assert.ok(createdJobId, 'Expected createdJobId');
      const dupRes = await fetch('http://127.0.0.1:3000/api/internal/workers/ingestion', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.INTERNAL_WORKER_SECRET}`,
        },
        body: JSON.stringify({ jobId: createdJobId, dispatchEpoch: 1 }),
      });
      assert.equal(dupRes.status, 200);
      const dupJson: any = await dupRes.json();
      assert.equal(dupJson.ignored, true);

      const versionsSnap = await db
        .collection('recordings')
        .doc(createdRecordingId)
        .collection('transcriptVersions')
        .get();
      assert.equal(versionsSnap.size, 1, 'Expected exactly 1 published transcript version after repeated dispatch');
    });
  } finally {
    await deleteApp(clientApp).catch(() => {});
    if (createdRecordingId) await db.collection('recordings').doc(createdRecordingId).delete().catch(() => {});
    if (createdJobId) await db.collection('ingestionJobs').doc(createdJobId).delete().catch(() => {});
    await db.collection('monitoredSourceDiscoveries').doc(discoveryId).delete().catch(() => {});
    await db.collection('sourceSyncSchedules').doc(sourceId).delete().catch(() => {});
    await db.collection('monitoredSources').doc(sourceId).delete().catch(() => {});
    await db.collection('users').doc(userRec.uid).delete().catch(() => {});
    await admin.auth().deleteUser(userRec.uid).catch(() => {});
    await admin.auth().deleteUser(outsiderUser.uid).catch(() => {});
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
