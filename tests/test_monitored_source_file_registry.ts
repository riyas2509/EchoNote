/**
 * Test Suite: Milestone 1B — Monitored Source File Registry API
 *
 * Verifies all 33 required behavioral scenarios:
 *  1. Successful file listing with full recording projections
 *  2. Pagination across static dataset (limit + 1, nextCursor, hasMore)
 *  3. Cursor tampering detection (invalid signature -> 400)
 *  4. Cursor reuse across different sources (sourceId mismatch -> 400)
 *  5. Cursor reuse with different status filters (status mismatch -> 400)
 *  6. Cursor reuse with different filename filters (filterFileName mismatch -> 400)
 *  7. Empty filtered page with correct cursor advancement (no infinite loop)
 *  8. Concurrent discovery status updates & documented drift handling
 *  9. Cross-tenant isolation & existence masking (foreign org -> 404, 0 discovery reads)
 * 10. Personal workspace ownership & existence masking (foreign user -> 404)
 * 11. Revoked membership enforcement (inactive member -> 403 before reads)
 * 12. Unauthenticated requests rejected (no user -> 401)
 * 13. Invalid status validation (not in enum -> 400)
 * 14. Invalid cursor format (malformed base64/JSON -> 400)
 * 15. Invalid page size validation (0, negative, >100, non-integer -> 400)
 * 16. Maximum page size enforcement (limit 100 accepted, limit 101 rejected -> 400)
 * 17. Missing recording document projection (status: 'missing', descriptive error)
 * 18. Import-attempt fallback projection (contentHash projected from import attempt)
 * 19. Empty monitored folder handling (files: [], hasMore: false -> 200)
 * 20. Zero duplicate or missing entries during full static pagination
 * 21. Cursor reuse across different workspace contexts rejected (400)
 * 22. Both route aliases returning equivalent results
 * 23. Missing signing configuration failing closed with 503
 * 24. Resolves import-attempt fallback content hashes for >30 candidate files across batches
 * 25. Conflicting stored data.id field overridden by authoritative Firestore doc.id in response and cursor
 * 26. Resolves import-attempt fallback content hash when attempt has only providerArtifactId
 * 27. Resolves import-attempt fallback content hash when discovery matches providerArtifactId while attempt has different driveFileId
 * 28. Allows org source access when no workspaceId is supplied and req.user.orgId is stale/null but membership is valid
 * 29. Masks org source existence (404) when caller supplies conflicting workspaceId
 * 30. Masks personal source existence (404) when caller supplies explicit workspaceId
 * 31. Rejects oversized cursor string exceeding maximum allowed length with 400 INVALID_CURSOR
 * 32. Rejects cursor containing non-base64url characters with 400 INVALID_CURSOR
 * 33. Safely handles corrupted/malformed recording fields without crashing
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express, { Express, Request, Response, NextFunction } from 'express';

import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.js';
import { GoogleDriveOAuthConnectionService } from '../lib/googleDriveOAuthConnectionService.js';
import { MonitoredSourceCredentialStore } from '../lib/monitoredSourceCredentialStore.js';
import { GoogleDriveOAuthTokenProvider } from '../lib/googleDriveOAuthTokenProvider.js';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.js';
import type {
  MonitoredSourceRecord,
  MonitoredSourceDiscoveryRecord,
  AudioToTextRecord,
  MonitoredSourceImportAttempt,
} from '../types.js';

// ============================================================================
// In-Memory Mock Firestore with Compound Cursor & Read Accounting
// ============================================================================

class MockFirestore {
  docs = new Map<string, Record<string, any>>();
  queryReadCount = 0;
  docReadCount = 0;
  discoveryReadCount = 0;
  recordingReadCount = 0;
  sourceReadCount = 0;
  membershipReadCount = 0;

  resetCounters() {
    this.queryReadCount = 0;
    this.docReadCount = 0;
    this.discoveryReadCount = 0;
    this.recordingReadCount = 0;
    this.sourceReadCount = 0;
    this.membershipReadCount = 0;
  }

  private trackDocRead(path: string) {
    this.docReadCount++;
    if (path.startsWith('monitoredSources/')) this.sourceReadCount++;
    else if (path.startsWith('monitoredSourceDiscoveries/')) this.discoveryReadCount++;
    else if (path.startsWith('recordings/')) this.recordingReadCount++;
    else if (path.startsWith('orgMembers/') || path.startsWith('organizations/')) this.membershipReadCount++;
  }

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          id,
          path,
          get: async () => {
            this.trackDocRead(path);
            const data = this.docs.get(path);
            return {
              id,
              path,
              exists: Boolean(data),
              data: () => (data ? structuredClone(data) : undefined),
            };
          },
          set: async (data: Record<string, any>) => {
            this.docs.set(path, structuredClone(data));
          },
          delete: async () => {
            this.docs.delete(path);
          },
          collection: (subName: string) => this.collection(`${path}/${subName}`),
        };
      },
      where: (field: string, op: string, value: any) =>
        this.createQuery(name, [{ field, op, value }]),
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') =>
        this.createQuery(name, []).orderBy(field, dir),
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: async (docRef: { path: string }) => {
        this.trackDocRead(docRef.path);
        const data = this.docs.get(docRef.path);
        return {
          id: docRef.path.split('/').pop() || '',
          path: docRef.path,
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: (docRef: { path: string }, data: Record<string, any>, options?: { merge?: boolean }) => {
        if (options?.merge) {
          const existing = this.docs.get(docRef.path) ?? {};
          this.docs.set(docRef.path, structuredClone({ ...existing, ...data }));
        } else {
          this.docs.set(docRef.path, structuredClone(data));
        }
      },
      delete: (docRef: { path: string }) => {
        this.docs.delete(docRef.path);
      },
    };
    return await fn(tx);
  }

  async getAll(...docRefs: Array<{ id: string; path: string }>) {
    const results = [];
    for (const ref of docRefs) {
      this.trackDocRead(ref.path);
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
        this.queryReadCount++;
        const matching: Array<{ id: string; path: string; data: () => Record<string, any> }> = [];

        for (const [path, data] of this.docs.entries()) {
          if (!path.startsWith(`${collectionName}/`)) continue;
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
            const id = path.slice(collectionName.length + 1);
            matching.push({
              id,
              path,
              data: () => structuredClone(data),
            });
          }
        }

        // Sort results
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

        // Apply compound cursor startAfter
        let filteredResults = matching;
        if (startAfterValues && startAfterValues.length > 0) {
          const [afterUpdatedAt, afterId] = startAfterValues;
          filteredResults = matching.filter((item) => {
            const itemData = item.data();
            if (itemData.updatedAt > afterUpdatedAt) return true;
            if (itemData.updatedAt === afterUpdatedAt && item.id > afterId) return true;
            return false;
          });
        }

        if (limitCount !== null) {
          filteredResults = filteredResults.slice(0, limitCount);
        }

        // Track doc reads for query results
        for (const item of filteredResults) {
          this.trackDocRead(item.path);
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

// Mock OAuth Client
class MockOAuth2Client {
  generateAuthUrl(options: any): string {
    return `https://accounts.google.com/o/oauth2/v2/auth?state=${options.state}`;
  }
  async getToken(): Promise<{ tokens: any }> {
    return { tokens: { access_token: 'mock_token', id_token: 'mock_id' } };
  }
  setCredentials(): void { }
  async getAccessToken(): Promise<{ token?: string }> {
    return { token: 'mock_access_token' };
  }
  async verifyIdToken(): Promise<any> {
    return { getPayload: () => ({ email_verified: true }) };
  }
}

// ============================================================================
// Test Suite Setup
// ============================================================================

describe('Milestone 1B: Monitored Source File Registry API', () => {
  let db: MockFirestore;
  let app: Express;
  let server: http.Server;
  let baseUrl: string;

  // Capture original pre-suite environment variables
  const initialEnv = {
    INTEGRATION_ENCRYPTION_KEY: process.env.INTEGRATION_ENCRYPTION_KEY,
    INTEGRATION_SECRET_KEY: process.env.INTEGRATION_SECRET_KEY,
    INTEGRATION_ENCRYPTION_KEY_VERSION: process.env.INTEGRATION_ENCRYPTION_KEY_VERSION,
    GOOGLE_DRIVE_OAUTH_STATE_SECRET: process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET,
  };

  const restoreEnv = () => {
    for (const [key, val] of Object.entries(initialEnv)) {
      if (val !== undefined) {
        process.env[key] = val;
      } else {
        delete process.env[key];
      }
    }
  };

  let currentUser: {
    uid: string;
    email: string;
    orgId?: string | null;
  } | null = null;

  beforeEach(async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('hex');
    process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = 'v1';
    process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET = 'test_state_secret_at_least_32_characters_long';

    db = new MockFirestore();
    const mockOAuthClient = new MockOAuth2Client();

    currentUser = {
      uid: 'user_alice_123',
      email: 'alice@acme.corp',
      orgId: 'org_acme',
    };

    // Seed Organization & Membership
    db.docs.set('organizations/org_acme', {
      id: 'org_acme',
      displayName: 'Acme Corp',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    db.docs.set('orgMembers/mem_alice', {
      id: 'mem_alice',
      orgId: 'org_acme',
      userId: 'user_alice_123',
      email: 'alice@acme.corp',
      role: 'member',
      status: 'active',
    });

    // Seed Active Monitored Source
    const sourceRecord: MonitoredSourceRecord = {
      id: 'src_marketing_101',
      organizationId: 'org_acme',
      userId: 'user_alice_123',
      sourceType: 'google_drive',
      folderId: 'gdrive_folder_marketing',
      displayName: 'Marketing Recordings',
      status: 'active',
      credentialRef: 'cred_alice_acme',
      syncCursor: null,
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    db.docs.set('monitoredSources/src_marketing_101', sourceRecord);

    const credentialStore = new MonitoredSourceCredentialStore(db as any);
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const connectionService = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'mock_client_id',
      clientSecret: 'mock_client_secret',
      redirectUri: 'https://example.com/callback',
      stateSecret: 'test_state_secret_at_least_32_characters_long',
      oauth2ClientFactory: () => mockOAuthClient as any,
    });
    const tokenProvider = new GoogleDriveOAuthTokenProvider({
      credentialStore,
      clientId: 'mock_client_id',
      clientSecret: 'mock_client_secret',
      oauth2ClientFactory: () => mockOAuthClient as any,
    });

    app = express();
    app.use(express.json());

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService,
      credentialStore,
      tokenProvider,
      persistence,
      requireAuth: (req: Request, res: Response, next: NextFunction) => {
        if (!currentUser) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required' });
        }
        (req as any).user = currentUser;
        next();
      },
      db: db as any,
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    try {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      restoreEnv();
    }
  });

  after(() => {
    restoreEnv();
  });

  // ==========================================================================
  // Test 1: Successful file listing with full recording projections
  // ==========================================================================
  it('1. returns 200 with full projected items and recording details', async () => {
    // Seed recording with canonical structure
    db.docs.set('recordings/rec_001', {
      id: 'rec_001',
      title: 'Q1 Strategy Planning',
      speakers: ['Alice', 'Bob'],
      speakerMap: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
      date: '2026-01-02T10:00:00.000Z',
      contentHash: `sha256:${'a'.repeat(64)}`,
      summary: { mainTopic: 'Q1 goals' },
      transcript: [{ speaker: 'Alice', text: 'Hello team' }],
      hasTranscript: true,
      activeTranscriptVersion: 1,
      jobId: 'job_001',
      transcriptionAttemptId: 'att_001',
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: {
        transcriptVersion: 1,
        contentHash: `sha256:${'a'.repeat(64)}`,
        totalUniqueKeywords: 3,
        totalKeywordOccurrences: 10,
        keywords: [
          { keyword: 'roadmap', frequency: 5 },
          { keyword: 'okr', frequency: 3 },
          { keyword: 'strategy', frequency: 2 },
        ],
        analyzedAt: '2026-01-02T10:05:00.000Z',
      },
      status: 'completed',
    });

    db.docs.set('recordings/rec_001/transcriptVersions/1', {
      version: 1,
      recordingId: 'rec_001',
      jobId: 'job_001',
      transcriptionAttemptId: 'att_001',
      contentHash: `sha256:${'a'.repeat(64)}`,
      published: true,
      chunkCount: 1,
      segmentCount: 1,
    });
    db.docs.set('recordings/rec_001/transcriptVersions/1/chunks/0', {
      recordingId: 'rec_001',
      version: 1,
      chunkIndex: 0,
      segments: [{ text: 'Hello team' }],
    });
    db.docs.set('ingestionJobs/job_001', {
      id: 'job_001',
      recordingId: 'rec_001',
      status: 'completed',
      contentHash: `sha256:${'a'.repeat(64)}`,
      activeAttemptId: 'att_001',
      attempts: [{ id: 'att_001', status: 'completed', recordingId: 'rec_001', jobId: 'job_001' }],
    });
    db.docs.set('transcriptionAttempts/att_001', {
      id: 'att_001',
      jobId: 'job_001',
      recordingId: 'rec_001',
      status: 'completed',
      contentHash: `sha256:${'a'.repeat(64)}`,
    });

    // Seed discovery
    db.docs.set('monitoredSourceDiscoveries/disc_001', {
      id: 'disc_001',
      sourceId: 'src_marketing_101',
      driveFileId: 'drive_file_001',
      fileName: '2026-01-strategy.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      discoveredAt: '2026-01-02T10:00:00.000Z',
      updatedAt: '2026-01-02T10:05:00.000Z',
      importedAt: '2026-01-02T10:01:00.000Z',
      processedAt: '2026-01-02T10:04:00.000Z',
      contentHash: `sha256:${'a'.repeat(64)}`,
      recordingId: 'rec_001',
      attemptCount: 1,
      error: null,
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    assert.strictEqual(body.sourceId, 'src_marketing_101');
    assert.strictEqual(body.files.length, 1);
    assert.strictEqual(body.pagination.hasMore, false);
    assert.strictEqual(body.pagination.nextCursor, null);
    assert.strictEqual(body.pagination.limit, 25);

    const file = body.files[0];
    assert.strictEqual(file.id, 'disc_001');
    assert.strictEqual(file.fileName, '2026-01-strategy.mp3');
    assert.strictEqual(file.status, 'completed');
    assert.strictEqual(file.recordingId, 'rec_001');
    assert.deepStrictEqual(file.recording, {
      id: 'rec_001',
      status: 'completed',
      contentHash: `sha256:${'a'.repeat(64)}`,
      date: '2026-01-02T10:00:00.000Z',
      speakers: ['Alice', 'Bob'],
      speakerMap: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
      keywordCount: 3,
      topKeywords: ['roadmap', 'okr', 'strategy'],
      hasSummary: true,
      hasTranscript: true,
    });
  });

  // ==========================================================================
  // Test 2: Pagination across static dataset (limit + 1, nextCursor, hasMore)
  // ==========================================================================
  it('2. paginates across static dataset with limit+1 peek and valid nextCursor', async () => {
    for (let i = 1; i <= 5; i++) {
      const pad = String(i).padStart(3, '0');
      db.docs.set(`monitoredSourceDiscoveries/disc_${pad}`, {
        id: `disc_${pad}`,
        sourceId: 'src_marketing_101',
        driveFileId: `file_${pad}`,
        fileName: `meeting_${pad}.mp3`,
        mimeType: 'audio/mpeg',
        status: 'completed',
        discoveredAt: `2026-01-0${i}T00:00:00.000Z`,
        updatedAt: `2026-01-0${i}T00:00:00.000Z`,
        attemptCount: 1,
      });
    }

    // Page 1: limit=2
    const res1 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=2`);
    assert.strictEqual(res1.status, 200);
    const body1: any = await res1.json();
    assert.strictEqual(body1.files.length, 2);
    assert.strictEqual(body1.files[0].id, 'disc_001');
    assert.strictEqual(body1.files[1].id, 'disc_002');
    assert.strictEqual(body1.pagination.hasMore, true);
    assert.ok(body1.pagination.nextCursor);

    // Page 2: with cursor
    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=2&cursor=${encodeURIComponent(
        body1.pagination.nextCursor
      )}`
    );
    assert.strictEqual(res2.status, 200);
    const body2: any = await res2.json();
    assert.strictEqual(body2.files.length, 2);
    assert.strictEqual(body2.files[0].id, 'disc_003');
    assert.strictEqual(body2.files[1].id, 'disc_004');
    assert.strictEqual(body2.pagination.hasMore, true);
    assert.ok(body2.pagination.nextCursor);

    // Page 3: with cursor
    const res3 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=2&cursor=${encodeURIComponent(
        body2.pagination.nextCursor
      )}`
    );
    assert.strictEqual(res3.status, 200);
    const body3: any = await res3.json();
    assert.strictEqual(body3.files.length, 1);
    assert.strictEqual(body3.files[0].id, 'disc_005');
    assert.strictEqual(body3.pagination.hasMore, false);
    assert.strictEqual(body3.pagination.nextCursor, null);
  });

  // ==========================================================================
  // Test 3: Cursor tampering detection (invalid signature -> 400)
  // ==========================================================================
  it('3. rejects tampered cursor signature with HTTP 400', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_001', {
      id: 'disc_001',
      sourceId: 'src_marketing_101',
      driveFileId: 'file_001',
      fileName: 'file_001.mp3',
      mimeType: 'audio/mpeg',
      status: 'discovered',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_002', {
      id: 'disc_002',
      sourceId: 'src_marketing_101',
      driveFileId: 'file_002',
      fileName: 'file_002.mp3',
      mimeType: 'audio/mpeg',
      status: 'discovered',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    const res1 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1`);
    const body1: any = await res1.json();
    const cursor = body1.pagination.nextCursor;
    assert.ok(cursor);

    // Tamper with the base64 cursor
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    decoded.sig = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    const tamperedCursor = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');

    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?cursor=${tamperedCursor}`
    );
    assert.strictEqual(res2.status, 400);
    const body2: any = await res2.json();
    assert.strictEqual(body2.code, 'INVALID_CURSOR');
  });

  // ==========================================================================
  // Test 4: Cursor reuse across different sources (sourceId mismatch -> 400)
  // ==========================================================================
  it('4. rejects cursor used against a different source ID with HTTP 400', async () => {
    // Seed second source
    db.docs.set('monitoredSources/src_engineering_202', {
      id: 'src_engineering_202',
      organizationId: 'org_acme',
      userId: 'user_alice_123',
      sourceType: 'google_drive',
      folderId: 'gdrive_eng',
      displayName: 'Engineering Recordings',
      status: 'active',
      credentialRef: 'cred_alice_acme',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    for (let i = 1; i <= 3; i++) {
      db.docs.set(`monitoredSourceDiscoveries/disc_${i}`, {
        id: `disc_${i}`,
        sourceId: 'src_marketing_101',
        driveFileId: `file_${i}`,
        fileName: `file_${i}.mp3`,
        mimeType: 'audio/mpeg',
        status: 'discovered',
        updatedAt: `2026-01-0${i}T00:00:00.000Z`,
      });
    }

    const res1 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1`);
    const body1: any = await res1.json();
    const cursor = body1.pagination.nextCursor;

    // Use cursor against src_engineering_202
    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_engineering_202/files?cursor=${cursor}`
    );
    assert.strictEqual(res2.status, 400);
    const body2: any = await res2.json();
    assert.strictEqual(body2.code, 'INVALID_CURSOR');
    assert.ok(body2.message.includes('bound to a different source'));
  });

  // ==========================================================================
  // Test 5: Cursor reuse with different status filters (status mismatch -> 400)
  // ==========================================================================
  it('5. rejects cursor reuse when query status filter does not match cursor status', async () => {
    for (let i = 1; i <= 3; i++) {
      db.docs.set(`monitoredSourceDiscoveries/disc_${i}`, {
        id: `disc_${i}`,
        sourceId: 'src_marketing_101',
        driveFileId: `file_${i}`,
        fileName: `file_${i}.mp3`,
        mimeType: 'audio/mpeg',
        status: 'completed',
        updatedAt: `2026-01-0${i}T00:00:00.000Z`,
      });
    }

    const res1 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?status=completed&limit=1`
    );
    const body1: any = await res1.json();
    const cursor = body1.pagination.nextCursor;

    // Query with status=failed
    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?status=failed&cursor=${cursor}`
    );
    assert.strictEqual(res2.status, 400);
    const body2: any = await res2.json();
    assert.strictEqual(body2.code, 'INVALID_CURSOR');
    assert.ok(body2.message.includes('status filter'));
  });

  // ==========================================================================
  // Test 6: Cursor reuse with different filename filters (filterFileName mismatch -> 400)
  // ==========================================================================
  it('6. rejects cursor reuse when query filterFileName does not match cursor filterFileName', async () => {
    for (let i = 1; i <= 3; i++) {
      db.docs.set(`monitoredSourceDiscoveries/disc_${i}`, {
        id: `disc_${i}`,
        sourceId: 'src_marketing_101',
        driveFileId: `file_${i}`,
        fileName: `marketing_meeting_${i}.mp3`,
        mimeType: 'audio/mpeg',
        status: 'completed',
        updatedAt: `2026-01-0${i}T00:00:00.000Z`,
      });
    }

    const res1 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?filterFileName=marketing&limit=1`
    );
    const body1: any = await res1.json();
    const cursor = body1.pagination.nextCursor;

    // Query with filterFileName=engineering
    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?filterFileName=engineering&cursor=${cursor}`
    );
    assert.strictEqual(res2.status, 400);
    const body2: any = await res2.json();
    assert.strictEqual(body2.code, 'INVALID_CURSOR');
    assert.ok(body2.message.includes('filterFileName'));
  });

  // ==========================================================================
  // Test 7: Empty filtered page with correct cursor advancement (no infinite loop)
  // ==========================================================================
  it('7. advances cursor from last candidate when a page has 0 filename matches', async () => {
    // 3 items in Firestore:
    // disc_001: fileName: "alpha.mp3"
    // disc_002: fileName: "beta.mp3"
    // disc_003: fileName: "target.mp3"
    db.docs.set('monitoredSourceDiscoveries/disc_001', {
      id: 'disc_001',
      sourceId: 'src_marketing_101',
      driveFileId: 'f1',
      fileName: 'alpha.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_002', {
      id: 'disc_002',
      sourceId: 'src_marketing_101',
      driveFileId: 'f2',
      fileName: 'beta.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_003', {
      id: 'disc_003',
      sourceId: 'src_marketing_101',
      driveFileId: 'f3',
      fileName: 'target.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-03T00:00:00.000Z',
    });

    // Query with limit=1, filterFileName=target
    // Firestore returns [disc_001, disc_002] (limit + 1 = 2)
    // Page candidate is [disc_001]
    // Filtered page has 0 matches: files = []
    // nextCursor is anchored to disc_001!
    const res1 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1&filterFileName=target`
    );
    assert.strictEqual(res1.status, 200);
    const body1: any = await res1.json();
    assert.strictEqual(body1.files.length, 0);
    assert.strictEqual(body1.pagination.hasMore, true);
    assert.ok(body1.pagination.nextCursor, 'Must return nextCursor even if files is empty');

    // Page 2: with cursor
    // Firestore starts after disc_001, returns [disc_002, disc_003]
    // Page candidate is [disc_002]
    // Filtered page has 0 matches, hasMore: true
    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1&filterFileName=target&cursor=${body1.pagination.nextCursor}`
    );
    assert.strictEqual(res2.status, 200);
    const body2: any = await res2.json();
    assert.strictEqual(body2.files.length, 0);
    assert.strictEqual(body2.pagination.hasMore, true);
    assert.ok(body2.pagination.nextCursor);

    // Page 3: with cursor
    // Firestore starts after disc_002, returns [disc_003]
    // Candidate matches 'target'!
    const res3 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1&filterFileName=target&cursor=${body2.pagination.nextCursor}`
    );
    assert.strictEqual(res3.status, 200);
    const body3: any = await res3.json();
    assert.strictEqual(body3.files.length, 1);
    assert.strictEqual(body3.files[0].id, 'disc_003');
    assert.strictEqual(body3.files[0].fileName, 'target.mp3');
    assert.strictEqual(body3.pagination.hasMore, false);
    assert.strictEqual(body3.pagination.nextCursor, null);
  });

  // ==========================================================================
  // Test 8: Concurrent discovery updatedAt mutations & documented pagination drift
  // ==========================================================================
  it('8. handles concurrent discovery updatedAt mutations cleanly and documents pagination drift', async () => {
    // Seed 4 discoveries in chronological order
    db.docs.set('monitoredSourceDiscoveries/disc_001', {
      id: 'disc_001',
      sourceId: 'src_marketing_101',
      driveFileId: 'f1',
      fileName: 'f1.mp3',
      mimeType: 'audio/mpeg',
      status: 'discovered',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_002', {
      id: 'disc_002',
      sourceId: 'src_marketing_101',
      driveFileId: 'f2',
      fileName: 'f2.mp3',
      mimeType: 'audio/mpeg',
      status: 'discovered',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_003', {
      id: 'disc_003',
      sourceId: 'src_marketing_101',
      driveFileId: 'f3',
      fileName: 'f3.mp3',
      mimeType: 'audio/mpeg',
      status: 'discovered',
      updatedAt: '2026-01-03T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_004', {
      id: 'disc_004',
      sourceId: 'src_marketing_101',
      driveFileId: 'f4',
      fileName: 'f4.mp3',
      mimeType: 'audio/mpeg',
      status: 'discovered',
      updatedAt: '2026-01-04T00:00:00.000Z',
    });

    // Page 1: limit=2 returns disc_001 and disc_002
    const res1 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=2`);
    assert.strictEqual(res1.status, 200);
    const body1: any = await res1.json();
    assert.strictEqual(body1.files.length, 2);
    assert.strictEqual(body1.files[0].id, 'disc_001');
    assert.strictEqual(body1.files[1].id, 'disc_002');
    const cursorPage1 = body1.pagination.nextCursor;
    assert.ok(cursorPage1);

    // Concurrently mutate disc_002's updatedAt to a future timestamp (e.g. after processing)
    const hash2 = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    db.docs.set('recordings/rec_002', {
      id: 'rec_002',
      status: 'completed',
      activeTranscriptVersion: 1,
      contentHash: hash2,
      hasTranscript: true,
      jobId: 'job_002',
      transcriptionAttemptId: 'att_002',
    });
    db.docs.set('recordings/rec_002/transcriptVersions/1', {
      version: 1,
      recordingId: 'rec_002',
      jobId: 'job_002',
      transcriptionAttemptId: 'att_002',
      contentHash: hash2,
      published: true,
      chunkCount: 1,
      segmentCount: 1,
    });
    db.docs.set('recordings/rec_002/transcriptVersions/1/chunks/0', {
      recordingId: 'rec_002',
      version: 1,
      chunkIndex: 0,
      segments: [{ text: 'Sync audio' }],
    });
    db.docs.set('ingestionJobs/job_002', {
      id: 'job_002',
      recordingId: 'rec_002',
      status: 'completed',
      contentHash: hash2,
      activeAttemptId: 'att_002',
      attempts: [{ id: 'att_002', status: 'completed', recordingId: 'rec_002', jobId: 'job_002' }],
    });
    db.docs.set('transcriptionAttempts/att_002', {
      id: 'att_002',
      jobId: 'job_002',
      recordingId: 'rec_002',
      status: 'completed',
      contentHash: hash2,
    });

    const existing = db.docs.get('monitoredSourceDiscoveries/disc_002')!;
    db.docs.set('monitoredSourceDiscoveries/disc_002', {
      ...existing,
      canonicalRecordingId: 'rec_002',
      recordingId: 'rec_002',
      contentHash: hash2,
      status: 'completed',
      updatedAt: '2026-01-05T00:00:00.000Z', // Moved forward past disc_004
    });

    // Page 2: with cursorPage1 (anchored at T2, disc_002)
    // Firestore seeks > (2026-01-02, disc_002): disc_003 (T3), disc_004 (T4), disc_002 (T5)
    // Page 2 returns disc_003 and disc_004
    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=2&cursor=${encodeURIComponent(
        cursorPage1
      )}`
    );
    assert.strictEqual(res2.status, 200);
    const body2: any = await res2.json();
    assert.strictEqual(body2.files.length, 2);
    assert.strictEqual(body2.files[0].id, 'disc_003');
    assert.strictEqual(body2.files[1].id, 'disc_004');
    assert.strictEqual(body2.pagination.hasMore, true);
    const cursorPage2 = body2.pagination.nextCursor;
    assert.ok(cursorPage2);

    // Page 3: with cursorPage2 (anchored at T4, disc_004)
    // Returns disc_002 at its new position (T5).
    // This documents that under mutable updatedAt ordering without snapshot isolation,
    // an item whose sort key moves ahead of the cursor will drift to subsequent pages.
    const res3 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=2&cursor=${encodeURIComponent(
        cursorPage2
      )}`
    );
    assert.strictEqual(res3.status, 200);
    const body3: any = await res3.json();
    assert.strictEqual(body3.files.length, 1);
    assert.strictEqual(body3.files[0].id, 'disc_002');
    assert.strictEqual(body3.files[0].status, 'completed');
    assert.strictEqual(body3.files[0].updatedAt, '2026-01-05T00:00:00.000Z');
    assert.strictEqual(body3.pagination.hasMore, false);
  });

  // ==========================================================================
  // Test 9: Cross-tenant isolation & existence masking (foreign org -> 404)
  // ==========================================================================
  it('9. enforces tenant isolation with HTTP 404 existence masking and 0 discovery reads', async () => {
    // Monitored source belongs to org_other
    db.docs.set('monitoredSources/src_foreign_999', {
      id: 'src_foreign_999',
      organizationId: 'org_other',
      userId: 'user_foreign',
      sourceType: 'google_drive',
      folderId: 'gdrive_foreign',
      status: 'active',
      credentialRef: 'cred_foreign',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_foreign_01', {
      id: 'disc_foreign_01',
      sourceId: 'src_foreign_999',
      driveFileId: 'f_foreign',
      fileName: 'secret.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    db.resetCounters();

    // Alice (org_acme) requests foreign folder
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_foreign_999/files`);
    assert.strictEqual(res.status, 404);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'NOT_FOUND');

    // Confirm 0 discovery or recording reads were made
    assert.strictEqual(db.discoveryReadCount, 0, 'Zero discovery reads must be performed');
    assert.strictEqual(db.recordingReadCount, 0, 'Zero recording reads must be performed');
  });

  // ==========================================================================
  // Test 10: Personal workspace ownership & existence masking (foreign user -> 404)
  // ==========================================================================
  it('10. enforces personal workspace ownership with HTTP 404 existence masking', async () => {
    // Personal folder belonging to Bob (no organizationId)
    db.docs.set('monitoredSources/src_bob_personal', {
      id: 'src_bob_personal',
      organizationId: null,
      userId: 'user_bob_admin',
      sourceType: 'google_drive',
      folderId: 'gdrive_bob_folder',
      status: 'active',
      credentialRef: 'cred_bob',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    db.resetCounters();

    // Alice requests Bob's personal folder
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_bob_personal/files`);
    assert.strictEqual(res.status, 404);
    assert.strictEqual(db.discoveryReadCount, 0);
  });

  // ==========================================================================
  // Test 11: Revoked membership enforcement (inactive member -> 403 before reads)
  // ==========================================================================
  it('11. returns 403 when user membership is suspended/inactive without querying discoveries', async () => {
    // Suspend Alice's membership in org_acme
    db.docs.set('orgMembers/mem_alice', {
      id: 'mem_alice',
      orgId: 'org_acme',
      userId: 'user_alice_123',
      email: 'alice@acme.corp',
      role: 'member',
      status: 'suspended',
    });

    db.resetCounters();

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 403);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'MEMBERSHIP_INACTIVE');

    assert.strictEqual(db.discoveryReadCount, 0, 'Must not query discoveries when membership is inactive');
  });

  // ==========================================================================
  // Test 12: Unauthenticated requests rejected (no user -> 401)
  // ==========================================================================
  it('12. returns 401 UNAUTHORIZED when no authenticated user is present', async () => {
    currentUser = null;

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 401);
  });

  // ==========================================================================
  // Test 13: Invalid status validation (not in enum -> 400)
  // ==========================================================================
  it('13. rejects invalid status parameter with HTTP 400', async () => {
    const res = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?status=nonexistent_status`
    );
    assert.strictEqual(res.status, 400);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'INVALID_STATUS');
  });

  // ==========================================================================
  // Test 14: Invalid cursor format (malformed base64/JSON -> 400)
  // ==========================================================================
  it('14. rejects malformed or unparseable cursor with HTTP 400', async () => {
    const res = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?cursor=not-a-valid-cursor-string!!!`
    );
    assert.strictEqual(res.status, 400);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'INVALID_CURSOR');
  });

  // ==========================================================================
  // Test 15: Invalid page size validation (0, negative, non-integer -> 400)
  // ==========================================================================
  it('15. rejects invalid page sizes (0, negative, non-integer) with HTTP 400', async () => {
    for (const invalidLimit of ['0', '-5', 'abc', '12.5']) {
      const res = await fetch(
        `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=${invalidLimit}`
      );
      assert.strictEqual(res.status, 400, `Expected 400 for limit=${invalidLimit}`);
      const body: any = await res.json();
      assert.strictEqual(body.code, 'INVALID_PAGE_SIZE');
    }
  });

  // ==========================================================================
  // Test 16: Maximum page size enforcement (limit 100 accepted, limit 101 rejected -> 400)
  // ==========================================================================
  it('16. accepts limit=100 and rejects limit=101 with HTTP 400', async () => {
    // limit=100 should succeed
    const res100 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=100`);
    assert.strictEqual(res100.status, 200);

    // limit=101 should fail
    const res101 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=101`);
    assert.strictEqual(res101.status, 400);
    const body: any = await res101.json();
    assert.strictEqual(body.code, 'INVALID_PAGE_SIZE');
  });

  // ==========================================================================
  // Test 17: Missing recording document projection (status: 'missing', descriptive error)
  // ==========================================================================
  it('17. projects status: "missing" when linked recording does not exist', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_dangling', {
      id: 'disc_dangling',
      sourceId: 'src_marketing_101',
      driveFileId: 'f_dangling',
      fileName: 'lost_recording.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      recordingId: 'rec_does_not_exist',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);
    const body: any = await res.json();
    assert.strictEqual(body.files.length, 1);

    const file = body.files[0];
    assert.strictEqual(file.recordingId, 'rec_does_not_exist');
    assert.notStrictEqual(file.status, 'completed');
    assert.strictEqual(file.status, 'failed');
    assert.deepStrictEqual(file.recording, {
      id: 'rec_does_not_exist',
      status: 'missing',
      contentHash: null,
      date: null,
      speakers: [],
      speakerMap: {},
      keywordCount: 0,
      topKeywords: [],
      hasSummary: false,
      hasTranscript: false,
      error: 'Associated recording record not found',
    });
  });

  // ==========================================================================
  // Test 18: Import-attempt fallback projection (contentHash projected from import attempt)
  // ==========================================================================
  it('18. falls back to monitoredSourceImportAttempts for contentHash when null on discovery', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_proc_01', {
      id: 'disc_proc_01',
      sourceId: 'src_marketing_101',
      driveFileId: 'drive_f_processing',
      fileName: 'in_progress.mp3',
      mimeType: 'audio/mpeg',
      status: 'processing',
      contentHash: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Seed import attempt
    const attempt: Partial<MonitoredSourceImportAttempt> & { driveFileId?: string; audioHash?: string } = {
      importKey: 'att_001',
      sourceId: 'src_marketing_101',
      driveFileId: 'drive_f_processing',
      audioHash: 'sha256:attempt_fallback_hash_123',
      contentHash: 'sha256:attempt_fallback_hash_123',
      status: 'initiated',
    };
    db.docs.set('monitoredSourceImportAttempts/att_001', attempt as any);

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);
    const body: any = await res.json();
    assert.strictEqual(body.files.length, 1);
    assert.strictEqual(body.files[0].contentHash, 'sha256:attempt_fallback_hash_123');
  });

  // ==========================================================================
  // Test 19: Empty monitored folder handling (files: [], hasMore: false -> 200)
  // ==========================================================================
  it('19. returns 200 with empty list and hasMore: false for folder with no discoveries', async () => {
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);
    const body: any = await res.json();
    assert.strictEqual(body.sourceId, 'src_marketing_101');
    assert.deepStrictEqual(body.files, []);
    assert.strictEqual(body.pagination.hasMore, false);
    assert.strictEqual(body.pagination.nextCursor, null);
    assert.strictEqual(body.pagination.limit, 25);
  });

  // ==========================================================================
  // Test 20: Zero duplicate or missing entries during full static pagination
  // ==========================================================================
  it('20. preserves exact item set without duplicates or skips across complete pagination', async () => {
    const totalItems = 12;
    const expectedIds = new Set<string>();

    for (let i = 1; i <= totalItems; i++) {
      const id = `disc_${String(i).padStart(3, '0')}`;
      expectedIds.add(id);
      db.docs.set(`monitoredSourceDiscoveries/${id}`, {
        id,
        sourceId: 'src_marketing_101',
        driveFileId: `f_${i}`,
        fileName: `recording_${i}.mp3`,
        mimeType: 'audio/mpeg',
        status: 'completed',
        updatedAt: `2026-01-${String(i).padStart(2, '0')}T00:00:00.000Z`,
      });
    }

    const collectedIds: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;

    do {
      pageCount++;
      const url: string = cursor
        ? `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=4&cursor=${encodeURIComponent(
          cursor
        )}`
        : `${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=4`;

      const res = await fetch(url);
      assert.strictEqual(res.status, 200);
      const body: any = await res.json();

      for (const f of body.files) {
        collectedIds.push(f.id);
      }

      cursor = body.pagination.nextCursor;
      if (!body.pagination.hasMore) break;
    } while (cursor && pageCount < 10);

    assert.strictEqual(collectedIds.length, totalItems, 'Total collected items must match total seeded');
    assert.strictEqual(new Set(collectedIds).size, totalItems, 'No duplicate IDs across pages');
    assert.deepStrictEqual(new Set(collectedIds), expectedIds, 'Exact ID set must match');
  });

  // ==========================================================================
  // Test 21: Cursor reuse with a different workspace context
  // ==========================================================================
  it('21. rejects cursor reuse with a different workspace context with HTTP 400', async () => {
    // Generate valid cursor for src_marketing_101
    db.docs.set('monitoredSourceDiscoveries/disc_ws_01', {
      id: 'disc_ws_01',
      sourceId: 'src_marketing_101',
      driveFileId: 'f_ws1',
      fileName: 'meeting_ws1.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_ws_02', {
      id: 'disc_ws_02',
      sourceId: 'src_marketing_101',
      driveFileId: 'f_ws2',
      fileName: 'meeting_ws2.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    const res1 = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1`);
    const body1: any = await res1.json();
    const cursor = body1.pagination.nextCursor;
    assert.ok(cursor);

    // Decode cursor, change ws from 'org:org_acme' to 'user:user_alice_123', and re-sign with test key
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    decoded.ws = 'user:user_alice_123';
    // Recompute valid HMAC for the altered workspace context to specifically test workspace validation
    const crypto = await import('crypto');
    const { getIntegrationKeyring } = await import('../lib/integrationSecurity.js');
    const activeKey = getIntegrationKeyring()!.activeKey;
    const signingKey = crypto.createHmac('sha256', activeKey).update('echonote:monitored-source-file-registry:cursor-signing:v1').digest();
    const payloadToSign = `${decoded.v}|${decoded.src}|${decoded.st}|${decoded.fn}|${decoded.ws}|${decoded.sort}|${decoded.seek.updatedAt}|${decoded.seek.id}`;
    decoded.sig = crypto.createHmac('sha256', signingKey).update(payloadToSign).digest('hex');
    const alteredCursor = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');

    const res2 = await fetch(
      `${baseUrl}/api/monitored-sources/src_marketing_101/files?cursor=${alteredCursor}`
    );
    assert.strictEqual(res2.status, 400);
    const body2: any = await res2.json();
    assert.strictEqual(body2.code, 'INVALID_CURSOR');
    assert.ok(body2.message.includes('workspace context'));
  });

  // ==========================================================================
  // Test 22: Both route aliases returning equivalent results
  // ==========================================================================
  it('22. returns equivalent results for both route aliases', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_alias_01', {
      id: 'disc_alias_01',
      sourceId: 'src_marketing_101',
      driveFileId: 'f_alias1',
      fileName: 'alias_meeting.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const resCanonical = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    const resIntegration = await fetch(
      `${baseUrl}/api/integrations/google-drive/folders/src_marketing_101/files`
    );

    assert.strictEqual(resCanonical.status, 200);
    assert.strictEqual(resIntegration.status, 200);

    const bodyCanonical = await resCanonical.json();
    const bodyIntegration = await resIntegration.json();

    assert.deepStrictEqual(bodyCanonical, bodyIntegration);
  });

  // ==========================================================================
  // Test 23: Missing signing configuration failing closed
  // ==========================================================================
  it('23. fails closed with HTTP 503 when signing key configuration is missing', async () => {
    const savedKey = process.env.INTEGRATION_ENCRYPTION_KEY;
    const savedSecret = process.env.INTEGRATION_SECRET_KEY;
    try {
      delete process.env.INTEGRATION_ENCRYPTION_KEY;
      delete process.env.INTEGRATION_SECRET_KEY;

      const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
      assert.strictEqual(res.status, 503);

      const body: any = await res.json();
      assert.strictEqual(body.code, 'SECURITY_CONFIG_UNAVAILABLE');
      assert.strictEqual(body.message, 'Cursor signing key configuration is missing or unavailable.');
      // Confirm no sensitive configuration details leaked
      const bodyText = JSON.stringify(body);
      assert.strictEqual(bodyText.includes('INTEGRATION_ENCRYPTION_KEY'), false);
      assert.strictEqual(bodyText.includes('secret'), false);
    } finally {
      if (savedKey !== undefined) {
        process.env.INTEGRATION_ENCRYPTION_KEY = savedKey;
      } else {
        delete process.env.INTEGRATION_ENCRYPTION_KEY;
      }

      if (savedSecret !== undefined) {
        process.env.INTEGRATION_SECRET_KEY = savedSecret;
      } else {
        delete process.env.INTEGRATION_SECRET_KEY;
      }
    }
  });

  // ==========================================================================
  // Test 24: More than 30 import-attempt fallback candidates (chunked batching)
  // ==========================================================================
  it('24. resolves import-attempt fallback content hashes for more than 30 candidate files across batches', async () => {
    const totalFallbackItems = 45;

    for (let i = 1; i <= totalFallbackItems; i++) {
      const pad = String(i).padStart(3, '0');
      const discId = `disc_chunk_${pad}`;
      const driveFileId = `drive_file_chunk_${pad}`;
      const expectedHash = `sha256:hash_chunk_${pad}`;

      // Discovery with null contentHash
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId: 'src_marketing_101',
        driveFileId,
        fileName: `file_chunk_${pad}.mp3`,
        mimeType: 'audio/mpeg',
        status: 'processing',
        contentHash: null,
        updatedAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      });

      // Import attempt with audioHash
      db.docs.set(`monitoredSourceImportAttempts/att_chunk_${pad}`, {
        importKey: `import_chunk_${pad}`,
        sourceId: 'src_marketing_101',
        driveFileId,
        providerArtifactId: driveFileId,
        audioHash: expectedHash,
        contentHash: expectedHash,
        status: 'initiated',
      });
    }

    // Query with limit=50 (> 30 items)
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=50`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    assert.strictEqual(body.files.length, totalFallbackItems);

    // Verify all 45 items have resolved contentHash, particularly items 31 to 45
    for (let i = 1; i <= totalFallbackItems; i++) {
      const pad = String(i).padStart(3, '0');
      const expectedHash = `sha256:hash_chunk_${pad}`;
      const file = body.files.find((f: any) => f.id === `disc_chunk_${pad}`);
      assert.ok(file, `File disc_chunk_${pad} must be present in response`);
      assert.strictEqual(
        file.contentHash,
        expectedHash,
        `File ${file.id} beyond 30-batch boundary must have resolved contentHash`
      );
    }
  });

  // ==========================================================================
  // Test 25: Conflicting stored data.id field overridden by authoritative doc.id
  // ==========================================================================
  it('25. overrides conflicting stored data.id with authoritative Firestore doc.id in response and cursor', async () => {
    // Two discoveries with conflicting internal id fields
    db.docs.set('monitoredSourceDiscoveries/disc_auth_01', {
      id: 'stored_tampered_id_01',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_auth_01',
      fileName: 'auth1.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set('monitoredSourceDiscoveries/disc_auth_02', {
      id: 'stored_tampered_id_02',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_auth_02',
      fileName: 'auth2.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?limit=1`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    assert.strictEqual(body.files.length, 1);
    // Response ID must be authoritative Firestore doc ID
    assert.strictEqual(body.files[0].id, 'disc_auth_01');
    assert.notStrictEqual(body.files[0].id, 'stored_tampered_id_01');

    // Cursor seek anchor ID must also be authoritative Firestore doc ID
    const cursor = body.pagination.nextCursor;
    assert.ok(cursor);
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    assert.strictEqual(decoded.seek.id, 'disc_auth_01');
    assert.notStrictEqual(decoded.seek.id, 'stored_tampered_id_01');
  });

  // ==========================================================================
  // Test 26: Import-attempt fallback when attempt has only providerArtifactId
  // ==========================================================================
  it('26. resolves import-attempt fallback content hash when attempt has only providerArtifactId', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_prov_only', {
      id: 'disc_prov_only',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_prov_only',
      providerArtifactId: 'prov_art_only_123',
      fileName: 'prov_only.mp3',
      mimeType: 'audio/mpeg',
      status: 'processing',
      contentHash: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    db.docs.set('monitoredSourceImportAttempts/att_prov_only', {
      importKey: 'att_prov_only_key',
      sourceId: 'src_marketing_101',
      providerArtifactId: 'prov_art_only_123',
      audioHash: 'sha256:hash_from_provider_artifact',
      contentHash: 'sha256:hash_from_provider_artifact',
      status: 'initiated',
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    const file = body.files.find((f: any) => f.id === 'disc_prov_only');
    assert.ok(file);
    assert.strictEqual(file.contentHash, 'sha256:hash_from_provider_artifact');
  });

  // ==========================================================================
  // Test 27: Import-attempt fallback when attempt has different driveFileId but matching providerArtifactId
  // ==========================================================================
  it('27. resolves import-attempt fallback content hash when discovery matches providerArtifactId while attempt has different driveFileId', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_diff_df', {
      id: 'disc_diff_df',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_disc_val',
      providerArtifactId: 'shared_prov_art_456',
      fileName: 'diff_df.mp3',
      mimeType: 'audio/mpeg',
      status: 'processing',
      contentHash: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    db.docs.set('monitoredSourceImportAttempts/att_diff_df', {
      importKey: 'att_diff_df_key',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_attempt_diff_val',
      providerArtifactId: 'shared_prov_art_456',
      audioHash: 'sha256:hash_matched_via_provider_artifact',
      contentHash: 'sha256:hash_matched_via_provider_artifact',
      status: 'initiated',
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    const file = body.files.find((f: any) => f.id === 'disc_diff_df');
    assert.ok(file);
    assert.strictEqual(file.contentHash, 'sha256:hash_matched_via_provider_artifact');
  });

  // ==========================================================================
  // Test 28: Org source access with omitted workspaceId and stale/null req.user.orgId
  // ==========================================================================
  it('28. allows org source access when no workspaceId is supplied and req.user.orgId is stale/null but membership is valid', async () => {
    // Current user's orgId in token/session is missing or stale
    currentUser = {
      uid: 'user_alice_123',
      email: 'alice@acme.corp',
      orgId: null, // missing/stale on token, but membership in db is active for org_acme
    };

    db.docs.set('monitoredSourceDiscoveries/disc_stale_org_user', {
      id: 'disc_stale_org_user',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_stale_org',
      fileName: 'stale_org.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    assert.strictEqual(body.files.length, 1);
    assert.strictEqual(body.files[0].id, 'disc_stale_org_user');
  });

  // ==========================================================================
  // Test 29: Masks org source existence (404) when caller supplies conflicting workspaceId
  // ==========================================================================
  it('29. masks org source existence (404) when caller supplies conflicting workspaceId', async () => {
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?workspaceId=org_conflicting_xyz`);
    assert.strictEqual(res.status, 404);

    const body: any = await res.json();
    assert.strictEqual(body.code, 'NOT_FOUND');
  });

  // ==========================================================================
  // Test 30: Masks personal source existence (404) when caller supplies explicit workspaceId
  // ==========================================================================
  it('30. masks personal source existence (404) when caller supplies explicit workspaceId against personal source', async () => {
    // Seed personal source owned by Alice
    const personalSource: MonitoredSourceRecord = {
      id: 'src_personal_alice',
      organizationId: undefined,
      userId: 'user_alice_123',
      sourceType: 'google_drive',
      folderId: 'gdrive_folder_personal',
      displayName: 'Personal Folder',
      status: 'active',
      credentialRef: 'cred_alice_personal',
      syncCursor: null,
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    db.docs.set('monitoredSources/src_personal_alice', personalSource);

    // Supplying workspaceId against personal source must be masked as 404
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_personal_alice/files?workspaceId=org_acme`);
    assert.strictEqual(res.status, 404);

    const body: any = await res.json();
    assert.strictEqual(body.code, 'NOT_FOUND');
  });

  // ==========================================================================
  // Test 31: Rejects oversized cursor string with 400 INVALID_CURSOR
  // ==========================================================================
  it('31. rejects oversized cursor string exceeding maximum allowed length with 400 INVALID_CURSOR', async () => {
    const oversizedCursor = 'A'.repeat(2049);
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?cursor=${oversizedCursor}`);
    assert.strictEqual(res.status, 400);

    const body: any = await res.json();
    assert.strictEqual(body.code, 'INVALID_CURSOR');
    assert.strictEqual(body.message, 'Cursor length is invalid or oversized.');
  });

  // ==========================================================================
  // Test 32: Rejects cursor containing non-base64url characters with 400 INVALID_CURSOR
  // ==========================================================================
  it('32. rejects cursor containing non-base64url characters with 400 INVALID_CURSOR', async () => {
    const malformedCursor = 'validPrefix!@#$%^&*()InvalidChars';
    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files?cursor=${malformedCursor}`);
    assert.strictEqual(res.status, 400);

    const body: any = await res.json();
    assert.strictEqual(body.code, 'INVALID_CURSOR');
    assert.strictEqual(body.message, 'Cursor is not valid base64url format.');
  });

  // ==========================================================================
  // Test 33: Safely handles corrupted/malformed recording fields without crashing
  // ==========================================================================
  it('33. safely handles corrupted/malformed recording fields without crashing', async () => {
    db.docs.set('monitoredSourceDiscoveries/disc_corrupted_rec', {
      id: 'disc_corrupted_rec',
      sourceId: 'src_marketing_101',
      driveFileId: 'df_corrupted_rec',
      fileName: 'corrupted_rec.mp3',
      mimeType: 'audio/mpeg',
      status: 'completed',
      recordingId: 'rec_corrupted_data',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Malformed recording document with non-standard types and decimal totalUniqueKeywords
    db.docs.set('recordings/rec_corrupted_data', {
      id: 'rec_corrupted_data',
      status: 12345, // invalid type
      contentHash: { invalid: true }, // invalid type
      date: ['2026-01-01'], // invalid type
      speakers: ['Speaker 1', 99, null, 'Speaker 2', undefined, {}], // dirty array
      speakerMap: 'not-an-object', // dirty type
      keywordIntelligence: {
        totalUniqueKeywords: 3.8, // decimal value must not be floored or accepted; must return 0
        keywords: ['KeywordA', '', null, 'KeywordB', 42, 'KeywordC', 'KeywordD', 'KeywordE', 'KeywordF'], // messy list
      },
      hasSummary: 'true', // truthy non-boolean
      hasTranscript: 0, // falsy non-boolean
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    assert.strictEqual(body.files.length, 1);
    const rec = body.files[0].recording;
    assert.ok(rec);

    // Assert defensive transformations
    assert.strictEqual(rec.status, null);
    assert.strictEqual(rec.contentHash, null);
    assert.strictEqual(rec.date, null);
    assert.deepStrictEqual(rec.speakers, ['Speaker 1', 'Speaker 2']);
    assert.deepStrictEqual(rec.speakerMap, {});
    assert.strictEqual(rec.keywordCount, 0); // decimal 3.8 rejected -> 0
    // Capped at 5 unique non-empty strings
    assert.deepStrictEqual(rec.topKeywords, ['KeywordA', 'KeywordB', 'KeywordC', 'KeywordD', 'KeywordE']);
    assert.strictEqual(typeof rec.hasSummary, 'boolean');
    assert.strictEqual(rec.hasSummary, true);
    assert.strictEqual(typeof rec.hasTranscript, 'boolean');
    assert.strictEqual(rec.hasTranscript, false);

    // Also assert negative integer totalUniqueKeywords is rejected -> 0
    const recData = db.docs.get('recordings/rec_corrupted_data')!;
    recData.keywordIntelligence.totalUniqueKeywords = -10;
    const resNeg = await fetch(`${baseUrl}/api/monitored-sources/src_marketing_101/files`);
    const bodyNeg: any = await resNeg.json();
    assert.strictEqual(bodyNeg.files[0].recording.keywordCount, 0);
  });
});
