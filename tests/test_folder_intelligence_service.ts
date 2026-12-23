/**
 * tests/test_folder_intelligence_service.ts
 *
 * Comprehensive test suite for folder-wide intelligence service:
 * - Deterministic contribution document creation and replacement
 * - Idempotency across duplicate deliveries and worker cycles
 * - Publication eligibility gating (Phase A verification)
 * - Source and recording boundary enforcement (Phase B verification)
 * - Reprocessing and transcript version replacement
 * - Removal, rebuild, and stale contribution purging (Phase C verification)
 * - Tenant isolation
 * - Lifecycle integration with transcript publication gate (Phase E verification)
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  indexPublishedRecordingIntelligence,
  removeRecordingIntelligenceContribution,
  rebuildMonitoredSourceIntelligence,
  loadMonitoredSourceContributions,
  checkRecordingPublicationEligibility,
  extractSpeakerIntelligenceEntries,
  setFolderIntelligenceCursorSecretForTesting,
  getCursorSecret,
  createKeywordAnalyticsCursor,
  verifyAndParseKeywordAnalyticsCursor,
  FolderIntelligenceError,
} from '../lib/folderIntelligenceService.js';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.js';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.js';
import { seedPublishedRecordingFixture, DEFAULT_FIXTURE_HASH } from './fixture_folder_intelligence.js';
import type {
  AudioToTextRecord,
  MonitoredSourceRecord,
} from '../types.js';

class MockFirestore {
  docs = new Map<string, Record<string, any>>();
  failContributionWrites = false;
  failRecordingReads = false;
  failSourceReads = false;
  failAttemptReadsPattern: string | null = null;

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
          throw new Error(`Simulated Firestore read error on path "${path}"`);
        }
        if (this.failRecordingReads && path.includes('recordings/')) {
          throw new Error(`Simulated Firestore read error on path "${path}"`);
        }
        if (this.failAttemptReadsPattern && path.includes(this.failAttemptReadsPattern)) {
          throw new Error(`Simulated Firestore read error on path "${path}"`);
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
        if (this.failContributionWrites && path.includes('contributions')) {
          throw new Error('Simulated contribution persistence write failure');
        }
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
        if (this.failAttemptReadsPattern && docRef.path && docRef.path.includes(this.failAttemptReadsPattern)) {
          throw new Error(`Simulated Firestore transaction read error on path "${docRef.path}"`);
        }
        const data = this.docs.get(docRef.path);
        return {
          id: docRef.path.split('/').pop() || '',
          path: docRef.path,
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: (docRef: { path: string }, data: Record<string, any>, options?: { merge?: boolean }) => {
        if (this.failContributionWrites && docRef.path && docRef.path.includes('contributions')) {
          throw new Error('Simulated contribution persistence write failure');
        }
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

describe('Folder Intelligence Service — Core Lifecycle & Indexing', () => {
  let db: MockFirestore;
  const sourceId = 'src_marketing_folder';
  const orgId = 'org_acme_corp';
  const userId = 'usr_alice';

  beforeEach(() => {
    setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
    db = new MockFirestore();

    const source: MonitoredSourceRecord = {
      id: sourceId,
      organizationId: orgId,
      userId,
      folderId: 'gdrive_folder_101',
      displayName: 'Marketing Meeting Archive',
      status: 'active',
      sourceType: 'google_drive',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    db.docs.set(`monitoredSources/${sourceId}`, source);

    const schedRecord = {
      id: sourceId,
      organizationId: orgId,
      userId,
      sourceId,
      dispatchClaimOwner: 'test_worker',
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
  });

  it('1. Successfully indexes a published recording with keywords and speakers', async () => {
    const recId = 'rec_strategy_001';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      fileName: '2026-01-q1-strategy.mp3',
      speakers: ['Speaker 1', 'Speaker 2'],
      speakerMap: { 'Speaker 1': 'Alice Product', 'Speaker 2': 'Bob Engineering' },
      transcript: [
        { speaker: 'Speaker 1', text: 'Welcome team to our Q1 roadmap review.', startTime: 0, endTime: 5 },
        { speaker: 'Speaker 2', text: 'We have aligned on our Q1 roadmap goals and API launch.', startTime: 5, endTime: 12 },
        { speaker: 'Speaker 1', text: 'Excellent, the API launch date is confirmed.', startTime: 12, endTime: 18 },
      ],
      keywordIntelligence: {
        totalUniqueKeywords: 2,
        totalKeywordOccurrences: 4,
        keywords: [
          {
            keyword: 'roadmap',
            normalizedKeyword: 'roadmap',
            category: 'product',
            frequency: 2,
            speakerDistribution: { 'Speaker 1': 1, 'Speaker 2': 1 },
            occurrences: [
              { segmentIndex: 0, startTime: 0, endTime: 5, speaker: 'Speaker 1', matchedText: 'roadmap' },
              { segmentIndex: 1, startTime: 5, endTime: 12, speaker: 'Speaker 2', matchedText: 'roadmap' },
            ],
          },
          {
            keyword: 'API',
            normalizedKeyword: 'api',
            category: 'technical',
            frequency: 2,
            speakerDistribution: { 'Speaker 1': 1, 'Speaker 2': 1 },
            occurrences: [
              { segmentIndex: 1, startTime: 5, endTime: 12, speaker: 'Speaker 2', matchedText: 'API' },
              { segmentIndex: 2, startTime: 12, endTime: 18, speaker: 'Speaker 1', matchedText: 'API' },
            ],
          },
        ],
        analyzedAt: '2026-01-02T10:05:00.000Z',
      },
    });

    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId: recId,
      db,
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.status, 'indexed');
    assert.ok(res.contribution);
    assert.strictEqual(res.contribution.recordingId, recId);
    assert.strictEqual(res.contribution.monitoredSourceId, sourceId);
    assert.strictEqual(res.contribution.organizationId, orgId);
    assert.strictEqual(res.contribution.keywords.length, 2);
    assert.strictEqual(res.contribution.speakers.length, 2);

    // Verify speaker mapping resolution
    const aliceSpeaker = res.contribution.speakers.find((s) => s.diarizationKey === 'Speaker 1');
    assert.ok(aliceSpeaker);
    assert.strictEqual(aliceSpeaker.displayName, 'Alice Product');
    assert.strictEqual(aliceSpeaker.isCustomName, true);
    assert.strictEqual(aliceSpeaker.occurrenceCount, 2);

    const bobSpeaker = res.contribution.speakers.find((s) => s.diarizationKey === 'Speaker 2');
    assert.ok(bobSpeaker);
    assert.strictEqual(bobSpeaker.displayName, 'Bob Engineering');
    assert.strictEqual(bobSpeaker.isCustomName, true);
    assert.strictEqual(bobSpeaker.occurrenceCount, 1);
  });

  it('2. Repeated worker delivery is idempotent and does not create duplicate contribution documents', async () => {
    const recId = 'rec_idem_002';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'standup.mp3',
      speakers: ['Speaker 1'],
      speakerMap: {},
      transcript: [{ speaker: 'Speaker 1', text: 'All tasks completed.', startTime: 0, endTime: 10 }],
    });

    // Run 1
    const res1 = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res1.success, true);

    // Run 2 (Simulated retry)
    const res2 = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res2.success, true);

    // Contributions count for this source must be exactly 1
    const contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 1);
    assert.strictEqual(contributions[0].recordingId, recId);
  });

  it('3. Publication eligibility gate rejects non-completed or in-progress recordings', async () => {
    const recId = 'rec_pending_003';
    const recording: AudioToTextRecord = {
      id: recId,
      userId,
      organizationId: orgId,
      fileName: 'pending.mp3',
      date: '2026-01-03T10:00:00.000Z',
      status: 'processing', // Not completed!
      sourceType: 'recorded',
      ownerEmail: 'alice@acme.corp',
      group: 'default',
      readStatus: 'read',
      collaborators: [],
      bookmarks: [],
      speakerMap: {},
      transcript: [],
      sourceProvenance: {
        sourceId,
        providerArtifactId: 'art_pending',
        discoveryId: 'disc_pending',
      } as any,
    };
    db.docs.set(`recordings/${recId}`, recording);
    db.docs.set(`monitoredSourceDiscoveries/disc_pending`, {
      id: 'disc_pending',
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      status: 'discovering',
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  it('4. Reprocessing and transcript version replacement atomically replaces stale contribution', async () => {
    const recId = 'rec_reprocess_004';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      version: 1,
      fileName: 'call.mp3',
      speakers: ['Speaker 1'],
      speakerMap: {},
      transcript: [{ speaker: 'Speaker 1', text: 'Old transcript version one.', startTime: 0, endTime: 5 }],
      keywordIntelligence: {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 1,
        keywords: [
          {
            keyword: 'old',
            normalizedKeyword: 'old',
            category: 'test',
            frequency: 1,
            speakerDistribution: { 'Speaker 1': 1 },
            occurrences: [{ segmentIndex: 0, startTime: 0, endTime: 5, speaker: 'Speaker 1', matchedText: 'old' }],
          },
        ],
        analyzedAt: '2026-01-04T10:00:00.000Z',
      },
    });

    // Initial indexing
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    // Seed version 2 with updated transcript and keywords
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      version: 2,
      fileName: 'call.mp3',
      speakers: ['Speaker 1'],
      speakerMap: {},
      transcript: [
        { speaker: 'Speaker 1', text: 'Updated transcript version two with new keyword telemetry.', startTime: 0, endTime: 8 },
      ],
      keywordIntelligence: {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 2,
        keywords: [
          {
            keyword: 'telemetry',
            normalizedKeyword: 'telemetry',
            category: 'engineering',
            frequency: 2,
            speakerDistribution: { 'Speaker 1': 2 },
            occurrences: [{ segmentIndex: 0, startTime: 0, endTime: 8, speaker: 'Speaker 1', matchedText: 'telemetry' }],
          },
        ],
        analyzedAt: '2026-01-04T12:00:00.000Z',
      },
    });

    // Re-index
    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.contribution?.transcriptVersion, 2);
    assert.strictEqual(res.contribution?.keywords[0].keyword, 'telemetry');

    // Exactly 1 contribution exists for this recording with updated version
    const contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 1);
    assert.strictEqual(contributions[0].transcriptVersion, 2);
    assert.strictEqual(contributions[0].keywords[0].normalizedKeyword, 'telemetry');
  });

  it('5. Contribution removal cleanly purges the intelligence document', async () => {
    const recId = 'rec_remove_005';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      transcript: [{ speaker: 'Speaker 1', text: 'To be removed.', startTime: 0, endTime: 5 }],
    });

    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    let contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 1);

    // Remove
    const removed = await removeRecordingIntelligenceContribution(sourceId, recId, db);
    assert.strictEqual(removed, true);

    contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 0);
  });

  it('6. Rebuild operation scans all completed discoveries and indexes all eligible recordings', async () => {
    for (let i = 1; i <= 3; i++) {
      const recId = `rec_rebuild_${i}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        fileName: `meeting_${i}.mp3`,
        discoveryId: `disc_rebuild_${i}`,
        transcript: [{ speaker: 'Speaker 1', text: `Meeting ${i} discussion regarding deployment.`, startTime: 0, endTime: 10 }],
        keywordIntelligence: {
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          keywords: [
            {
              keyword: 'deployment',
              normalizedKeyword: 'deployment',
              frequency: 1,
              speakerDistribution: { 'Speaker 1': 1 },
              occurrences: [],
            },
          ],
        },
      });
    }

    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRes.totalScanned, 3);
    assert.strictEqual(rebuildRes.indexedCount, 3);
    assert.strictEqual(rebuildRes.failedCount, 0);

    const contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 3);
  });

  // Phase A: Publication Evidence Gating
  it('7. Rejects recording when transcriptVersion document is missing', async () => {
    const recId = 'rec_no_version_meta';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipVersionMeta: true,
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  it('8. Rejects recording when transcriptVersion is not marked published', async () => {
    const recId = 'rec_unpublished';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      published: false,
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  it('9. Rejects recording when ingestionJob document is missing', async () => {
    const recId = 'rec_missing_job';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipJob: true,
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  it('10. Rejects recording when transcriptionAttempt document is missing', async () => {
    const recId = 'rec_missing_attempt';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      skipAttempt: true,
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  it('11. Rejects recording when transcript chunks are corrupt or missing', async () => {
    const recId = 'rec_corrupt_chunks';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      corruptChunk: true,
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  it('12. Rejects recording when content hash is malformed', async () => {
    const recId = 'rec_malformed_hash';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      contentHash: 'not_a_valid_sha256',
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'not_eligible');
  });

  // Phase B: Tenant and Source Association Boundaries
  it('13. Rejects recording belonging to a different tenant/organization', async () => {
    const recId = 'rec_foreign_tenant';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: 'org_different_competitor',
      userId: 'usr_competitor',
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'tenant_mismatch');
  });

  it('14. Rejects recording that has no provenance or discovery linking it to source', async () => {
    const recId = 'rec_unrelated_src';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId: 'src_different_folder',
      organizationId: orgId,
      userId,
      skipDiscovery: true,
    });
    // Remove sourceProvenance so there is no link
    const rec = db.docs.get(`recordings/${recId}`);
    if (rec) {
      delete rec.sourceProvenance;
      db.docs.set(`recordings/${recId}`, rec);
    }

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');
  });

  it('15. Rejects indexing when monitored source is inactive or paused', async () => {
    const recId = 'rec_paused_src';
    db.docs.set(`monitoredSources/${sourceId}`, {
      ...db.docs.get(`monitoredSources/${sourceId}`),
      status: 'paused',
    });

    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });

    const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'source_inactive');
  });

  // Phase C: Deletion and Stale Cleanup
  it('16. loadMonitoredSourceContributions excludes recordings marked as deleted', async () => {
    const recId = 'rec_deleted_test';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
    });

    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    let contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 1);

    // Mark recording as deleted
    const rec = db.docs.get(`recordings/${recId}`);
    rec.deletedAt = new Date().toISOString();
    db.docs.set(`recordings/${recId}`, rec);

    contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 0);
  });

  it('17. rebuildMonitoredSourceIntelligence reconciles and purges stale contributions', async () => {
    // Manually place an orphaned contribution for a non-existent recording
    const orphanRecId = 'rec_orphaned_ghost';
    db.docs.set(`monitoredSources/${sourceId}/contributions/${orphanRecId}`, {
      recordingId: orphanRecId,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      transcriptVersion: 1,
      keywords: [],
      speakers: [],
      indexedAt: '2026-01-01T00:00:00.000Z',
    });
    db.docs.set(`sourceIntelligenceContributions/${sourceId}_${orphanRecId}`, {
      recordingId: orphanRecId,
      monitoredSourceId: sourceId,
      organizationId: orgId,
      transcriptVersion: 1,
      keywords: [],
      speakers: [],
      indexedAt: '2026-01-01T00:00:00.000Z',
    });

    // Active loader must not expose a contribution whose recording document is missing
    const activeBeforeRebuild = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(activeBeforeRebuild.length, 0);

    // Stored contribution still exists until rebuild reconciles it
    let stored = await loadMonitoredSourceContributions(sourceId, db, { includeDeleted: true });
    assert.strictEqual(stored.length, 1);

    // Rebuild source intelligence
    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.ok(rebuildRes.staleRemovedCount > 0);

    stored = await loadMonitoredSourceContributions(sourceId, db, { includeDeleted: true });
    assert.strictEqual(stored.length, 0);
    assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${orphanRecId}`), false);
    assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${orphanRecId}`), false);
  });

  // Phase E: Lifecycle Integration with completeDiscoveryWithPublicationGate
  it('18. completeDiscoveryWithPublicationGate automatically indexes published recording intelligence', async () => {
    const recId = 'rec_lifecycle_auto';
    const discId = 'disc_lifecycle_auto';

    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      discoveryId: discId,
      keywordIntelligence: {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 2,
        keywords: [
          {
            keyword: 'automatic',
            normalizedKeyword: 'automatic',
            frequency: 2,
            speakerDistribution: { 'Speaker 1': 2 },
            occurrences: [],
          },
        ],
      },
    });

    // Discovery starts in processing status
    db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
      id: discId,
      sourceId,
      organizationId: orgId,
      userId,
      canonicalRecordingId: recId,
      recordingId: recId,
      providerArtifactId: `art_${recId}`,
      providerRevision: '1',
      fileName: `${recId}.mp3`,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: new Date().toISOString(),
      discoveredAt: new Date().toISOString(),
      status: 'processing',
      updatedAt: new Date().toISOString(),
    });

    // Authoritative schedule record for source must exist
    const schedRecord = {
      id: sourceId,
      organizationId: orgId,
      userId,
      sourceId,
      dispatchClaimOwner: 'test_worker',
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

    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const jobId = `job_${recId}_v1`;
    const attemptId = `att_${recId}_v1`;

    const completionResult = await completeDiscoveryWithPublicationGate({
      discoveryId: discId,
      persistence,
      db: db as any,
      expectedSourceId: sourceId,
      workerId: 'test_worker',
      expectedFencingToken: 1,
      expectedJobId: jobId,
      expectedTranscriptionAttemptId: attemptId,
      expectedContentHash: DEFAULT_FIXTURE_HASH,
    });

    assert.strictEqual(completionResult.status, 'completed');
    assert.strictEqual(completionResult.discovery?.intelligenceIndexStatus, 'indexed');
    assert.ok(completionResult.discovery?.intelligenceIndexedAt);

    // Verify contribution was saved automatically
    const contributions = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(contributions.length, 1);
    assert.strictEqual(contributions[0].recordingId, recId);
    assert.strictEqual(contributions[0].keywords[0].normalizedKeyword, 'automatic');
  });

  describe('Publication Evidence Negative Assertions', () => {
    it('19a. Job document without terminal completed/succeeded status rejects indexing', async () => {
      const recId = 'rec_neg_job_status';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`ingestionJobs/job_${recId}_v1`, {
        id: `job_${recId}_v1`,
        recordingId: recId,
        organizationId: orgId,
        userId,
        status: 'in_progress',
        activeAttemptId: `att_${recId}_v1`,
        attempts: [{ id: `att_${recId}_v1` }],
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'JOB_NOT_COMPLETED');
    });

    it('19b. Transcription attempt without terminal completed/succeeded status rejects indexing', async () => {
      const recId = 'rec_neg_att_status';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`transcriptionAttempts/att_${recId}_v1`, {
        id: `att_${recId}_v1`,
        jobId: `job_${recId}_v1`,
        recordingId: recId,
        organizationId: orgId,
        userId,
        status: 'running',
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_NOT_COMPLETED');
    });

    it('19c. Job document with mismatched organizationId rejects indexing', async () => {
      const recId = 'rec_neg_job_tenant';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`ingestionJobs/job_${recId}_v1`, {
        id: `job_${recId}_v1`,
        recordingId: recId,
        organizationId: 'other_org_999',
        userId,
        status: 'completed',
        activeAttemptId: `att_${recId}_v1`,
        attempts: [{ id: `att_${recId}_v1` }],
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'JOB_TENANT_MISMATCH');
    });

    it('19d. Transcription attempt with mismatched organizationId rejects indexing', async () => {
      const recId = 'rec_neg_att_tenant';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`transcriptionAttempts/att_${recId}_v1`, {
        id: `att_${recId}_v1`,
        jobId: `job_${recId}_v1`,
        recordingId: recId,
        organizationId: 'other_org_999',
        userId,
        status: 'completed',
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_TENANT_MISMATCH');
    });

    it('19e. Job document linking to a different recordingId rejects indexing', async () => {
      const recId = 'rec_neg_job_rec';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`ingestionJobs/job_${recId}_v1`, {
        id: `job_${recId}_v1`,
        recordingId: 'unrelated_recording_123',
        organizationId: orgId,
        userId,
        status: 'completed',
        activeAttemptId: `att_${recId}_v1`,
        attempts: [{ id: `att_${recId}_v1` }],
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'JOB_RECORDING_MISMATCH');
    });

    it('19f. Transcription attempt linking to a different recordingId rejects indexing', async () => {
      const recId = 'rec_neg_att_rec';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`transcriptionAttempts/att_${recId}_v1`, {
        id: `att_${recId}_v1`,
        jobId: `job_${recId}_v1`,
        recordingId: 'unrelated_recording_123',
        organizationId: orgId,
        userId,
        status: 'completed',
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_RECORDING_MISMATCH');
    });

    it('19g. Transcription attempt with mismatched jobId rejects indexing', async () => {
      const recId = 'rec_neg_att_job';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      db.docs.set(`transcriptionAttempts/att_${recId}_v1`, {
        id: `att_${recId}_v1`,
        jobId: 'unrelated_job_999',
        recordingId: recId,
        organizationId: orgId,
        userId,
        status: 'completed',
      });
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_JOB_MISMATCH');
    });

    it('19h. Missing job userId when expected tenant includes userId rejects indexing with JOB_TENANT_MISMATCH', async () => {
      const recId = 'rec_neg_job_missing_user';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      const jDoc = db.docs.get(`ingestionJobs/job_${recId}_v1`)!;
      delete jDoc.userId;
      db.docs.set(`ingestionJobs/job_${recId}_v1`, jDoc);
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'JOB_TENANT_MISMATCH');
    });

    it('19i. Missing attempt userId when expected tenant includes userId rejects indexing with ATTEMPT_TENANT_MISMATCH', async () => {
      const recId = 'rec_neg_att_missing_user';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      const aDoc = db.docs.get(`transcriptionAttempts/att_${recId}_v1`)!;
      delete aDoc.userId;
      db.docs.set(`transcriptionAttempts/att_${recId}_v1`, aDoc);
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_TENANT_MISMATCH');
    });

    it('19j. Ingestion job missing activeAttemptId rejects indexing with ATTEMPT_JOB_MISMATCH', async () => {
      const recId = 'rec_neg_job_missing_active_att';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      const jDoc = db.docs.get(`ingestionJobs/job_${recId}_v1`)!;
      delete jDoc.activeAttemptId;
      db.docs.set(`ingestionJobs/job_${recId}_v1`, jDoc);
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_JOB_MISMATCH');
    });

    it('19k. Ingestion job missing attempts evidence (empty attempts list) rejects indexing with ATTEMPT_JOB_MISMATCH', async () => {
      const recId = 'rec_neg_job_empty_attempts';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      const jDoc = db.docs.get(`ingestionJobs/job_${recId}_v1`)!;
      jDoc.attempts = [];
      db.docs.set(`ingestionJobs/job_${recId}_v1`, jDoc);
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_JOB_MISMATCH');
    });

    it('19l. Mismatched attempt referenced by recording rejects indexing with ATTEMPT_ID_MISMATCH', async () => {
      const recId = 'rec_neg_rec_mismatched_att';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      const rDoc = db.docs.get(`recordings/${recId}`)!;
      rDoc.transcriptionAttemptId = 'att_other_mismatched_123';
      db.docs.set(`recordings/${recId}`, rDoc);
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.reason, 'ATTEMPT_ID_MISMATCH');
    });
  });

  describe('Durable Indexing Failure, Revalidation, and Retry', () => {
    it('20a. Indexing failure during first completion persists completed discovery but intelligenceIndexStatus failed', async () => {
      const recId = 'rec_idx_fail_first';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'processing',
        updatedAt: new Date().toISOString(),
      });

      // Simulate contribution storage write failure
      db.failContributionWrites = true;

      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: discId,
        persistence,
        db: db as any,
        expectedSourceId: sourceId,
        workerId: 'test_worker',
        expectedFencingToken: 1,
        expectedJobId: `job_${recId}_v1`,
        expectedTranscriptionAttemptId: `att_${recId}_v1`,
        expectedContentHash: DEFAULT_FIXTURE_HASH,
      });

      assert.strictEqual(res.status, 'completed');
      assert.strictEqual(res.discovery?.intelligenceIndexStatus, 'failed');
      assert.ok(res.discovery?.intelligenceLastError);
      assert.strictEqual(res.discovery?.intelligenceIndexedAt, undefined);
      assert.ok(res.discovery?.intelligenceFailedAt);
    });

    it('20b. Indexing failure during revalidation persists failed status and error', async () => {
      const recId = 'rec_idx_reval_fail';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        intelligenceIndexStatus: 'failed',
        updatedAt: new Date().toISOString(),
      });

      // Simulate contribution storage write failure
      db.failContributionWrites = true;

      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      const res = await completeDiscoveryWithPublicationGate({
        discoveryId: discId,
        persistence,
        db: db as any,
        expectedSourceId: sourceId,
        workerId: 'test_worker',
        expectedFencingToken: 1,
        expectedJobId: `job_${recId}_v1`,
        expectedTranscriptionAttemptId: `att_${recId}_v1`,
        expectedContentHash: DEFAULT_FIXTURE_HASH,
      });

      assert.strictEqual(res.status, 'completed');
      assert.strictEqual(res.reason, 'ALREADY_COMPLETED');
      assert.strictEqual(res.discovery?.intelligenceIndexStatus, 'failed');
      assert.ok(res.discovery?.intelligenceLastError);
      assert.strictEqual(res.discovery?.intelligenceIndexedAt, undefined);
      assert.ok(res.discovery?.intelligenceFailedAt);
    });

    it('20c. Later successful retry repairs failed indexing without modifying transcript', async () => {
      const recId = 'rec_idx_retry_success';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        intelligenceIndexStatus: 'failed',
        intelligenceLastError: 'Initial indexing failed',
        updatedAt: new Date().toISOString(),
      });

      // Storage writes succeed on retry
      db.failContributionWrites = false;

      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      const retryRes = await completeDiscoveryWithPublicationGate({
        discoveryId: discId,
        persistence,
        db: db as any,
        expectedSourceId: sourceId,
        workerId: 'test_worker',
        expectedFencingToken: 1,
        expectedJobId: `job_${recId}_v1`,
        expectedTranscriptionAttemptId: `att_${recId}_v1`,
        expectedContentHash: DEFAULT_FIXTURE_HASH,
      });

      assert.strictEqual(retryRes.status, 'completed');
      assert.strictEqual(retryRes.reason, 'ALREADY_COMPLETED');
      assert.strictEqual(retryRes.discovery?.intelligenceIndexStatus, 'indexed');
      assert.strictEqual(retryRes.discovery?.intelligenceLastError, null);

      // Verify contribution now exists
      const contributions = await loadMonitoredSourceContributions(sourceId, db);
      const matching = contributions.find((c) => c.recordingId === recId);
      assert.ok(matching);
    });
  });

  describe('Transaction-Bound Source Association & Error Handling', () => {
    it('21a. Unrelated discovery inside transaction fails closed with unrelated_source', async () => {
      const recId = 'rec_unrelated_disc';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId: 'other_source_999',
        organizationId: orgId,
        userId,
        discoveryId: 'disc_other_999',
      });
      const res = await indexPublishedRecordingIntelligence({
        sourceId,
        recordingId: recId,
        discoveryId: 'disc_unrelated_123',
        db,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.status, 'unrelated_source');
    });

    it('21b. Transaction lookup errors propagate and fail closed', async () => {
      const recId = 'rec_lookup_err';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId: 'other_source_temp',
        organizationId: orgId,
        userId,
        discoveryId: `disc_${recId}`,
      });
      const throwingTx = {
        getDiscovery: async () => {
          throw new Error('Database transaction lock conflict');
        },
      };
      const res = await indexPublishedRecordingIntelligence({
        sourceId,
        recordingId: recId,
        discoveryId: `disc_${recId}`,
        db,
        tx: throwingTx,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.status, 'failed');
      assert.ok(res.error?.includes('Database transaction lock conflict'));
    });
  });

  describe('Active Transcript Keyword Provenance', () => {
    it('22. Stale keyword intelligence from older transcript version is replaced by recomputation against active transcript', async () => {
      const recId = 'rec_stale_kw_regression';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        version: 2,
        fileName: 'active-v2.mp3',
        transcript: [
          {
            speaker: 'Speaker 1',
            text: 'We are discussing distributed consensus and high availability architecture.',
            startTime: 0,
            endTime: 10,
          },
        ],
        keywordIntelligence: {
          transcriptVersion: 1, // Explicitly version 1 (stale!)
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          keywords: [
            {
              keyword: 'ancient history',
              normalizedKeyword: 'ancient history',
              category: 'general',
              frequency: 1,
              speakerDistribution: { 'Speaker 1': 1 },
              occurrences: [],
            },
          ],
          analyzedAt: '2026-01-01T00:00:00.000Z',
        },
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.status, 'indexed');
      assert.strictEqual(res.contribution?.transcriptVersion, 2);

      // Stale keyword from v1 must NOT be in the contribution
      const hasStale = res.contribution?.keywords.some((k) => k.normalizedKeyword.includes('ancient'));
      assert.strictEqual(hasStale, false, 'Stale v1 keyword must not be present');

      // Recomputed keywords from v2 active transcript must be present
      const hasActive = res.contribution?.keywords.some(
        (k) => k.normalizedKeyword.includes('consensus') || k.normalizedKeyword.includes('distributed')
      );
      assert.ok(hasActive, 'Active v2 keywords must be deterministically extracted');
    });

    it('22b. Stale keywords cannot leak into active version contribution during recomputation', async () => {
      const recId = 'rec_stale_kw_leak_prevent';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        version: 2,
        fileName: 'active-v2.mp3',
        transcript: [
          {
            speaker: 'Speaker 1',
            text: 'We are evaluating quantum algorithms and cryptography standards.',
            startTime: 0,
            endTime: 10,
          },
        ],
        keywordIntelligence: {
          transcriptVersion: 1, // Stale version
          totalUniqueKeywords: 2,
          totalKeywordOccurrences: 2,
          keywords: [
            {
              keyword: 'obsolete_legacy_keyword_alpha',
              normalizedKeyword: 'obsolete_legacy_keyword_alpha',
              category: 'general',
              frequency: 5,
              speakerDistribution: { 'Speaker 1': 5 },
              occurrences: [],
            },
          ],
          analyzedAt: '2026-01-01T00:00:00.000Z',
        },
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.status, 'indexed');
      assert.strictEqual(res.contribution?.transcriptVersion, 2);

      // Verify obsolete_legacy_keyword_alpha was NOT used as candidate and did not leak
      const leaked = res.contribution?.keywords.some((k) => k.keyword.includes('obsolete_legacy_keyword_alpha'));
      assert.strictEqual(leaked, false, 'Obsolete keyword from v1 must not leak into v2');

      // Verify active transcript words are extracted
      const hasQuantum = res.contribution?.keywords.some((k) => k.normalizedKeyword.includes('quantum'));
      assert.strictEqual(hasQuantum, true, 'Quantum keyword from active transcript must be present');
    });

    it('22c. Missing content hash on keyword intelligence triggers deterministic recomputation against active transcript', async () => {
      const recId = 'rec_missing_hash_recomp';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        version: 1,
        contentHash: DEFAULT_FIXTURE_HASH,
        fileName: 'active-v1.mp3',
        transcript: [
          {
            speaker: 'Speaker 1',
            text: 'Deep learning neural network optimization and inference speed.',
            startTime: 0,
            endTime: 10,
          },
        ],
        keywordIntelligence: {
          transcriptVersion: 1,
          contentHash: undefined, // Missing contentHash! Must NOT be accepted as verified provenance
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          keywords: [
            {
              keyword: 'unverified_unhashed_keyword',
              normalizedKeyword: 'unverified_unhashed_keyword',
              category: 'general',
              frequency: 3,
              speakerDistribution: { 'Speaker 1': 3 },
              occurrences: [],
            },
          ],
          analyzedAt: '2026-01-01T00:00:00.000Z',
        },
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.status, 'indexed');

      // Unhashed keyword must NOT be retained
      const retainedUnhashed = res.contribution?.keywords.some((k) => k.keyword.includes('unverified_unhashed_keyword'));
      assert.strictEqual(retainedUnhashed, false, 'Unhashed keyword must trigger recomputation and not be retained');

      // Active transcript keywords must be extracted
      const hasNeural = res.contribution?.keywords.some((k) => k.normalizedKeyword.includes('neural') || k.normalizedKeyword.includes('network'));
      assert.strictEqual(hasNeural, true, 'Active transcript keywords must be recomputed');
      assert.strictEqual(res.contribution?.contentHash, DEFAULT_FIXTURE_HASH);
    });
  });

  describe('Cursor-Secret Configuration & Validation', () => {
    it('23a. Throws INVALID_CURSOR_CONFIG (500) when secret is missing', () => {
      setFolderIntelligenceCursorSecretForTesting(null);
      const origEnv = process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
      const origOAuth = process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET;
      const origKey = process.env.INTEGRATION_ENCRYPTION_KEY;
      delete process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
      delete process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET;
      delete process.env.INTEGRATION_ENCRYPTION_KEY;
      try {
        assert.throws(
          () => getCursorSecret(),
          (err: any) => {
            assert.strictEqual(err.code, 'INVALID_CURSOR_CONFIG');
            assert.strictEqual(err.statusCode, 500);
            return true;
          }
        );
      } finally {
        if (origEnv) process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET = origEnv;
        if (origOAuth) process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET = origOAuth;
        if (origKey) process.env.INTEGRATION_ENCRYPTION_KEY = origKey;
        setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
      }
    });

    it('23a-fallback. Dedicated secret fails closed even when OAuth-state and integration-encryption secrets exist', () => {
      setFolderIntelligenceCursorSecretForTesting(null);
      const origEnv = process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
      const origOAuth = process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET;
      const origKey = process.env.INTEGRATION_ENCRYPTION_KEY;
      delete process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
      process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET = 'google_drive_oauth_state_secret_32_chars_minimum!';
      process.env.INTEGRATION_ENCRYPTION_KEY = 'integration_encryption_key_32_characters_long!';
      try {
        assert.throws(
          () => getCursorSecret(),
          (err: any) => {
            assert.strictEqual(err.code, 'INVALID_CURSOR_CONFIG');
            assert.strictEqual(err.statusCode, 500);
            return true;
          }
        );
      } finally {
        if (origEnv) process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET = origEnv;
        else delete process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
        if (origOAuth) process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET = origOAuth;
        else delete process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET;
        if (origKey) process.env.INTEGRATION_ENCRYPTION_KEY = origKey;
        else delete process.env.INTEGRATION_ENCRYPTION_KEY;
        setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
      }
    });

    it('23a-valid. Valid dedicated secret from FOLDER_INTELLIGENCE_CURSOR_SECRET works', () => {
      setFolderIntelligenceCursorSecretForTesting(null);
      const origEnv = process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
      process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET = 'dedicated_folder_cursor_secret_32_chars_min!';
      try {
        const sec = getCursorSecret();
        assert.strictEqual(sec, 'dedicated_folder_cursor_secret_32_chars_min!');
      } finally {
        if (origEnv) process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET = origEnv;
        else delete process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;
        setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
      }
    });

    it('23b. Throws INVALID_CURSOR_CONFIG (500) when secret is less than 32 characters', () => {
      setFolderIntelligenceCursorSecretForTesting('short_secret_only_19');
      try {
        assert.throws(
          () => getCursorSecret(),
          (err: any) => {
            assert.strictEqual(err.code, 'INVALID_CURSOR_CONFIG');
            assert.strictEqual(err.statusCode, 500);
            return true;
          }
        );
      } finally {
        setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
      }
    });

    it('23c. Signs valid cursor and rejects tampered cursor with INVALID_CURSOR', () => {
      setFolderIntelligenceCursorSecretForTesting('a_sufficiently_long_32_character_cursor_secret_for_tests!');
      const cursor = createKeywordAnalyticsCursor({
        sourceId: 'src_sec_test',
        offset: 15,
      });
      assert.ok(cursor);

      // Verify valid cursor
      const validRes = verifyAndParseKeywordAnalyticsCursor({
        rawCursor: cursor,
        expectedSourceId: 'src_sec_test',
      });
      assert.strictEqual(validRes.valid, true);
      assert.strictEqual(validRes.offset, 15);

      // Tampered cursor
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      decoded.sig = 'bad_sig_1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
      const tampered = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');

      const tamperedRes = verifyAndParseKeywordAnalyticsCursor({
        rawCursor: tampered,
        expectedSourceId: 'src_sec_test',
      });
      assert.strictEqual(tamperedRes.valid, false);
      assert.ok(tamperedRes.error?.includes('signature verification failed'));
    });
  });

  describe('Fail-Closed Attempt Retrieval at Each Supported Path', () => {
    it('24a. Read failure at ingestionJobs/{jobId}/attempts/{attemptId} fails closed with ATTEMPT_RETRIEVAL_FAILED', async () => {
      const recId = 'rec_fail_sub_attempt';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      // Move attempt to subcollection
      const attData = db.docs.get(`transcriptionAttempts/att_${recId}_v1`);
      db.docs.delete(`transcriptionAttempts/att_${recId}_v1`);
      db.docs.set(`ingestionJobs/job_${recId}_v1/attempts/att_${recId}_v1`, attData!);

      // Simulate failure on reading the subcollection path
      db.failAttemptReadsPattern = `ingestionJobs/job_${recId}_v1/attempts/att_${recId}_v1`;
      try {
        const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.reason, 'ATTEMPT_RETRIEVAL_FAILED');
        assert.ok(
          res.error?.includes('Simulated Firestore transaction read error'),
          `Expected simulated transaction read error in res.error, got: ${res.error}`
        );
      } finally {
        db.failAttemptReadsPattern = null;
      }
    });

    it('24b. Read failure at transcriptionAttempts/{attemptId} fails closed with ATTEMPT_RETRIEVAL_FAILED', async () => {
      const recId = 'rec_fail_top_attempt';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });

      // Simulate failure on reading top-level transcriptionAttempts
      db.failAttemptReadsPattern = `transcriptionAttempts/att_${recId}_v1`;
      try {
        const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.reason, 'ATTEMPT_RETRIEVAL_FAILED');
        assert.ok(
          res.error?.includes('Simulated Firestore transaction read error'),
          `Expected simulated transaction read error in res.error, got: ${res.error}`
        );
      } finally {
        db.failAttemptReadsPattern = null;
      }
    });

    it('24c. Read failure at stagingAttempts/{attemptId} fails closed with ATTEMPT_RETRIEVAL_FAILED', async () => {
      const recId = 'rec_fail_stage_attempt';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
      });
      // Move attempt to stagingAttempts
      const attData = db.docs.get(`transcriptionAttempts/att_${recId}_v1`);
      db.docs.delete(`transcriptionAttempts/att_${recId}_v1`);
      db.docs.set(`stagingAttempts/att_${recId}_v1`, attData!);

      // Simulate failure on reading stagingAttempts
      db.failAttemptReadsPattern = `stagingAttempts/att_${recId}_v1`;
      try {
        const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.reason, 'ATTEMPT_RETRIEVAL_FAILED');
        assert.ok(
          res.error?.includes('Simulated Firestore transaction read error'),
          `Expected simulated transaction read error in res.error, got: ${res.error}`
        );
      } finally {
        db.failAttemptReadsPattern = null;
      }
    });
  });

  describe('Safe Rebuild Reconciliation', () => {
    it('25a. Transient indexing failure preserves existing contribution without deletion', async () => {
      const recId = 'rec_rebuild_transient_preserve';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        intelligenceIndexStatus: 'indexed',
        updatedAt: new Date().toISOString(),
      });

      // Initially index v1 successfully so an existing contribution exists
      const initialIdx = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initialIdx.success, true);
      const preContributions = await loadMonitoredSourceContributions(sourceId, db);
      const preV1 = preContributions.find((c) => c.recordingId === recId);
      assert.ok(preV1, 'Expected initial v1 contribution to exist');
      assert.strictEqual(preV1.transcriptVersion, 1);

      // Seed a valid newer v2 recording while keeping the v1 contribution in place
      const v2Hash = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
        version: 2,
        contentHash: v2Hash,
      });

      // Simulate transient failure during rebuild (e.g. contribution write failure)
      db.failContributionWrites = true;
      try {
        const rebuildResult = await rebuildMonitoredSourceIntelligence(sourceId, db);
        assert.strictEqual(rebuildResult.failedCount, 1);
        assert.strictEqual(rebuildResult.staleRemovedCount, 0);
        assert.strictEqual(rebuildResult.errors.length, 1);

        // Verify existing v1 contribution was PRESERVED unchanged and no v2 contribution was published
        const postContributions = await loadMonitoredSourceContributions(sourceId, db);
        const preserved = postContributions.find((c) => c.recordingId === recId);
        assert.ok(preserved, 'Existing v1 contribution must not be removed on transient failure');
        assert.strictEqual(preserved.transcriptVersion, 1);
        assert.strictEqual(preserved.contentHash, DEFAULT_FIXTURE_HASH);
        const subAfter = db.docs.get(`monitoredSources/${sourceId}/contributions/${recId}`);
        const rootAfter = db.docs.get(`sourceIntelligenceContributions/${sourceId}_${recId}`);
        assert.strictEqual(subAfter?.transcriptVersion, 1);
        assert.strictEqual(subAfter?.contentHash, DEFAULT_FIXTURE_HASH);
        assert.strictEqual(rootAfter?.transcriptVersion, 1);
        assert.strictEqual(rootAfter?.contentHash, DEFAULT_FIXTURE_HASH);

        // Verify discovery document has status failed, intelligenceFailedAt set, and intelligenceIndexedAt NOT set
        const discAfter = db.docs.get(`monitoredSourceDiscoveries/${discId}`);
        assert.strictEqual(discAfter?.intelligenceIndexStatus, 'failed');
        assert.ok(discAfter?.intelligenceFailedAt, 'Expected intelligenceFailedAt to be recorded');
        assert.ok(discAfter?.intelligenceLastError, 'Expected intelligenceLastError to be recorded');
        assert.strictEqual(discAfter?.intelligenceIndexedAt, undefined);
      } finally {
        db.failContributionWrites = false;
      }
    });

    it('25b. Successful subsequent retry repairs failed indexing and updates discovery status', async () => {
      const recId = 'rec_rebuild_retry_success';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        intelligenceIndexStatus: 'failed',
        intelligenceFailedAt: new Date().toISOString(),
        intelligenceLastError: 'Previous transient failure',
        updatedAt: new Date().toISOString(),
      });

      // Run rebuild without simulated failure
      const rebuildRetryResult = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRetryResult.indexedCount, 1);
      assert.strictEqual(rebuildRetryResult.failedCount, 0);

      const discAfter = db.docs.get(`monitoredSourceDiscoveries/${discId}`);
      assert.strictEqual(discAfter?.intelligenceIndexStatus, 'indexed');
      assert.ok(discAfter?.intelligenceIndexedAt);
    });

    it('25c. Genuinely stale contribution (authoritatively deleted recording) is removed during rebuild', async () => {
      const recId = 'rec_rebuild_deleted_purge';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });

      // Index initial contribution
      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);
      const preContributions = await loadMonitoredSourceContributions(sourceId, db);
      assert.strictEqual(preContributions.some((c) => c.recordingId === recId), true);

      // Now authoritatively delete the recording (mark as deleted or remove doc)
      const recDoc = db.docs.get(`recordings/${recId}`)!;
      recDoc.deletedAt = new Date().toISOString();
      recDoc.status = 'deleted';
      db.docs.set(`recordings/${recId}`, recDoc);
      // Remove discovery from completed list
      db.docs.delete(`monitoredSourceDiscoveries/${discId}`);

      // Run rebuild
      const rebuildResult = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildResult.staleRemovedCount, 1);

      // Verify contribution was purged
      const postContributions = await loadMonitoredSourceContributions(sourceId, db, { includeDeleted: true });
      const exists = postContributions.some((c) => c.recordingId === recId);
      assert.strictEqual(exists, false, 'Deleted recording contribution must be purged during rebuild');
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
    });

    it('25d. Preservation of contribution when Firestore recording read fails during rebuild reconciliation', async () => {
      const recId = 'rec_rebuild_read_failure';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });

      // 1. Seed valid existing contribution
      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);
      const preContributions = await loadMonitoredSourceContributions(sourceId, db);
      assert.strictEqual(preContributions.some((c) => c.recordingId === recId), true);

      // Remove discovery from completed list so it enters the reconciliation pass for existing contributions
      db.docs.delete(`monitoredSourceDiscoveries/${discId}`);

      // 2. Simulate Firestore recording-document read failure during reconciliation
      db.failRecordingReads = true;
      try {
        // 3. Run the rebuild
        const rebuildResult = await rebuildMonitoredSourceIntelligence(sourceId, db);

        // 4. Verify the contribution remains unchanged and was NOT removed
        assert.strictEqual(rebuildResult.staleRemovedCount, 0);
        const postContributions = await loadMonitoredSourceContributions(sourceId, db, { includeDeleted: true });
        const exists = postContributions.some((c) => c.recordingId === recId);
        assert.strictEqual(exists, true, 'Contribution must remain preserved when recording read fails');

        // 5. Verify the rebuild reports the reconciliation failure
        assert.strictEqual(rebuildResult.failedCount >= 1, true);
        assert.strictEqual(
          rebuildResult.errors.some((e) => e.includes('Failed to read recording') || e.includes('Simulated read error')),
          true,
          'Rebuild must record the reconciliation read failure'
        );
      } finally {
        db.failRecordingReads = false;
      }

      // 6. Verify a subsequent successful retry behaves correctly
      // Now authoritatively delete the recording to verify subsequent normal reconciliation works
      const recDoc = db.docs.get(`recordings/${recId}`)!;
      recDoc.deletedAt = new Date().toISOString();
      recDoc.status = 'deleted';
      db.docs.set(`recordings/${recId}`, recDoc);

      const retryResult = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(retryResult.staleRemovedCount, 1, 'Subsequent retry should clean up authoritatively deleted recording');
      const finalContributions = await loadMonitoredSourceContributions(sourceId, db, { includeDeleted: true });
      assert.strictEqual(finalContributions.some((c) => c.recordingId === recId), false);
    });

    it('25e. Subsequent successful retry replaces preserved version-1 contribution with version-2', async () => {
      const recId = 'rec_rebuild_v2_retry_replace';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
        version: 1,
      });
      // Add an optional field (`summary`) on v1 recording so v1 contribution contains it
      const v1Rec = db.docs.get(`recordings/${recId}`)!;
      v1Rec.summary = 'Legacy version-1 summary';
      db.docs.set(`recordings/${recId}`, v1Rec);

      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        intelligenceIndexStatus: 'indexed',
        updatedAt: new Date().toISOString(),
      });

      const initIdx = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initIdx.success, true);
      assert.strictEqual(
        db.docs.get(`monitoredSources/${sourceId}/contributions/${recId}`)?.summary,
        'Legacy version-1 summary'
      );

      // Seed valid v2 WITHOUT `summary` and simulate transient failure on first rebuild
      const v2Hash = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
        version: 2,
        contentHash: v2Hash,
      });

      db.failContributionWrites = true;
      try {
        const failedRebuild = await rebuildMonitoredSourceIntelligence(sourceId, db);
        assert.strictEqual(failedRebuild.failedCount, 1);
        assert.strictEqual(failedRebuild.staleRemovedCount, 0);
        assert.strictEqual(
          db.docs.get(`monitoredSources/${sourceId}/contributions/${recId}`)?.transcriptVersion,
          1
        );
      } finally {
        db.failContributionWrites = false;
      }

      // Retry rebuild without simulated failure
      const retryRebuild = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(retryRebuild.indexedCount, 1);
      assert.strictEqual(retryRebuild.failedCount, 0);
      assert.strictEqual(retryRebuild.staleRemovedCount, 0);

      const subDoc = db.docs.get(`monitoredSources/${sourceId}/contributions/${recId}`);
      const rootDoc = db.docs.get(`sourceIntelligenceContributions/${sourceId}_${recId}`);
      assert.strictEqual(subDoc?.transcriptVersion, 2);
      assert.strictEqual(subDoc?.contentHash, v2Hash);
      assert.strictEqual(rootDoc?.transcriptVersion, 2);
      assert.strictEqual(rootDoc?.contentHash, v2Hash);
      assert.strictEqual('summary' in (subDoc || {}), false, 'Old v1 optional fields must not survive replacement');
      assert.strictEqual('summary' in (rootDoc || {}), false, 'Old v1 optional fields must not survive replacement');

      const discAfter = db.docs.get(`monitoredSourceDiscoveries/${discId}`);
      assert.strictEqual(discAfter?.intelligenceIndexStatus, 'indexed');
    });

    it('25f. Deleted recording with completed discovery is still removed even when indexing fails', async () => {
      const recId = 'rec_rebuild_deleted_with_disc';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      // Soft-delete the recording while leaving the completed discovery in place
      const recDoc = db.docs.get(`recordings/${recId}`)!;
      recDoc.deletedAt = new Date().toISOString();
      recDoc.status = 'deleted';
      db.docs.set(`recordings/${recId}`, recDoc);

      const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRes.failedCount, 1);
      assert.strictEqual(rebuildRes.staleRemovedCount, 1);
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
    });

    it('25g. Unlinked recording is removed from both contribution representations during rebuild', async () => {
      const recId = 'rec_rebuild_unlinked_purge';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      // Authoritatively unlink recording from this source
      db.docs.delete(`monitoredSourceDiscoveries/${discId}`);
      const recDoc = db.docs.get(`recordings/${recId}`)!;
      delete recDoc.sourceProvenance;
      recDoc.sourceAssociations = [];
      db.docs.set(`recordings/${recId}`, recDoc);

      const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRes.staleRemovedCount, 1);
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
    });
  });

  describe('Strict Tenant-Aware Rebuild Reconciliation', () => {
    it('26a. Foreign organization discovery does not establish membership and removes stale contribution', async () => {
      const recId = 'rec_tenant_foreign_org';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      // Replace discovery with a completed discovery carrying a foreign organizationId
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: 'org_foreign',
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      });

      const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRes.staleRemovedCount, 1);
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
    });

    it('26b. Completed discovery with missing, null, or empty organizationId cannot protect org contribution', async () => {
      for (const variant of ['missing', 'null', 'empty'] as const) {
        const recId = `rec_tenant_org_${variant}`;
        const discId = `disc_${recId}`;
        seedPublishedRecordingFixture(db, {
          recordingId: recId,
          sourceId,
          organizationId: orgId,
          userId,
          discoveryId: discId,
        });

        const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
        assert.strictEqual(initRes.success, true);

        const disc: any = {
          id: discId,
          sourceId,
          userId,
          canonicalRecordingId: recId,
          recordingId: recId,
          providerArtifactId: `art_${recId}`,
          providerRevision: '1',
          fileName: `${recId}.mp3`,
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: new Date().toISOString(),
          discoveredAt: new Date().toISOString(),
          status: 'completed',
          updatedAt: new Date().toISOString(),
        };
        if (variant === 'null') disc.organizationId = null;
        if (variant === 'empty') disc.organizationId = '';
        db.docs.set(`monitoredSourceDiscoveries/${discId}`, disc);

        const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
        assert.strictEqual(rebuildRes.staleRemovedCount, 1, `Variant ${variant} must remove stale contribution`);
        assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
        assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
      }
    });

    it('26c. Foreign personal-user discovery cannot protect personal source contribution', async () => {
      const personalSourceId = 'src_personal_owner';
      const ownerUserId = 'user_personal_owner';
      db.docs.set(`monitoredSources/${personalSourceId}`, {
        id: personalSourceId,
        userId: ownerUserId,
        organizationId: null,
        provider: 'google_drive',
        status: 'active',
      });

      const recId = 'rec_personal_foreign_user';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId: personalSourceId,
        organizationId: null,
        userId: ownerUserId,
        discoveryId: discId,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId: personalSourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId: personalSourceId,
        organizationId: null,
        userId: 'user_foreign',
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      });

      const rebuildRes = await rebuildMonitoredSourceIntelligence(personalSourceId, db);
      assert.strictEqual(rebuildRes.staleRemovedCount, 1);
      assert.strictEqual(db.docs.has(`monitoredSources/${personalSourceId}/contributions/${recId}`), false);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${personalSourceId}_${recId}`), false);
    });

    it('26d. Completed discovery with missing or empty userId cannot protect personal source contribution', async () => {
      const personalSourceId = 'src_personal_missing_uid';
      const ownerUserId = 'user_personal_owner';
      db.docs.set(`monitoredSources/${personalSourceId}`, {
        id: personalSourceId,
        userId: ownerUserId,
        organizationId: null,
        provider: 'google_drive',
        status: 'active',
      });

      for (const variant of ['missing', 'empty'] as const) {
        const recId = `rec_personal_uid_${variant}`;
        const discId = `disc_${recId}`;
        seedPublishedRecordingFixture(db, {
          recordingId: recId,
          sourceId: personalSourceId,
          organizationId: null,
          userId: ownerUserId,
          discoveryId: discId,
        });

        const initRes = await indexPublishedRecordingIntelligence({ sourceId: personalSourceId, recordingId: recId, db });
        assert.strictEqual(initRes.success, true);

        const disc: any = {
          id: discId,
          sourceId: personalSourceId,
          organizationId: null,
          canonicalRecordingId: recId,
          recordingId: recId,
          providerArtifactId: `art_${recId}`,
          providerRevision: '1',
          fileName: `${recId}.mp3`,
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: new Date().toISOString(),
          discoveredAt: new Date().toISOString(),
          status: 'completed',
          updatedAt: new Date().toISOString(),
        };
        if (variant === 'empty') disc.userId = '';
        db.docs.set(`monitoredSourceDiscoveries/${discId}`, disc);

        const rebuildRes = await rebuildMonitoredSourceIntelligence(personalSourceId, db);
        assert.strictEqual(rebuildRes.staleRemovedCount, 1, `Variant ${variant} must remove stale contribution`);
        assert.strictEqual(db.docs.has(`monitoredSources/${personalSourceId}/contributions/${recId}`), false);
        assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${personalSourceId}_${recId}`), false);
      }
    });

    it('26e. Valid duplicate discovery preserves contribution when another discovery is invalid or superseded', async () => {
      const recId = 'rec_valid_duplicate_disc';
      const invalidDiscId = `disc_${recId}_invalid`;
      const validDiscId = `disc_${recId}_valid`;

      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: validDiscId,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      // Seed an invalid/foreign discovery BEFORE the valid completed discovery
      const docsEntries = Array.from(db.docs.entries());
      db.docs.clear();
      db.docs.set(`monitoredSourceDiscoveries/${invalidDiscId}`, {
        id: invalidDiscId,
        sourceId,
        organizationId: 'org_foreign',
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      });
      for (const [k, v] of docsEntries) {
        db.docs.set(k, v);
      }

      const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRes.staleRemovedCount, 0);
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), true);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), true);
    });

    it('26f. Foreign-tenant indexing rejection does not shield stale contribution from cleanup', async () => {
      const recId = 'rec_failed_reindex_invalid_tenant';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
        version: 1,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      // Corrupt tenant identity on the only completed discovery (rejected before contribution writes)
      db.docs.set(`monitoredSourceDiscoveries/${discId}`, {
        id: discId,
        sourceId,
        organizationId: 'org_foreign',
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        providerArtifactId: `art_${recId}`,
        providerRevision: '1',
        fileName: `${recId}.mp3`,
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        discoveredAt: new Date().toISOString(),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      });

      const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRes.failedCount, 1);
      assert.strictEqual(rebuildRes.staleRemovedCount, 1);
      assert.strictEqual(
        db.docs.get(`monitoredSourceDiscoveries/${discId}`)?.intelligenceIndexStatus,
        'failed'
      );
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), false);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), false);
    });

    it('26g. Missing authoritative monitored source fails safely and preserves both contribution documents', async () => {
      const recId = 'rec_missing_source_preserve';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      // Remove authoritative monitored source document
      db.docs.delete(`monitoredSources/${sourceId}`);

      const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
      assert.strictEqual(rebuildRes.failedCount >= 1, true);
      assert.strictEqual(rebuildRes.errors.length >= 1, true);
      assert.strictEqual(rebuildRes.staleRemovedCount, 0);
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), true);
      assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), true);
    });

    it('26h. Transient monitored-source read failure fails safely and preserves both contribution documents', async () => {
      const recId = 'rec_source_read_failure_preserve';
      const discId = `disc_${recId}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        discoveryId: discId,
      });

      const initRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
      assert.strictEqual(initRes.success, true);

      db.failSourceReads = true;
      try {
        const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
        assert.strictEqual(rebuildRes.failedCount >= 1, true);
        assert.strictEqual(rebuildRes.errors.length >= 1, true);
        assert.strictEqual(rebuildRes.staleRemovedCount, 0);
        assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}/contributions/${recId}`), true);
        assert.strictEqual(db.docs.has(`sourceIntelligenceContributions/${sourceId}_${recId}`), true);
      } finally {
        db.failSourceReads = false;
      }
    });
  });
});
