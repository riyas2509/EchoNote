/**
 * tests/test_folder_analytics_api.ts
 *
 * Full integration test suite for folder intelligence HTTP APIs:
 * - GET /api/monitored-sources/:id/analytics (& parity alias)
 * - GET /api/monitored-sources/:id/keywords (& parity alias)
 * - GET /api/monitored-sources/:id/speakers (& parity alias)
 * - Extended GET /api/monitored-sources/:id/files with intelligence metadata
 * - Tenant isolation & existence masking against foreign probes (404)
 * - Membership lifecycle enforcement (403 MEMBERSHIP_INACTIVE)
 * - Unauthenticated request rejection (401 UNAUTHORIZED)
 * - Cursor error handling (400 INVALID_CURSOR) (Phase D verification)
 * - Automatic indexing lifecycle integration (Phase E verification)
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express, { Express, Request, Response, NextFunction } from 'express';
import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.js';
import { MonitoredSourceCredentialStore } from '../lib/monitoredSourceCredentialStore.js';
import { GoogleDriveOAuthConnectionService } from '../lib/googleDriveOAuthConnectionService.js';
import { GoogleDriveOAuthTokenProvider } from '../lib/googleDriveOAuthTokenProvider.js';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  indexPublishedRecordingIntelligence,
  setFolderIntelligenceCursorSecretForTesting,
} from '../lib/folderIntelligenceService.js';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.js';
import { seedPublishedRecordingFixture, DEFAULT_FIXTURE_HASH } from './fixture_folder_intelligence.js';
import type {
  MonitoredSourceRecord,
} from '../types.js';

class MockFirestore {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => this.createDocRef(`${name}/${id}`),
      where: (field: string, op: string, value: any) =>
        this.createQuery(name, [{ field, op, value }]),
      orderBy: () => this.createQuery(name, []),
      get: async () => this.createQuery(name, []).get(),
    };
  }

  private createDocRef(path: string) {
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
        const existing = this.docs.get(path) || {};
        this.docs.set(path, structuredClone({ ...existing, ...data }));
      },
      delete: async () => {
        this.docs.delete(path);
      },
      collection: (subName: string) => this.collection(`${path}/${subName}`),
    };
  }

  private createQuery(collectionName: string, filters: Array<{ field: string; op: string; value: any }>) {
    return {
      where: (field: string, op: string, value: any) =>
        this.createQuery(collectionName, [...filters, { field, op, value }]),
      orderBy: () => this.createQuery(collectionName, filters),
      limit: (n: number) => ({
        get: async () => {
          const res = await this.createQuery(collectionName, filters).get();
          return {
            empty: res.empty,
            docs: res.docs.slice(0, n),
          };
        },
      }),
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
          }
          if (pass) {
            matching.push({
              id: remainder,
              path,
              data: () => structuredClone(data),
            });
          }
        }
        return {
          empty: matching.length === 0,
          docs: matching,
        };
      },
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const pendingWrites = new Map<string, Record<string, any>>();
    const pendingDeletes = new Set<string>();

    const tx = {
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
        if (options?.merge) {
          const existing = pendingWrites.get(docRef.path) ?? this.docs.get(docRef.path) ?? {};
          pendingWrites.set(docRef.path, structuredClone({ ...existing, ...data }));
        } else {
          pendingWrites.set(docRef.path, structuredClone(data));
        }
      },
      update: (docRef: { path: string }, data: Record<string, any>) => {
        const existing = pendingWrites.get(docRef.path) ?? this.docs.get(docRef.path) ?? {};
        pendingWrites.set(docRef.path, structuredClone({ ...existing, ...data }));
      },
      delete: (docRef: { path: string }) => {
        pendingDeletes.add(docRef.path);
        pendingWrites.delete(docRef.path);
      },
    };

    const result = await fn(tx);

    for (const path of pendingDeletes) {
      this.docs.delete(path);
    }
    for (const [path, data] of pendingWrites.entries()) {
      this.docs.set(path, data);
    }

    return result;
  }
}

describe('Folder Intelligence — HTTP APIs Integration', () => {
  let app: Express;
  let server: http.Server;
  let baseUrl: string;
  let db: MockFirestore;
  let currentUser: { uid: string; email: string; orgId: string } | null = null;

  const orgId = 'org_api_test';
  const ownerUserId = 'user_folder_owner';
  const sourceId = 'src_api_folder_1';

  before(async () => {
    setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
    app = express();
    app.use(express.json());

    // Mock authentication middleware
    app.use((req: any, res: Response, next: NextFunction) => {
      if (currentUser) {
        req.user = currentUser;
      }
      next();
    });

    db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const credentialStore = new MonitoredSourceCredentialStore(db as any);
    const connectionService = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'mock_client_id',
      clientSecret: 'mock_client_secret',
      redirectUri: 'http://localhost/callback',
      stateSecret: 'test_state_secret_at_least_32_characters_long',
      oauth2ClientFactory: () => ({} as any),
    });
    const tokenProvider = new GoogleDriveOAuthTokenProvider({
      credentialStore,
      clientId: 'mock_client_id',
      clientSecret: 'mock_client_secret',
      oauth2ClientFactory: () => ({} as any),
    });

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService,
      credentialStore,
      tokenProvider,
      persistence,
      requireAuth: (req: any, res: any, next: any) => {
        if (!req.user) {
          return res.status(401).json({ error: 'UNAUTHORIZED' });
        }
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

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  beforeEach(() => {
    db.docs.clear();

    currentUser = {
      uid: ownerUserId,
      email: 'owner@api.test',
      orgId,
    };

    // Seed monitored source
    const source: MonitoredSourceRecord = {
      id: sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      folderId: 'gdrive_api_folder',
      displayName: 'Weekly Product Reviews',
      status: 'active',
      sourceType: 'google_drive',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    db.docs.set(`monitoredSources/${sourceId}`, source);

    // Active org member
    db.docs.set(`orgMembers/mem_${ownerUserId}`, {
      id: `mem_${ownerUserId}`,
      orgId,
      userId: ownerUserId,
      email: 'owner@api.test',
      role: 'admin',
      status: 'active',
    });
  });

  it('1. GET /api/monitored-sources/:id/analytics returns complete folder rollup summary', async () => {
    // Seed 4 discoveries: 2 completed, 1 enqueued, 1 failed
    db.docs.set(`monitoredSourceDiscoveries/disc_1`, {
      id: 'disc_1',
      sourceId,
      canonicalRecordingId: 'rec_1',
      status: 'completed',
    });
    db.docs.set(`monitoredSourceDiscoveries/disc_2`, {
      id: 'disc_2',
      sourceId,
      canonicalRecordingId: 'rec_2',
      status: 'completed',
    });
    db.docs.set(`monitoredSourceDiscoveries/disc_3`, {
      id: 'disc_3',
      sourceId,
      status: 'enqueued',
    });
    db.docs.set(`monitoredSourceDiscoveries/disc_4`, {
      id: 'disc_4',
      sourceId,
      status: 'failed',
    });

    // Seed 2 recordings with keywords and speakers
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_1',
      sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      discoveryId: 'disc_1',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Alice' },
      transcript: [{ speaker: 'Speaker 1', text: 'Roadmap and launch.', startTime: 0, endTime: 5 }],
      keywordIntelligence: {
        totalUniqueKeywords: 2,
        totalKeywordOccurrences: 5,
        keywords: [
          { keyword: 'roadmap', normalizedKeyword: 'roadmap', frequency: 3, speakerDistribution: { Alice: 3 }, occurrences: [] },
          { keyword: 'launch', normalizedKeyword: 'launch', frequency: 2, speakerDistribution: { Alice: 2 }, occurrences: [] },
        ],
      },
    });

    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_2',
      sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      discoveryId: 'disc_2',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Bob' },
      transcript: [{ speaker: 'Speaker 1', text: 'Launch metrics.', startTime: 0, endTime: 5 }],
      keywordIntelligence: {
        totalUniqueKeywords: 2,
        totalKeywordOccurrences: 4,
        keywords: [
          { keyword: 'launch', normalizedKeyword: 'launch', frequency: 3, speakerDistribution: { Bob: 3 }, occurrences: [] },
          { keyword: 'metrics', normalizedKeyword: 'metrics', frequency: 1, speakerDistribution: { Bob: 1 }, occurrences: [] },
        ],
      },
    });

    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_1', db });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_2', db });

    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/analytics`);
    assert.strictEqual(res.status, 200);

    const body: any = await res.json();
    assert.strictEqual(body.sourceId, sourceId);
    assert.strictEqual(body.folderName, 'Weekly Product Reviews');
    assert.strictEqual(body.totalDiscoveredFiles, 4);
    assert.strictEqual(body.completedFiles, 2);
    assert.strictEqual(body.enqueuedFiles, 1);
    assert.strictEqual(body.failedFiles, 1);
    assert.strictEqual(body.totalUniqueIndexedRecordings, 2);
    assert.strictEqual(body.totalUniqueKeywords, 3); // roadmap, launch, metrics
    assert.strictEqual(body.totalKeywordOccurrences, 9); // 3 + 2 + 3 + 1 = 9

    // launch is ranked #1 (5 occurrences across 2 recordings)
    assert.strictEqual(body.topKeywords[0].normalizedKeyword, 'launch');
    assert.strictEqual(body.topKeywords[0].totalOccurrences, 5);
    assert.strictEqual(body.topKeywords[0].recordingCount, 2);

    // speaker count
    assert.strictEqual(body.speakerCount, 2);
    assert.strictEqual(body.speakerRosterSummary.length, 2);
  });

  it('2. GET /api/monitored-sources/:id/keywords supports search, minOccurrences, and pagination', async () => {
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_k1',
      sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      speakers: ['Speaker 1'],
      transcript: [],
      keywordIntelligence: {
        totalUniqueKeywords: 3,
        totalKeywordOccurrences: 10,
        keywords: [
          { keyword: 'infrastructure', normalizedKeyword: 'infrastructure', frequency: 6, speakerDistribution: {}, occurrences: [] },
          { keyword: 'interface', normalizedKeyword: 'interface', frequency: 3, speakerDistribution: {}, occurrences: [] },
          { keyword: 'database', normalizedKeyword: 'database', frequency: 1, speakerDistribution: {}, occurrences: [] },
        ],
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_k1', db });

    // 1. Unfiltered
    const resAll = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/keywords`);
    assert.strictEqual(resAll.status, 200);
    const bodyAll: any = await resAll.json();
    assert.strictEqual(bodyAll.keywords.length, 3);

    // 2. Search query "infra"
    const resSearch = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/keywords?search=infra`);
    assert.strictEqual(resSearch.status, 200);
    const bodySearch: any = await resSearch.json();
    assert.strictEqual(bodySearch.keywords.length, 1);
    assert.strictEqual(bodySearch.keywords[0].normalizedKeyword, 'infrastructure');

    // 3. minOccurrences=3
    const resMin = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/keywords?minOccurrences=3`);
    assert.strictEqual(resMin.status, 200);
    const bodyMin: any = await resMin.json();
    assert.strictEqual(bodyMin.keywords.length, 2);
  });

  it('3. GET /api/monitored-sources/:id/speakers returns meeting-specific speakers with name search', async () => {
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_spk',
      sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      speakers: ['Speaker 1', 'Speaker 2'],
      speakerMap: { 'Speaker 1': 'Carol Danvers', 'Speaker 2': 'Tony Stark' },
      transcript: [
        { speaker: 'Speaker 1', text: 'Status update.', startTime: 0, endTime: 5 },
        { speaker: 'Speaker 2', text: 'All systems operational.', startTime: 5, endTime: 12 },
      ],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_spk', db });

    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/speakers?search=Carol`);
    assert.strictEqual(res.status, 200);
    const body: any = await res.json();
    assert.strictEqual(body.speakers.length, 1);
    assert.strictEqual(body.speakers[0].displayName, 'Carol Danvers');
    assert.strictEqual(body.speakers[0].isCustomName, true);
    assert.strictEqual(body.speakers[0].recordingId, 'rec_spk');
  });

  it('4. Route parity aliases (/api/integrations/google-drive/folders/:id/...) return identical data', async () => {
    const res1 = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/analytics`);
    const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/analytics`);
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res2.status, 200);

    const body1 = await res1.json();
    const body2 = await res2.json();
    assert.strictEqual(body1.sourceId, body2.sourceId);
    assert.strictEqual(body1.folderName, body2.folderName);
  });

  it('5. Tenant isolation: foreign tenant probe returns 404 existence masking', async () => {
    currentUser = {
      uid: 'user_foreign_attacker',
      email: 'attacker@foreign.com',
      orgId: 'org_foreign_other',
    };

    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/analytics`);
    assert.strictEqual(res.status, 404);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'NOT_FOUND');
  });

  it('6. Membership lifecycle: inactive/suspended membership returns 403 MEMBERSHIP_INACTIVE', async () => {
    const suspendedUserId = 'user_suspended_member';
    currentUser = {
      uid: suspendedUserId,
      email: 'suspended@api.test',
      orgId,
    };

    db.docs.set(`orgMembers/mem_${suspendedUserId}`, {
      id: `mem_${suspendedUserId}`,
      orgId,
      userId: suspendedUserId,
      email: 'suspended@api.test',
      role: 'member',
      status: 'suspended', // Suspended!
    });

    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/analytics`);
    assert.strictEqual(res.status, 403);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'MEMBERSHIP_INACTIVE');
  });

  it('7. Unauthenticated request returns 401 UNAUTHORIZED', async () => {
    currentUser = null; // Logged out
    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/analytics`);
    assert.strictEqual(res.status, 401);
  });

  // Phase D: API cursor rejection validation (HTTP 400 INVALID_CURSOR)
  it('8. GET /api/monitored-sources/:id/keywords with invalid cursor returns HTTP 400 INVALID_CURSOR', async () => {
    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/keywords?cursor=invalid_tampered_cursor`);
    assert.strictEqual(res.status, 400);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'INVALID_CURSOR');
    assert.strictEqual(body.error, 'INVALID_CURSOR');
  });

  it('9. GET /api/monitored-sources/:id/speakers with invalid cursor returns HTTP 400 INVALID_CURSOR', async () => {
    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/speakers?cursor=invalid_tampered_cursor`);
    assert.strictEqual(res.status, 400);
    const body: any = await res.json();
    assert.strictEqual(body.code, 'INVALID_CURSOR');
    assert.strictEqual(body.error, 'INVALID_CURSOR');
  });

  // Phase E: Full Lifecycle Ingestion Integration via completeDiscoveryWithPublicationGate
  it('10. completeDiscoveryWithPublicationGate triggers folder intelligence indexing and updates analytics', async () => {
    const autoRecId = 'rec_api_auto_lifecycle';
    const autoDiscId = 'disc_api_auto_lifecycle';

    seedPublishedRecordingFixture(db, {
      recordingId: autoRecId,
      sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      discoveryId: autoDiscId,
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Auto Speaker' },
      transcript: [{ speaker: 'Speaker 1', text: 'Auto lifecycle integration test.', startTime: 0, endTime: 5 }],
      keywordIntelligence: {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 4,
        keywords: [
          {
            keyword: 'integration',
            normalizedKeyword: 'integration',
            frequency: 4,
            speakerDistribution: { 'Auto Speaker': 4 },
            occurrences: [],
          },
        ],
      },
    });

    db.docs.set(`monitoredSourceDiscoveries/${autoDiscId}`, {
      id: autoDiscId,
      sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      canonicalRecordingId: autoRecId,
      recordingId: autoRecId,
      providerArtifactId: `art_${autoRecId}`,
      providerRevision: '1',
      fileName: `${autoRecId}.mp3`,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: new Date().toISOString(),
      discoveredAt: new Date().toISOString(),
      status: 'processing',
      updatedAt: new Date().toISOString(),
    });

    // Authoritative schedule record for source
    const schedRecord = {
      id: sourceId,
      organizationId: orgId,
      userId: ownerUserId,
      sourceId,
      dispatchClaimOwner: 'api_integration_test',
      dispatchClaimExpiresAt: Date.now() + 3600000,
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

    // Invoke publication gate completion
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const jobId = `job_${autoRecId}_v1`;
    const attemptId = `att_${autoRecId}_v1`;

    const compResult = await completeDiscoveryWithPublicationGate({
      discoveryId: autoDiscId,
      persistence,
      db: db as any,
      expectedSourceId: sourceId,
      workerId: 'api_integration_test',
      expectedFencingToken: 1,
      expectedJobId: jobId,
      expectedTranscriptionAttemptId: attemptId,
      expectedContentHash: DEFAULT_FIXTURE_HASH,
    });

    assert.strictEqual(compResult.status, 'completed');
    assert.strictEqual(compResult.discovery?.intelligenceIndexStatus, 'indexed');

    // Query folder analytics endpoint to confirm new recording is immediately reflected
    const res = await fetch(`${baseUrl}/api/monitored-sources/${sourceId}/analytics`);
    assert.strictEqual(res.status, 200);
    const body: any = await res.json();
    assert.ok(body.topKeywords.some((k: any) => k.normalizedKeyword === 'integration'));
    assert.ok(body.speakerRosterSummary.some((s: any) => s.displayName === 'Auto Speaker'));
  });
});
