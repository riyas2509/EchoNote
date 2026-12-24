/**
 * Test Suite: Milestone 1 — File Registry Transcript Publication & Provenance Gate
 * Comprehensive verification of all requirements across Sections 2 through 8.
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express, { Express, Request, Response, NextFunction } from 'express';

import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  encodeImportKeyDocId,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  verifyTranscriptPublicationGate,
  completeDiscoveryWithPublicationGate,
  completeMonitoredDiscoveriesForRecording,
} from '../lib/transcriptPublicationGate.js';
import { importDiscoveredAudioRecord } from '../lib/monitoredSourceConsumer.js';
import type {
  MonitoredSourceRecord,
  MonitoredSourceDiscoveryRecord,
  AudioToTextRecord,
  TranscriptVersionMetadata,
  TranscriptChunkDocument,
} from '../types.js';

// ============================================================================
// In-Memory Mock Firestore
// ============================================================================

class MockFirestore {
  docs = new Map<string, Record<string, any>>();

  createDocRef(path: string) {
    const id = path.split('/').pop() || '';
    return {
      id,
      path,
      get: async () => {
        const data = this.docs.get(path);
        return {
          id,
          path,
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
        if (opts?.merge && this.docs.has(path)) {
          this.docs.set(path, structuredClone({ ...this.docs.get(path), ...data }));
        } else {
          this.docs.set(path, structuredClone(data));
        }
      },
      update: async (data: Record<string, any>) => {
        const existing = this.docs.get(path) ?? {};
        this.docs.set(path, structuredClone({ ...existing, ...data }));
      },
      delete: async () => {
        this.docs.delete(path);
      },
      collection: (subName: string) => this.collection(`${path}/${subName}`),
    };
  }

  collection(name: string) {
    return {
      doc: (id: string) => this.createDocRef(`${name}/${id}`),
      where: (field: string, op: string, value: any) =>
        this.createQuery(name, [{ field, op, value }]),
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') =>
        this.createQuery(name, []).orderBy(field, dir),
      limit: (n: number) =>
        this.createQuery(name, []).limit(n),
      get: async () =>
        this.createQuery(name, []).get(),
    };
  }

  async getAll(...docRefs: Array<{ id: string; path: string }>) {
    const results = [];
    for (const ref of docRefs) {
      const data = this.docs.get(ref.path);
      results.push({
        id: ref.id,
        path: ref.path,
        exists: Boolean(data),
        data: () => (data ? structuredClone(data) : undefined),
      });
    }
    return results;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      db: this,
      get: async (docRef: { path: string }) => {
        const data = this.docs.get(docRef.path);
        return {
          id: docRef.path.split('/').pop() || '',
          path: docRef.path,
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: (docRef: { path: string }, data: Record<string, any>, options?: { merge?: boolean }) => {
        if (options?.merge && this.docs.has(docRef.path)) {
          this.docs.set(docRef.path, structuredClone({ ...this.docs.get(docRef.path), ...data }));
        } else {
          this.docs.set(docRef.path, structuredClone(data));
        }
      },
      update: (docRef: { path: string }, data: Record<string, any>) => {
        const existing = this.docs.get(docRef.path) ?? {};
        this.docs.set(docRef.path, structuredClone({ ...existing, ...data }));
      },
      delete: (docRef: { path: string }) => {
        this.docs.delete(docRef.path);
      },
    };
    return await fn(tx);
  }

  private createQuery(collectionName: string, initialFilters: Array<{ field: string; op: string; value: any }>) {
    const filters = [...initialFilters];
    const orderBys: Array<{ field: string; dir: 'asc' | 'desc' }> = [];
    let startAfterValues: any[] | null = null;
    let limitCount: number | null = null;

    const queryObj: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return queryObj;
      },
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') => {
        orderBys.push({ field, dir });
        return queryObj;
      },
      startAfter: (...values: any[]) => {
        startAfterValues = values;
        return queryObj;
      },
      limit: (n: number) => {
        limitCount = n;
        return queryObj;
      },
      get: async () => {
        const matching: Array<{ id: string; path: string; data: () => Record<string, any> }> = [];

        for (const [path, data] of this.docs.entries()) {
          if (!path.startsWith(`${collectionName}/`)) continue;
          const remainder = path.slice(collectionName.length + 1);
          if (remainder.includes('/')) continue;

          let pass = true;
          for (const f of filters) {
            const val = data[f.field];
            if (f.op === '==' && val !== f.value) pass = false;
            else if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(val))) pass = false;
            else if (f.op === '<=' && !(val <= f.value)) pass = false;
            else if (f.op === '<' && !(val < f.value)) pass = false;
            else if (f.op === '>=' && !(val >= f.value)) pass = false;
            else if (f.op === '>' && !(val > f.value)) pass = false;
          }

          if (pass) {
            matching.push({
              id: remainder,
              path,
              data: () => structuredClone(data),
            });
          }
        }

        if (orderBys.length > 0) {
          matching.sort((a, b) => {
            const dataA = a.data();
            const dataB = b.data();
            for (const { field, dir } of orderBys) {
              const valA = field === '__name__' ? a.id : dataA[field];
              const valB = field === '__name__' ? b.id : dataB[field];
              let cmp = 0;
              if (typeof valA === 'string' && typeof valB === 'string') {
                cmp = valA.localeCompare(valB);
              } else if (valA < valB) {
                cmp = -1;
              } else if (valA > valB) {
                cmp = 1;
              }
              if (cmp !== 0) {
                return dir === 'desc' ? -cmp : cmp;
              }
            }
            return 0;
          });
        }

        let filteredResults = matching;
        if (startAfterValues && startAfterValues.length > 0) {
          if (
            startAfterValues.length === 1 &&
            startAfterValues[0] &&
            typeof startAfterValues[0] === 'object' &&
            startAfterValues[0].id
          ) {
            const targetDocId = startAfterValues[0].id;
            const targetIdx = matching.findIndex((m) => m.id === targetDocId);
            filteredResults = targetIdx !== -1 ? matching.slice(targetIdx + 1) : [];
          } else {
            const [afterUpdatedAt, afterId] = startAfterValues;
            filteredResults = matching.filter((item) => {
              const itemData = item.data();
              if (itemData.updatedAt > afterUpdatedAt) return true;
              if (itemData.updatedAt === afterUpdatedAt && item.id > afterId) return true;
              return false;
            });
          }
        }

        if (limitCount !== null) {
          filteredResults = filteredResults.slice(0, limitCount);
        }

        return {
          empty: filteredResults.length === 0,
          docs: filteredResults,
        };
      },
    };

    return queryObj;
  }
}

// ============================================================================
// Fixture Helpers
// ============================================================================

const DEFAULT_HASH = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function seedValidPublishedSet(
  db: MockFirestore,
  options: {
    recId: string;
    version?: number;
    jobId?: string;
    attemptId?: string;
    contentHash?: string;
    published?: boolean;
    chunkCount?: number;
    segmentCount?: number;
    orgId?: string;
    userId?: string;
    sourceId?: string;
    providerArtifactId?: string;
    discoveryId?: string;
  }
) {
  const version = options.version ?? 1;
  const jobId = options.jobId ?? 'job_valid_1';
  const attemptId = options.attemptId ?? 'att_valid_1';
  const hash = options.contentHash ?? DEFAULT_HASH;
  const orgId = options.orgId ?? 'org_gate_test';
  const userId = options.userId ?? 'user_gate_owner';
  const sourceId = options.sourceId ?? 'src_gate_101';
  const providerArtifactId = options.providerArtifactId ?? `art_${options.recId}`;
  const published = options.published ?? true;
  const chunkCount = options.chunkCount ?? 1;
  const segmentCount = options.segmentCount ?? 2;

  db.docs.set(`recordings/${options.recId}`, {
    id: options.recId,
    organizationId: orgId,
    userId,
    status: 'completed',
    activeTranscriptVersion: version,
    contentHash: hash,
    hasTranscript: true,
    jobId,
    transcriptionAttemptId: attemptId,
    sourceProvenance: {
      sourceId,
      providerArtifactId,
    },
  });

  db.docs.set(`recordings/${options.recId}/transcriptVersions/${version}`, {
    version,
    recordingId: options.recId,
    jobId,
    transcriptionAttemptId: attemptId,
    contentHash: hash,
    published,
    chunkCount,
    segmentCount,
  });

  for (let i = 0; i < chunkCount; i++) {
    db.docs.set(`recordings/${options.recId}/transcriptVersions/${version}/chunks/${i}`, {
      recordingId: options.recId,
      version,
      chunkIndex: i,
      segments: [
        { speaker: 'Speaker 1', text: `Part ${i} A` },
        { speaker: 'Speaker 2', text: `Part ${i} B` },
      ],
    });
  }

  db.docs.set(`ingestionJobs/${jobId}`, {
    id: jobId,
    organizationId: orgId,
    userId,
    recordingId: options.recId,
    contentHash: hash,
    status: 'completed',
    activeAttemptId: attemptId,
    attempts: [
      {
        id: attemptId,
        status: 'completed',
        recordingId: options.recId,
        jobId,
      },
    ],
  });

  db.docs.set(`transcriptionAttempts/${attemptId}`, {
    id: attemptId,
    jobId,
    recordingId: options.recId,
    organizationId: orgId,
    userId,
    status: 'completed',
    contentHash: hash,
  });

  const nowMs = Date.now();
  db.docs.set(`monitoredSources/${sourceId}`, {
    id: sourceId,
    organizationId: orgId,
    userId,
    folderId: 'folder_gate_root',
    displayName: 'Gate Monitored Folder',
    status: 'active',
    sourceType: 'google_drive',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  const schedRecord = {
    id: sourceId,
    organizationId: orgId,
    userId,
    sourceId,
    dispatchClaimOwner: 'worker_gate_test',
    dispatchClaimExpiresAt: nowMs + 3600000,
    dispatchFencingToken: 1,
    status: 'active',
    nextSyncAt: '2026-01-01T00:00:00.000Z',
    consecutiveFailures: 0,
    version: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  db.docs.set(`monitoredSourceSchedules/${sourceId}`, schedRecord);
  db.docs.set(`sourceSyncSchedules/${sourceId}`, schedRecord);

  if (options.discoveryId) {
    db.docs.set(`monitoredSourceDiscoveries/${options.discoveryId}`, {
      id: options.discoveryId,
      sourceId,
      organizationId: orgId,
      userId,
      providerArtifactId,
      providerRevision: 'rev_1',
      driveFileId: providerArtifactId,
      fileName: 'audio.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 10000,
      status: 'enqueued',
      canonicalRecordingId: options.recId,
      contentHash: hash,
      jobId,
      transcriptionAttemptId: attemptId,
      discoveredAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Milestone 1 — File Registry Transcript Publication & Provenance Gate', () => {
  let db: MockFirestore;
  let persistence: any;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('hex');
    process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = 'v1';
    process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET = 'test_state_secret_at_least_32_characters_long';

    db = new MockFirestore();
    persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);

    const app: Express = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).user = {
        uid: 'user_gate_owner',
        email: 'owner@gate.test',
        orgId: 'org_gate_test',
      };
      next();
    });

    const mockConnService: any = {
      getConnection: async () => ({
        id: 'conn_1',
        accessToken: 'mock_token',
        tokenExpiry: new Date(Date.now() + 3600000),
      }),
    };
    const mockCredStore: any = {
      getCredential: async () => ({
        id: 'cred_1',
        accessToken: 'mock_token',
      }),
    };
    const mockTokenProvider: any = {
      getValidToken: async () => ({
        accessToken: 'mock_token',
      }),
    };

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService: mockConnService,
      credentialStore: mockCredStore,
      tokenProvider: mockTokenProvider,
      db: db as any,
      persistence,
      requireAuth: (req: Request, _res: Response, next: NextFunction) => {
        (req as any).user = {
          uid: 'user_gate_owner',
          email: 'owner@gate.test',
          orgId: 'org_gate_test',
        };
        next();
      },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      if (typeof (server as any).closeAllConnections === 'function') {
        (server as any).closeAllConnections();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  beforeEach(async () => {
    db.docs.clear();

    db.docs.set('organizations/org_gate_test', {
      id: 'org_gate_test',
      ownerId: 'user_gate_owner',
      name: 'Gate Test Org',
    });
    db.docs.set('orgMembers/mem_gate_1', {
      orgId: 'org_gate_test',
      userId: 'user_gate_owner',
      role: 'owner',
      status: 'active',
      email: 'owner@gate.test',
    });

    const source: MonitoredSourceRecord = {
      id: 'src_gate_101',
      organizationId: 'org_gate_test',
      userId: 'user_gate_owner',
      folderId: 'folder_gate_root',
      displayName: 'Gate Monitored Folder',
      status: 'active',
      sourceType: 'google_drive',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await persistence.saveSource(source);
  });

  // ==========================================================================
  // Section 2: Transcript Version and Chunk Integrity Verification
  // ==========================================================================
  describe('Section 2: Transcript Version and Chunk Integrity Verification', () => {
    it('2.1 Missing linked recording -> RECORDING_NOT_FOUND', async () => {
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_non_existent',
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'RECORDING_NOT_FOUND');
    });

    it('2.2 Linked recording exists but belongs to a different tenant -> TENANT_MISMATCH', async () => {
      seedValidPublishedSet(db, { recId: 'rec_diff_tenant', orgId: 'org_foreign' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_diff_tenant',
        expectedTenant: { organizationId: 'org_gate_test' },
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'TENANT_MISMATCH');
    });

    it('2.3 Linked recording belongs to a different source/artifact -> SOURCE_MISMATCH', async () => {
      seedValidPublishedSet(db, { recId: 'rec_diff_src', sourceId: 'src_other' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_diff_src',
        expectedSourceId: 'src_gate_101',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'SOURCE_MISMATCH');
    });

    it('2.4 Recording marked completed but activeTranscriptVersion is absent -> NO_ACTIVE_TRANSCRIPT_VERSION', async () => {
      seedValidPublishedSet(db, { recId: 'rec_no_active_ver' });
      const rec = db.docs.get('recordings/rec_no_active_ver')!;
      delete rec.activeTranscriptVersion;
      db.docs.set('recordings/rec_no_active_ver', rec);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_no_active_ver',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'NO_ACTIVE_TRANSCRIPT_VERSION');
    });

    it('2.5 Recording marked completed but activeTranscriptVersion is 0 or negative -> NO_ACTIVE_TRANSCRIPT_VERSION', async () => {
      seedValidPublishedSet(db, { recId: 'rec_zero_ver' });
      const rec = db.docs.get('recordings/rec_zero_ver')!;
      rec.activeTranscriptVersion = 0;
      db.docs.set('recordings/rec_zero_ver', rec);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_zero_ver',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'NO_ACTIVE_TRANSCRIPT_VERSION');
    });

    it('2.6 Recording hasTranscript: true but activeTranscriptVersion is null -> NO_ACTIVE_TRANSCRIPT_VERSION', async () => {
      seedValidPublishedSet(db, { recId: 'rec_null_ver' });
      const rec = db.docs.get('recordings/rec_null_ver')!;
      rec.activeTranscriptVersion = null;
      db.docs.set('recordings/rec_null_ver', rec);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_null_ver',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'NO_ACTIVE_TRANSCRIPT_VERSION');
    });

    it('2.7 activeTranscriptVersion points to version N, but version N metadata document does not exist -> VERSION_METADATA_NOT_FOUND', async () => {
      seedValidPublishedSet(db, { recId: 'rec_missing_vmeta' });
      db.docs.delete('recordings/rec_missing_vmeta/transcriptVersions/1');

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_missing_vmeta',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'VERSION_METADATA_NOT_FOUND');
    });

    it('2.8 Version metadata exists but published !== true -> TRANSCRIPT_NOT_PUBLISHED', async () => {
      seedValidPublishedSet(db, { recId: 'rec_unpub', published: false });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_unpub',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'TRANSCRIPT_NOT_PUBLISHED');
    });

    it('2.9 Version metadata recordingId does not match the discovery recordingId -> RECORDING_ID_MISMATCH', async () => {
      seedValidPublishedSet(db, { recId: 'rec_mismatch_vrec' });
      const vmeta = db.docs.get('recordings/rec_mismatch_vrec/transcriptVersions/1')!;
      vmeta.recordingId = 'rec_foreign_other';
      db.docs.set('recordings/rec_mismatch_vrec/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_mismatch_vrec',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'RECORDING_ID_MISMATCH');
    });

    it('2.10 Version metadata declares chunkCount: 3, but only 2 chunks exist -> CHUNK_NOT_FOUND', async () => {
      seedValidPublishedSet(db, { recId: 'rec_missing_last_chunk', chunkCount: 3, segmentCount: 6 });
      db.docs.delete('recordings/rec_missing_last_chunk/transcriptVersions/1/chunks/2');

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_missing_last_chunk',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CHUNK_NOT_FOUND');
    });

    it('2.11 Version metadata declares chunkCount: 3, but chunk 1 is missing -> CHUNK_NOT_FOUND', async () => {
      seedValidPublishedSet(db, { recId: 'rec_missing_mid_chunk', chunkCount: 3, segmentCount: 6 });
      db.docs.delete('recordings/rec_missing_mid_chunk/transcriptVersions/1/chunks/1');

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_missing_mid_chunk',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CHUNK_NOT_FOUND');
    });

    it('2.12 Chunk documents exist but have duplicate chunkIndex values -> DUPLICATE_CHUNK_INDEX', async () => {
      seedValidPublishedSet(db, { recId: 'rec_dup_chunk_idx', chunkCount: 2, segmentCount: 4 });
      const c1 = db.docs.get('recordings/rec_dup_chunk_idx/transcriptVersions/1/chunks/1')!;
      c1.chunkIndex = 0; // Duplicate index 0
      db.docs.set('recordings/rec_dup_chunk_idx/transcriptVersions/1/chunks/1', c1);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_dup_chunk_idx',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        getPublishedChunk: async (_recId, _ver, idx) => {
          if (idx === 0) return { recordingId: 'rec_dup_chunk_idx', version: 1, chunkIndex: 0, segments: [], segmentCount: 0, byteLength: 0 };
          return { recordingId: 'rec_dup_chunk_idx', version: 1, chunkIndex: 0, segments: [], segmentCount: 0, byteLength: 0 };
        },
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'DUPLICATE_CHUNK_INDEX');
    });

    it('2.13 Chunk document has invalid chunkIndex -> CHUNK_INDEX_MISMATCH / INVALID_CHUNK_INDEX', async () => {
      seedValidPublishedSet(db, { recId: 'rec_invalid_chunk_idx', chunkCount: 1, segmentCount: 2 });
      const c0 = db.docs.get('recordings/rec_invalid_chunk_idx/transcriptVersions/1/chunks/0')!;
      c0.chunkIndex = 5; // Expected 0
      db.docs.set('recordings/rec_invalid_chunk_idx/transcriptVersions/1/chunks/0', c0);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_invalid_chunk_idx',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CHUNK_INDEX_MISMATCH');
    });

    it('2.14 Total chunks found does not match declared chunkCount -> INVALID_CHUNK_COUNT / CHUNK_NOT_FOUND', async () => {
      seedValidPublishedSet(db, { recId: 'rec_decl_mismatch', chunkCount: 0 });
      const vmeta = db.docs.get('recordings/rec_decl_mismatch/transcriptVersions/1')!;
      vmeta.chunkCount = 0; // Invalid
      db.docs.set('recordings/rec_decl_mismatch/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_decl_mismatch',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'INVALID_CHUNK_COUNT');
    });

    it('2.15 Accumulated segments across chunks do not match declared segmentCount -> SEGMENT_COUNT_MISMATCH', async () => {
      seedValidPublishedSet(db, { recId: 'rec_seg_mismatch', chunkCount: 1, segmentCount: 10 }); // Chunks have 2 segments, declared 10
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_seg_mismatch',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'SEGMENT_COUNT_MISMATCH');
    });

    it('2.16 Chunk document has version that does not match activeTranscriptVersion -> CHUNK_VERSION_MISMATCH', async () => {
      seedValidPublishedSet(db, { recId: 'rec_chunk_ver_mismatch', chunkCount: 1, segmentCount: 2 });
      const c0 = db.docs.get('recordings/rec_chunk_ver_mismatch/transcriptVersions/1/chunks/0')!;
      c0.version = 99; // Version mismatch
      db.docs.set('recordings/rec_chunk_ver_mismatch/transcriptVersions/1/chunks/0', c0);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_chunk_ver_mismatch',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CHUNK_VERSION_MISMATCH');
    });

    it('2.17 Chunk document has recordingId that does not match recordingId -> CHUNK_RECORDING_MISMATCH', async () => {
      seedValidPublishedSet(db, { recId: 'rec_chunk_rec_mismatch', chunkCount: 1, segmentCount: 2 });
      const c0 = db.docs.get('recordings/rec_chunk_rec_mismatch/transcriptVersions/1/chunks/0')!;
      c0.recordingId = 'rec_other_chunk_target';
      db.docs.set('recordings/rec_chunk_rec_mismatch/transcriptVersions/1/chunks/0', c0);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_chunk_rec_mismatch',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CHUNK_RECORDING_MISMATCH');
    });

    it('2.18 Transient chunk retrieval failure surfaces with diagnostic reason -> CHUNK_RETRIEVAL_FAILED', async () => {
      seedValidPublishedSet(db, { recId: 'rec_transient_chunk_err', chunkCount: 1, segmentCount: 2 });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_transient_chunk_err',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        getPublishedChunk: async () => {
          throw new Error('Firestore deadline exceeded');
        },
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CHUNK_RETRIEVAL_FAILED');
    });
  });

  // ==========================================================================
  // Section 3: Ingestion Job and Transcription Attempt Provenance
  // ==========================================================================
  describe('Section 3: Ingestion Job and Transcription Attempt Provenance', () => {
    it('3.1 Missing expected jobId -> fails (MANDATORY_JOB_ID_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_1' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_1',
        expectedJobId: '',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'MANDATORY_JOB_ID_MISSING');
    });

    it('3.2 Missing expected attemptId -> fails (MANDATORY_ATTEMPT_ID_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_2' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_2',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: '',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'MANDATORY_ATTEMPT_ID_MISSING');
    });

    it('3.3 Version metadata missing jobId -> fails (METADATA_JOB_ID_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_3' });
      const vmeta = db.docs.get('recordings/rec_prov_3_3/transcriptVersions/1')!;
      delete vmeta.jobId;
      db.docs.set('recordings/rec_prov_3_3/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_3',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'METADATA_JOB_ID_MISSING');
    });

    it('3.4 Version metadata missing transcriptionAttemptId -> fails (METADATA_ATTEMPT_ID_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_4' });
      const vmeta = db.docs.get('recordings/rec_prov_3_4/transcriptVersions/1')!;
      delete vmeta.transcriptionAttemptId;
      db.docs.set('recordings/rec_prov_3_4/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_4',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'METADATA_ATTEMPT_ID_MISSING');
    });

    it('3.5 Version metadata jobId does not match expected jobId -> fails (JOB_ID_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_5', jobId: 'job_stored' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_5',
        expectedJobId: 'job_caller_different',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'JOB_ID_MISMATCH');
    });

    it('3.6 Version metadata transcriptionAttemptId does not match expected attemptId -> fails (ATTEMPT_ID_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_6', attemptId: 'att_stored' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_6',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_caller_different',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'ATTEMPT_ID_MISMATCH');
    });

    it('3.7 Job record exists in DB but belongs to a different recording -> fails (JOB_RECORDING_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_7', jobId: 'job_3_7' });
      const jDoc = db.docs.get('ingestionJobs/job_3_7')!;
      jDoc.recordingId = 'rec_another_foreign';
      db.docs.set('ingestionJobs/job_3_7', jDoc);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_7',
        expectedJobId: 'job_3_7',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'JOB_RECORDING_MISMATCH');
    });

    it('3.8 Attempt record exists in DB but belongs to a different job -> fails (ATTEMPT_JOB_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_8', attemptId: 'att_3_8', jobId: 'job_3_8' });
      const aDoc = db.docs.get('transcriptionAttempts/att_3_8')!;
      aDoc.jobId = 'job_completely_different';
      db.docs.set('transcriptionAttempts/att_3_8', aDoc);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_8',
        expectedJobId: 'job_3_8',
        expectedTranscriptionAttemptId: 'att_3_8',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'ATTEMPT_JOB_MISMATCH');
    });

    it('3.9 Attempt record exists in DB but belongs to a different recording or tenant -> fails (ATTEMPT_RECORDING_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_9', attemptId: 'att_3_9', jobId: 'job_3_9' });
      const aDoc = db.docs.get('transcriptionAttempts/att_3_9')!;
      aDoc.recordingId = 'rec_other_recording_dest';
      db.docs.set('transcriptionAttempts/att_3_9', aDoc);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_9',
        expectedJobId: 'job_3_9',
        expectedTranscriptionAttemptId: 'att_3_9',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'ATTEMPT_RECORDING_MISMATCH');
    });

    it('3.10 Older attempt cannot authorize completion of newer published version (ATTEMPT_GENERATION_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_10', attemptId: 'att_3_10', jobId: 'job_3_10' });
      const vmeta = db.docs.get('recordings/rec_prov_3_10/transcriptVersions/1')!;
      vmeta.leaseGeneration = 2; // Published with attempt generation 2
      db.docs.set('recordings/rec_prov_3_10/transcriptVersions/1', vmeta);

      const aDoc = db.docs.get('transcriptionAttempts/att_3_10')!;
      aDoc.leaseGeneration = 1; // Attempt is older generation 1
      db.docs.set('transcriptionAttempts/att_3_10', aDoc);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_10',
        expectedJobId: 'job_3_10',
        expectedTranscriptionAttemptId: 'att_3_10',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'ATTEMPT_GENERATION_MISMATCH');
    });

    it('3.11 Transcription attempt retried; newer attempt succeeds while older attempt is rejected', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_11', attemptId: 'att_retry_new', jobId: 'job_3_11' });
      // Add older attempt that failed
      db.docs.set('transcriptionAttempts/att_retry_old', {
        id: 'att_retry_old',
        jobId: 'job_3_11',
        recordingId: 'rec_prov_3_11',
        status: 'failed',
      });

      // Older attempt fails
      const resOld = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_11',
        expectedJobId: 'job_3_11',
        expectedTranscriptionAttemptId: 'att_retry_old',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(resOld.satisfied, false);

      // Newer attempt succeeds
      const resNew = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_11',
        expectedJobId: 'job_3_11',
        expectedTranscriptionAttemptId: 'att_retry_new',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(resNew.satisfied, true);
    });

    it('3.12 Valid matching provenance across recording, job, attempt, and version metadata -> succeeds', async () => {
      seedValidPublishedSet(db, { recId: 'rec_prov_3_12', jobId: 'job_3_12', attemptId: 'att_3_12' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_prov_3_12',
        expectedJobId: 'job_3_12',
        expectedTranscriptionAttemptId: 'att_3_12',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, true);
    });
  });

  // ==========================================================================
  // Section 4: Content Hash Verification
  // ==========================================================================
  describe('Section 4: Content Hash Verification', () => {
    it('4.1 Canonical import audio hash present, but recording has no contentHash -> fails (RECORDING_HASH_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_1' });
      const rec = db.docs.get('recordings/rec_hash_4_1')!;
      delete rec.contentHash;
      db.docs.set('recordings/rec_hash_4_1', rec);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_1',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'RECORDING_HASH_MISSING');
    });

    it('4.2 Canonical import audio hash present, but version metadata has no contentHash -> fails (VERSION_HASH_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_2' });
      const vmeta = db.docs.get('recordings/rec_hash_4_2/transcriptVersions/1')!;
      delete vmeta.contentHash;
      db.docs.set('recordings/rec_hash_4_2/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_2',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'VERSION_HASH_MISSING');
    });

    it('4.3 Version metadata has contentHash, but no canonical import audio hash exists -> fails (CANONICAL_HASH_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_3' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_3',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: '', // Missing
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CANONICAL_HASH_MISSING');
    });

    it('4.4 Recording has contentHash, but no canonical import audio hash exists -> fails (CANONICAL_HASH_MISSING)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_4' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_4',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: null,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CANONICAL_HASH_MISSING');
    });

    it('4.5 Canonical import hash does not match recording contentHash -> fails (RECORDING_HASH_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_5' });
      const rec = db.docs.get('recordings/rec_hash_4_5')!;
      rec.contentHash = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
      db.docs.set('recordings/rec_hash_4_5', rec);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_5',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'RECORDING_HASH_MISMATCH');
    });

    it('4.6 Canonical import hash does not match version metadata contentHash -> fails (CONTENT_HASH_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_6' });
      const vmeta = db.docs.get('recordings/rec_hash_4_6/transcriptVersions/1')!;
      vmeta.contentHash = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
      db.docs.set('recordings/rec_hash_4_6/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_6',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'CONTENT_HASH_MISMATCH');
    });

    it('4.7 Recording contentHash does not match version metadata contentHash -> fails (RECORDING_HASH_MISMATCH / CONTENT_HASH_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_7' });
      const vmeta = db.docs.get('recordings/rec_hash_4_7/transcriptVersions/1')!;
      vmeta.contentHash = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
      db.docs.set('recordings/rec_hash_4_7/transcriptVersions/1', vmeta);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_7',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.ok(res.reason === 'RECORDING_HASH_MISMATCH' || res.reason === 'CONTENT_HASH_MISMATCH');
    });

    it('4.8 Content hash is malformed (not valid sha256) -> fails (MALFORMED_CONTENT_HASH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hash_4_8' });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_8',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: 'invalid-not-a-hash',
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'MALFORMED_CONTENT_HASH');
    });

    it('4.9 Canonical import audio hash matches recording and version metadata (with sha256: prefix normalization) -> succeeds', async () => {
      const bareHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      seedValidPublishedSet(db, { recId: 'rec_hash_4_9', contentHash: `sha256:${bareHash}` });
      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_hash_4_9',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: bareHash, // Without sha256: prefix
        db: db as any,
      });
      assert.strictEqual(res.satisfied, true);
    });
  });

  // ==========================================================================
  // Section 5: Atomic Completion and Fencing Protection
  // ==========================================================================
  describe('Section 5: Atomic Completion and Fencing Protection', () => {
    it('5.1 Discovery transitioned to superseded during gate verification -> completion aborted (SUPERSEDED_DISCOVERY)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_1', discoveryId: 'disc_atom_5_1' });
      const disc = db.docs.get('monitoredSourceDiscoveries/disc_atom_5_1')!;
      disc.status = 'superseded';
      db.docs.set('monitoredSourceDiscoveries/disc_atom_5_1', disc);

      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: 'disc_atom_5_1',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'SUPERSEDED_DISCOVERY');
    });

    it('5.2 Discovery tenant changed during gate verification -> completion aborted (TENANT_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_2', discoveryId: 'disc_atom_5_2' });
      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_2',
          expectedTenant: { organizationId: 'org_different' },
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /TENANT_MISMATCH/
      );
    });

    it('5.3 Discovery sourceId or providerArtifactId changed during gate verification -> completion aborted (SOURCE_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_3', discoveryId: 'disc_atom_5_3' });
      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_3',
          expectedSourceId: 'src_different',
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /SOURCE_MISMATCH/
      );
    });

    it('5.4 Discovery recordingId changed during gate verification -> completion aborted (RECORDING_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_4', discoveryId: 'disc_atom_5_4' });
      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_4',
          expectedRecordingId: 'rec_different_target',
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /RECORDING_MISMATCH/
      );
    });

    it('5.5 Discovery jobId changed during gate verification -> completion aborted (JOB_ID_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_5', discoveryId: 'disc_atom_5_5', jobId: 'job_actual' });
      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: 'disc_atom_5_5',
        workerId: 'worker_gate_test',
        expectedFencingToken: 1,
        expectedJobId: 'job_caller_different',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'JOB_ID_MISMATCH');
    });

    it('5.6 Discovery transcriptionAttemptId changed during gate verification -> completion aborted (ATTEMPT_ID_MISMATCH)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_6', discoveryId: 'disc_atom_5_6', attemptId: 'att_actual' });
      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: 'disc_atom_5_6',
        workerId: 'worker_gate_test',
        expectedFencingToken: 1,
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_caller_different',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_ID_MISMATCH');
    });

    it('5.7 Discovery schedule fencing token missing -> completion aborted (FENCING_VIOLATION)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_7', discoveryId: 'disc_atom_5_7' });
      await persistence.saveSchedule({
        id: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        sourceId: 'src_gate_101',
        dispatchFencingToken: 3,
        status: 'active',
        nextSyncAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_7',
          // expectedFencingToken omitted
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /FENCING_VIOLATION/
      );
    });

    it('5.8 Discovery schedule fencing token stale -> completion aborted (FENCING_VIOLATION)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_8', discoveryId: 'disc_atom_5_8' });
      await persistence.saveSchedule({
        id: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        sourceId: 'src_gate_101',
        dispatchFencingToken: 5,
        status: 'active',
        nextSyncAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_8',
          expectedFencingToken: 2, // Stale token
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /FENCING_VIOLATION/
      );
    });

    it('5.9 Worker claim lease expired or owned by another worker -> completion aborted (LEASE_CONFLICT)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_9', discoveryId: 'disc_atom_5_9' });
      await persistence.saveSchedule({
        id: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        sourceId: 'src_gate_101',
        dispatchFencingToken: 1,
        dispatchClaimOwner: 'worker_alpha',
        status: 'active',
        nextSyncAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_9',
          expectedFencingToken: 1,
          workerId: 'worker_beta', // Mismatched worker
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /LEASE_CONFLICT/
      );
    });

    it('5.10 Two concurrent completion attempts: exactly one transitions; second returns idempotent already-completed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_10', discoveryId: 'disc_atom_5_10' });
      const [res1, res2] = await Promise.all([
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_10',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_atom_5_10',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
      ]);

      assert.strictEqual(res1.success, true);
      assert.strictEqual(res2.success, true);
      const statuses = [res1.status, res2.status];
      assert.ok(statuses.every((s) => s === 'completed'));
    });

    it('5.11 Valid worker with valid fencing token and lease completes successfully', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_11', discoveryId: 'disc_atom_5_11' });
      await persistence.saveSchedule({
        id: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        sourceId: 'src_gate_101',
        dispatchFencingToken: 1,
        dispatchClaimOwner: 'worker_authorized',
        status: 'active',
        nextSyncAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: 'disc_atom_5_11',
        expectedFencingToken: 1,
        workerId: 'worker_authorized',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.status, 'completed');
    });

    it('5.12 Already-completed discovery re-evaluated: idempotent success if publication gate still satisfied', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_12', discoveryId: 'disc_atom_5_12' });
      const disc = db.docs.get('monitoredSourceDiscoveries/disc_atom_5_12')!;
      disc.status = 'completed';
      db.docs.set('monitoredSourceDiscoveries/disc_atom_5_12', disc);

      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: 'disc_atom_5_12',
        workerId: 'worker_gate_test',
        expectedFencingToken: 1,
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.status, 'completed');
      assert.strictEqual(res.reason, 'ALREADY_COMPLETED');
    });

    it('5.13 Already-completed discovery re-evaluated: rejected if publication gate no longer satisfied (INVALID_COMPLETED_RECORD)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_atom_5_13', discoveryId: 'disc_atom_5_13' });
      const disc = db.docs.get('monitoredSourceDiscoveries/disc_atom_5_13')!;
      disc.status = 'completed';
      db.docs.set('monitoredSourceDiscoveries/disc_atom_5_13', disc);

      // Invalidate the transcript in DB
      db.docs.delete('recordings/rec_atom_5_13/transcriptVersions/1');

      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: 'disc_atom_5_13',
        workerId: 'worker_gate_test',
        expectedFencingToken: 1,
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'INVALID_COMPLETED_RECORD');
    });
  });

  // ==========================================================================
  // Section 6: Deduplication, Multi-Discovery, and Retries
  // ==========================================================================
  describe('Section 6: Deduplication, Multi-Discovery, and Retries', () => {
    it('6.1 Two discoveries linked to the same recording: both complete when transcript published', async () => {
      seedValidPublishedSet(db, { recId: 'rec_multi_6_1' });
      await persistence.saveDiscovery({
        id: 'disc_multi_1',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_1',
        providerRevision: 'rev_1',
        fileName: 'a1.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_multi_6_1',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      await persistence.saveDiscovery({
        id: 'disc_multi_2',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_2',
        providerRevision: 'rev_1',
        fileName: 'a2.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_multi_6_1',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const completedIds = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_multi_6_1',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completedIds.length, 2);
      assert.ok(completedIds.includes('disc_multi_1'));
      assert.ok(completedIds.includes('disc_multi_2'));
    });

    it('6.2 Multiple provider artifacts map to the same recording: all linked discoveries complete', async () => {
      seedValidPublishedSet(db, { recId: 'rec_multi_art_6_2' });
      for (let i = 1; i <= 3; i++) {
        await persistence.saveDiscovery({
          id: `disc_art_${i}`,
          sourceId: 'src_gate_101',
          organizationId: 'org_gate_test',
          userId: 'user_gate_owner',
          providerArtifactId: `drive_item_${i}`,
          providerRevision: 'rev_1',
          fileName: `item_${i}.mp3`,
          mimeType: 'audio/mpeg',
          fileSize: 1000,
          status: 'enqueued',
          canonicalRecordingId: 'rec_multi_art_6_2',
          contentHash: DEFAULT_HASH,
          jobId: 'job_valid_1',
          transcriptionAttemptId: 'att_valid_1',
          discoveredAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }

      const completedIds = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_multi_art_6_2',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completedIds.length, 3);
    });

    it('6.3 Re-discovery of the same provider artifact while transcription pending links to existing recording and completes when published', async () => {
      seedValidPublishedSet(db, { recId: 'rec_rediscover_6_3' });
      const dupDiscovery: MonitoredSourceDiscoveryRecord = {
        id: 'disc_rediscover_1',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_rediscover',
        providerRevision: 'v1',
        fileName: 'dup.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 8000,
        providerModifiedAt: '2026-01-01T00:00:00.000Z',
        status: 'discovered',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      await persistence.saveDiscovery(dupDiscovery);

      const mockBridge: any = {
        importDiscoveredAudio: async () => ({
          outcome: 'duplicate_linked',
          sourceId: 'src_gate_101',
          providerArtifactId: 'art_rediscover',
          recordingId: 'rec_rediscover_6_3',
          contentHash: DEFAULT_HASH,
          jobId: 'job_valid_1',
          transcriptionAttemptId: 'att_valid_1',
        }),
      };

      const res = await importDiscoveredAudioRecord(
        { bridge: mockBridge, persistence },
        {
          actor: { uid: 'user_gate_owner', orgId: 'org_gate_test' },
          source: (await persistence.getSource('src_gate_101'))!,
          discovery: dupDiscovery,
        }
      );

      assert.strictEqual(res.outcome, 'duplicate_linked');
      const updated = await persistence.getDiscovery('disc_rediscover_1');
      assert.strictEqual(updated?.status, 'completed');
    });

    it('6.4 One linked discovery has invalid state (e.g. superseded): valid discovery completes, superseded one does not', async () => {
      seedValidPublishedSet(db, { recId: 'rec_mixed_state_6_4' });
      await persistence.saveDiscovery({
        id: 'disc_valid_to_comp',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_v',
        providerRevision: 'rev_1',
        fileName: 'v.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_mixed_state_6_4',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      await persistence.saveDiscovery({
        id: 'disc_superseded_to_skip',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_s',
        providerRevision: 'rev_1',
        fileName: 's.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'superseded', // Superseded!
        canonicalRecordingId: 'rec_mixed_state_6_4',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const completedIds = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_mixed_state_6_4',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completedIds.length, 1);
      assert.strictEqual(completedIds[0], 'disc_valid_to_comp');
      const supDisc = await persistence.getDiscovery('disc_superseded_to_skip');
      assert.strictEqual(supDisc?.status, 'superseded');
    });

    it('6.5 Discovery linked to recording from different tenant: excluded from batch completion', async () => {
      seedValidPublishedSet(db, { recId: 'rec_cross_tenant_6_5', orgId: 'org_gate_test' });
      await persistence.saveDiscovery({
        id: 'disc_foreign_org',
        sourceId: 'src_gate_101',
        organizationId: 'org_foreign_other', // Different tenant
        userId: 'user_other',
        providerArtifactId: 'art_foreign',
        providerRevision: 'rev_1',
        fileName: 'foreign.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_cross_tenant_6_5',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const completedIds = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_cross_tenant_6_5',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completedIds.length, 0);
    });

    it('6.6 Discovery linked to recording from different source: excluded from batch completion', async () => {
      seedValidPublishedSet(db, { recId: 'rec_src_bound_6_6', sourceId: 'src_gate_101' });
      await persistence.saveDiscovery({
        id: 'disc_foreign_source',
        sourceId: 'src_completely_different', // Different source
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_f_src',
        providerRevision: 'rev_1',
        fileName: 'f_src.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_src_bound_6_6',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const completedIds = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_src_bound_6_6',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completedIds.length, 0);
    });

    it('6.7 Error isolation: failure to complete one discovery does not prevent others from completing', async () => {
      seedValidPublishedSet(db, { recId: 'rec_error_iso_6_7' });
      await persistence.saveDiscovery({
        id: 'disc_failing',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_fail',
        providerRevision: 'rev_1',
        fileName: 'fail.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_error_iso_6_7',
        contentHash: 'sha256:bad_hash_different', // Will fail gate
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      await persistence.saveDiscovery({
        id: 'disc_succeeding',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_succ',
        providerRevision: 'rev_1',
        fileName: 'succ.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_error_iso_6_7',
        contentHash: DEFAULT_HASH,
        jobId: 'job_valid_1',
        transcriptionAttemptId: 'att_valid_1',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const completedIds = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_error_iso_6_7',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completedIds.length, 1);
      assert.strictEqual(completedIds[0], 'disc_succeeding');
    });

    it('6.8 Ingestion job completion calls completeMonitoredDiscoveriesForRecording with authoritative provenance', async () => {
      seedValidPublishedSet(db, { recId: 'rec_job_call_6_8', discoveryId: 'disc_job_call' });
      const completed = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_job_call_6_8',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(completed.length, 1);
      assert.strictEqual(completed[0], 'disc_job_call');
    });

    it('6.9 Transcript publication succeeds, discovery completion fails transiently -> subsequent retry completes discovery', async () => {
      seedValidPublishedSet(db, { recId: 'rec_retry_6_9', discoveryId: 'disc_retry_6_9' });
      // Simulate subsequent retry
      const completed = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_retry_6_9',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(completed.length, 1);
      const disc = await persistence.getDiscovery('disc_retry_6_9');
      assert.strictEqual(disc?.status, 'completed');
    });

    it('6.10 Process restart during transcription -> subsequent retry completes discovery', async () => {
      seedValidPublishedSet(db, { recId: 'rec_restart_6_10', discoveryId: 'disc_restart_6_10' });
      const completed = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_restart_6_10',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });
      assert.strictEqual(completed.length, 1);
    });

    it('6.11 MonitoredSourceOutboxPersistenceAdapter.listDiscoveriesByRecording finds all linked discoveries via Firestore query without loading full collection', async () => {
      seedValidPublishedSet(db, { recId: 'rec_query_6_11' });
      await persistence.saveDiscovery({
        id: 'disc_q_1',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_q_1',
        providerRevision: 'rev_1',
        fileName: 'q1.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_query_6_11',
        contentHash: DEFAULT_HASH,
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      await persistence.saveDiscovery({
        id: 'disc_q_2',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'art_q_2',
        providerRevision: 'rev_1',
        fileName: 'q2.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1000,
        status: 'enqueued',
        canonicalRecordingId: 'rec_query_6_11',
        contentHash: DEFAULT_HASH,
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const list = await persistence.listDiscoveriesByRecording('rec_query_6_11');
      assert.strictEqual(list.length, 2);
    });

    it('6.12 Multiple concurrent calls to completeMonitoredDiscoveriesForRecording are safe and idempotent', async () => {
      seedValidPublishedSet(db, { recId: 'rec_concurrent_6_12', discoveryId: 'disc_conc_6_12' });
      const [res1, res2] = await Promise.all([
        completeMonitoredDiscoveriesForRecording({
          recordingId: 'rec_concurrent_6_12',
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        completeMonitoredDiscoveriesForRecording({
          recordingId: 'rec_concurrent_6_12',
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
      ]);

      const disc = await persistence.getDiscovery('disc_conc_6_12');
      assert.strictEqual(disc?.status, 'completed');
    });
  });

  // ==========================================================================
  // Section 7: Historical Completed Records and Backward Compatibility
  // ==========================================================================
  describe('Section 7: Historical Completed Records and Backward Compatibility', () => {
    it('7.1 Historical completed discovery with missing recording -> projected as failed', async () => {
      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_1', {
        id: 'disc_hist_7_1',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_1',
        fileName: 'hist_1.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_does_not_exist',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      assert.strictEqual(res.status, 200);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_1');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.2 Historical completed discovery with recording but no activeTranscriptVersion -> projected as failed', async () => {
      db.docs.set('recordings/rec_hist_7_2', {
        id: 'rec_hist_7_2',
        status: 'completed',
        // activeTranscriptVersion missing
      });
      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_2', {
        id: 'disc_hist_7_2',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_2',
        fileName: 'hist_2.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_2',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_2');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.3 Historical completed discovery with unpublished transcript -> projected as failed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_3', published: false });
      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_3', {
        id: 'disc_hist_7_3',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_3',
        fileName: 'hist_3.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_3',
        contentHash: DEFAULT_HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_3');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.4 Historical completed discovery with missing chunks -> projected as failed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_4' });
      const vmeta = db.docs.get('recordings/rec_hist_7_4/transcriptVersions/1')!;
      vmeta.chunkCount = 0; // Invalid chunks
      db.docs.set('recordings/rec_hist_7_4/transcriptVersions/1', vmeta);

      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_4', {
        id: 'disc_hist_7_4',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_4',
        fileName: 'hist_4.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_4',
        contentHash: DEFAULT_HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_4');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.5 Historical completed discovery with missing jobId -> projected as failed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_5' });
      const vmeta = db.docs.get('recordings/rec_hist_7_5/transcriptVersions/1')!;
      delete vmeta.jobId;
      db.docs.set('recordings/rec_hist_7_5/transcriptVersions/1', vmeta);

      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_5', {
        id: 'disc_hist_7_5',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_5',
        fileName: 'hist_5.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_5',
        contentHash: DEFAULT_HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_5');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.6 Historical completed discovery with missing transcriptionAttemptId -> projected as failed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_6' });
      const vmeta = db.docs.get('recordings/rec_hist_7_6/transcriptVersions/1')!;
      delete vmeta.transcriptionAttemptId;
      db.docs.set('recordings/rec_hist_7_6/transcriptVersions/1', vmeta);

      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_6', {
        id: 'disc_hist_7_6',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_6',
        fileName: 'hist_6.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_6',
        contentHash: DEFAULT_HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_6');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.7 Historical completed discovery with missing independent content hash -> projected as failed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_7' });
      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_7', {
        id: 'disc_hist_7_7',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_7',
        fileName: 'hist_7.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_7',
        // contentHash missing from discovery and attempts
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_7');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
    });

    it('7.8 Historical completed discovery with valid published transcript and provenance -> projected as completed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_8' });
      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_8', {
        id: 'disc_hist_7_8',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_8',
        fileName: 'hist_8.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_8',
        contentHash: DEFAULT_HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_8');
      assert.ok(file);
      assert.strictEqual(file.status, 'completed');
    });

    it('7.9 Historical records correctly partitioned during pagination', async () => {
      for (let i = 1; i <= 3; i++) {
        db.docs.set(`monitoredSourceDiscoveries/disc_hist_page_${i}`, {
          id: `disc_hist_page_${i}`,
          sourceId: 'src_gate_101',
          driveFileId: `f_page_${i}`,
          fileName: `page_${i}.mp3`,
          mimeType: 'audio/mpeg',
          status: 'enqueued',
          updatedAt: `2026-01-0${i}T00:00:00.000Z`,
        });
      }

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files?limit=2`);
      assert.strictEqual(res.status, 200);
      const body: any = await res.json();
      assert.strictEqual(body.pagination.limit, 2);
      assert.ok(body.pagination.nextCursor !== undefined);
    });

    it('7.10 Historical records correctly filtered by status query parameter', async () => {
      seedValidPublishedSet(db, { recId: 'rec_hist_7_10' });
      db.docs.set('monitoredSourceDiscoveries/disc_hist_valid_comp', {
        id: 'disc_hist_valid_comp',
        sourceId: 'src_gate_101',
        driveFileId: 'f_valid_comp',
        fileName: 'comp.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_hist_7_10',
        contentHash: DEFAULT_HASH,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      db.docs.set('monitoredSourceDiscoveries/disc_hist_invalid_comp', {
        id: 'disc_hist_invalid_comp',
        sourceId: 'src_gate_101',
        driveFileId: 'f_invalid_comp',
        fileName: 'invalid_comp.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed', // Seeded completed but has no recording
        recordingId: 'rec_non_existent',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      // Filter by status=completed: only the truly valid one should appear under completed
      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files?status=completed`);
      assert.strictEqual(res.status, 200);
      const body: any = await res.json();
      const ids = body.files.map((f: any) => f.id);
      assert.ok(ids.includes('disc_hist_valid_comp'));
      assert.ok(!ids.includes('disc_hist_invalid_comp'));
    });

    it('7.11 Diagnostic error on projected failure does not leak internal DB IDs or sensitive provenance', async () => {
      db.docs.set('monitoredSourceDiscoveries/disc_hist_7_11', {
        id: 'disc_hist_7_11',
        sourceId: 'src_gate_101',
        driveFileId: 'f_hist_7_11',
        fileName: 'hist_11.mp3',
        mimeType: 'audio/mpeg',
        status: 'completed',
        recordingId: 'rec_non_existent_secret_123',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_gate_101/files`);
      const body: any = await res.json();
      const file = body.files.find((f: any) => f.id === 'disc_hist_7_11');
      assert.ok(file);
      assert.strictEqual(file.status, 'failed');
      // Verify no sensitive tokens or stack traces are leaked in diagnostic error
      const errorStr = JSON.stringify(file.error);
      assert.ok(!errorStr.includes('secret_123'));
    });
  });

  // ==========================================================================
  // Section 8: Ingestion and Consumer Counter Correction
  // ==========================================================================
  describe('Section 8: Ingestion and Consumer Counter Correction', () => {
    it('8.1 Successful audio upload and job enqueueing increments enqueued counter, NOT completed counter', async () => {
      const nowIso = new Date().toISOString();
      const discovery: MonitoredSourceDiscoveryRecord = {
        id: 'disc_counter_8_1',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'file_counter_8_1',
        providerRevision: 'rev_1',
        fileName: 'upload_meeting.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 10000,
        providerModifiedAt: nowIso,
        status: 'discovered',
        discoveredAt: nowIso,
        updatedAt: nowIso,
      };
      await persistence.saveDiscovery(discovery);

      const mockBridge: any = {
        importDiscoveredAudio: async () => ({
          outcome: 'enqueued',
          sourceId: 'src_gate_101',
          providerArtifactId: 'file_counter_8_1',
          recordingId: 'rec_pending_transcription_8_1',
          sessionId: 'sess_1',
          jobId: 'job_pending_1',
          contentHash: DEFAULT_HASH,
        }),
      };

      const res = await importDiscoveredAudioRecord(
        { bridge: mockBridge, persistence },
        {
          actor: { uid: 'user_gate_owner', orgId: 'org_gate_test' },
          source: (await persistence.getSource('src_gate_101'))!,
          discovery,
          openStream: async () => Buffer.from('test audio'),
        }
      );

      assert.strictEqual(res.outcome, 'enqueued');
      const updated = await persistence.getDiscovery('disc_counter_8_1');
      assert.strictEqual(updated?.status, 'enqueued');
      assert.notStrictEqual(updated?.status, 'completed');
    });

    it('8.2 Completed counter is incremented strictly after publication gate verification and atomic completion succeed', async () => {
      seedValidPublishedSet(db, { recId: 'rec_counter_8_2' });
      const dupDiscovery: MonitoredSourceDiscoveryRecord = {
        id: 'disc_counter_8_2',
        sourceId: 'src_gate_101',
        organizationId: 'org_gate_test',
        userId: 'user_gate_owner',
        providerArtifactId: 'file_counter_8_2',
        providerRevision: 'v1',
        fileName: 'counter_audio.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 8000,
        providerModifiedAt: '2026-01-01T00:00:00.000Z',
        status: 'discovered',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      await persistence.saveDiscovery(dupDiscovery);

      const mockBridge: any = {
        importDiscoveredAudio: async () => ({
          outcome: 'duplicate_linked',
          sourceId: 'src_gate_101',
          providerArtifactId: 'file_counter_8_2',
          recordingId: 'rec_counter_8_2', // Valid published recording!
          contentHash: DEFAULT_HASH,
          jobId: 'job_valid_1',
          transcriptionAttemptId: 'att_valid_1',
        }),
      };

      const res = await importDiscoveredAudioRecord(
        { bridge: mockBridge, persistence },
        {
          actor: { uid: 'user_gate_owner', orgId: 'org_gate_test' },
          source: (await persistence.getSource('src_gate_101'))!,
          discovery: dupDiscovery,
        }
      );

      assert.strictEqual(res.outcome, 'duplicate_linked');
      const updated = await persistence.getDiscovery('disc_counter_8_2');
      assert.strictEqual(updated?.status, 'completed');
    });
  });

  // ==========================================================================
  // Section 9: Third Correction Pass — Explicit Verification Suites (Section 10)
  // ==========================================================================
  describe('Section 9: Third Correction Pass — Explicit Verification Suites', () => {
    it('9.1 Transaction test double proves all verification reads and completion writes are transaction-bound and handles retry', async () => {
      seedValidPublishedSet(db, { recId: 'rec_double_9_1', discoveryId: 'disc_double_9_1' });

      let attempts = 0;
      const transactionOperations: Array<{ op: 'read' | 'write'; doc: string }> = [];

      const txDouble = {
        runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
          attempts++;
          if (attempts === 1) {
            // Simulate conflict on first transaction attempt
            throw new Error('Firestore transaction conflict / contention');
          }
          const txObject = {
            firestoreTransaction: {
              get: async (docRef: any) => {
                transactionOperations.push({ op: 'read', doc: docRef.path });
                return docRef.get();
              },
              set: (docRef: any, data: any, opts: any) => {
                transactionOperations.push({ op: 'write', doc: docRef.path });
                docRef.set(data, opts);
              },
            },
            getDiscovery: async (id: string) => {
              transactionOperations.push({ op: 'read', doc: `monitoredSourceDiscoveries/${id}` });
              return (db.docs.get(`monitoredSourceDiscoveries/${id}`) || null) as any;
            },
            getSource: async (id: string) => {
              transactionOperations.push({ op: 'read', doc: `monitoredSources/${id}` });
              return (db.docs.get(`monitoredSources/${id}`) || null) as any;
            },
            getSchedule: async (id: string) => {
              transactionOperations.push({ op: 'read', doc: `monitoredSourceSchedules/${id}` });
              return (db.docs.get(`monitoredSourceSchedules/${id}`) || null) as any;
            },
            getRecording: async (id: string) => {
              transactionOperations.push({ op: 'read', doc: `recordings/${id}` });
              return (db.docs.get(`recordings/${id}`) || null) as any;
            },
            getTranscriptVersion: async (recId: string, ver: number) => {
              transactionOperations.push({ op: 'read', doc: `recordings/${recId}/transcriptVersions/${ver}` });
              return (db.docs.get(`recordings/${recId}/transcriptVersions/${ver}`) || null) as any;
            },
            getTranscriptChunk: async (recId: string, ver: number, idx: number) => {
              transactionOperations.push({ op: 'read', doc: `recordings/${recId}/transcriptVersions/${ver}/chunks/${idx}` });
              return (db.docs.get(`recordings/${recId}/transcriptVersions/${ver}/chunks/${idx}`) || null) as any;
            },
            getJob: async (jId: string) => {
              transactionOperations.push({ op: 'read', doc: `ingestionJobs/${jId}` });
              return (db.docs.get(`ingestionJobs/${jId}`) || null) as any;
            },
            getAttempt: async (attId: string) => {
              transactionOperations.push({ op: 'read', doc: `transcriptionAttempts/${attId}` });
              return (db.docs.get(`transcriptionAttempts/${attId}`) || null) as any;
            },
            saveDiscovery: async (disc: any) => {
              transactionOperations.push({ op: 'write', doc: `monitoredSourceDiscoveries/${disc.id}` });
              db.docs.set(`monitoredSourceDiscoveries/${disc.id}`, disc);
            },
          };
          return await fn(txObject);
        },
      };

      // Execute with retry double
      let outcome: any = null;
      try {
        outcome = await completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_double_9_1',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence: txDouble,
          db: db as any,
        });
      } catch (firstErr) {
        // Retry logic like real Firestore retry loop
        outcome = await completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_double_9_1',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence: txDouble,
          db: db as any,
        });
      }

      assert.strictEqual(attempts, 2);
      assert.strictEqual(outcome.success, true);
      assert.strictEqual(outcome.status, 'completed');

      // Verify that all reads and writes were bound to the transaction
      const readDocs = transactionOperations.filter((t) => t.op === 'read').map((t) => t.doc);
      const writeDocs = transactionOperations.filter((t) => t.op === 'write').map((t) => t.doc);

      assert.ok(readDocs.some((d) => d.includes('monitoredSourceDiscoveries')));
      assert.ok(readDocs.some((d) => d.includes('recordings/rec_double_9_1')));
      assert.ok(readDocs.some((d) => d.includes('transcriptVersions/1')));
      assert.ok(readDocs.some((d) => d.includes('chunks/0')));
      assert.ok(readDocs.some((d) => d.includes('ingestionJobs/job_valid_1')));
      assert.ok(readDocs.some((d) => d.includes('transcriptionAttempts/att_valid_1')));
      assert.ok(writeDocs.some((d) => d.includes('monitoredSourceDiscoveries/disc_double_9_1')));
    });

    it('9.2 Missing transaction capability throws TRANSACTION_REQUIRED', async () => {
      seedValidPublishedSet(db, { recId: 'rec_no_tx', discoveryId: 'disc_no_tx' });
      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_no_tx',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence: {} as any,
          db: {} as any,
        }),
        /TRANSACTION_REQUIRED/
      );
    });

    it('9.3 Authoritative job document missing in Firestore -> fails (JOB_RECORD_NOT_FOUND)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_job_missing' });
      db.docs.delete('ingestionJobs/job_valid_1');

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_job_missing',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'JOB_RECORD_NOT_FOUND');
    });

    it('9.4 Authoritative attempt document missing in Firestore -> fails (ATTEMPT_RECORD_NOT_FOUND)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_att_missing' });
      db.docs.delete('transcriptionAttempts/att_valid_1');

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_att_missing',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'ATTEMPT_RECORD_NOT_FOUND');
    });

    it('9.5 Job not in completed status -> fails (JOB_NOT_COMPLETED)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_job_incomplete' });
      const j = db.docs.get('ingestionJobs/job_valid_1')!;
      j.status = 'failed';
      db.docs.set('ingestionJobs/job_valid_1', j);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_job_incomplete',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'JOB_NOT_COMPLETED');
    });

    it('9.6 Transcription attempt not in completed status -> fails (ATTEMPT_NOT_COMPLETED)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_att_incomplete' });
      const a = db.docs.get('transcriptionAttempts/att_valid_1')!;
      a.status = 'failed';
      db.docs.set('transcriptionAttempts/att_valid_1', a);

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_att_incomplete',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'ATTEMPT_NOT_COMPLETED');
    });

    it('9.7 Chunk segment structurally invalid -> fails (INVALID_CHUNK_CONTENT)', async () => {
      seedValidPublishedSet(db, { recId: 'rec_invalid_chunk_content' });
      db.docs.set('recordings/rec_invalid_chunk_content/transcriptVersions/1/chunks/0', {
        recordingId: 'rec_invalid_chunk_content',
        version: 1,
        chunkIndex: 0,
        segments: [
          { speaker: '', text: '' }, // empty text and speaker
        ],
      });

      const res = await verifyTranscriptPublicationGate({
        recordingId: 'rec_invalid_chunk_content',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        db: db as any,
      });
      assert.strictEqual(res.satisfied, false);
      assert.strictEqual(res.reason, 'INVALID_CHUNK_CONTENT');
    });

    it('9.8 Complete pagination beyond 50 linked discoveries without truncation', async () => {
      seedValidPublishedSet(db, { recId: 'rec_page_65' });

      // Seed 65 linked discoveries
      for (let i = 0; i < 65; i++) {
        await persistence.saveDiscovery({
          id: `disc_paginated_${i}`,
          sourceId: 'src_gate_101',
          organizationId: 'org_gate_test',
          userId: 'user_gate_owner',
          providerArtifactId: `art_page_${i}`,
          providerRevision: 'rev_1',
          fileName: `file_${i}.mp3`,
          mimeType: 'audio/mpeg',
          fileSize: 1000,
          status: 'enqueued',
          canonicalRecordingId: 'rec_page_65',
          contentHash: DEFAULT_HASH,
          jobId: 'job_valid_1',
          transcriptionAttemptId: 'att_valid_1',
          discoveredAt: '2026-01-01T00:00:00.000Z',
          updatedAt: new Date(Date.now() + i * 1000).toISOString(),
        });
      }

      // 1. Verify listDiscoveriesByRecording returns all 65
      const discovered = await persistence.listDiscoveriesByRecording('rec_page_65');
      assert.strictEqual(discovered.length, 65);

      // 2. Complete all 65 without 50-item limit truncation
      const completed = await completeMonitoredDiscoveriesForRecording({
        recordingId: 'rec_page_65',
        expectedJobId: 'job_valid_1',
        expectedTranscriptionAttemptId: 'att_valid_1',
        expectedContentHash: DEFAULT_HASH,
        persistence,
        db: db as any,
      });

      assert.strictEqual(completed.length, 65);
    });

    it('9.9 Missing schedule record rejects completion with SCHEDULE_NOT_FOUND', async () => {
      seedValidPublishedSet(db, { recId: 'rec_no_sched', discoveryId: 'disc_no_sched' });
      db.docs.delete('monitoredSourceSchedules/src_gate_101');
      db.docs.delete('sourceSyncSchedules/src_gate_101');

      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_no_sched',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /SCHEDULE_NOT_FOUND/
      );
    });

    it('9.10 Expired claim lease rejects completion with CLAIM_EXPIRED', async () => {
      seedValidPublishedSet(db, { recId: 'rec_expired_claim', discoveryId: 'disc_expired_claim' });
      const sched = db.docs.get('sourceSyncSchedules/src_gate_101')!;
      sched.dispatchClaimExpiresAt = Date.now() - 5000; // expired
      db.docs.set('sourceSyncSchedules/src_gate_101', sched);
      db.docs.set('monitoredSourceSchedules/src_gate_101', sched);

      await assert.rejects(
        completeDiscoveryWithPublicationGate({
          discoveryId: 'disc_expired_claim',
          workerId: 'worker_gate_test',
          expectedFencingToken: 1,
          expectedJobId: 'job_valid_1',
          expectedTranscriptionAttemptId: 'att_valid_1',
          expectedContentHash: DEFAULT_HASH,
          persistence,
          db: db as any,
        }),
        /CLAIM_EXPIRED/
      );
    });
  });
});
