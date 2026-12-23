/**
 * Workstream 3, Batch 4B.1-B1 Regression Tests
 * Verifies transaction-bound source membership resolution and discovery attribution
 * in indexPublishedRecordingIntelligence.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { indexPublishedRecordingIntelligence } from '../lib/folderIntelligenceService.js';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.js';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.js';
import { seedPublishedRecordingFixture, DEFAULT_FIXTURE_HASH } from './fixture_folder_intelligence.js';

class TransactionalMockFirestore {
  private store = new Map<string, Record<string, any>>();

  seedDoc(path: string, data: Record<string, any>) {
    this.store.set(path, structuredClone(data));
  }

  getRawDoc(path: string): Record<string, any> | undefined {
    const val = this.store.get(path);
    return val ? structuredClone(val) : undefined;
  }

  // Adapter compatibility with seedPublishedRecordingFixture
  docs = {
    set: (path: string, data: Record<string, any>) => {
      this.store.set(path, structuredClone(data));
    },
    get: (path: string) => this.getRawDoc(path),
    delete: (path: string) => this.store.delete(path),
  };

  collection(name: string) {
    return {
      doc: (id: string) => this.createDocRef(`${name}/${id}`),
      where: (field: string, op: string, value: any) =>
        this.createQuery(name, [{ field, op, value }]),
    };
  }

  private createDocRef(path: string) {
    const id = path.split('/').pop() || '';
    return {
      id,
      path,
      get: async () => {
        const data = this.store.get(path);
        return {
          id,
          path,
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      collection: (subName: string) => this.collection(`${path}/${subName}`),
    };
  }

  private createQuery(
    collectionName: string,
    filters: Array<{ field: string; op: string; value: any }>
  ) {
    return {
      where: (field: string, op: string, value: any) =>
        this.createQuery(collectionName, [...filters, { field, op, value }]),
      get: async () => {
        const matching: Array<{ id: string; path: string; data: () => Record<string, any> }> = [];
        for (const [path, data] of this.store.entries()) {
          if (!path.startsWith(`${collectionName}/`)) continue;
          const remainder = path.slice(collectionName.length + 1);
          if (remainder.includes('/')) continue;

          let pass = true;
          for (const f of filters) {
            if (f.op === '==' && data[f.field] !== f.value) {
              pass = false;
              break;
            }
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
    const writes = new Map<string, Record<string, any>>();
    const deletes = new Set<string>();
    const tx = {
      get: async (refOrQuery: any) => {
        return refOrQuery.get();
      },
      set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
        if (opts?.merge) {
          const existing = writes.get(ref.path) ?? this.store.get(ref.path) ?? {};
          writes.set(ref.path, structuredClone({ ...existing, ...data }));
        } else {
          writes.set(ref.path, structuredClone(data));
        }
        deletes.delete(ref.path);
      },
      delete: (ref: any) => {
        deletes.add(ref.path);
        writes.delete(ref.path);
      },
    };

    const result = await fn(tx);
    for (const p of deletes) {
      this.store.delete(p);
    }
    for (const [path, data] of writes.entries()) {
      this.store.set(path, data);
    }
    return result;
  }
}

describe('WS3 Batch 4B.1-B1: Membership Resolution & Discovery Attribution', () => {
  let db: TransactionalMockFirestore;
  const sourceId = 'src_b1_001';
  const orgId = 'org_b1_001';
  const userId = 'user_b1_001';

  beforeEach(() => {
    db = new TransactionalMockFirestore();
    db.seedDoc(`monitoredSources/${sourceId}`, {
      id: sourceId,
      organizationId: orgId,
      userId,
      status: 'active',
      folderName: 'B1 Test Folder',
    });
  });

  it('1. Discovery with only canonicalRecordingId establishes membership', async () => {
    const recId = 'rec_canon_only';
    const discId = 'disc_canon_only';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.status, 'indexed');
    assert.strictEqual(res.contribution?.discoveryId, discId);
  });

  it('2. Legacy discovery with only recordingId establishes membership via Firestore fallback', async () => {
    const recId = 'rec_legacy_only';
    const discId = 'disc_legacy_only';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      recordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.status, 'indexed');
    assert.strictEqual(res.contribution?.discoveryId, discId);
  });

  it('3. Superseded discovery with no other valid discovery fails closed as unrelated_source', async () => {
    const recId = 'rec_superseded_sole';
    const discId = 'disc_superseded_sole';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: discId,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'superseded',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: discId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('4. Superseded discovery with another valid discovery for the same recording succeeds using the valid discovery', async () => {
    const recId = 'rec_dup_valid';
    const supersededDiscId = 'disc_superseded_1';
    const validDiscId = 'disc_valid_2';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: supersededDiscId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${supersededDiscId}`, {
      id: supersededDiscId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'superseded',
    });
    db.seedDoc(`monitoredSourceDiscoveries/${validDiscId}`, {
      id: validDiscId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: supersededDiscId,
      db,
    });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.status, 'indexed');
    assert.strictEqual(res.contribution?.discoveryId, validDiscId);
  });

  it('5. Correct discovery ID is stored in both subcollection and root contribution documents', async () => {
    const recId = 'rec_both_docs';
    const supersededDiscId = 'disc_old_superseded';
    const validDiscId = 'disc_active_completed';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: supersededDiscId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${supersededDiscId}`, {
      id: supersededDiscId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'superseded',
    });
    db.seedDoc(`monitoredSourceDiscoveries/${validDiscId}`, {
      id: validDiscId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: supersededDiscId,
      db,
    });
    assert.strictEqual(res.success, true);

    const subDoc = db.getRawDoc(`monitoredSources/${sourceId}/contributions/${recId}`);
    const rootDoc = db.getRawDoc(`sourceIntelligenceContributions/${sourceId}_${recId}`);
    assert.strictEqual(subDoc?.discoveryId, validDiscId);
    assert.strictEqual(rootDoc?.discoveryId, validDiscId);
  });

  it('6. Foreign-source discovery cannot establish membership', async () => {
    const recId = 'rec_foreign_source';
    const foreignDiscId = 'disc_foreign_source';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${foreignDiscId}`, {
      id: foreignDiscId,
      sourceId: 'src_other_999',
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: foreignDiscId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('7. Foreign-tenant discovery cannot establish membership', async () => {
    const recId = 'rec_foreign_tenant';
    const foreignTenantDiscId = 'disc_foreign_tenant';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${foreignTenantDiscId}`, {
      id: foreignTenantDiscId,
      sourceId,
      organizationId: 'org_foreign_999',
      userId: 'user_foreign_999',
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: foreignTenantDiscId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('8. Missing discovery fails closed as unrelated_source', async () => {
    const recId = 'rec_missing_disc';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: 'disc_does_not_exist',
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('9. In-flight discovery establishes association but does not authorize normal indexing', async () => {
    const recId = 'rec_inflight_no_tx';
    const discId = 'disc_inflight_no_tx';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'enqueued',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: discId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
    assert.strictEqual(res.reason, 'DISCOVERY_NOT_COMPLETED');
    assert.strictEqual(
      db.getRawDoc(`monitoredSources/${sourceId}/contributions/${recId}`),
      undefined
    );
  });

  it('10. Foreign-source in-progress recording returns unrelated_source (not not_eligible)', async () => {
    const recId = 'rec_foreign_in_progress';
    const foreignDiscId = 'disc_foreign_in_progress';
    db.seedDoc(`recordings/${recId}`, {
      id: recId,
      userId,
      organizationId: orgId,
      fileName: 'foreign_pending.mp3',
      status: 'processing',
    });
    db.seedDoc(`monitoredSourceDiscoveries/${foreignDiscId}`, {
      id: foreignDiscId,
      sourceId: 'src_other_888',
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'enqueued',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  // --- Tenant Identity Strictness ---

  it('11. Organization discovery with missing organizationId is rejected', async () => {
    const recId = 'rec_org_missing_orgid';
    const discId = 'disc_org_missing_orgid';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      userId,
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      discoveryId: discId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('12. Organization discovery with null or empty organizationId is rejected', async () => {
    const recIdNull = 'rec_org_null_orgid';
    const discIdNull = 'disc_org_null_orgid';
    seedPublishedRecordingFixture(db, {
      recordingId: recIdNull,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discIdNull}`, {
      id: discIdNull,
      sourceId,
      organizationId: null,
      userId,
      canonicalRecordingId: recIdNull,
      status: 'completed',
    });

    const resNull = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recIdNull,
      discoveryId: discIdNull,
      db,
    });
    assert.strictEqual(resNull.success, false);
    assert.strictEqual(resNull.status, 'unrelated_source');

    const recIdEmpty = 'rec_org_empty_orgid';
    const discIdEmpty = 'disc_org_empty_orgid';
    seedPublishedRecordingFixture(db, {
      recordingId: recIdEmpty,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discIdEmpty}`, {
      id: discIdEmpty,
      sourceId,
      organizationId: '',
      userId,
      canonicalRecordingId: recIdEmpty,
      status: 'completed',
    });

    const resEmpty = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recIdEmpty,
      discoveryId: discIdEmpty,
      db,
    });
    assert.strictEqual(resEmpty.success, false);
    assert.strictEqual(resEmpty.status, 'unrelated_source');
  });

  it('13. Personal discovery with missing, null, or empty userId is rejected', async () => {
    const personalSrc = 'src_personal_001';
    const personalUser = 'user_personal_001';
    db.seedDoc(`monitoredSources/${personalSrc}`, {
      id: personalSrc,
      organizationId: null,
      userId: personalUser,
      status: 'active',
      folderName: 'Personal Folder',
    });

    for (const [label, userVal] of [
      ['missing', undefined],
      ['null', null],
      ['empty', ''],
    ] as const) {
      const recId = `rec_personal_${label}`;
      const discId = `disc_personal_${label}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId: personalSrc,
        organizationId: null,
        userId: personalUser,
        skipDiscovery: true,
      });
      const discDoc: Record<string, any> = {
        id: discId,
        sourceId: personalSrc,
        organizationId: null,
        canonicalRecordingId: recId,
        status: 'completed',
      };
      if (userVal !== undefined) {
        discDoc.userId = userVal;
      }
      db.seedDoc(`monitoredSourceDiscoveries/${discId}`, discDoc);

      const res = await indexPublishedRecordingIntelligence({
        sourceId: personalSrc,
        recordingId: recId,
        discoveryId: discId,
        db,
      });
      assert.strictEqual(res.success, false, `Expected failure for ${label} userId`);
      assert.strictEqual(res.status, 'unrelated_source');
    }
  });

  it('14. Personal discovery with an organizationId is rejected', async () => {
    const personalSrc = 'src_personal_002';
    const personalUser = 'user_personal_002';
    db.seedDoc(`monitoredSources/${personalSrc}`, {
      id: personalSrc,
      organizationId: null,
      userId: personalUser,
      status: 'active',
      folderName: 'Personal Folder',
    });

    const recId = 'rec_personal_with_org';
    const discId = 'disc_personal_with_org';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId: personalSrc,
      organizationId: null,
      userId: personalUser,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId: personalSrc,
      organizationId: 'org_unexpected',
      userId: personalUser,
      canonicalRecordingId: recId,
      status: 'completed',
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId: personalSrc,
      recordingId: recId,
      discoveryId: discId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('15. Correct personal tenant identity succeeds', async () => {
    const personalSrc = 'src_personal_valid';
    const personalUser = 'user_personal_valid';
    db.seedDoc(`monitoredSources/${personalSrc}`, {
      id: personalSrc,
      organizationId: null,
      userId: personalUser,
      status: 'active',
      folderName: 'Personal Valid Folder',
    });

    const recId = 'rec_personal_valid';
    const discId = 'disc_personal_valid';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId: personalSrc,
      organizationId: null,
      userId: personalUser,
      discoveryId: discId,
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId: personalSrc,
      recordingId: recId,
      discoveryId: discId,
      db,
    });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.status, 'indexed');
    assert.strictEqual(res.contribution?.discoveryId, discId);
  });

  // --- Completion-Transaction Authorization ---

  it('16. Supplying an ordinary transaction object does not grant completion authority for in-flight discovery', async () => {
    const recId = 'rec_ordinary_tx';
    const discId = 'disc_ordinary_tx';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'processing',
    });

    const res = await db.runTransaction(async (ordinaryTx) => {
      return indexPublishedRecordingIntelligence({
        sourceId,
        recordingId: recId,
        discoveryId: discId,
        db,
        tx: ordinaryTx,
      });
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
    assert.strictEqual(res.reason, 'DISCOVERY_NOT_COMPLETED');
    assert.strictEqual(
      db.getRawDoc(`monitoredSources/${sourceId}/contributions/${recId}`),
      undefined
    );
  });

  it('17. Legitimate completion flow (completeDiscoveryWithPublicationGate) indexes authorized in-flight discovery and commits both atomically', async () => {
    const recId = 'rec_legit_completion';
    const discId = 'disc_legit_completion';
    const nowIso = new Date().toISOString();
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`sourceSyncSchedules/${sourceId}`, {
      sourceId,
      organizationId: orgId,
      userId,
      dispatchFencingToken: 1,
      dispatchClaimOwner: 'worker_b1',
      dispatchClaimExpiresAt: Date.now() + 60_000,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      providerArtifactId: `art_${recId}`,
      providerRevision: '1',
      fileName: `${recId}.mp3`,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      discoveredAt: nowIso,
      canonicalRecordingId: recId,
      status: 'processing',
      updatedAt: nowIso,
    });

    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const compRes = await completeDiscoveryWithPublicationGate({
      discoveryId: discId,
      persistence,
      db: db as any,
      expectedSourceId: sourceId,
      workerId: 'worker_b1',
      expectedFencingToken: 1,
      expectedJobId: `job_${recId}_v1`,
      expectedTranscriptionAttemptId: `att_${recId}_v1`,
      expectedContentHash: DEFAULT_FIXTURE_HASH,
      nowIso,
    });

    assert.strictEqual(compRes.success, true);
    assert.strictEqual(compRes.status, 'completed');
    assert.strictEqual((compRes.discovery as any)?.intelligenceIndexStatus, 'indexed');

    const persistedDisc = db.getRawDoc(`monitoredSourceDiscoveries/${discId}`);
    const subDoc = db.getRawDoc(`monitoredSources/${sourceId}/contributions/${recId}`);
    const rootDoc = db.getRawDoc(`sourceIntelligenceContributions/${sourceId}_${recId}`);
    assert.strictEqual(persistedDisc?.status, 'completed');
    assert.strictEqual(subDoc?.discoveryId, discId);
    assert.strictEqual(rootDoc?.discoveryId, discId);
  });

  it('18. Aborted completion transaction leaves neither a new contribution nor a completed discovery', async () => {
    const recId = 'rec_aborted_completion';
    const discId = 'disc_aborted_completion';
    const nowIso = new Date().toISOString();
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    db.seedDoc(`sourceSyncSchedules/${sourceId}`, {
      sourceId,
      organizationId: orgId,
      userId,
      dispatchFencingToken: 1,
      dispatchClaimOwner: 'worker_b1',
      dispatchClaimExpiresAt: Date.now() + 60_000,
    });
    db.seedDoc(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      providerArtifactId: `art_${recId}`,
      providerRevision: '1',
      fileName: `${recId}.mp3`,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      discoveredAt: nowIso,
      canonicalRecordingId: recId,
      status: 'processing',
      updatedAt: nowIso,
    });

    const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const abortingPersistence = {
      ...basePersistence,
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        return basePersistence.runTransaction(async (tx: any) => {
          const wrappedTx = {
            ...tx,
            saveDiscovery: async () => {
              throw new Error('Simulated transaction abort on saveDiscovery');
            },
          };
          return fn(wrappedTx);
        });
      },
    };

    await assert.rejects(
      () =>
        completeDiscoveryWithPublicationGate({
          discoveryId: discId,
          persistence: abortingPersistence as any,
          db: db as any,
          expectedSourceId: sourceId,
          workerId: 'worker_b1',
          expectedFencingToken: 1,
          expectedJobId: `job_${recId}_v1`,
          expectedTranscriptionAttemptId: `att_${recId}_v1`,
          expectedContentHash: DEFAULT_FIXTURE_HASH,
          nowIso,
        }),
      /Simulated transaction abort on saveDiscovery/
    );

    const persistedDisc = db.getRawDoc(`monitoredSourceDiscoveries/${discId}`);
    assert.strictEqual(persistedDisc?.status, 'processing');
    assert.strictEqual(
      db.getRawDoc(`monitoredSources/${sourceId}/contributions/${recId}`),
      undefined
    );
    assert.strictEqual(
      db.getRawDoc(`sourceIntelligenceContributions/${sourceId}_${recId}`),
      undefined
    );
  });

  it('19. Soft-deleted (deletedAt) and status === "deleted" recordings fail closed as not_eligible', async () => {
    const recSoft = 'rec_soft_deleted';
    const discSoft = 'disc_soft_deleted';
    seedPublishedRecordingFixture(db, {
      recordingId: recSoft,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: discSoft,
    });
    const softDoc = db.getRawDoc(`recordings/${recSoft}`)!;
    db.seedDoc(`recordings/${recSoft}`, { ...softDoc, deletedAt: new Date().toISOString() });

    const resSoft = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recSoft,
      discoveryId: discSoft,
      db,
    });
    assert.strictEqual(resSoft.success, false);
    assert.strictEqual(resSoft.status, 'not_eligible');
    assert.strictEqual(resSoft.reason, 'RECORDING_SOFT_DELETED');

    const recDel = 'rec_status_deleted';
    const discDel = 'disc_status_deleted';
    seedPublishedRecordingFixture(db, {
      recordingId: recDel,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: discDel,
    });
    const delDoc = db.getRawDoc(`recordings/${recDel}`)!;
    db.seedDoc(`recordings/${recDel}`, { ...delDoc, status: 'deleted' });

    const resDel = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recDel,
      discoveryId: discDel,
      db,
    });
    assert.strictEqual(resDel.success, false);
    assert.strictEqual(resDel.status, 'not_eligible');
    assert.strictEqual(resDel.reason, 'RECORDING_DELETED');
  });
});
