/**
 * EchoNote — Live Emulator End-to-End Verification: Automated Folder Monitoring & Intelligence
 *
 * Exercises the REAL production pipeline end-to-end against Firebase Auth, Firestore & Storage Emulators:
 *   1. Credential encryption & storage (MonitoredSourceCredentialStore + integrationSecurity)
 *   2. Folder registration via POST /api/integrations/google-drive/folders (not direct Firestore seeding)
 *   3. Local synchronization trigger via POST /api/integrations/google-drive/folders/:id/sync
 *   4. Discovery + delta sync via GoogleDriveSyncWorkerRunner & GoogleDriveProviderAdapter (mocked ONLY at Google Drive HTTP boundary)
 *   5. Audio download + upload to Firebase Storage Emulator + recording creation (with 8-year retention) + ingestion job creation
 *   6. Real worker execution via workerServer.ts (POST /api/internal/workers/ingestion) downloading from Storage Emulator
 *   7. Gemini transcription (mocked ONLY at Gemini SDK boundary) + keyword & speaker extraction + persistence
 *   8. Analytics, keywords & speakers retrieval via GET /api/integrations/google-drive/folders/:id/{analytics,keywords,speakers}
 *   9. Duplicate sync event idempotency (zero duplicate recordings or contributions)
 *  10. Modified source file change event handling
 *  11. Transient worker failure -> retryable_failed -> retry -> completion
 *  12. Full resource cleanup (Firestore, Storage Emulator, Auth Emulator, HTTP servers)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createRequire } from 'node:module';
import { FieldValue } from 'firebase-admin/firestore';

import {
  getAuthoritativeBucketName,
  getAdminBucket,
} from '../lib/firebaseAdmin.ts';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type FirestoreLike,
} from '../lib/monitoredSourceFirestoreAdapter.ts';
import { MonitoredSourceCredentialStore } from '../lib/monitoredSourceCredentialStore.ts';
import { GoogleDriveOAuthTokenProvider } from '../lib/googleDriveOAuthTokenProvider.ts';
import {
  GoogleDriveProviderAdapter,
  type GoogleDriveHttpClientLike,
} from '../lib/googleDriveProviderAdapter.ts';
import { resolveGoogleDriveSyncWorkerRunner } from '../lib/googleDriveSyncWorkerRunner.ts';
import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.ts';
import { createConfigurableMonitoredSourceBridge } from '../lib/monitoredSourceFactory.ts';
import {
  createFirestoreIngestionJobPersistenceAdapter,
  createFirestoreReconcilerCursorStore,
} from '../lib/ingestionJobFirestoreAdapter.ts';
import { createConfigurableTranscriptionProcessor } from '../lib/ingestionProcessorFactory.ts';
import { createWorkerApp } from '../workerServer.ts';
import {
  encryptSecret,
} from '../lib/integrationSecurity.ts';
import type {
  EnqueueIngestionTaskParams,
  EnqueueIngestionTaskResult,
  IngestionQueueAdapter,
} from '../lib/ingestionJobService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
process.env.VITE_USE_FIREBASE_EMULATOR = 'true';
process.env.LOCAL_EMULATOR_MODE = 'true';
process.env.ENABLE_MONITORED_SOURCES = 'true';
process.env.ENABLE_INGESTION_WORKER = 'true';
if (!process.env.INTEGRATION_ENCRYPTION_KEY && !process.env.OAUTH_TOKEN_ENCRYPTION_KEY) {
  process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64');
}

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'echonote-2509';
if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

// Build a valid minimal PCM WAV buffer for realistic audio upload/download
function buildMinimalWavBuffer(durationSamples = 8000): Buffer {
  const dataSize = durationSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(8000, 24); // Sample rate
  buf.writeUInt32LE(16000, 28); // Byte rate
  buf.writeUInt16LE(2, 32);  // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

interface FakeDriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: string;
  modifiedTime: string;
  createdTime: string;
  trashed: boolean;
  parents: string[];
  md5Checksum: string;
  headRevisionId: string;
  content: Buffer;
}

class FakeGoogleDriveHttpClient implements GoogleDriveHttpClientLike {
  readonly files = new Map<string, FakeDriveFile>();
  readonly pendingChanges: Array<{
    changeType: 'file';
    time: string;
    removed: boolean;
    fileId: string;
    file?: Omit<FakeDriveFile, 'content'>;
  }> = [];
  startPageTokenCounter = 100;

  addFolder(id: string, name: string) {
    const now = new Date(Date.now() - 120_000).toISOString();
    this.files.set(id, {
      id,
      name,
      mimeType: 'application/vnd.google-apps.folder',
      size: '0',
      modifiedTime: now,
      createdTime: now,
      trashed: false,
      parents: ['root'],
      md5Checksum: `folder_${id}`,
      headRevisionId: 'rev_folder_1',
      content: Buffer.alloc(0),
    });
  }

  upsertAudioFile(file: FakeDriveFile, emitChange = false) {
    this.files.set(file.id, file);
    if (emitChange) {
      const { content: _c, ...meta } = file;
      this.pendingChanges.push({
        changeType: 'file',
        time: file.modifiedTime,
        removed: false,
        fileId: file.id,
        file: meta,
      });
    }
  }

  async fetch(url: string): Promise<Response> {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/drive\/v3/, '');

    if (path === '/changes/startPageToken') {
      const tok = String(this.startPageTokenCounter);
      return new Response(JSON.stringify({ startPageToken: tok }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (path === '/changes') {
      const batch = this.pendingChanges.splice(0, this.pendingChanges.length);
      this.startPageTokenCounter += 1;
      return new Response(
        JSON.stringify({
          newStartPageToken: String(this.startPageTokenCounter),
          changes: batch,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }

    if (path === '/files') {
      const q = parsed.searchParams.get('q') || '';
      const parentMatch = q.match(/'([^']+)'\s+in\s+parents/);
      const parentId = parentMatch ? parentMatch[1] : null;
      const items = [...this.files.values()]
        .filter((f) => !parentId || f.parents.includes(parentId))
        .map(({ content: _c, ...meta }) => meta);
      return new Response(JSON.stringify({ files: items }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const fileMatch = path.match(/^\/files\/([^/]+)$/);
    if (fileMatch) {
      const fileId = decodeURIComponent(fileMatch[1]);
      const entry = this.files.get(fileId);
      if (!entry) {
        return new Response(JSON.stringify({ error: { code: 404, message: 'File not found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.searchParams.get('alt') === 'media') {
        return new Response(new Uint8Array(entry.content), {
          status: 200,
          headers: { 'content-type': entry.mimeType },
        });
      }
      const { content: _c, ...meta } = entry;
      return new Response(
        JSON.stringify({
          ...meta,
          capabilities: { canDownload: true },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }

    return new Response(JSON.stringify({ error: { code: 404, message: `Unhandled Drive URL: ${path}` } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }
}

async function createEmulatorUser(email: string, password: string, displayName: string) {
  const userRecord = await admin.auth().createUser({ email, password, displayName });
  const apiKey = process.env.VITE_FIREBASE_API_KEY || 'fake-api-key';
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!;
  const res = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const data = (await res.json()) as any;
  assert.ok(data.idToken, `Failed to sign in emulator user ${email}: ${JSON.stringify(data)}`);
  return { uid: userRecord.uid as string, email, idToken: data.idToken as string };
}

async function listenApp(app: express.Express): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve({ server, port: addr.port });
    });
    server.on('error', reject);
  });
}

async function apiJson(baseUrl: string, method: string, path: string, token: string, body?: any) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function run() {
  const ts = Date.now();
  const owner = await createEmulatorUser(`fm.e2e.${ts}@echonote.local`, 'TestPass!2026', 'FM E2E Owner');
  const credentialId = `cred_fm_e2e_${ts}`;
  const driveFolderId = `drv_folder_e2e_${ts}`;
  const file1Id = `drv_audio_1_${ts}`;
  const file2Id = `drv_audio_2_${ts}`;
  const workerSecret = `fm-e2e-worker-secret-${ts}`;

  const bucketName = getAuthoritativeBucketName();
  const bucket = getAdminBucket(bucketName);
  const monitoredPersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as unknown as FirestoreLike, {
    serverTimestampProvider: () => FieldValue.serverTimestamp(),
  });
  const credentialStore = new MonitoredSourceCredentialStore(db as unknown as FirestoreLike);
  const ingestionJobPersistence = createFirestoreIngestionJobPersistenceAdapter(db as any);
  const cursorStore = createFirestoreReconcilerCursorStore(db as any);

  const fakeDriveHttp = new FakeGoogleDriveHttpClient();
  fakeDriveHttp.addFolder(driveFolderId, `Engineering Meetings ${ts}`);

  const tokenProvider = new GoogleDriveOAuthTokenProvider({
    credentialStore,
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    oauth2ClientFactory: () => ({
      setCredentials() {},
      async getAccessToken() {
        return { token: `mock-access-token-${ts}` };
      },
    }),
  });
  const driveClient = new GoogleDriveProviderAdapter({
    tokenProvider,
    httpClient: fakeDriveHttp,
  });

  // External Gemini AI boundary mock (tracks calls + supports transient failure simulation)
  let geminiCallCount = 0;
  let failNextGeminiCall = false;
  let currentTranscriptScenario: 'v1' | 'v2' | 'retry' = 'v1';

  const mockGeminiClient = {
    models: {
      async generateContent() {
        geminiCallCount += 1;
        if (failNextGeminiCall) {
          failNextGeminiCall = false;
          const transientErr: any = new Error('503 Service Unavailable: transient Gemini upstream timeout');
          transientErr.status = 503;
          throw transientErr;
        }
        const payload =
          currentTranscriptScenario === 'v1'
            ? {
                transcript: [
                  { speaker: 'Alice', text: 'Kubernetes deployment checklist and security audit are due Friday.', startTime: 0, endTime: 4 },
                  { speaker: 'Bob', text: 'Security audit passed staging and deployment checklist is ready.', startTime: 5, endTime: 9 },
                ],
                summary: {
                  mainTopic: `Q1 Deployment Sync ${ts}`,
                  keyPoints: ['Security audit passed staging'],
                  decisions: ['Proceed with Friday deployment'],
                  actionItems: ['Finalize deployment checklist'],
                },
              }
            : currentTranscriptScenario === 'v2'
            ? {
                transcript: [
                  { speaker: 'Alice', text: 'Updated rollback playbook and canary telemetry alerts verified.', startTime: 0, endTime: 4 },
                  { speaker: 'Carol', text: 'Canary telemetry alerts confirmed zero regressions.', startTime: 5, endTime: 9 },
                ],
                summary: {
                  mainTopic: `Q1 Deployment Sync Revised ${ts}`,
                  keyPoints: ['Canary telemetry alerts verified'],
                  decisions: ['Enable automated rollback playbook'],
                  actionItems: ['Monitor canary telemetry'],
                },
              }
            : {
                transcript: [
                  { speaker: 'Dave', text: 'Database failover drill and disaster recovery passed cleanly.', startTime: 0, endTime: 4 },
                ],
                summary: {
                  mainTopic: `DR Failover Drill ${ts}`,
                  keyPoints: ['Disaster recovery passed'],
                  decisions: ['Close failover ticket'],
                  actionItems: ['Archive failover logs'],
                },
              };
        return { text: JSON.stringify(payload) };
      },
    },
  };

  let workerUrl = '';
  const enqueuedJobs: EnqueueIngestionTaskParams[] = [];
  const workerDispatches: Array<{ jobId: string; status: number; body: any }> = [];

  const dispatchJobToWorker = async (jobId: string, dispatchEpoch?: number) => {
    const res = await fetch(`${workerUrl}/api/internal/workers/ingestion`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${workerSecret}`,
      },
      body: JSON.stringify({
        jobId,
        ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    workerDispatches.push({ jobId, status: res.status, body });
    return { status: res.status, body };
  };

  const localHttpQueueAdapter: IngestionQueueAdapter = {
    provider: 'cloud_tasks',
    async enqueueTask(params: EnqueueIngestionTaskParams): Promise<EnqueueIngestionTaskResult> {
      enqueuedJobs.push(params);
      return { taskName: `local-worker-task-${params.taskId}` };
    },
  };

  const bridge = createConfigurableMonitoredSourceBridge({
    db: db as unknown as FirestoreLike,
    bucket: bucket as any,
    sourcePersistence: monitoredPersistence,
    ingestionJobPersistence,
    ingestionQueueAdapter: localHttpQueueAdapter,
  });

  const syncRunnerRes = resolveGoogleDriveSyncWorkerRunner({
    persistence: monitoredPersistence,
    clientFactory: async () => driveClient,
    bridge,
    stabilityWindowMs: 0,
  });
  assert.ok(syncRunnerRes.configured && syncRunnerRes.runner, 'Sync runner must configure cleanly');

  const workerApp = createWorkerApp({
    env: {
      LOCAL_EMULATOR_MODE: 'true',
      NODE_ENV: 'test',
      ENABLE_INGESTION_WORKER: 'true',
      INTERNAL_WORKER_SECRET: workerSecret,
      ENABLE_MONITORED_SOURCES: 'false',
    },
    persistence: ingestionJobPersistence,
    cursorStore,
    queueAdapter: localHttpQueueAdapter,
    localWorkerSecret: workerSecret,
    skipFirebaseValidation: true,
    processorFactory: () =>
      createConfigurableTranscriptionProcessor({
        db: db as unknown as FirestoreLike,
        bucket: bucket as any,
        geminiClient: mockGeminiClient as any,
      }),
  });

  const apiApp = express();
  apiApp.use(express.json());
  const requireAuth = async (req: any, res: any, next: any) => {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }
    try {
      const decoded = await admin.auth().verifyIdToken(h.slice(7));
      req.user = { uid: decoded.uid, email: decoded.email || '' };
      return next();
    } catch {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }
  };

  registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
    app: apiApp,
    db: db as any,
    connectionService: null,
    credentialStore,
    tokenProvider,
    driveClient,
    requireAuth: requireAuth as any,
    checkOrgAccess: (async () => ({ hasAccess: false })) as any,
    recordOrgAuditEvent: async () => {},
    persistence: monitoredPersistence,
    getSyncRunner: () => syncRunnerRes.runner,
  });

  const workerSrv = await listenApp(workerApp);
  workerUrl = `http://127.0.0.1:${workerSrv.port}`;
  const apiSrv = await listenApp(apiApp);
  const apiUrl = `http://127.0.0.1:${apiSrv.port}`;

  let registeredSourceId: string | null = null;
  const createdStoragePaths: string[] = [];

  try {
    // 1. Save encrypted OAuth credential via real MonitoredSourceCredentialStore + integrationSecurity
    const encryptedRefreshToken = encryptSecret(`1//mock-refresh-token-${ts}`);
    const nowIso = new Date().toISOString();
    await credentialStore.saveCredential({
      id: credentialId,
      provider: 'google_drive',
      userId: owner.uid,
      organizationId: null,
      connectedAccountSubject: `google_acct_${ts}`,
      connectedAccountEmail: owner.email,
      encryptedRefreshToken,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      status: 'active',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // 2. Register folder via REAL API route POST /api/integrations/google-drive/folders
    const regRes = await apiJson(apiUrl, 'POST', '/api/integrations/google-drive/folders', owner.idToken, {
      folderId: driveFolderId,
      displayName: `Engineering Meetings ${ts}`,
      credentialId,
    });
    assert.equal(regRes.status, 201, `Folder registration failed: ${JSON.stringify(regRes.data)}`);
    registeredSourceId = regRes.data.folder?.id || regRes.data.source?.id;
    assert.ok(registeredSourceId, `Missing registered folder ID: ${JSON.stringify(regRes.data)}`);

    const sourceDoc = await db.collection('monitoredSources').doc(registeredSourceId).get();
    assert.ok(sourceDoc.exists, 'monitoredSources doc must be persisted by registration');
    const scheduleDoc = await db.collection('sourceSyncSchedules').doc(registeredSourceId).get();
    assert.ok(scheduleDoc.exists, 'sourceSyncSchedules doc must be persisted by registration');
    console.log('PASS 1: Folder registered through real API route (monitoredSources + sourceSyncSchedules persisted).');

    // 3. Seed realistic audio file in Drive mock and trigger REAL sync endpoint
    const wav1 = buildMinimalWavBuffer(4000);
    const file1Time = new Date(Date.now() - 120_000).toISOString();
    fakeDriveHttp.upsertAudioFile({
      id: file1Id,
      name: `Deployment_Sync_${ts}.wav`,
      mimeType: 'audio/wav',
      size: String(wav1.length),
      modifiedTime: file1Time,
      createdTime: file1Time,
      trashed: false,
      parents: [driveFolderId],
      md5Checksum: `md5_v1_${ts}`,
      headRevisionId: 'rev_1',
      content: wav1,
    });

    const sync1Res = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(sync1Res.status, 200, `Initial sync failed: ${JSON.stringify(sync1Res.data)}`);
    assert.equal(enqueuedJobs.length, 1, 'Initial sync must enqueue exactly 1 ingestion job');
    await dispatchJobToWorker(enqueuedJobs[0].jobId, enqueuedJobs[0].dispatchEpoch);
    assert.equal(workerDispatches[0]?.status, 200, `Worker failed on job 1: ${JSON.stringify(workerDispatches[0])}`);

    // Reconcile enqueued discovery under the source sync worker claim (Section 5 completion + intelligence indexing)
    const reconcile1Res = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(reconcile1Res.status, 200, `Reconcile sync failed: ${JSON.stringify(reconcile1Res.data)}`);

    const rec1Id = enqueuedJobs[0].recordingId;
    const rec1Snap = await db.collection('recordings').doc(rec1Id).get();
    assert.ok(rec1Snap.exists, 'Recording must be created in Firestore');
    const rec1 = rec1Snap.data()!;
    if (rec1.storagePath) createdStoragePaths.push(rec1.storagePath);
    assert.equal(rec1.status, 'completed', 'Recording must be transcribed to completed');
    assert.ok(rec1.retentionUntil, 'Recording must carry authoritative 8-year retentionUntil');
    assert.ok(Array.isArray(rec1.transcript) && rec1.transcript.length === 2, 'Transcript segments persisted');

    const contribs1Snap = await db
      .collection('sourceIntelligenceContributions')
      .where('sourceId', '==', registeredSourceId)
      .get();
    assert.equal(contribs1Snap.size, 1, 'Exactly 1 intelligence contribution must be persisted in sourceIntelligenceContributions');
    const subContrib1 = await db
      .collection('monitoredSources')
      .doc(registeredSourceId)
      .collection('contributions')
      .doc(rec1Id)
      .get();
    assert.ok(subContrib1.exists, 'Subcollection monitoredSources/{id}/contributions/{recId} must be persisted');
    console.log('PASS 2: Initial sync detected audio, uploaded to Storage Emulator, transcribed via worker, and persisted recording + intelligence.');

    // 4. Retrieve analytics, keywords, speakers through REAL API endpoints
    const analyticsRes = await apiJson(apiUrl, 'GET', `/api/integrations/google-drive/folders/${registeredSourceId}/analytics`, owner.idToken);
    assert.equal(analyticsRes.status, 200, `Analytics failed: ${JSON.stringify(analyticsRes.data)}`);
    const kwRes = await apiJson(apiUrl, 'GET', `/api/integrations/google-drive/folders/${registeredSourceId}/keywords`, owner.idToken);
    assert.equal(kwRes.status, 200, `Keywords failed: ${JSON.stringify(kwRes.data)}`);
    const spkRes = await apiJson(apiUrl, 'GET', `/api/integrations/google-drive/folders/${registeredSourceId}/speakers`, owner.idToken);
    assert.equal(spkRes.status, 200, `Speakers failed: ${JSON.stringify(spkRes.data)}`);

    const kwJson = JSON.stringify(kwRes.data).toLowerCase();
    const spkJson = JSON.stringify(spkRes.data);
    assert.ok(kwJson.includes('security') || kwJson.includes('deployment'), `Expected extracted keywords in response: ${kwJson}`);
    assert.ok(spkJson.includes('Alice') && spkJson.includes('Bob'), `Expected extracted speakers Alice & Bob: ${spkJson}`);
    console.log('PASS 3: Analytics, keywords, and speakers APIs returned extracted intelligence.');

    // 5. Duplicate sync event must NOT create duplicate recordings or contributions
    const syncDupRes = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(syncDupRes.status, 200, `Duplicate sync failed: ${JSON.stringify(syncDupRes.data)}`);
    assert.equal(enqueuedJobs.length, 1, 'Duplicate unchanged sync must not enqueue a new ingestion job');
    const contribsDupSnap = await db
      .collection('sourceIntelligenceContributions')
      .where('sourceId', '==', registeredSourceId)
      .get();
    assert.equal(contribsDupSnap.size, 1, 'Duplicate sync must not create duplicate contributions');
    console.log('PASS 4: Duplicate sync verified idempotent (no duplicate recording or contribution).');

    // 6. Modified source file emits Drive change with new md5Checksum/revision -> re-ingested cleanly
    currentTranscriptScenario = 'v2';
    const wav2 = buildMinimalWavBuffer(5000);
    const file1ModTime = new Date(Date.now() - 90_000).toISOString();
    fakeDriveHttp.upsertAudioFile(
      {
        id: file1Id,
        name: `Deployment_Sync_${ts}.wav`,
        mimeType: 'audio/wav',
        size: String(wav2.length),
        modifiedTime: file1ModTime,
        createdTime: file1Time,
        trashed: false,
        parents: [driveFolderId],
        md5Checksum: `md5_v2_${ts}`,
        headRevisionId: 'rev_2',
        content: wav2,
      },
      true
    );

    const syncModRes = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(syncModRes.status, 200, `Modified file sync failed: ${JSON.stringify(syncModRes.data)}`);
    assert.equal(enqueuedJobs.length, 2, 'Modified file change must enqueue a new ingestion job');
    await dispatchJobToWorker(enqueuedJobs[1].jobId, enqueuedJobs[1].dispatchEpoch);
    assert.equal(workerDispatches[1]?.status, 200, `Worker failed on modified file job: ${JSON.stringify(workerDispatches[1])}`);
    const reconcile2Res = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(reconcile2Res.status, 200, `Reconcile sync 2 failed: ${JSON.stringify(reconcile2Res.data)}`);

    const rec2Id = enqueuedJobs[1].recordingId;
    const rec2Snap = await db.collection('recordings').doc(rec2Id).get();
    if (rec2Snap.data()?.storagePath) createdStoragePaths.push(rec2Snap.data()!.storagePath);
    const spkAfterMod = await apiJson(apiUrl, 'GET', `/api/integrations/google-drive/folders/${registeredSourceId}/speakers`, owner.idToken);
    assert.equal(spkAfterMod.status, 200);
    assert.ok(JSON.stringify(spkAfterMod.data).includes('Carol'), 'Modified file speaker Carol must be reflected in speakers API');
    console.log('PASS 5: Modified source file change detected, re-ingested, and reflected in folder intelligence.');

    // 7. Failure and retry behavior: transient Gemini 503 -> retryable_failed -> retry -> completed
    currentTranscriptScenario = 'retry';
    failNextGeminiCall = true;
    const wav3 = buildMinimalWavBuffer(3500);
    const file2Time = new Date(Date.now() - 90_000).toISOString();
    fakeDriveHttp.upsertAudioFile(
      {
        id: file2Id,
        name: `Failover_Drill_${ts}.wav`,
        mimeType: 'audio/wav',
        size: String(wav3.length),
        modifiedTime: file2Time,
        createdTime: file2Time,
        trashed: false,
        parents: [driveFolderId],
        md5Checksum: `md5_file2_${ts}`,
        headRevisionId: 'rev_f2_1',
        content: wav3,
      },
      true
    );

    const syncRetryRes = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(syncRetryRes.status, 200, `Retry file sync failed: ${JSON.stringify(syncRetryRes.data)}`);
    assert.equal(enqueuedJobs.length, 3, 'New file must enqueue 3rd ingestion job');
    const retryJobId = enqueuedJobs[2].jobId;
    const retryRecId = enqueuedJobs[2].recordingId;
    const retryRecSnap0 = await db.collection('recordings').doc(retryRecId).get();
    if (retryRecSnap0.data()?.storagePath) createdStoragePaths.push(retryRecSnap0.data()!.storagePath);

    // First attempt failed transiently -> worker schedules durable retry_wait (200 retryScheduled: true)
    await dispatchJobToWorker(retryJobId, enqueuedJobs[2].dispatchEpoch);
    assert.equal(workerDispatches[2]?.status, 200, `Expected 200 retry_wait response: ${JSON.stringify(workerDispatches[2])}`);
    assert.equal(workerDispatches[2]?.body?.status, 'retry_wait');
    assert.equal(workerDispatches[2]?.body?.retryScheduled, true);
    const failedJobSnap = await db.collection('ingestionJobs').doc(retryJobId).get();
    assert.equal(failedJobSnap.data()?.status, 'retry_wait', 'Failed transient job must transition to retry_wait');
    const retryEpoch = failedJobSnap.data()?.dispatchEpoch ?? 1;

    // Clear backoff so immediate retry in test succeeds via worker endpoint
    await db.collection('ingestionJobs').doc(retryJobId).update({
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    const retryDispatch = await dispatchJobToWorker(retryJobId, retryEpoch);
    assert.equal(retryDispatch.status, 200, `Worker retry must succeed: ${JSON.stringify(retryDispatch)}`);

    const completedJobSnap = await db.collection('ingestionJobs').doc(retryJobId).get();
    assert.equal(completedJobSnap.data()?.status, 'completed', 'Retried job must reach completed');
    const reconcile3Res = await apiJson(apiUrl, 'POST', `/api/integrations/google-drive/folders/${registeredSourceId}/sync`, owner.idToken);
    assert.equal(reconcile3Res.status, 200, `Reconcile sync 3 failed: ${JSON.stringify(reconcile3Res.data)}`);
    const spkFinal = await apiJson(apiUrl, 'GET', `/api/integrations/google-drive/folders/${registeredSourceId}/speakers`, owner.idToken);
    assert.ok(JSON.stringify(spkFinal.data).includes('Dave'), 'Retried recording speaker Dave must appear in folder speakers API');
    console.log('PASS 6: Transient worker failure transitioned to retryable_failed and succeeded on retry.');

    console.log('\n🎉 AUTOMATED FOLDER MONITORING FULL E2E PIPELINE VERIFIED!');
  } finally {
    await new Promise<void>((r) => apiSrv.server.close(() => r()));
    await new Promise<void>((r) => workerSrv.server.close(() => r()));

    for (const sp of createdStoragePaths) {
      await bucket.file(sp).delete().catch(() => {});
    }

    const deleteByField = async (coll: string, field: string, value: string) => {
      const snap = await db.collection(coll).where(field, '==', value).get().catch(() => null);
      if (!snap) return;
      for (const doc of snap.docs) {
        await doc.ref.delete().catch(() => {});
      }
    };

    if (registeredSourceId) {
      await deleteByField('sourceIntelligenceContributions', 'sourceId', registeredSourceId);
      const subContribs = await db.collection('monitoredSources').doc(registeredSourceId).collection('contributions').get().catch(() => null);
      if (subContribs) {
        for (const doc of subContribs.docs) await doc.ref.delete().catch(() => {});
      }
      await db.collection('monitoredSources').doc(registeredSourceId).delete().catch(() => {});
      await db.collection('sourceSyncSchedules').doc(registeredSourceId).delete().catch(() => {});
      await deleteByField('monitoredSourceDispatches', 'sourceId', registeredSourceId);
      await deleteByField('monitoredSourceDiscoveries', 'sourceId', registeredSourceId);
      await deleteByField('monitoredSourceFolderPaths', 'sourceId', registeredSourceId);
      await deleteByField('monitoredSourceCheckpoints', 'sourceId', registeredSourceId);
      await deleteByField('folderIntelligenceContributions', 'sourceId', registeredSourceId);
    }
    await deleteByField('recordings', 'userId', owner.uid);
    await deleteByField('ingestionJobs', 'userId', owner.uid);
    await deleteByField('uploadSessions', 'userId', owner.uid);
    await db.collection('monitoredSourceCredentials').doc(credentialId).delete().catch(() => {});
    await admin.auth().deleteUser(owner.uid).catch(() => {});
  }
}

run().catch((err) => {
  console.error('❌ Folder Monitoring E2E failed:', err);
  process.exit(1);
});
