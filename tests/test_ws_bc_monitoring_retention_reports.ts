/**
 * Workstream B & C Regression Suite
 * Verifies:
 * - B1: Lazy syncRunner resolution in Google Drive OAuth manual sync route
 * - B2: 8-year retentionUntil / legalHold enforcement + full linked cleanup (preserving audit logs)
 * - B3: Monitored-source worker SA isolation in resolveMonitoredSourceWorkerOidcConfig
 * - C1: GCS Bucket .file().download() + fail-closed (no mock fallback) in recurringReportDeliveryService
 * - C2: Real PPTX & XLSX binary generation validity (PK\x03\x04 + required OOXML parts)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import JSZip from 'jszip';
import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.ts';
import { createRetentionPurgeHandler } from '../lib/adminWorkerRoutes.ts';
import { purgeRecordingStorageAndDocs } from '../lib/recordingDeletionRoutes.ts';
import { resolveMonitoredSourceWorkerOidcConfig } from '../workerServer.ts';
import { registerReportDeliveryRoutes, generateReportDownloadToken } from '../lib/recurringReportDeliveryService.ts';
import { generateProjectStatusExcel, generateProjectStatusPowerPoint } from '../services/reportService.ts';

function startTestServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function testB1LazySyncRunner() {
  const prevLocal = process.env.LOCAL_EMULATOR_MODE;
  const prevEnv = process.env.NODE_ENV;
  process.env.LOCAL_EMULATOR_MODE = 'true';
  process.env.NODE_ENV = 'test';
  try {
    let activeRunner: any = null;
    const app = express();
    app.use(express.json());
    const stubPersistence: any = {
      getSource: async (id: string) => ({
        id,
        sourceType: 'google_drive',
        organizationId: null,
        userId: 'u1',
        status: 'active',
      }),
      getSchedule: async () => ({
        id: 'src1',
        status: 'active',
        nextSyncAt: '2026-01-01T00:00:00Z',
        dispatchFencingToken: 1,
        leaseExpiresAt: Date.now() + 60000,
      }),
      getDispatch: async () => ({
        id: 'disp1',
        sourceId: 'src1',
        organizationId: null,
        userId: 'u1',
        scheduledSlot: '2026-01-01T00:00:00Z',
        fencingToken: 1,
        status: 'claimed',
        attemptCount: 0,
      }),
      transitionDispatch: async () => ({
        id: 'disp1',
        sourceId: 'src1',
        status: 'completed',
        fencingToken: 1,
      }),
      claimScheduleAndCreateDispatch: async () => ({
        schedule: { id: 'src1', status: 'active' },
        dispatch: { id: 'disp1', fencingToken: 1 },
      }),
      renewDispatchLease: async () => ({ renewed: true }),
      completeDispatchSuccess: async () => {},
      failDispatchRetryable: async () => {},
    };
    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      persistence: stubPersistence,
      requireAuth: (req: any, _res, next) => {
        req.user = { uid: 'u1', email: 'u1@example.com' };
        next();
      },
      getSyncRunner: () => activeRunner,
    });

    const { server, baseUrl } = await startTestServer(app);
    try {
      const res503 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src1/sync`, { method: 'POST' });
      assert.equal(res503.status, 503, 'Should fail closed with 503 when getSyncRunner() returns null');

      let runnerCalled = false;
      activeRunner = {
        run: async () => {
          runnerCalled = true;
          return { processed: 1, discovered: 1 };
        },
      };
      const res200 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src1/sync`, { method: 'POST' });
      const body200 = await res200.json().catch(() => ({}));
      assert.equal(res200.status, 200, `Should succeed once getSyncRunner() resolves, got: ${JSON.stringify(body200)}`);
      assert.equal(runnerCalled, true);
    } finally {
      server.close();
    }
  } finally {
    process.env.LOCAL_EMULATOR_MODE = prevLocal;
    process.env.NODE_ENV = prevEnv;
  }
  console.log('PASS B1: Lazy getSyncRunner wiring works and fails closed when null.');
}

async function testB2RetentionAndPurge() {
  const deletedDocs: string[] = [];
  const deletedFiles: string[] = [];
  const pastIso = new Date(Date.now() - 10 * 86400000).toISOString();
  const futureIso = new Date(Date.now() + 365 * 86400000).toISOString();

  const docsByCol: Record<string, Array<{ id: string; data: () => any }>> = {
    recordings: [
      { id: 'rec_hold', data: () => ({ id: 'rec_hold', userId: 'u1', deletedAt: pastIso, retentionUntil: pastIso, legalHold: true }) },
      { id: 'rec_future', data: () => ({ id: 'rec_future', userId: 'u1', deletedAt: pastIso, retentionUntil: futureIso, legalHold: false }) },
      { id: 'rec_expired', data: () => ({ id: 'rec_expired', userId: 'u1', retentionUntil: pastIso, legalHold: false, storagePath: 'recordings/u1/rec_expired/audio.webm' }) },
    ],
    decisionHistory: [{ id: 'dec1', data: () => ({ recordingId: 'rec_expired' }) }],
    transcriptVersions: [{ id: 'tv1', data: () => ({ recordingId: 'rec_expired' }) }],
    transcriptChunks: [{ id: 'tc1', data: () => ({ recordingId: 'rec_expired' }) }],
    transcriptChangeManifests: [],
    translationVersions: [],
    translationChunks: [],
    folderIntelligenceContributions: [{ id: 'fic1', data: () => ({ recordingId: 'rec_expired' }) }],
    intelligenceContributions: [],
    generatedReports: [{ id: 'rep1', data: () => ({ meetingId: 'rec_expired' }) }],
    authAuditLogs: [{ id: 'audit1', data: () => ({ recordingId: 'rec_expired' }) }],
  };

  const makeRef = (col: string, id: string) => ({ path: `${col}/${id}`, id, col });
  const fakeDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(col, id),
      where: (field: string, op: string, val: any) => ({
        limit: () => ({
          get: async () => {
            const list = (docsByCol[col] || []).filter((d) => {
              const data = d.data();
              if (op === '!=') return data[field] !== val && data[field] !== undefined;
              if (op === '<=') return typeof data[field] === 'string' && data[field] <= val;
              return data[field] === val;
            });
            return { docs: list.map((d) => ({ ...d, ref: makeRef(col, d.id) })) };
          },
        }),
        get: async () => {
          const list = (docsByCol[col] || []).filter((d) => d.data()[field] === val);
          return { docs: list.map((d) => ({ ...d, ref: makeRef(col, d.id) })) };
        },
      }),
    }),
    batch: () => {
      const pending: any[] = [];
      return {
        delete: (ref: any) => pending.push(ref),
        commit: async () => {
          for (const r of pending) deletedDocs.push(r.path);
        },
      };
    },
  };

  const fakeBucket: any = {
    file: (p: string) => ({
      exists: async () => [true],
      delete: async () => {
        deletedFiles.push(p);
      },
    }),
    getFiles: async () => [[]],
  };

  const app = express();
  app.use(express.json());
  app.post(
    '/api/admin/retention/purge-expired',
    createRetentionPurgeHandler({
      db: fakeDb,
      getBucket: () => fakeBucket,
      purgeRecordingStorageAndDocs: (d, b, rec) => purgeRecordingStorageAndDocs(d, b, rec),
      authenticateWorker: async () => ({ authorized: true, identity: 'test-worker' }),
    })
  );

  const { server, baseUrl } = await startTestServer(app);
  try {
    const res = await fetch(`${baseUrl}/api/admin/retention/purge-expired`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retentionDays: 2922 }),
    });
    const body: any = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.eligibleCount, 1);
    assert.equal(body.purgedCount, 1);
    assert.deepEqual(deletedFiles, ['recordings/u1/rec_expired/audio.webm']);
    assert.ok(deletedDocs.includes('recordings/rec_expired'));
    assert.ok(deletedDocs.includes('transcriptions/rec_expired'));
    assert.ok(deletedDocs.includes('transcriptVersions/tv1'));
    assert.ok(deletedDocs.includes('transcriptChunks/tc1'));
    assert.ok(deletedDocs.includes('folderIntelligenceContributions/fic1'));
    assert.ok(deletedDocs.includes('generatedReports/rep1'));
    assert.ok(!deletedDocs.includes('recordings/rec_hold'), 'Legal hold must never be purged');
    assert.ok(!deletedDocs.includes('recordings/rec_future'), 'Future retentionUntil must never be purged');
    assert.ok(!deletedDocs.includes('authAuditLogs/audit1'), 'Audit logs must be preserved');
  } finally {
    server.close();
  }
  console.log('PASS B2: 8-year retentionUntil, legalHold, and full linked cleanup verified.');
}

async function testB3WorkerSaIsolation() {
  assert.throws(
    () =>
      resolveMonitoredSourceWorkerOidcConfig(
        {
          MONITORED_SOURCE_WORKER_OIDC_AUDIENCE: 'https://worker.example.com/monitored',
          MONITORED_SOURCE_SERVICE_ACCOUNT_EMAIL: 'ing-sa@example.iam.gserviceaccount.com',
          INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: 'ing-sa@example.iam.gserviceaccount.com',
        },
        false
      ),
    /must be separated from ingestion and reconciler service accounts/
  );
  console.log('PASS B3: Monitored-source worker SA isolation enforced.');
}

async function testC1AndC2Reports() {
  // Real PPTX & XLSX generation
  const pptxBuf = await generateProjectStatusPowerPoint({
    projectName: 'Apollo',
    projectId: 'p1',
    generatedAt: '2026-01-01T00:00:00.000Z',
    ownerEmail: 'owner@example.com',
    metrics: { totalTasks: 2, completedTasks: 1, pendingTasks: 1, inProgressTasks: 0, overdueTasks: 0, completionRate: 50 },
    tasks: [{ id: 't1', title: 'Ship v1', status: 'completed', priority: 'high', assigneeName: 'Alice' }],
    decisions: [{ id: 'd1', title: 'Use OOXML', createdAt: '2026-01-01' }],
    meetings: [{ id: 'm1', title: 'Kickoff', date: '2026-01-01' }],
  } as any);
  const pptxZip = await JSZip.loadAsync(pptxBuf);
  assert.ok(pptxZip.file('ppt/presentation.xml'), 'Valid PPTX must contain ppt/presentation.xml');

  const xlsxBuf = await generateProjectStatusExcel({
    projectName: 'Apollo',
    projectId: 'p1',
    generatedAt: '2026-01-01T00:00:00.000Z',
    ownerEmail: 'owner@example.com',
    metrics: { totalTasks: 2, completedTasks: 1, pendingTasks: 1, inProgressTasks: 0, overdueTasks: 0, completionRate: 50 },
    tasks: [{ id: 't1', title: 'Ship v1', status: 'completed', priority: 'high', assigneeName: 'Alice' }],
    decisions: [{ id: 'd1', title: 'Use OOXML', createdAt: '2026-01-01' }],
    meetings: [{ id: 'm1', title: 'Kickoff', date: '2026-01-01' }],
  } as any);
  const xlsxZip = await JSZip.loadAsync(xlsxBuf);
  assert.ok(xlsxZip.file('xl/workbook.xml'), 'Valid XLSX must contain xl/workbook.xml');

  // GCS Bucket shape download & fail-closed without mock fallback
  const makeFakeDb = () => ({
    collection: (col: string) => {
      const makeQuery = (): any => ({
        where: () => makeQuery(),
        limit: () => makeQuery(),
        get: async () => {
          if (col === 'users') {
            return {
              empty: false,
              docs: [{ id: 'u1', data: () => ({ uid: 'u1', email: 'owner@example.com', status: 'active' }) }],
            };
          }
          return { empty: true, docs: [] };
        },
      });
      return {
        doc: (id: string) => ({
          get: async () => {
            if (col === 'generatedReports' && id === 'art1') {
              return {
                exists: true,
                data: () => ({
                  id: 'art1',
                  projectId: 'p1',
                  organizationId: null,
                  format: 'xlsx',
                  reportType: 'project_status',
                  occurrenceId: 'occ1',
                  contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                  storagePath: 'reports/p1/art1.xlsx',
                  expiresAt: new Date(Date.now() + 60000).toISOString(),
                }),
              };
            }
            if (col === 'projects' && id === 'p1') {
              return {
                exists: true,
                data: () => ({
                  id: 'p1',
                  userId: 'u1',
                  ownerId: 'u1',
                  ownerEmail: 'owner@example.com',
                  members: [{ uid: 'u1', userId: 'u1', email: 'owner@example.com', role: 'owner', status: 'active' }],
                }),
              };
            }
            if (col === 'users' && id === 'u1') {
              return { exists: true, data: () => ({ uid: 'u1', email: 'owner@example.com', status: 'active' }) };
            }
            return { exists: false };
          },
          set: async () => {},
        }),
        where: () => makeQuery(),
        add: async () => ({ id: 'log1' }),
      };
    },
  });

  process.env.REPORT_DOWNLOAD_SECRET = process.env.REPORT_DOWNLOAD_SECRET || 'test-report-download-secret-key-32ch';
  const dlToken = generateReportDownloadToken({
    artifactId: 'art1',
    email: 'owner@example.com',
    projectId: 'p1',
    occurrenceId: 'occ1',
  });

  // 1. GCS Bucket shape succeeds with real XLSX buffer
  const appBucket = express();
  registerReportDeliveryRoutes(
    appBucket,
    makeFakeDb() as any,
    {
      file: (p: string) => ({
        exists: async () => [p === 'reports/p1/art1.xlsx'],
        download: async () => [xlsxBuf],
      }),
    },
    undefined
  );
  const srv1 = await startTestServer(appBucket);
  try {
    const res = await fetch(`${srv1.baseUrl}/api/reports/artifacts/art1/download?token=${encodeURIComponent(dlToken)}`);
    assert.equal(res.status, 200);
    const ab = await res.arrayBuffer();
    const outZip = await JSZip.loadAsync(Buffer.from(ab));
    assert.ok(outZip.file('xl/workbook.xml'), 'Downloaded artifact must be real XLSX from GCS Bucket');
  } finally {
    srv1.server.close();
  }

  // 2. Null storage fails closed with 503 (no PK\x03\x04[MOCK_REPORT_CONTENT])
  const appNull = express();
  registerReportDeliveryRoutes(appNull, makeFakeDb() as any, null, undefined);
  const srv2 = await startTestServer(appNull);
  try {
    const res = await fetch(`${srv2.baseUrl}/api/reports/artifacts/art1/download?token=${encodeURIComponent(dlToken)}`);
    assert.equal(res.status, 503);
  } finally {
    srv2.server.close();
  }

  console.log('PASS C1 & C2: Real PPTX/XLSX generation & GCS Bucket download (fail-closed) verified.');
}

async function main() {
  await testB1LazySyncRunner();
  await testB2RetentionAndPurge();
  await testB3WorkerSaIsolation();
  await testC1AndC2Reports();
  console.log('\n✅ ALL WORKSTREAM B & C REGRESSION TESTS PASSED!');
}

main().catch((err) => {
  console.error('❌ Workstream B & C suite failed:', err);
  process.exit(1);
});
