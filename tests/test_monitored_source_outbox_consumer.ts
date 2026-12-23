/**
 * EchoNote Test Suite: Phase 2 · Step C.5B.5.2
 * Durable Discovery-to-C.5A Ingestion Orchestration
 *
 * Verifies all 18 mandatory scenarios:
 *
 * 1. A discovered audio record is actually consumed by a worker.
 * 2. A durable discovery is consumed without a new Drive change event.
 * 3. The consumer invokes the existing C.5A bridge.
 * 4. The C.5A import-attempt lease is acquired before import.
 * 5. A second consumer cannot take over an active lease.
 * 6. A completed C.5A import is reconciled after a process crash.
 * 7. An expired lease with no import safely permits retry.
 * 8. An ambiguous import result does not create a second canonical recording.
 * 9. A discovery stuck in processing is recoverable.
 * 10. A stale worker cannot overwrite newer state.
 * 11. Cross-tenant consumption is rejected.
 * 12. More than one page of eligible discoveries is consumed.
 * 13. Partial batch failure preserves remaining discoveries.
 * 14. Repeated execution is idempotent.
 * 15. The exact consumer/service idempotency key matches.
 * 16. Duplicate SHA-256 content resolves through existing C.5A deduplication.
 * 17. Failed ingestion remains durably recoverable.
 * 18. A completed discovery never triggers another import.
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type {
  MonitoredSourceDispatchRecord,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceImportAttempt,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
} from '../types.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  encodeDiscoveryDocId,
  encodeImportKeyDocId,
  type FirestoreLike,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  buildCanonicalVersionIdentity,
  buildSourceImportIdempotencyKey,
  createMonitoredSourceIngestionBridge,
  MonitoredSourceError,
  type ImportDiscoveredAudioParams,
  type ImportDiscoveredAudioResult,
  type MonitoredSourceIngestionBridge,
} from '../lib/monitoredSourceService.js';
import {
  buildDiscoveryImportIdempotencyKey,
  consumeSourceDiscoveries,
  importDiscoveredAudioRecord,
} from '../lib/monitoredSourceConsumer.js';
import {
  GoogleDriveSyncWorkerRunner,
  resolveGoogleDriveSyncWorkerRunner,
} from '../lib/googleDriveSyncWorkerRunner.js';
import {
  GoogleDriveProviderAdapter,
  type GoogleDriveHttpClientLike,
} from '../lib/googleDriveProviderAdapter.js';
import type {
  MonitoredSourceProviderClient,
  MonitoredSourceTokenProvider,
  ProviderAuthContext,
} from '../lib/monitoredSourceProviderClient.js';

// ============================================================================
// Test Doubles
// ============================================================================

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
      }),
      where: (field: string, op: string, value: any) => this.createQuery(name, [{ field, op, value }]),
    };
  }

  private createQuery(collectionName: string, filters: Array<{ field: string; op: string; value: any }>) {
    let limitCount: number | undefined;
    const orderings: Array<{ field: string; direction: 'asc' | 'desc' }> = [];
    let startAfterArgs: any[] | undefined;

    const queryObj: any = {
      where: (f: string, o: string, v: any) => {
        filters.push({ field: f, op: o, value: v });
        return queryObj;
      },
      orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') => {
        orderings.push({ field, direction });
        return queryObj;
      },
      limit: (n: number) => {
        limitCount = n;
        return queryObj;
      },
      startAfter: (...args: any[]) => {
        startAfterArgs = args;
        return queryObj;
      },
      get: async () => {
        const matches: Array<{ id: string; data: () => any }> = [];
        for (const [key, val] of this.docs.entries()) {
          if (!key.startsWith(`${collectionName}/`)) continue;
          const docId = key.substring(collectionName.length + 1);

          let pass = true;
          for (const filter of filters) {
            const docVal = val[filter.field];
            if (filter.op === '==') {
              if (docVal !== filter.value) {
                pass = false;
                break;
              }
            } else if (filter.op === '<=') {
              if (docVal === undefined || docVal > filter.value) {
                pass = false;
                break;
              }
            }
          }
          if (pass) {
            matches.push({
              id: docId,
              data: () => ({ ...val }),
            });
          }
        }

        matches.sort((a, b) => {
          for (const ord of orderings) {
            let fieldA = ord.field === '__name__' ? a.id : a.data()[ord.field];
            let fieldB = ord.field === '__name__' ? b.id : b.data()[ord.field];
            if (fieldA === undefined) fieldA = '';
            if (fieldB === undefined) fieldB = '';
            if (fieldA < fieldB) return ord.direction === 'asc' ? -1 : 1;
            if (fieldA > fieldB) return ord.direction === 'asc' ? 1 : -1;
          }
          return a.id.localeCompare(b.id);
        });

        let sliced = matches;
        if (startAfterArgs && startAfterArgs.length > 0) {
          const afterUpdated = startAfterArgs[0];
          const afterId = startAfterArgs[1];
          const idx = sliced.findIndex(
            (m) =>
              (m.data().updatedAt > afterUpdated ||
                (m.data().updatedAt === afterUpdated && m.id > afterId))
          );
          if (idx >= 0) {
            sliced = sliced.slice(idx);
          } else {
            sliced = [];
          }
        }

        if (limitCount !== undefined && limitCount > 0) {
          sliced = sliced.slice(0, limitCount);
        }

        return {
          empty: sliced.length === 0,
          size: sliced.length,
          docs: sliced,
        };
      },
    };
    return queryObj;
  }

  async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    const tx = {
      get: async (docRef: { path: string }) => {
        const data = this.docs.get(docRef.path);
        return {
          exists: Boolean(data),
          id: docRef.path.split('/').pop()!,
          data: () => (data ? { ...data } : undefined),
        };
      },
      set: (docRef: { path: string }, data: any, options?: { merge?: boolean }) => {
        if (options?.merge && this.docs.has(docRef.path)) {
          const existing = this.docs.get(docRef.path)!;
          this.docs.set(docRef.path, { ...existing, ...data });
        } else {
          this.docs.set(docRef.path, { ...data });
        }
      },
      delete: (docRef: { path: string }) => {
        this.docs.delete(docRef.path);
      },
    };
    return updateFunction(tx);
  }
}

class MockTokenProvider implements MonitoredSourceTokenProvider {
  token = 'ya29.test_token_c5b52';
  async getAccessToken(_auth: ProviderAuthContext): Promise<string> {
    return this.token;
  }
}

class MockGoogleDriveHttpClient implements GoogleDriveHttpClientLike {
  handlers = new Map<string, (url: string, init?: RequestInit) => Response | Promise<Response>>();

  setHandler(pathPrefix: string, handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    this.handlers.set(pathPrefix, handler);
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    for (const [prefix, handler] of this.handlers.entries()) {
      if (url.includes(prefix)) {
        return handler(url, init);
      }
    }
    return new Response(JSON.stringify({ error: { message: `Unhandled url: ${url}` } }), { status: 404 });
  }
}

function createMockBridge(overrides?: Partial<MonitoredSourceIngestionBridge>): MonitoredSourceIngestionBridge {
  return {
    importDiscoveredAudio: async (params: ImportDiscoveredAudioParams): Promise<ImportDiscoveredAudioResult> => {
      const rev = params.payload.providerRevision || 'rev_default';
      return {
        outcome: 'enqueued',
        sourceId: params.source.id,
        providerArtifactId: params.payload.providerArtifactId,
        recordingId: `rec_${params.payload.providerArtifactId}`,
        sessionId: `sess_${params.payload.providerArtifactId}`,
        jobId: `job_${params.payload.providerArtifactId}`,
        deduplicated: false,
        contentHash: 'hash_sha256_mock_123',
        fileSize: params.payload.fileSize,
        provenance: {
          sourceId: params.source.id,
          sourceType: params.source.sourceType,
          providerArtifactId: params.payload.providerArtifactId,
          originalFileName: params.payload.fileName,
          providerRevision: rev,
          providerModifiedAt: params.payload.providerModifiedAt ?? null,
          importedAt: new Date().toISOString(),
          contentHash: 'hash_sha256_mock_123',
          fileSize: params.payload.fileSize,
        },
        idempotentReplay: false,
      };
    },
    getSource: async () => null,
    ...overrides,
  };
}

// ============================================================================
// Test Suite: Phase 2 · Step C.5B.5.2
// ============================================================================

describe('Phase 2 · Step C.5B.5.2: Durable Discovery-to-C.5A Ingestion Orchestration', () => {

  test('15. Exact consumer and C.5A service idempotency key formats strictly match', () => {
    const sourceId = 'src_audit_100';
    const artifactId = 'file_artifact_200';
    const revision = 'rev_v3_xyz';

    // Key built by consumer helper
    const consumerKey = buildDiscoveryImportIdempotencyKey(sourceId, {
      providerArtifactId: artifactId,
      providerRevision: revision,
    });

    // Key built by service helper with explicit canonical version identity
    const versionIdentity = buildCanonicalVersionIdentity({
      providerRevision: revision,
    });
    const serviceKey = buildSourceImportIdempotencyKey(sourceId, artifactId, versionIdentity);

    assert.equal(consumerKey, serviceKey);
    assert.equal(consumerKey, `src_import:${sourceId}:${artifactId}:rev:${revision}`);

    // Test with modified timestamp when revision is absent
    const modIso = '2026-11-17T12:00:00.000Z';
    const consumerKeyMod = buildDiscoveryImportIdempotencyKey(sourceId, {
      providerArtifactId: artifactId,
      providerModifiedAt: modIso,
    });
    const versionIdentityMod = buildCanonicalVersionIdentity({
      providerModifiedAt: modIso,
    });
    const serviceKeyMod = buildSourceImportIdempotencyKey(sourceId, artifactId, versionIdentityMod);

    assert.equal(consumerKeyMod, serviceKeyMod);
    assert.equal(consumerKeyMod, `src_import:${sourceId}:${artifactId}:mod:${modIso}`);
  });

  test('1 & 3. Discovered audio record is consumed by worker invoking the C.5A bridge', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    let bridgeCallCount = 0;
    let capturedPayload: any = null;

    const mockBridge = createMockBridge({
      importDiscoveredAudio: async (params) => {
        bridgeCallCount++;
        capturedPayload = params.payload;
        return {
          outcome: 'enqueued',
          sourceId: params.source.id,
          providerArtifactId: params.payload.providerArtifactId,
          recordingId: 'rec_canonical_test_1',
          sessionId: 'sess_1',
          deduplicated: false,
          contentHash: 'hash_abc',
          fileSize: 1000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    const nowIso = new Date().toISOString();
    const source: MonitoredSourceRecord = {
      id: 'src_consume_1',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_root',
      displayName: 'Test Source',
      status: 'active',
      syncCursor: 'cursor_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_audio_1', 'rev_1');
    const discovery: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_audio_1',
      providerRevision: 'rev_1',
      fileName: 'recorded_meeting.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 5000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discovery);

    const mockClient: any = {
      openFileStream: async () => Buffer.from('mock audio bytes'),
    };

    const result = await consumeSourceDiscoveries(
      { bridge: mockBridge, persistence },
      source,
      mockClient,
      { batchSize: 10 }
    );

    assert.equal(result.processed, 1);
    assert.equal(result.enqueued, 1);
    assert.equal(bridgeCallCount, 1);
    assert.equal(capturedPayload?.fileName, 'recorded_meeting.mp3');

    // Verify discovery status advanced to enqueued with canonicalRecordingId while transcript is pending
    const updated = await persistence.getDiscovery(docId);
    assert.equal(updated?.status, 'enqueued');
    assert.equal(updated?.canonicalRecordingId, 'rec_canonical_test_1');
  });

  test('2. Durable discovery is consumed without requiring a new Drive change event', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowIso = new Date().toISOString();
    const source: MonitoredSourceRecord = {
      id: 'src_no_changes',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_root',
      displayName: 'No Changes Source',
      status: 'active',
      syncCursor: 'cursor_existing_token',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    await persistence.saveSchedule({
      id: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_nc_1',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: Date.now() + 60000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Seed a pre-existing discovered file in Firestore outbox
    const docId = encodeDiscoveryDocId(source.id, 'file_preexisting', 'rev_p1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_preexisting',
      providerRevision: 'rev_p1',
      fileName: 'existing.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 4000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // Google Drive delta polling returns ZERO changes
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [],
          nextPageToken: null,
          newStartPageToken: 'cursor_existing_token_advanced',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // Mock file media download stream
    httpClient.setHandler('/files/file_preexisting', () => {
      return new Response(Buffer.from('binary audio stream'), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    });

    let bridgeInvoked = false;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeInvoked = true;
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: 'file_preexisting',
          recordingId: 'rec_no_change_ingested',
          sessionId: 's1',
          deduplicated: false,
          contentHash: 'h1',
          fileSize: 4000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      bridge: mockBridge,
    });

    const runResult = await runner.run({
      source,
      schedule: {} as any,
      dispatch: {
        id: 'disp_nc_1',
        sourceId: source.id,
        fencingToken: 1,
      } as any,
      fencingToken: 1,
      workerId: 'w1',
    });

    assert.equal(runResult.outcome, 'completed');
    assert.equal(bridgeInvoked, true, 'Pre-existing discovery was consumed even with zero Drive changes');

    const updated = await persistence.getDiscovery(docId);
    assert.equal(updated?.status, 'enqueued');
    assert.equal(updated?.canonicalRecordingId, 'rec_no_change_ingested');
  });

  test('4 & 5. C.5A import-attempt lease is acquired; competing active lease is rejected', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_lease_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Lease Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_leased_1', 'rev_1');
    const discovery: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_leased_1',
      providerRevision: 'rev_1',
      fileName: 'leased.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'processing', // currently in flight
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discovery);

    // Save an active C.5A import-attempt lease held by worker_A with future expiry
    const importKey = buildDiscoveryImportIdempotencyKey(source.id, discovery);
    await persistence.runTransaction(async (tx) => {
      await tx.getImportAttempt(importKey);
      await tx.saveImportAttempt({
        importKey,
        sourceId: source.id,
        providerArtifactId: 'file_leased_1',
        providerRevision: 'rev_1',
        organizationId: source.organizationId,
        userId: source.userId,
        sessionId: 'sess_active',
        recordingId: '',
        status: 'initiated',
        leaseWorkerId: 'worker_A',
        leaseExpiresAt: nowMs + 300_000, // 5 min in the future
        leaseGeneration: 1,
        leaseToken: 'token_wA',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const mockBridge = createMockBridge();

    // A competing worker_B attempts to import the discovery
    await assert.rejects(
      async () => {
        await importDiscoveredAudioRecord(
          { bridge: mockBridge, persistence, nowProvider: () => nowMs },
          {
            actor: { uid: 'usr_1', orgId: 'org_1' },
            source,
            discovery,
            openStream: async () => Buffer.from('mock'),
            workerId: 'worker_B',
          }
        );
      },
      (err: any) => {
        return err instanceof MonitoredSourceError && err.code === 'LEASE_CONFLICT';
      }
    );
  });

  test('6. Completed C.5A import is reconciled after a process crash without re-running ingestion', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_reconcile_crash',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Crash Reconcile',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_crashed_1', 'rev_1');
    // Discovery record was left in 'processing' before the crash
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_crashed_1',
      providerRevision: 'rev_1',
      fileName: 'crashed.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'processing',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // Authoritative C.5A import-attempt lease completed successfully right before the crash
    const importKey = buildDiscoveryImportIdempotencyKey(source.id, {
      providerArtifactId: 'file_crashed_1',
      providerRevision: 'rev_1',
    });
    await persistence.runTransaction(async (tx) => {
      await tx.getImportAttempt(importKey);
      await tx.saveImportAttempt({
        importKey,
        sourceId: source.id,
        providerArtifactId: 'file_crashed_1',
        providerRevision: 'rev_1',
        organizationId: source.organizationId,
        userId: source.userId,
        sessionId: 'sess_crashed_done',
        recordingId: 'rec_canonical_crashed_done',
        status: 'completed',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    let bridgeCalled = false;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeCalled = true;
        throw new Error('Bridge should not be called when attempt already completed');
      },
    });

    // New worker resumes discovery consumption
    const result = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence, nowProvider: () => nowMs },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'file_crashed_1',
          providerRevision: 'rev_1',
          fileName: 'crashed.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 3000,
          providerModifiedAt: nowIso,
          status: 'processing',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
        openStream: async () => Buffer.from('mock'),
        workerId: 'worker_recovery',
      }
    );

    assert.equal(bridgeCalled, false, 'C.5A ingestion was not re-run');
    assert.equal(result.recordingId, 'rec_canonical_crashed_done');
    assert.equal(result.idempotentReplay, true);

    // Verify discovery status is reconciled to completed
    const updated = await persistence.getDiscovery(docId);
    assert.equal(updated?.status, 'enqueued');
    assert.equal(updated?.canonicalRecordingId, 'rec_canonical_crashed_done');
  });

  test('7 & 9. Expired lease with no import safely permits retry; stuck processing is recoverable', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_expired_retry',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Expired Retry',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_expired_1', 'rev_1');
    // Left stuck in 'processing' by dead worker
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_expired_1',
      providerRevision: 'rev_1',
      fileName: 'expired.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'processing',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // The C.5A lease expired 10 minutes ago
    const importKey = buildDiscoveryImportIdempotencyKey(source.id, {
      providerArtifactId: 'file_expired_1',
      providerRevision: 'rev_1',
    });
    await persistence.runTransaction(async (tx) => {
      await tx.getImportAttempt(importKey);
      await tx.saveImportAttempt({
        importKey,
        sourceId: source.id,
        providerArtifactId: 'file_expired_1',
        providerRevision: 'rev_1',
        organizationId: source.organizationId,
        userId: source.userId,
        sessionId: 'sess_dead',
        recordingId: '',
        status: 'initiated',
        leaseWorkerId: 'worker_dead',
        leaseExpiresAt: nowMs - 600_000, // Expired in the past
        leaseGeneration: 1,
        leaseToken: 'token_dead',
        createdAt: new Date(nowMs - 700_000).toISOString(),
        updatedAt: new Date(nowMs - 700_000).toISOString(),
      });
    });

    let bridgeInvoked = false;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeInvoked = true;
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: 'file_expired_1',
          recordingId: 'rec_recovered_new',
          sessionId: 'sess_new',
          deduplicated: false,
          contentHash: 'hash_new',
          fileSize: 3000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    // New worker retries the stuck discovery
    const result = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence, nowProvider: () => nowMs },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'file_expired_1',
          providerRevision: 'rev_1',
          fileName: 'expired.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 3000,
          providerModifiedAt: nowIso,
          status: 'processing',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
        openStream: async () => Buffer.from('mock audio bytes'),
        workerId: 'worker_healthy',
      }
    );

    assert.equal(bridgeInvoked, true, 'Recovery retry was safely permitted');
    assert.equal(result.recordingId, 'rec_recovered_new');

    const updated = await persistence.getDiscovery(docId);
    assert.equal(updated?.status, 'enqueued');
    assert.equal(updated?.canonicalRecordingId, 'rec_recovered_new');
  });

  test('8. Ambiguous import state halts and reports ambiguity without creating a duplicate', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_ambig_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Ambig Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_ambig', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_ambig',
      providerRevision: 'rev_1',
      fileName: 'ambig.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'processing',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // C.5A import attempt is in ambiguous state 'promotion_pending'
    const importKey = buildDiscoveryImportIdempotencyKey(source.id, {
      providerArtifactId: 'file_ambig',
      providerRevision: 'rev_1',
    });
    await persistence.runTransaction(async (tx) => {
      await tx.getImportAttempt(importKey);
      await tx.saveImportAttempt({
        importKey,
        sourceId: source.id,
        providerArtifactId: 'file_ambig',
        providerRevision: 'rev_1',
        organizationId: source.organizationId,
        userId: source.userId,
        sessionId: 'sess_ambig',
        recordingId: '',
        status: 'promotion_pending',
        leaseExpiresAt: nowMs - 1000,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const mockBridge = createMockBridge();

    await assert.rejects(
      async () => {
        await importDiscoveredAudioRecord(
          { bridge: mockBridge, persistence, nowProvider: () => nowMs },
          {
            actor: { uid: 'usr_1', orgId: 'org_1' },
            source,
            discovery: {
              id: docId,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              providerArtifactId: 'file_ambig',
              providerRevision: 'rev_1',
              fileName: 'ambig.mp3',
              mimeType: 'audio/mpeg',
              fileSize: 3000,
              providerModifiedAt: nowIso,
              status: 'processing',
              discoveredAt: nowIso,
              updatedAt: nowIso,
            },
            openStream: async () => Buffer.from('mock'),
            workerId: 'worker_retry',
          }
        );
      },
      (err: any) => {
        return err instanceof MonitoredSourceError && err.code === 'AMBIGUOUS_OUTCOME';
      }
    );
  });

  test('10. Stale worker with expired fencing token cannot overwrite newer state', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_stale_fencing',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Stale Fencing',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    // Active schedule has advanced to fencing token 2
    await persistence.saveSchedule({
      id: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: null,
      dispatchClaimOwner: null,
      dispatchClaimExpiresAt: null,
      dispatchFencingToken: 2,
      version: 2,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId(source.id, 'file_fencing', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_fencing',
      providerRevision: 'rev_1',
      fileName: 'fencing.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    const mockBridge = createMockBridge();

    // A stale worker with old fencing token 1 tries to import
    await assert.rejects(
      async () => {
        await importDiscoveredAudioRecord(
          { bridge: mockBridge, persistence },
          {
            actor: { uid: 'usr_1', orgId: 'org_1' },
            source,
            discovery: {
              id: docId,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              providerArtifactId: 'file_fencing',
              providerRevision: 'rev_1',
              fileName: 'fencing.mp3',
              mimeType: 'audio/mpeg',
              fileSize: 3000,
              providerModifiedAt: nowIso,
              status: 'discovered',
              discoveredAt: nowIso,
              updatedAt: nowIso,
            },
            openStream: async () => Buffer.from('mock'),
            expectedFencingToken: 1, // Stale! Schedule is on 2
          }
        );
      },
      (err: any) => {
        return err instanceof MonitoredSourceError && err.code === 'FENCING_VIOLATION';
      }
    );
  });

  test('11. Cross-tenant consumption is rejected with TENANT_MISMATCH', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_tenant_1',
      organizationId: 'org_alpha',
      userId: 'usr_alpha',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Tenant Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_t1', 'rev_1');
    const discovery: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: 'org_beta', // Mismatched tenant
      userId: 'usr_beta',
      providerArtifactId: 'file_t1',
      providerRevision: 'rev_1',
      fileName: 'tenant.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };

    const mockBridge = createMockBridge();

    await assert.rejects(
      async () => {
        await importDiscoveredAudioRecord(
          { bridge: mockBridge, persistence },
          {
            actor: { uid: 'usr_alpha', orgId: 'org_alpha' },
            source,
            discovery,
            openStream: async () => Buffer.from('mock'),
          }
        );
      },
      (err: any) => {
        return err instanceof MonitoredSourceError && err.code === 'TENANT_MISMATCH';
      }
    );
  });

  test('12 & 13. Multiple pages of discoveries are consumed; partial failures preserve remaining', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_multi_page',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Multi Page',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    // Seed 5 discoveries (batchSize will be set to 2, requiring 3 pages)
    for (let i = 1; i <= 5; i++) {
      const docId = encodeDiscoveryDocId(source.id, `file_${i}`, 'rev_1');
      await persistence.saveDiscovery({
        id: docId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: `file_${i}`,
        providerRevision: 'rev_1',
        fileName: `file_${i}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1000 * i,
        providerModifiedAt: nowIso,
        status: 'discovered',
        discoveredAt: nowIso,
        updatedAt: new Date(Date.now() + i * 100).toISOString(),
      });
    }

    const mockClient: any = {
      openFileStream: async (_auth: any, fileId: string) => {
        if (fileId === 'file_3') {
          throw new Error('Transient network error on file_3 download');
        }
        return Buffer.from('audio bytes');
      },
    };

    let processedCount = 0;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async (params) => {
        await params.payload.openStream();
        processedCount++;
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: params.payload.providerArtifactId,
          recordingId: `rec_${params.payload.providerArtifactId}`,
          sessionId: `sess_${params.payload.providerArtifactId}`,
          deduplicated: false,
          contentHash: 'hash',
          fileSize: 1000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    const result = await consumeSourceDiscoveries(
      { bridge: mockBridge, persistence },
      source,
      mockClient,
      { batchSize: 2, maxBatches: 5 }
    );

    // 5 total processed: 4 succeeded, 1 failed (file_3)
    assert.equal(result.processed, 5);
    assert.equal(result.enqueued, 4);
    assert.equal(result.failed, 1);
    assert.equal(processedCount, 4);

    // Verify file_3 is in 'failed' status and recoverable
    const doc3 = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'file_3', 'rev_1'));
    assert.equal(doc3?.status, 'failed');
    assert.match(doc3?.lastError || '', /Transient network error/);

    // Other files enqueued successfully
    const doc1 = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'file_1', 'rev_1'));
    assert.equal(doc1?.status, 'enqueued');
    const doc5 = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'file_5', 'rev_1'));
    assert.equal(doc5?.status, 'enqueued');
  });

  test('14 & 18. Repeated execution is idempotent; completed discovery never triggers another import', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_idem_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Idem Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_idem', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_idem',
      providerRevision: 'rev_1',
      fileName: 'idem.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 2000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    const mockClient: any = {
      openFileStream: async () => Buffer.from('audio'),
    };

    let bridgeImports = 0;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeImports++;
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: 'file_idem',
          recordingId: 'rec_idem_canonical',
          sessionId: 's1',
          deduplicated: false,
          contentHash: 'h1',
          fileSize: 2000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    // Run 1: consumes and completes discovery
    const res1 = await consumeSourceDiscoveries(
      { bridge: mockBridge, persistence },
      source,
      mockClient,
      { batchSize: 10 }
    );
    assert.equal(res1.enqueued, 1);
    assert.equal(bridgeImports, 1);

    // Run 2: discovery is already completed in Firestore
    const res2 = await consumeSourceDiscoveries(
      { bridge: mockBridge, persistence },
      source,
      mockClient,
      { batchSize: 10 }
    );
    assert.equal(res2.completed, 0);
    assert.equal(bridgeImports, 1, 'Bridge was NOT invoked a second time');
  });

  test('16. Duplicate SHA-256 content resolves through existing C.5A deduplication', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_dedup_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Dedup Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_dedup_copy', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_dedup_copy',
      providerRevision: 'rev_1',
      fileName: 'copy_of_lecture.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 8000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        // C.5A detects matching SHA-256 and links duplicate
        return {
          outcome: 'duplicate_linked',
          sourceId: source.id,
          providerArtifactId: 'file_dedup_copy',
          recordingId: 'rec_original_canonical_999',
          sessionId: 'sess_dup',
          deduplicated: true,
          contentHash: 'sha256_identical_hash',
          fileSize: 8000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    const result = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'file_dedup_copy',
          providerRevision: 'rev_1',
          fileName: 'copy_of_lecture.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 8000,
          providerModifiedAt: nowIso,
          status: 'discovered',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
        openStream: async () => Buffer.from('identical bytes'),
      }
    );

    assert.equal(result.outcome, 'duplicate_linked');
    assert.equal(result.deduplicated, true);
    assert.equal(result.recordingId, 'rec_original_canonical_999');

    const updated = await persistence.getDiscovery(docId);
    assert.equal(updated?.status, 'enqueued');
    assert.equal(updated?.canonicalRecordingId, 'rec_original_canonical_999');
  });

  test('17. Failed ingestion remains durably recoverable on subsequent worker cycles', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_recover_fail',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Recover Fail',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_transient_fail', 'rev_1');
    // Previously marked 'failed' due to provider outage
    await persistence.saveDiscovery({
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_transient_fail',
      providerRevision: 'rev_1',
      fileName: 'retry_me.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 5000,
      providerModifiedAt: nowIso,
      status: 'failed',
      lastError: 'Google Drive 503 Service Unavailable',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    const mockClient: any = {
      openFileStream: async () => Buffer.from('recovered bytes'),
    };

    let bridgeCalled = false;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeCalled = true;
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: 'file_transient_fail',
          recordingId: 'rec_retry_success',
          sessionId: 's1',
          deduplicated: false,
          contentHash: 'h1',
          fileSize: 5000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    // Run outbox consumer: scans 'failed' records and retries them
    const result = await consumeSourceDiscoveries(
      { bridge: mockBridge, persistence },
      source,
      mockClient,
      { batchSize: 10 }
    );

    assert.equal(result.enqueued, 1);
    assert.equal(bridgeCalled, true);

    const updated = await persistence.getDiscovery(docId);
    assert.equal(updated?.status, 'enqueued');
    assert.equal(updated?.canonicalRecordingId, 'rec_retry_success');
  });

  test('19. Enqueued discovery with valid canonicalRecordingId returns idempotent replay without calling bridge or mutating status', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_enqueued_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Enqueued Idempotency Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_enqueued_1', 'rev_1');
    const discoveryRecord: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_enqueued_1',
      providerRevision: 'rev_1',
      fileName: 'already_enqueued.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'enqueued',
      canonicalRecordingId: 'rec_canonical_existing_123',
      activeImportKey: 'imp_key_existing',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discoveryRecord);

    let bridgeCalls = 0;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeCalls++;
        throw new Error('Bridge should never be called for already-enqueued discovery');
      },
    });

    const result = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: discoveryRecord,
        openStream: async () => Buffer.from('mock audio bytes'),
        workerId: 'worker_1',
      }
    );

    // 1. Verify function returns an idempotent replay
    assert.equal(result.outcome, 'already_imported');
    assert.equal(result.recordingId, 'rec_canonical_existing_123');
    assert.equal(result.deduplicated, true);
    assert.equal(result.idempotentReplay, true);
    assert.equal(result.sourceId, source.id);
    assert.equal(result.providerArtifactId, 'file_enqueued_1');

    // 2. Verify it does not call bridge.importDiscoveredAudio()
    assert.equal(bridgeCalls, 0, 'bridge.importDiscoveredAudio() must NOT be called');

    // 3. Verify it does not attempt an invalid discovery status transition
    const storedDiscovery = await persistence.getDiscovery(docId);
    assert.ok(storedDiscovery);
    assert.equal(storedDiscovery.status, 'enqueued', 'Status must remain enqueued');
    assert.equal(storedDiscovery.canonicalRecordingId, 'rec_canonical_existing_123');
    assert.equal(storedDiscovery.updatedAt, nowIso, 'Discovery record must not have been modified');
  });

  test('20. Control case: enqueued discovery without canonicalRecordingId rejects invalid status transition and does not call bridge', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_control_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Enqueued Control Test',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_enqueued_no_rec', 'rev_1');
    const discoveryRecord: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_enqueued_no_rec',
      providerRevision: 'rev_1',
      fileName: 'invalid_enqueued.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 3000,
      providerModifiedAt: nowIso,
      status: 'enqueued',
      canonicalRecordingId: null, // Control case: no canonical recording ID
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discoveryRecord);

    let bridgeCalls = 0;
    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => {
        bridgeCalls++;
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: 'file_enqueued_no_rec',
          recordingId: 'rec_should_not_happen',
          sessionId: 's1',
          deduplicated: false,
          contentHash: 'h1',
          fileSize: 3000,
          provenance: {} as any,
          idempotentReplay: false,
        };
      },
    });

    // Attempting to import an enqueued discovery without canonicalRecordingId must throw INVALID_STATE
    // because fromStatuses ['discovered', 'ready', 'failed'] rejects 'enqueued'
    await assert.rejects(
      async () => {
        await importDiscoveredAudioRecord(
          { bridge: mockBridge, persistence },
          {
            actor: { uid: 'usr_1', orgId: 'org_1' },
            source,
            discovery: discoveryRecord,
            openStream: async () => Buffer.from('mock audio bytes'),
            workerId: 'worker_1',
          }
        );
      },
      (err: any) => {
        assert.ok(err instanceof MonitoredSourceError || err.code === 'INVALID_STATE');
        assert.equal(err.code, 'INVALID_STATE');
        assert.ok(err.message.includes('enqueued'));
        return true;
      }
    );

    // Verify bridge was NOT invoked
    assert.equal(bridgeCalls, 0, 'bridge.importDiscoveredAudio() must NOT be called on invalid transition');

    // Verify discovery status in database was NOT changed to processing
    const storedDiscovery = await persistence.getDiscovery(docId);
    assert.ok(storedDiscovery);
    assert.equal(storedDiscovery.status, 'enqueued', 'Discovery status must remain enqueued');
  });

  test('21. Successful canonical upload and job enqueue explicitly clears historical lastError to null', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_clear_error_1',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Clear Error Source',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_err_1', 'rev_1');
    const discoveryRecord: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_err_1',
      providerRevision: 'rev_1',
      fileName: 'call_with_stale_error.wav',
      mimeType: 'audio/wav',
      fileSize: 5000,
      providerModifiedAt: nowIso,
      status: 'failed',
      canonicalRecordingId: null,
      lastError: 'Canonical upload finalization failed: Upload session "upl_stale_old" has expired.',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discoveryRecord);

    const mockBridge = createMockBridge({
      importDiscoveredAudio: async () => ({
        outcome: 'enqueued',
        sourceId: source.id,
        providerArtifactId: 'file_err_1',
        recordingId: 'rec_canonical_clean_1',
        sessionId: 'upl_fresh_1',
        deduplicated: false,
        contentHash: 'hash_123',
        fileSize: 5000,
        provenance: {} as any,
        idempotentReplay: false,
      }),
    });

    const result = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: discoveryRecord,
        openStream: async () => Buffer.from('dummy audio bytes'),
        workerId: 'worker_clear_err',
      }
    );

    assert.equal(result.outcome, 'enqueued');
    assert.equal(result.recordingId, 'rec_canonical_clean_1');

    // Verify stored discovery in persistence
    const stored = await persistence.getDiscovery(docId);
    assert.ok(stored);
    assert.equal(stored.status, 'enqueued');
    assert.equal(stored.canonicalRecordingId, 'rec_canonical_clean_1');
    assert.strictEqual(stored.lastError, null, 'Historical lastError must be explicitly cleared to null');
  });

  test('22. Duplicate/already-imported reconciliation explicitly clears historical lastError to null', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_clear_error_2',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'f_root',
      displayName: 'Clear Error Reconcile',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId(source.id, 'file_err_2', 'rev_2');
    const discoveryRecord: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_err_2',
      providerRevision: 'rev_2',
      fileName: 'reconciled_with_stale_error.wav',
      mimeType: 'audio/wav',
      fileSize: 4000,
      providerModifiedAt: nowIso,
      status: 'processing', // Record was interrupted in processing with historical error
      canonicalRecordingId: null,
      lastError: 'Previous finalization failed: Upload session "upl_stale_2" has expired.',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discoveryRecord);

    // Pre-seed completed C.5A import attempt for this artifact & revision
    const importKey = buildDiscoveryImportIdempotencyKey(source.id, {
      providerArtifactId: 'file_err_2',
      providerRevision: 'rev_2',
    });
    await persistence.runTransaction(async (tx) => {
      await tx.getImportAttempt(importKey);
      await tx.saveImportAttempt({
        importKey,
        sourceId: source.id,
        providerArtifactId: 'file_err_2',
        providerRevision: 'rev_2',
        organizationId: source.organizationId,
        userId: source.userId,
        sessionId: 'upl_prior_reconciled',
        recordingId: 'rec_already_completed_2',
        status: 'completed',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const mockBridge = createMockBridge();

    const result = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: discoveryRecord,
        openStream: async () => Buffer.from('dummy audio bytes'),
        workerId: 'worker_reconcile_err',
      }
    );

    assert.equal(result.outcome, 'already_imported');
    assert.equal(result.recordingId, 'rec_already_completed_2');

    // Verify stored discovery in persistence
    const stored = await persistence.getDiscovery(docId);
    assert.ok(stored);
    assert.equal(stored.status, 'enqueued');
    assert.equal(stored.canonicalRecordingId, 'rec_already_completed_2');
    assert.strictEqual(stored.lastError, null, 'Historical lastError must be explicitly cleared to null upon reconciliation');
  });

});
