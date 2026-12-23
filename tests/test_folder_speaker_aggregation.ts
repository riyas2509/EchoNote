/**
 * tests/test_folder_speaker_aggregation.ts
 *
 * Test suite for meeting speaker database and folder-wide speaker aggregation:
 * - Critical identity guarantee: "Speaker 1" in Meeting A is NOT "Speaker 1" in Meeting B
 * - Preserving meeting-local speaker display names and diarization keys
 * - Meeting-specific appearance statistics (occurrence counts, timestamps)
 * - Filtering by search query (displayName, diarizationKey) and recordingId
 * - Updating speakerMap during reprocessing updates the contribution
 * - Deterministic sorting and cursor pagination
 * - Speaker cursor HMAC signature and filter binding validation (Phase D verification)
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  indexPublishedRecordingIntelligence,
  getMonitoredSourceSpeakerAnalytics,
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

describe('Folder Intelligence — Speaker Database & Aggregation', () => {
  let db: MockFirestore;
  const sourceId = 'src_team_standups';
  const orgId = 'org_enterprise';
  const userId = 'usr_manager';

  beforeEach(() => {
    setFolderIntelligenceCursorSecretForTesting('test_cursor_secret_key_minimum_32_chars_long!!');
    db = new MockFirestore();

    const source: MonitoredSourceRecord = {
      id: sourceId,
      organizationId: orgId,
      userId,
      folderId: 'gdrive_standups_folder',
      displayName: 'Team Standups',
      status: 'active',
      sourceType: 'google_drive',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    db.docs.set(`monitoredSources/${sourceId}`, source);
  });

  it('1. CRITICAL: Same diarization label ("Speaker 1") across two meetings remains strictly separate entities', async () => {
    // Meeting A: "Speaker 1" is named "Alice"
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_meeting_A',
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'meeting_A.mp3',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Alice' },
      transcript: [
        { speaker: 'Speaker 1', text: 'Hello from meeting A.', startTime: 0, endTime: 10 },
      ],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_meeting_A', db });

    // Meeting B: "Speaker 1" is named "David" (completely different human!)
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_meeting_B',
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'meeting_B.mp3',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'David' },
      transcript: [
        { speaker: 'Speaker 1', text: 'Greetings from meeting B.', startTime: 0, endTime: 15 },
      ],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_meeting_B', db });

    const result = await getMonitoredSourceSpeakerAnalytics(sourceId, db);

    // They must be 2 distinct speaker entries
    assert.strictEqual(result.speakers.length, 2);

    const alice = result.speakers.find((s) => s.displayName === 'Alice');
    assert.ok(alice);
    assert.strictEqual(alice.speakerId, 'rec_meeting_A:Speaker 1');
    assert.strictEqual(alice.recordingId, 'rec_meeting_A');
    assert.strictEqual(alice.diarizationKey, 'Speaker 1');
    assert.strictEqual(alice.isCustomName, true);

    const david = result.speakers.find((s) => s.displayName === 'David');
    assert.ok(david);
    assert.strictEqual(david.speakerId, 'rec_meeting_B:Speaker 1');
    assert.strictEqual(david.recordingId, 'rec_meeting_B');
    assert.strictEqual(david.diarizationKey, 'Speaker 1');
    assert.strictEqual(david.isCustomName, true);
  });

  it('2. Distinguishes custom assigned speaker names from fallback diarization labels', async () => {
    const recId = 'rec_custom_vs_raw';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'custom_vs_raw.mp3',
      speakers: ['Speaker 1', 'Speaker 2'],
      speakerMap: { 'Speaker 1': 'Elena' }, // Speaker 2 left unassigned
      transcript: [
        { speaker: 'Speaker 1', text: 'Hi', startTime: 0, endTime: 2 },
        { speaker: 'Speaker 2', text: 'Hey there', startTime: 2, endTime: 5 },
      ],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    const result = await getMonitoredSourceSpeakerAnalytics(sourceId, db);
    assert.strictEqual(result.speakers.length, 2);

    const spk1 = result.speakers.find((s) => s.diarizationKey === 'Speaker 1');
    assert.ok(spk1);
    assert.strictEqual(spk1.displayName, 'Elena');
    assert.strictEqual(spk1.isCustomName, true);

    const spk2 = result.speakers.find((s) => s.diarizationKey === 'Speaker 2');
    assert.ok(spk2);
    assert.strictEqual(spk2.displayName, 'Speaker 2');
    assert.strictEqual(spk2.isCustomName, false);
  });

  it('3. Updating speakerMap during reprocessing updates the meeting speaker database', async () => {
    const recId = 'rec_rename_test';
    seedPublishedRecordingFixture(db, {
      recordingId: recId,
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'rename_test.mp3',
      speakers: ['Speaker 1'],
      speakerMap: {}, // Initially unassigned
      transcript: [{ speaker: 'Speaker 1', text: 'Initial utterance.', startTime: 0, endTime: 10 }],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    let result = await getMonitoredSourceSpeakerAnalytics(sourceId, db);
    assert.strictEqual(result.speakers[0].displayName, 'Speaker 1');
    assert.strictEqual(result.speakers[0].isCustomName, false);

    // User updates speakerMap on the recording
    const rec = db.docs.get(`recordings/${recId}`);
    rec.speakerMap = { 'Speaker 1': 'Frank Renamed' };
    db.docs.set(`recordings/${recId}`, rec);

    // Re-index
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });

    result = await getMonitoredSourceSpeakerAnalytics(sourceId, db);
    assert.strictEqual(result.speakers[0].displayName, 'Frank Renamed');
    assert.strictEqual(result.speakers[0].isCustomName, true);
  });

  it('4. Filters speakers by search query and by specific recordingId', async () => {
    // Meeting 1
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_f1',
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'f1.mp3',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Samantha Jones' },
      transcript: [{ speaker: 'Speaker 1', text: 'Hello', startTime: 0, endTime: 5 }],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_f1', db });

    // Meeting 2
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_f2',
      sourceId,
      organizationId: orgId,
      userId,
      fileName: 'f2.mp3',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Samuel Smith' },
      transcript: [{ speaker: 'Speaker 1', text: 'Hi', startTime: 0, endTime: 5 }],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_f2', db });

    // Search query "Jones"
    const resSearch = await getMonitoredSourceSpeakerAnalytics(sourceId, db, { search: 'Jones' });
    assert.strictEqual(resSearch.speakers.length, 1);
    assert.strictEqual(resSearch.speakers[0].displayName, 'Samantha Jones');

    // Filter by recordingId "rec_f2"
    const resRec = await getMonitoredSourceSpeakerAnalytics(sourceId, db, { recordingId: 'rec_f2' });
    assert.strictEqual(resRec.speakers.length, 1);
    assert.strictEqual(resRec.speakers[0].displayName, 'Samuel Smith');
  });

  it('5. Paginated speaker database maintains deterministic ordering', async () => {
    for (let i = 1; i <= 6; i++) {
      const recId = `rec_speaker_page_${i}`;
      seedPublishedRecordingFixture(db, {
        recordingId: recId,
        sourceId,
        organizationId: orgId,
        userId,
        fileName: `file_${i}.mp3`,
        speakers: ['Speaker 1'],
        speakerMap: { 'Speaker 1': `User ${String(i).padStart(2, '0')}` },
        transcript: [{ speaker: 'Speaker 1', text: 'Speech', startTime: 0, endTime: 5 }],
      });
      await indexPublishedRecordingIntelligence({ sourceId, recordingId: recId, db });
    }

    const p1 = await getMonitoredSourceSpeakerAnalytics(sourceId, db, { limit: 3 });
    assert.strictEqual(p1.speakers.length, 3);
    assert.strictEqual(p1.pagination.hasMore, true);
    assert.ok(p1.pagination.nextCursor);

    const p2 = await getMonitoredSourceSpeakerAnalytics(sourceId, db, { limit: 3, cursor: p1.pagination.nextCursor! });
    assert.strictEqual(p2.speakers.length, 3);
    assert.strictEqual(p2.pagination.hasMore, false);

    const allSpeakerIds = new Set([...p1.speakers, ...p2.speakers].map((s) => s.speakerId));
    assert.strictEqual(allSpeakerIds.size, 6);
  });

  // Phase D: Speaker cursor validation
  it('6. Rejects malformed, oversized, tampered, or mismatched speaker cursors deterministically', async () => {
    // 6a. Malformed cursor
    await assert.rejects(
      async () => {
        await getMonitoredSourceSpeakerAnalytics(sourceId, db, { cursor: 'invalid_speaker_cursor' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6b. Oversized cursor (> 1024 chars)
    const oversized = 'B'.repeat(1050);
    await assert.rejects(
      async () => {
        await getMonitoredSourceSpeakerAnalytics(sourceId, db, { cursor: oversized });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // Seed data to generate valid cursor
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_spk_cur_1',
      sourceId,
      organizationId: orgId,
      userId,
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Alice Speaker' },
      transcript: [{ speaker: 'Speaker 1', text: 'Talk', startTime: 0, endTime: 5 }],
    });
    seedPublishedRecordingFixture(db, {
      recordingId: 'rec_spk_cur_2',
      sourceId,
      organizationId: orgId,
      userId,
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Bob Speaker' },
      transcript: [{ speaker: 'Speaker 1', text: 'Talk 2', startTime: 0, endTime: 5 }],
    });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_spk_cur_1', db });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_spk_cur_2', db });

    const p1 = await getMonitoredSourceSpeakerAnalytics(sourceId, db, { limit: 1, search: 'Speaker' });
    assert.ok(p1.pagination.nextCursor);
    const validCursor = p1.pagination.nextCursor!;

    // 6c. Tampered signature
    const decoded = JSON.parse(Buffer.from(validCursor, 'base64url').toString('utf8'));
    decoded.sig = 'invalidSig1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    const tampered = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
    await assert.rejects(
      async () => {
        await getMonitoredSourceSpeakerAnalytics(sourceId, db, { cursor: tampered, search: 'Speaker' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6d. Cross-source query
    await assert.rejects(
      async () => {
        await getMonitoredSourceSpeakerAnalytics('src_other_team', db, { cursor: validCursor, search: 'Speaker' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );

    // 6e. Query parameter mismatch (search differs)
    await assert.rejects(
      async () => {
        await getMonitoredSourceSpeakerAnalytics(sourceId, db, { cursor: validCursor, search: 'Different' });
      },
      (err: any) => {
        assert.strictEqual(err.code, 'INVALID_CURSOR');
        return true;
      }
    );
  });
});
