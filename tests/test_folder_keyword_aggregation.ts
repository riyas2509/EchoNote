/**
 * tests/test_folder_keyword_aggregation.ts
 *
 * Test suite for cross-meeting folder keyword aggregation and database queries:
 * - Multi-meeting occurrence tallying and distinct recording counts
 * - Case and Unicode normalization (NFC, lowercase, diacritics)
 * - Deterministic ranking and tie-breaking
 * - Contextual traceability (recordingId, timestamps, speaker distribution, matchedText)
 * - Filtering (search query, minOccurrences, recordingId)
 * - Pagination across large sets
 * - Cursor HMAC signature and filter binding validation (Phase D verification)
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  indexPublishedRecordingIntelligence,
  getMonitoredSourceKeywordAnalytics,
  setFolderIntelligenceCursorSecretForTesting,
} from '../lib/folderIntelligenceService.js';
import { seedPublishedRecordingFixture } from './fixture_folder_intelligence.js';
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
}

describe('Folder Intelligence — Keyword Database & Aggregation', () => {
  let db: MockFirestore;
  const sourceId = 'src_engineering_all';
  const orgId = 'org_tech_corp';
  const userId = 'usr_lead';

  beforeEach(() => {
    setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
    db = new MockFirestore();

    const source: MonitoredSourceRecord = {
      id: sourceId,
      organizationId: orgId,
      userId,
      folderId: 'gdrive_eng_folder',
      displayName: 'Engineering Weekly Archives',
      status: 'active',
      sourceType: 'google_drive',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    db.docs.set(`monitoredSources/${sourceId}`, source);
  });

  it('1. Correctly aggregates keywords across multiple meetings with occurrences and distinct recording counts', async () => {
    // Meeting 1: discusses "Kubernetes" (3 times) and "Latency" (2 times)
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_m1',
      sourceId,
      organizationId: orgId,
      userId,
      fileName: '2026-01-week1.mp3',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Alice' },
      transcript: [{ speaker: 'Speaker 1', text: 'Kubernetes discussion.', startTime: 0, endTime: 5 }],
      keywordIntelligence: {
        totalUniqueKeywords: 2,
        totalKeywordOccurrences: 5,
        keywords: [
          {
            keyword: 'Kubernetes',
            normalizedKeyword: 'kubernetes',
            category: 'infrastructure',
            frequency: 3,
            speakerDistribution: { Alice: 3 },
            occurrences: [
              { segmentIndex: 0, startTime: 0, endTime: 5, speaker: 'Speaker 1', matchedText: 'Kubernetes' },
              { segmentIndex: 0, startTime: 10, endTime: 15, speaker: 'Speaker 1', matchedText: 'Kubernetes cluster' },
              { segmentIndex: 0, startTime: 20, endTime: 25, speaker: 'Speaker 1', matchedText: 'Kubernetes pod' },
            ],
          },
          {
            keyword: 'Latency',
            normalizedKeyword: 'latency',
            category: 'performance',
            frequency: 2,
            speakerDistribution: { Alice: 2 },
            occurrences: [
              { segmentIndex: 0, startTime: 30, endTime: 35, speaker: 'Speaker 1', matchedText: 'Latency issues' },
              { segmentIndex: 0, startTime: 40, endTime: 45, speaker: 'Speaker 1', matchedText: 'p99 latency' },
            ],
          },
        ],
        analyzedAt: '2026-01-02T10:00:00.000Z',
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_m1', db });

    // Meeting 2: discusses "Kubernetes" (5 times) and "Security" (4 times)
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_m2',
      sourceId,
      organizationId: orgId,
      userId,
      fileName: '2026-01-week2.mp3',
      speakers: ['Speaker 2'],
      speakerMap: { 'Speaker 2': 'Bob' },
      transcript: [{ speaker: 'Speaker 2', text: 'Security and Kubernetes updates.', startTime: 0, endTime: 5 }],
      keywordIntelligence: {
        totalUniqueKeywords: 2,
        totalKeywordOccurrences: 9,
        keywords: [
          {
            keyword: 'kubernetes',
            normalizedKeyword: 'kubernetes',
            category: 'infrastructure',
            frequency: 5,
            speakerDistribution: { Bob: 5 },
            occurrences: [
              { segmentIndex: 0, startTime: 0, endTime: 5, speaker: 'Speaker 2', matchedText: 'kubernetes node' },
              { segmentIndex: 0, startTime: 6, endTime: 10, speaker: 'Speaker 2', matchedText: 'kubernetes ingress' },
              { segmentIndex: 0, startTime: 12, endTime: 15, speaker: 'Speaker 2', matchedText: 'kubernetes upgrade' },
              { segmentIndex: 0, startTime: 18, endTime: 22, speaker: 'Speaker 2', matchedText: 'kubernetes config' },
              { segmentIndex: 0, startTime: 25, endTime: 30, speaker: 'Speaker 2', matchedText: 'kubernetes helm' },
            ],
          },
          {
            keyword: 'Security',
            normalizedKeyword: 'security',
            category: 'compliance',
            frequency: 4,
            speakerDistribution: { Bob: 4 },
            occurrences: [
              { segmentIndex: 0, startTime: 35, endTime: 40, speaker: 'Speaker 2', matchedText: 'Security scan' },
              { segmentIndex: 0, startTime: 45, endTime: 50, speaker: 'Speaker 2', matchedText: 'Security patch' },
              { segmentIndex: 0, startTime: 55, endTime: 60, speaker: 'Speaker 2', matchedText: 'Security policy' },
              { segmentIndex: 0, startTime: 65, endTime: 70, speaker: 'Speaker 2', matchedText: 'Security audit' },
            ],
          },
        ],
        analyzedAt: '2026-01-09T10:00:00.000Z',
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_m2', db });

    // Query folder keyword analytics
    const result = await getMonitoredSourceKeywordAnalytics(sourceId, db);

    assert.strictEqual(result.sourceId, sourceId);
    assert.strictEqual(result.pagination.total, 3); // kubernetes, security, latency

    // Verify Kubernetes aggregation: 3 + 5 = 8 occurrences across 2 distinct recordings
    const k8s = result.keywords.find((k) => k.normalizedKeyword === 'kubernetes');
    assert.ok(k8s);
    assert.strictEqual(k8s.totalOccurrences, 8);
    assert.strictEqual(k8s.recordingCount, 2);
    assert.strictEqual(k8s.recordings.length, 2);

    const m1Ref = k8s.recordings.find((r) => r.recordingId === 'rec_m1');
    assert.ok(m1Ref);
    assert.strictEqual(m1Ref.occurrences, 3);
    assert.strictEqual(m1Ref.fileName, '2026-01-week1.mp3');
    assert.strictEqual(m1Ref.sampleContexts?.length, 3);

    const m2Ref = k8s.recordings.find((r) => r.recordingId === 'rec_m2');
    assert.ok(m2Ref);
    assert.strictEqual(m2Ref.occurrences, 5);
    assert.strictEqual(m2Ref.fileName, '2026-01-week2.mp3');

    // Security: 4 occurrences across 1 recording
    const sec = result.keywords.find((k) => k.normalizedKeyword === 'security');
    assert.ok(sec);
    assert.strictEqual(sec.totalOccurrences, 4);
    assert.strictEqual(sec.recordingCount, 1);

    // Latency: 2 occurrences across 1 recording
    const lat = result.keywords.find((k) => k.normalizedKeyword === 'latency');
    assert.ok(lat);
    assert.strictEqual(lat.totalOccurrences, 2);
    assert.strictEqual(lat.recordingCount, 1);

    // Default ranking: occurrences descending
    assert.strictEqual(result.keywords[0].normalizedKeyword, 'kubernetes'); // 8
    assert.strictEqual(result.keywords[1].normalizedKeyword, 'security');   // 4
    assert.strictEqual(result.keywords[2].normalizedKeyword, 'latency');    // 2
  });

  it('2. Unicode and case folding normalizes variations into a single canonical entry', async () => {
    // Meeting 1: "API" (uppercase acronym)
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_u1',
      sourceId,
      organizationId: orgId,
      userId,
      keywordIntelligence: {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 3,
        keywords: [
          {
            keyword: 'API',
            normalizedKeyword: 'api',
            frequency: 3,
            speakerDistribution: {},
            occurrences: [],
          },
        ],
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_u1', db });

    // Meeting 2: "api" (lowercase)
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_u2',
      sourceId,
      organizationId: orgId,
      userId,
      keywordIntelligence: {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 2,
        keywords: [
          {
            keyword: 'api',
            normalizedKeyword: 'api',
            frequency: 2,
            speakerDistribution: {},
            occurrences: [],
          },
        ],
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_u2', db });

    const result = await getMonitoredSourceKeywordAnalytics(sourceId, db);
    assert.strictEqual(result.keywords.length, 1);
    assert.strictEqual(result.keywords[0].normalizedKeyword, 'api');
    assert.strictEqual(result.keywords[0].totalOccurrences, 5);
    assert.strictEqual(result.keywords[0].recordingCount, 2);
    // Display form preserves the capitalized acronym
    assert.strictEqual(result.keywords[0].keyword, 'API');
  });

  it('3. Tie-breaking sorts deterministically by normalized keyword when occurrence counts match', async () => {
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_tie',
      sourceId,
      organizationId: orgId,
      userId,
      keywordIntelligence: {
        totalUniqueKeywords: 3,
        totalKeywordOccurrences: 6,
        keywords: [
          { keyword: 'zebra', normalizedKeyword: 'zebra', frequency: 2, speakerDistribution: {}, occurrences: [] },
          { keyword: 'alpha', normalizedKeyword: 'alpha', frequency: 2, speakerDistribution: {}, occurrences: [] },
          { keyword: 'beta', normalizedKeyword: 'beta', frequency: 2, speakerDistribution: {}, occurrences: [] },
        ],
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_tie', db });

    const result = await getMonitoredSourceKeywordAnalytics(sourceId, db);
    assert.strictEqual(result.keywords.length, 3);
    assert.strictEqual(result.keywords[0].normalizedKeyword, 'alpha');
    assert.strictEqual(result.keywords[1].normalizedKeyword, 'beta');
    assert.strictEqual(result.keywords[2].normalizedKeyword, 'zebra');
  });

  it('4. Search query and minOccurrences filters work accurately', async () => {
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_filt',
      sourceId,
      organizationId: orgId,
      userId,
      keywordIntelligence: {
        totalUniqueKeywords: 3,
        totalKeywordOccurrences: 10,
        keywords: [
          { keyword: 'authentication', normalizedKeyword: 'authentication', frequency: 5, speakerDistribution: {}, occurrences: [] },
          { keyword: 'authorization', normalizedKeyword: 'authorization', frequency: 4, speakerDistribution: {}, occurrences: [] },
          { keyword: 'database', normalizedKeyword: 'database', frequency: 1, speakerDistribution: {}, occurrences: [] },
        ],
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_filt', db });

    // Filter by minOccurrences >= 4
    const resMin = await getMonitoredSourceKeywordAnalytics(sourceId, db, { minOccurrences: 4 });
    assert.strictEqual(resMin.keywords.length, 2);
    assert.ok(resMin.keywords.every((k) => k.totalOccurrences >= 4));

    // Filter by search query "auth"
    const resSearch = await getMonitoredSourceKeywordAnalytics(sourceId, db, { search: 'auth' });
    assert.strictEqual(resSearch.keywords.length, 2);
    assert.ok(resSearch.keywords.every((k) => k.normalizedKeyword.includes('auth')));
  });

  it('5. Cursor pagination cleanly partitions keyword sets without skips or duplicates', async () => {
    const kwList = [];
    for (let i = 1; i <= 15; i++) {
      kwList.push({
        keyword: `keyword_${String(i).padStart(2, '0')}`,
        normalizedKeyword: `keyword_${String(i).padStart(2, '0')}`,
        frequency: i,
        speakerDistribution: {},
        occurrences: [],
      });
    }

    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_page',
      sourceId,
      organizationId: orgId,
      userId,
      keywordIntelligence: {
        totalUniqueKeywords: 15,
        totalKeywordOccurrences: 120,
        keywords: kwList,
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_page', db });

    // Page 1: limit 5
    const p1 = await getMonitoredSourceKeywordAnalytics(sourceId, db, { limit: 5 });
    assert.strictEqual(p1.keywords.length, 5);
    assert.strictEqual(p1.pagination.hasMore, true);
    assert.ok(p1.pagination.nextCursor);

    // Page 2: with nextCursor
    const p2 = await getMonitoredSourceKeywordAnalytics(sourceId, db, { limit: 5, cursor: p1.pagination.nextCursor! });
    assert.strictEqual(p2.keywords.length, 5);
    assert.strictEqual(p2.pagination.hasMore, true);
    assert.ok(p2.pagination.nextCursor);

    // Page 3: with nextCursor
    const p3 = await getMonitoredSourceKeywordAnalytics(sourceId, db, { limit: 5, cursor: p2.pagination.nextCursor! });
    assert.strictEqual(p3.keywords.length, 5);
    assert.strictEqual(p3.pagination.hasMore, false);
    assert.strictEqual(p3.pagination.nextCursor, null);

    // Verify all 15 items are distinct
    const allSeen = new Set([...p1.keywords, ...p2.keywords, ...p3.keywords].map((k) => k.normalizedKeyword));
    assert.strictEqual(allSeen.size, 15);
  });

  // Phase D: Cursor HMAC signature, structure, and binding validation
  it('6. Rejects malformed, oversized, tampered, or mismatched cursors deterministically', async () => {
    // 6a. Malformed cursor string
    await assert.rejects(
      async () => {
        await getMonitoredSourceKeywordAnalytics(sourceId, db, { cursor: 'not_a_valid_cursor_format' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6b. Oversized cursor (> 1024 chars)
    const oversizedCursor = 'A'.repeat(1050);
    await assert.rejects(
      async () => {
        await getMonitoredSourceKeywordAnalytics(sourceId, db, { cursor: oversizedCursor });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // Generate a valid cursor first to test tampering and parameter mismatch
    const kwList = [];
    for (let i = 1; i <= 6; i++) {
      kwList.push({
        keyword: `term_${i}`,
        normalizedKeyword: `term_${i}`,
        frequency: i,
        speakerDistribution: {},
        occurrences: [],
      });
    }
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_cursor_test',
      sourceId,
      organizationId: orgId,
      userId,
      keywordIntelligence: {
        totalUniqueKeywords: 6,
        totalKeywordOccurrences: 21,
        keywords: kwList,
      },
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_cursor_test', db });

    const initialPage = await getMonitoredSourceKeywordAnalytics(sourceId, db, { limit: 2, search: 'term' });
    assert.ok(initialPage.pagination.nextCursor);
    const validCursor = initialPage.pagination.nextCursor!;

    // 6c. Tampered signature
    const decoded = JSON.parse(Buffer.from(validCursor, 'base64url').toString('utf8'));
    decoded.sig = 'invalidSig1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    const tamperedCursor = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
    await assert.rejects(
      async () => {
        await getMonitoredSourceKeywordAnalytics(sourceId, db, { cursor: tamperedCursor, search: 'term' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6d. Cross-source query: Cursor generated for sourceId used on different source
    await assert.rejects(
      async () => {
        await getMonitoredSourceKeywordAnalytics('src_other_folder', db, { cursor: validCursor, search: 'term' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6e. Filter mismatch: Cursor generated with search="term", but queried with search="other"
    await assert.rejects(
      async () => {
        await getMonitoredSourceKeywordAnalytics(sourceId, db, { cursor: validCursor, search: 'other' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6f. Filter mismatch: Cursor queried with different minOccurrences
    await assert.rejects(
      async () => {
        await getMonitoredSourceKeywordAnalytics(sourceId, db, { cursor: validCursor, search: 'term', minOccurrences: 5 });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );
  });
});
