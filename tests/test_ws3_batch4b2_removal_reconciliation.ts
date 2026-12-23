/**
 * Workstream 3, Batch 4B.2 — Removal & Reconciliation Regression Suite
 *
 * Covers:
 * A. Paired removal when both canonical & root documents exist
 * B. Canonical deletion failure aborts paired deletion (neither deleted)
 * C. Root deletion failure aborts paired deletion (neither deleted)
 * D. Transaction failure aborts paired deletion (both unchanged)
 * E. Canonical absent + root exists: removal cleans up root-only doc
 * F. Valid canonical + unrelated root-only orphan: rebuild removes only orphan
 * G. Empty canonical collection: root-only docs do not enter analytics
 * H. Transient query/read failure: existing data preserved & error reported
 * I. Repeated removal is idempotent and returns truthful result
 * J. Existing valid contributions remain readable after reconciliation
 * K. Tenant isolation remains intact during rebuild & reconciliation
 * L. Existing callers (rebuildMonitoredSourceIntelligence) propagate removal failures
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  indexPublishedRecordingIntelligence,
  removeRecordingIntelligenceContribution,
  loadMonitoredSourceContributions,
  rebuildMonitoredSourceIntelligence,
  compareAndSetRootReconcileCursor,
  getMonitoredSourceKeywordAnalytics,
  getMonitoredSourceSpeakerAnalytics,
  getMonitoredSourceAnalytics,
} from '../lib/folderIntelligenceService.js';
import { seedPublishedRecordingFixture } from './fixture_folder_intelligence.js';

class MockTransactionalFirestore {
  docs = new Map<string, Record<string, any>>();
  failCanonicalDelete = false;
  failRootDelete = false;
  failTransactionCommit = false;
  failSubcollectionReads = false;
  failRootCollectionReads = false;
  failRecordingReads = false;
  failSourceReads = false;

  collection(name: string) {
    return {
      doc: (id: string) => this.createDocRef(`${name}/${id}`),
      where: (field: string, op: string, value: any) =>
        this.createQuery(name, [{ field, op, value }]),
      get: async () => this.createQuery(name, []).get(),
    };
  }

  private createDocRef(path: string) {
    const id = path.split('/').pop() || '';
    return {
      id,
      path,
      get: async () => {
        if (this.failSourceReads && path.startsWith('monitoredSources/') && !path.includes('/contributions/')) {
          throw new Error(`Simulated source read error on "${path}"`);
        }
        if (this.failRecordingReads && path.startsWith('recordings/')) {
          throw new Error(`Simulated recording read error on "${path}"`);
        }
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
      delete: async () => {
        throw new Error('Non-transactional doc.delete() must not be used for paired contribution removal');
      },
      collection: (subName: string) => this.collection(`${path}/${subName}`),
    };
  }

  private createQuery(
    collectionName: string,
    filters: Array<{ field: string; op: string; value: any }>,
    limitCount?: number,
    orderByField?: string,
    orderByDir: 'asc' | 'desc' = 'asc',
    startAfterCursor?: string
  ) {
    return {
      where: (field: string, op: string, value: any) =>
        this.createQuery(collectionName, [...filters, { field, op, value }], limitCount, orderByField, orderByDir, startAfterCursor),
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') =>
        this.createQuery(collectionName, filters, limitCount, field, dir, startAfterCursor),
      startAfter: (cursor: string) =>
        this.createQuery(collectionName, filters, limitCount, orderByField, orderByDir, cursor),
      limit: (n: number) =>
        this.createQuery(collectionName, filters, n, orderByField, orderByDir, startAfterCursor),
      get: async () => {
        if (this.failSubcollectionReads && collectionName.includes('/contributions')) {
          throw new Error(`Simulated canonical subcollection read failure on "${collectionName}"`);
        }
        if (this.failRootCollectionReads && collectionName === 'sourceIntelligenceContributions') {
          throw new Error('Simulated root contribution query failure');
        }
        let matching: Array<{ id: string; path: string; data: () => Record<string, any> }> = [];
        for (const [path, data] of this.docs.entries()) {
          if (!path.startsWith(`${collectionName}/`)) continue;
          const remainder = path.slice(collectionName.length + 1);
          if (remainder.includes('/')) continue;

          let pass = true;
          for (const f of filters) {
            if (f.op === '==' && data[f.field] !== f.value) pass = false;
          }
          if (pass) {
            matching.push({
              id: remainder,
              path,
              data: () => structuredClone(data),
            });
          }
        }
        if (orderByField === '__name__') {
          matching.sort((a, b) =>
            orderByDir === 'desc'
              ? b.id.localeCompare(a.id)
              : a.id < b.id
              ? -1
              : a.id > b.id
              ? 1
              : 0
          );
        }
        if (startAfterCursor !== undefined) {
          matching = matching.filter((m) =>
            orderByDir === 'desc' ? m.id < startAfterCursor : m.id > startAfterCursor
          );
        }
        if (limitCount !== undefined) {
          matching = matching.slice(0, limitCount);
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
      delete: (docRef: { path: string }) => {
        if (this.failCanonicalDelete && docRef.path.includes('/contributions/')) {
          throw new Error('Simulated canonical contribution delete failure');
        }
        if (this.failRootDelete && docRef.path.startsWith('sourceIntelligenceContributions/')) {
          throw new Error('Simulated root contribution delete failure');
        }
        pendingDeletes.add(docRef.path);
        pendingWrites.delete(docRef.path);
      },
    };

    const result = await fn(tx);

    if (this.failTransactionCommit) {
      throw new Error('Simulated Firestore transaction commit failure');
    }

    for (const path of pendingDeletes) {
      this.docs.delete(path);
    }
    for (const [path, data] of pendingWrites.entries()) {
      this.docs.set(path, data);
    }
    return result;
  }
}

describe('Workstream 3 Batch 4B.2 — Removal, Error Propagation & Orphan Reconciliation', () => {
  let db: MockTransactionalFirestore;
  const sourceId = 'src_4b2_001';
  const orgId = 'org_4b2_001';
  const userId = 'user_4b2_001';

  beforeEach(() => {
    db = new MockTransactionalFirestore();
    db.docs.set(`monitoredSources/${sourceId}`, {
      id: sourceId,
      organizationId: orgId,
      userId,
      provider: 'google_drive',
      status: 'active',
    });
  });

  it('A. Both documents exist; removal succeeds; both canonical and root disappear', async () => {
    const recId = 'rec_case_a';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });
    const idx = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(idx.success, true);

    const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;
    assert.strictEqual(db.docs.has(subPath), true);
    assert.strictEqual(db.docs.has(rootPath), true);

    const removed = await removeRecordingIntelligenceContribution(sourceId, recId, db);
    assert.strictEqual(removed, true);
    assert.strictEqual(db.docs.has(subPath), false);
    assert.strictEqual(db.docs.has(rootPath), false);
  });

  it('B. Canonical deletion failure aborts paired deletion; neither representation is deleted', async () => {
    const recId = 'rec_case_b';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;

    db.failCanonicalDelete = true;
    await assert.rejects(
      () => removeRecordingIntelligenceContribution(sourceId, recId, db),
      /canonical contribution delete failure/i
    );
    assert.strictEqual(db.docs.has(subPath), true);
    assert.strictEqual(db.docs.has(rootPath), true);
  });

  it('C. Root deletion failure aborts paired deletion; neither representation is deleted', async () => {
    const recId = 'rec_case_c';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;

    db.failRootDelete = true;
    await assert.rejects(
      () => removeRecordingIntelligenceContribution(sourceId, recId, db),
      /root contribution delete failure/i
    );
    assert.strictEqual(db.docs.has(subPath), true);
    assert.strictEqual(db.docs.has(rootPath), true);
  });

  it('D. Transaction commit failure leaves both representations unchanged', async () => {
    const recId = 'rec_case_d';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;
    const subBefore = structuredClone(db.docs.get(subPath));
    const rootBefore = structuredClone(db.docs.get(rootPath));

    db.failTransactionCommit = true;
    await assert.rejects(
      () => removeRecordingIntelligenceContribution(sourceId, recId, db),
      /transaction commit failure/i
    );
    assert.deepEqual(db.docs.get(subPath), subBefore);
    assert.deepEqual(db.docs.get(rootPath), rootBefore);
  });

  it('E. Canonical absent + root exists; removal cleans up root-only contribution so it cannot resurrect', async () => {
    const recId = 'rec_case_e';
    const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;

    db.docs.set(rootPath, {
      id: `${sourceId}_${recId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      userId,
      recordingId: recId,
      fileName: 'orphan.mp3',
      status: 'completed',
      keywords: [{ keyword: 'orphan', normalizedKeyword: 'orphan', frequency: 3, speakerDistribution: {}, occurrences: [] }],
      speakers: [],
    });

    assert.strictEqual(db.docs.has(subPath), false);
    assert.strictEqual(db.docs.has(rootPath), true);

    const removed = await removeRecordingIntelligenceContribution(sourceId, recId, db);
    assert.strictEqual(removed, true);
    assert.strictEqual(db.docs.has(subPath), false);
    assert.strictEqual(db.docs.has(rootPath), false);
    assert.strictEqual((await loadMonitoredSourceContributions(sourceId, db)).length, 0);
  });

  it('F. Valid canonical contribution + unrelated root-only orphan; rebuild reconciles only the orphan', async () => {
    const validRecId = 'rec_valid_f';
    const orphanRecId = 'rec_orphan_f';

    seedPublishedRecordingFixture(db, {
      recordingId: validRecId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: `disc_${validRecId}`,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: validRecId, db });

    // Seed an unrelated root-only orphan for the same source (no canonical doc, no discovery)
    const orphanRootPath = `sourceIntelligenceContributions/${sourceId}_${orphanRecId}`;
    db.docs.set(orphanRootPath, {
      id: `${sourceId}_${orphanRecId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      userId,
      recordingId: orphanRecId,
      fileName: 'deleted_meeting.mp3',
      status: 'completed',
      keywords: [{ keyword: 'zombie', normalizedKeyword: 'zombie', frequency: 5, speakerDistribution: {}, occurrences: [] }],
      speakers: [],
    });

    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRes.failedCount, 0);
    assert.strictEqual(rebuildRes.staleRemovedCount, 1);

    // Valid canonical & root remain intact
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${validRecId}`), true);
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${validRecId}`), true);
    // Root-only orphan is removed
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${orphanRecId}`), false);
    assert.strictEqual(db.docs.has(orphanRootPath), false);
  });

  it('G. Empty canonical collection; root-only documents do not become active analytics contributions', async () => {
    const orphanRecId = 'rec_root_only_g';
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${orphanRecId}`;

    db.docs.set(rootPath, {
      id: `${sourceId}_${orphanRecId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      userId,
      recordingId: orphanRecId,
      fileName: 'ghost.mp3',
      status: 'completed',
      keywords: [{ keyword: 'ghostword', normalizedKeyword: 'ghostword', frequency: 4, speakerDistribution: {}, occurrences: [] }],
      speakers: [{ speakerKey: 'Speaker 1', displayName: 'Speaker 1', recordingId: orphanRecId, fileName: 'ghost.mp3', segmentCount: 2, wordCount: 10 }],
    });

    const directContribs = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(directContribs.length, 0);

    const kwAnalytics = await getMonitoredSourceKeywordAnalytics(sourceId, db);
    assert.strictEqual(kwAnalytics.keywords.length, 0);

    const spkAnalytics = await getMonitoredSourceSpeakerAnalytics(sourceId, db);
    assert.strictEqual(spkAnalytics.speakers.length, 0);

    const srcAnalytics = await getMonitoredSourceAnalytics(sourceId, db);
    assert.strictEqual(srcAnalytics.totalUniqueIndexedRecordings, 0);
  });

  it('H. Transient query/read failure preserves existing data and reports an error', async () => {
    const validRecId = 'rec_valid_h';
    seedPublishedRecordingFixture(db, {
      recordingId: validRecId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: `disc_${validRecId}`,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: validRecId, db });

    const subPath = `monitoredSources/${sourceId}/contributions/${validRecId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${validRecId}`;

    // 1. Subcollection read failure on loadMonitoredSourceContributions propagates
    db.failSubcollectionReads = true;
    await assert.rejects(
      () => loadMonitoredSourceContributions(sourceId, db),
      /canonical subcollection read failure/i
    );

    // 2. Subcollection read failure during rebuild preserves data and reports error
    const rebuildSubFail = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildSubFail.failedCount >= 1, true);
    assert.strictEqual(rebuildSubFail.staleRemovedCount, 0);
    assert.strictEqual(db.docs.has(subPath), true);
    assert.strictEqual(db.docs.has(rootPath), true);
    db.failSubcollectionReads = false;

    // 3. Root query failure during rebuild preserves data and reports error
    db.failRootCollectionReads = true;
    const rebuildRootFail = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRootFail.failedCount >= 1, true);
    assert.strictEqual(rebuildRootFail.staleRemovedCount, 0);
    assert.strictEqual(db.docs.has(subPath), true);
    assert.strictEqual(db.docs.has(rootPath), true);
    db.failRootCollectionReads = false;
  });

  it('I. Repeated removal is idempotent and returns a truthful result', async () => {
    const recId = 'rec_case_i';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    const first = await removeRecordingIntelligenceContribution(sourceId, recId, db);
    const second = await removeRecordingIntelligenceContribution(sourceId, recId, db);
    assert.strictEqual(first, true);
    assert.strictEqual(second, true);
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
  });

  it('J. Existing valid contributions remain readable after reconciliation', async () => {
    const rec1 = 'rec_keep_j1';
    const rec2 = 'rec_orphan_j2';
    seedPublishedRecordingFixture(db, {
      recordingId: rec1,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: `disc_${rec1}`,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: rec1, db });

    // Add stale canonical + root doc for rec2 (deleted recording)
    db.docs.set(`monitoredSources/${sourceId}/contributions/${rec2}`, {
      id: `${sourceId}_${rec2}`,
      sourceId,
      recordingId: rec2,
      status: 'completed',
      keywords: [],
      speakers: [],
    });
    db.docs.set(`sourceIntelligenceContributions/${sourceId}_${rec2}`, {
      id: `${sourceId}_${rec2}`,
      sourceId,
      recordingId: rec2,
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRes.staleRemovedCount, 1);

    const active = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].recordingId, rec1);
  });

  it('K. Tenant isolation remains intact across sources and orgs during orphan reconciliation', async () => {
    const foreignSourceId = 'src_foreign_4b2';
    const recId = 'rec_shared_k';
    db.docs.set(`monitoredSources/${foreignSourceId}`, {
      id: foreignSourceId,
      organizationId: 'org_foreign',
      userId: 'user_foreign',
      provider: 'google_drive',
      status: 'active',
    });

    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId: foreignSourceId,
      organizationId: 'org_foreign',
      userId: 'user_foreign',
      discoveryId: `disc_foreign_${recId}`,
    });
    await indexPublishedRecordingIntelligence({ sourceId: foreignSourceId, recordingId: recId, db });

    // Seed a root-only orphan in our sourceId with same recordingId
    db.docs.set(`sourceIntelligenceContributions/${sourceId}_${recId}`, {
      id: `${sourceId}_${recId}`,
      sourceId,
      organizationId: orgId,
      userId,
      recordingId: recId,
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRes.staleRemovedCount, 1);
    // Foreign source's canonical & root contributions must remain untouched
    assert.strictEqual(db.docs.has(`monitoredSources/${foreignSourceId}/contributions/${recId}`), true);
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${foreignSourceId}_${recId}`), true);
    // Target source's orphan is removed
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
  });

  it('L. Existing callers (rebuildMonitoredSourceIntelligence) propagate removal failures correctly', async () => {
    const recId = 'rec_stale_l';
    db.docs.set(`monitoredSources/${sourceId}/contributions/${recId}`, {
      id: `${sourceId}_${recId}`,
      sourceId,
      organizationId: orgId,
      userId,
      recordingId: recId,
      status: 'completed',
      keywords: [],
      speakers: [],
    });
    db.docs.set(`sourceIntelligenceContributions/${sourceId}_${recId}`, {
      id: `${sourceId}_${recId}`,
      sourceId,
      organizationId: orgId,
      userId,
      recordingId: recId,
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    db.failRootDelete = true;
    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRes.staleRemovedCount, 0);
    assert.strictEqual(rebuildRes.failedCount >= 1, true);
    assert.strictEqual(rebuildRes.errors.length >= 1, true);
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), true);
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), true);
  });

  it('M. Bounded paginated root reconciliation (>500 root docs) progresses across rebuild passes without starving later orphans', async () => {
    const validCount = 505;
    for (let i = 0; i < validCount; i++) {
      const padded = String(i).padStart(4, '0');
      const recId = `rec_page_${padded}`;
      const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
      const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;
      const docData = {
        id: `${sourceId}_${recId}`,
        sourceId,
        monitoredSourceId: sourceId,
        organizationId: orgId,
        userId,
        recordingId: recId,
        fileName: `${recId}.mp3`,
        status: 'completed',
        transcriptVersion: 1,
        contentHash: `sha256:${padded.padStart(64, '0')}`,
        keywords: [],
        speakers: [],
      };
      db.docs.set(subPath, structuredClone(docData));
      db.docs.set(rootPath, structuredClone(docData));
      db.docs.set(`recordings/${recId}`, {
        id: recId,
        organizationId: orgId,
        userId,
        status: 'completed',
        activeTranscriptVersion: 1,
      });
      db.docs.set(`monitoredSourceDiscoveries/disc_${recId}`, {
        id: `disc_${recId}`,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        status: 'completed',
      });
    }

    // Place 2 root-only orphans AFTER the first 500 documents in document-ID order
    const orphanIds = ['rec_page_9001_orphan', 'rec_page_9002_orphan'];
    for (const oId of orphanIds) {
      db.docs.set(`sourceIntelligenceContributions/${sourceId}_${oId}`, {
        id: `${sourceId}_${oId}`,
        sourceId,
        monitoredSourceId: sourceId,
        organizationId: orgId,
        userId,
        recordingId: oId,
        fileName: `${oId}.mp3`,
        status: 'completed',
        keywords: [],
        speakers: [],
      });
    }

    // Pass 1: inspects first page (500 docs), advances cursor, does not reach orphans yet
    const pass1 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass1.staleRemovedCount, 0);
    const cursorAfterPass1 = db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    assert.strictEqual(cursorAfterPass1?.lastDocId, `${sourceId}_rec_page_0499`);
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${orphanIds[0]}`), true);

    // Query failure between passes must not advance or corrupt cursor
    db.failRootCollectionReads = true;
    const failedPass = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(failedPass.failedCount >= 1, true);
    assert.strictEqual(
      db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`)?.lastDocId,
      `${sourceId}_rec_page_0499`
    );
    db.failRootCollectionReads = false;

    // Pass 2: resumes from cursor, reaches remaining 5 valid + 2 orphans, reconciles both orphans, transitions phase to monitoredSourceId
    const pass2 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass2.staleRemovedCount, 2);
    for (const oId of orphanIds) {
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${oId}`), false);
    }
    const cursorAfterPass2 = db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    assert.strictEqual(cursorAfterPass2?.phase, 'monitoredSourceId');
    assert.strictEqual(cursorAfterPass2?.lastDocId, null);

    // Pass 3: sweeps monitoredSourceId page 1 (500 docs)
    const pass3 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass3.staleRemovedCount, 0);
    const cursorAfterPass3 = db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    assert.strictEqual(cursorAfterPass3?.phase, 'monitoredSourceId');
    assert.strictEqual(cursorAfterPass3?.lastDocId, `${sourceId}_rec_page_0499`);

    // Pass 4: sweeps monitoredSourceId page 2 (remaining 5 docs) and wraps back to sourceId phase
    const pass4 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass4.staleRemovedCount, 0);
    const cursorAfterPass4 = db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    assert.strictEqual(cursorAfterPass4?.phase, 'sourceId');
    assert.strictEqual(cursorAfterPass4?.lastDocId, null);

    // All 505 valid canonical & root documents remain intact
    for (let i = 0; i < validCount; i++) {
      const padded = String(i).padStart(4, '0');
      const recId = `rec_page_${padded}`;
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), true);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), true);
    }
  });

  it('N. Missing recording is excluded from active analytics without deleting canonical doc', async () => {
    const validRecId = 'rec_active_n';
    const missingRecId = 'rec_missing_n';

    seedPublishedRecordingFixture(db, {
      recordingId: validRecId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: `disc_${validRecId}`,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: validRecId, db });

    // Seed canonical + root contribution for missingRecId without recordings/{missingRecId}
    db.docs.set(`monitoredSources/${sourceId}/contributions/${missingRecId}`, {
      id: `${sourceId}_${missingRecId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      userId,
      recordingId: missingRecId,
      fileName: 'missing_rec.mp3',
      status: 'completed',
      keywords: [{ keyword: 'missing_kw', normalizedKeyword: 'missing_kw', frequency: 5, speakerDistribution: {}, occurrences: [] }],
      speakers: [],
    });

    const active = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].recordingId, validRecId);

    // Canonical doc is preserved (not destructively deleted by loader)
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${missingRecId}`), true);
  });

  it('O. Transient recording lookup failure preserves canonical doc and surfaces error through loader & analytics endpoints', async () => {
    const recId = 'rec_lookup_fail_o';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: `disc_${recId}`,
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    const subPath = `monitoredSources/${sourceId}/contributions/${recId}`;
    const rootPath = `sourceIntelligenceContributions/${sourceId}_${recId}`;

    db.failRecordingReads = true;
    await assert.rejects(
      () => loadMonitoredSourceContributions(sourceId, db),
      (err: any) => err?.code === 'RECORDING_LOOKUP_FAILED'
    );
    await assert.rejects(
      () => getMonitoredSourceKeywordAnalytics(sourceId, db),
      (err: any) => err?.code === 'RECORDING_LOOKUP_FAILED'
    );
    await assert.rejects(
      () => getMonitoredSourceSpeakerAnalytics(sourceId, db),
      (err: any) => err?.code === 'RECORDING_LOOKUP_FAILED'
    );
    await assert.rejects(
      () => getMonitoredSourceAnalytics(sourceId, db),
      (err: any) => err?.code === 'RECORDING_LOOKUP_FAILED'
    );

    // Stored canonical & root documents must remain intact
    assert.strictEqual(db.docs.has(subPath), true);
    assert.strictEqual(db.docs.has(rootPath), true);
  });

  it('P. Legacy monitoredSourceId-only orphans, conflicting source fields, and >500 docs across both populations', async () => {
    const validCount = 502;
    for (let i = 0; i < validCount; i++) {
      const padded = String(i).padStart(4, '0');
      const recId = `rec_dual_${padded}`;
      const docData = {
        id: `${sourceId}_${recId}`,
        sourceId,
        monitoredSourceId: sourceId,
        organizationId: orgId,
        userId,
        recordingId: recId,
        fileName: `${recId}.mp3`,
        status: 'completed',
        transcriptVersion: 1,
        contentHash: `sha256:${padded.padStart(64, '0')}`,
        keywords: [],
        speakers: [],
      };
      db.docs.set(`monitoredSources/${sourceId}/contributions/${recId}`, structuredClone(docData));
      db.docs.set(`sourceIntelligenceContributions/${sourceId}_${recId}`, structuredClone(docData));
      db.docs.set(`recordings/${recId}`, { id: recId, organizationId: orgId, userId, status: 'completed', activeTranscriptVersion: 1 });
      db.docs.set(`monitoredSourceDiscoveries/disc_${recId}`, {
        id: `disc_${recId}`,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        status: 'completed',
      });
    }

    // 1. Legacy monitoredSourceId-only orphan (no sourceId) in later page (>500)
    const legacyOrphanId = 'rec_dual_9999_legacy_only';
    const legacyOrphanPath = `sourceIntelligenceContributions/${sourceId}_${legacyOrphanId}`;
    db.docs.set(legacyOrphanPath, {
      id: `${sourceId}_${legacyOrphanId}`,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      userId,
      recordingId: legacyOrphanId,
      fileName: 'legacy_only.mp3',
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    // 2. Conflicting sourceId vs monitoredSourceId (must NEVER be reconciled by sourceId)
    const conflictingPath = `sourceIntelligenceContributions/src_other_rec_conflict`;
    db.docs.set(conflictingPath, {
      id: 'src_other_rec_conflict',
      sourceId: 'src_other',
      monitoredSourceId: sourceId,
      organizationId: orgId,
      userId,
      recordingId: 'rec_conflict',
      fileName: 'conflict.mp3',
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    // 3. Foreign source document (must NEVER be touched)
    const foreignPath = `sourceIntelligenceContributions/src_foreign_rec_f`;
    db.docs.set(foreignPath, {
      id: 'src_foreign_rec_f',
      sourceId: 'src_foreign',
      monitoredSourceId: 'src_foreign',
      organizationId: 'org_foreign',
      userId: 'user_foreign',
      recordingId: 'rec_f',
      fileName: 'foreign.mp3',
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    // Pass 1: sourceId page 1 (500 docs)
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(db.docs.has(legacyOrphanPath), true);

    // Pass 2: sourceId page 2 (2 docs) -> transitions to monitoredSourceId phase
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(
      db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`)?.phase,
      'monitoredSourceId'
    );

    // Pass 3: monitoredSourceId page 1 (500 docs) -> legacyOrphanId is at #503, still untouched
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(db.docs.has(legacyOrphanPath), true);

    // Query failure during monitoredSourceId phase must NOT advance cursor
    db.failRootCollectionReads = true;
    const savedCursor = structuredClone(db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`));
    const failedPass = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(failedPass.failedCount >= 1, true);
    assert.deepEqual(db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`), savedCursor);
    db.failRootCollectionReads = false;

    // Pass 4: monitoredSourceId page 2 -> reaches and reconciles legacyOrphanId, wraps back to sourceId
    const pass4 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass4.staleRemovedCount, 1);
    assert.strictEqual(db.docs.has(legacyOrphanPath), false);
    assert.strictEqual(
      db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`)?.phase,
      'sourceId'
    );

    // Conflicting & foreign docs remain untouched; valid canonical docs remain intact
    assert.strictEqual(db.docs.has(conflictingPath), true);
    assert.strictEqual(db.docs.has(foreignPath), true);
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/rec_dual_0000`), true);
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/rec_dual_0501`), true);
  });

  it('Q. Stale expected-state rejection prevents a stale rebuild worker from overwriting a newer cursor', async () => {
    const recId = 'rec_cas_001';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: `disc_${recId}`,
    });

    let workerACursorPaused!: () => void;
    const workerAPausedPromise = new Promise<void>((resolve) => {
      workerACursorPaused = resolve;
    });
    let releaseWorkerA!: () => void;
    const releaseWorkerAPromise = new Promise<void>((resolve) => {
      releaseWorkerA = resolve;
    });

    const workerADb = {
      collection: db.collection.bind(db),
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        return db.runTransaction(async (realTx: any) => {
          const proxyTx = {
            get: async (ref: any) => {
              if (ref?.path?.endsWith('/reconciliationState/rootContributions')) {
                workerACursorPaused();
                await releaseWorkerAPromise;
              }
              return realTx.get(ref);
            },
            set: realTx.set.bind(realTx),
            delete: realTx.delete.bind(realTx),
          };
          return fn(proxyTx);
        });
      },
    };

    // Start Worker A (reads initial cursor { phase: 'sourceId', lastDocId: null })
    const workerAPromise = rebuildMonitoredSourceIntelligence(sourceId, workerADb);
    await workerAPausedPromise;

    // Worker B advances the cursor to a newer state
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    const newerCursor = {
      sourceId,
      phase: 'monitoredSourceId',
      lastDocId: `${sourceId}_rec_newer`,
      updatedAt: new Date().toISOString(),
    };
    db.docs.set(`monitoredSources/${sourceId}/reconciliationState/rootContributions`, newerCursor);

    // Release Worker A's stale CAS transaction
    releaseWorkerA();
    const resA = await workerAPromise;
    assert.strictEqual(resA.failedCount, 0);

    // Direct CAS check with stale expected state must return false and preserve newerCursor
    const directCas = await compareAndSetRootReconcileCursor(
      sourceId,
      db,
      { phase: 'sourceId', lastDocId: null },
      { phase: 'monitoredSourceId', lastDocId: null }
    );
    assert.strictEqual(directCas, false);

    // Worker B's newer cursor must remain persisted
    const persisted = db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    assert.strictEqual(persisted?.phase, 'monitoredSourceId');
    assert.strictEqual(persisted?.lastDocId, `${sourceId}_rec_newer`);
  });
});
