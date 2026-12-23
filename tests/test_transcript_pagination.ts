import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  MAX_TRANSCRIPT_PAGE_SIZE,
  TranscriptPaginationError,
  decodeAndValidateTranscriptCursor,
  encodeTranscriptCursor,
  getPaginatedTranscript,
  loadAllTranscriptSegmentsForExport,
  type TranscriptChunkReader,
} from '../lib/transcriptPaginationService';
import { registerTranscriptPaginationRoutes } from '../lib/transcriptPaginationRoutes';
import {
  createInitialVersionedSegments,
  splitSegmentsIntoChunks,
} from '../lib/transcriptChunkService';
import {
  TranscriptRequestGuard,
  loadExportTranscriptSegments,
  mergeTranscriptSegments,
} from '../lib/transcriptClient';
import type {
  AudioToTextRecord,
  TranscriptChunkDocument,
  TranscriptSegment,
  TranscriptVersionMetadata,
} from '../types';

const SECRET = 'test-cursor-fixture-'.padEnd(36, 'a');

class MockChunkReader implements TranscriptChunkReader {
  versions = new Map<string, TranscriptVersionMetadata>();
  chunks = new Map<string, TranscriptChunkDocument>();
  chunkReadCalls: Array<{ recordingId: string; version: number; chunkIndex: number }> = [];

  seed(
    recordingId: string,
    version: number,
    segments: TranscriptSegment[],
    maxSegmentsPerChunk = 3
  ) {
    const versioned = createInitialVersionedSegments(segments);
    const chunkDocs = splitSegmentsIntoChunks(recordingId, version, versioned, {
      maxSegmentsPerChunk,
    });
    const meta: TranscriptVersionMetadata = {
      version,
      recordingId,
      userId: 'user-1',
      storageMode: 'chunked_v2',
      segmentCount: versioned.length,
      chunkCount: chunkDocs.length,
      totalBytes: chunkDocs.reduce((acc, c) => acc + c.byteLength, 0),
      createdAt: '2026-05-01T00:00:00.000Z',
    };
    this.versions.set(`${recordingId}:${version}`, meta);
    for (const c of chunkDocs) {
      this.chunks.set(`${recordingId}:${version}:${c.chunkIndex}`, c);
    }
    return { meta, chunkDocs, versioned };
  }

  async getVersionMetadata(recordingId: string, version: number) {
    return this.versions.get(`${recordingId}:${version}`) ?? null;
  }

  async getChunk(recordingId: string, version: number, chunkIndex: number) {
    this.chunkReadCalls.push({ recordingId, version, chunkIndex });
    return this.chunks.get(`${recordingId}:${version}:${chunkIndex}`) ?? null;
  }
}

function makeSegments(count: number): TranscriptSegment[] {
  return Array.from({ length: count }, (_, i) => ({
    speaker: `Speaker ${(i % 2) + 1}`,
    text: `Segment ${i}`,
    startTime: i * 5,
    endTime: i * 5 + 4,
  }));
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

async function run() {
  console.log('Running Step 2.1.4 Transcript Pagination & UI Integration Tests...');

  await test('1, 2, 3, 19. First-page, subsequent-page, chunk-boundary ordering, and no full-transcript fetch', async () => {
    const reader = new MockChunkReader();
    const { versioned } = reader.seed('rec-1', 1, makeSegments(10), 3); // chunks: 0(3), 1(3), 2(3), 3(1)
    const rec = {
      id: 'rec-1',
      activeTranscriptVersion: 1,
      transcriptStorageMode: 'chunked_v2' as const,
      transcript: [],
    };

    const p1 = await getPaginatedTranscript({
      recording: rec,
      chunkReader: reader,
      pageSize: 4,
      cursorSecret: SECRET,
    });
    assert.equal(p1.segments.length, 4);
    assert.equal(p1.hasMore, true);
    assert.ok(p1.nextCursor);
    // Only chunks 0 and 1 should have been read for 4 items (max 3/chunk), NOT chunks 2 or 3
    assert.deepEqual(
      reader.chunkReadCalls.map((c) => c.chunkIndex),
      [0, 1]
    );

    const p2 = await getPaginatedTranscript({
      recording: rec,
      chunkReader: reader,
      cursor: p1.nextCursor!,
      pageSize: 4,
      cursorSecret: SECRET,
    });
    assert.equal(p2.segments.length, 4);
    assert.equal(p2.hasMore, true);

    const p3 = await getPaginatedTranscript({
      recording: rec,
      chunkReader: reader,
      cursor: p2.nextCursor!,
      pageSize: 4,
      cursorSecret: SECRET,
    });
    assert.equal(p3.segments.length, 2);
    assert.equal(p3.hasMore, false);
    assert.equal(p3.nextCursor, null);

    assert.deepEqual([...p1.segments, ...p2.segments, ...p3.segments], versioned);
  });

  await test('4 & 5. Stable cursor generation, validation, and tampered cursor rejection', () => {
    const cursor = encodeTranscriptCursor(
      {
        recordingId: 'rec-1',
        version: 2,
        chunkIndex: 1,
        segmentOffset: 2,
        mode: 'versioned_chunks',
      },
      SECRET
    );
    const decoded = decodeAndValidateTranscriptCursor({
      cursor,
      expectedRecordingId: 'rec-1',
      expectedVersion: 2,
      expectedMode: 'versioned_chunks',
      cursorSecret: SECRET,
    });
    assert.equal(decoded.chunkIndex, 1);
    assert.equal(decoded.segmentOffset, 2);

    assert.throws(
      () =>
        decodeAndValidateTranscriptCursor({
          cursor,
          expectedRecordingId: 'rec-other',
          expectedVersion: 2,
          expectedMode: 'versioned_chunks',
          cursorSecret: SECRET,
        }),
      (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'TAMPERED_CURSOR'
    );

    const tampered = cursor.slice(0, -2) + 'xx';
    assert.throws(
      () =>
        decodeAndValidateTranscriptCursor({
          cursor: tampered,
          expectedRecordingId: 'rec-1',
          expectedVersion: 2,
          expectedMode: 'versioned_chunks',
          cursorSecret: SECRET,
        }),
      (e: unknown) => e instanceof TranscriptPaginationError
    );
  });

  await test('6. Invalid and missing transcript version handling (never silently substitutes another version)', async () => {
    const reader = new MockChunkReader();
    reader.seed('rec-1', 1, makeSegments(3));
    const rec = {
      id: 'rec-1',
      activeTranscriptVersion: 1,
      transcriptStorageMode: 'chunked_v2' as const,
      transcript: [],
    };

    await assert.rejects(
      () =>
        getPaginatedTranscript({
          recording: rec,
          chunkReader: reader,
          requestedVersion: 0,
          cursorSecret: SECRET,
        }),
      (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'INVALID_VERSION'
    );

    await assert.rejects(
      () =>
        getPaginatedTranscript({
          recording: rec,
          chunkReader: reader,
          requestedVersion: 99,
          cursorSecret: SECRET,
        }),
      (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'VERSION_NOT_FOUND'
    );
  });

  await test('7 & 8. Empty transcript handling and legacy inline fallback', async () => {
    const reader = new MockChunkReader();
    const emptyPage = await getPaginatedTranscript({
      recording: { id: 'rec-empty', transcript: [] },
      chunkReader: reader,
      cursorSecret: SECRET,
    });
    assert.equal(emptyPage.source, 'legacy_inline');
    assert.deepEqual(emptyPage.segments, []);
    assert.equal(emptyPage.hasMore, false);

    const legacyRec = {
      id: 'rec-legacy',
      transcriptStorageMode: 'inline_v1' as const,
      transcript: makeSegments(5),
    };
    const p1 = await getPaginatedTranscript({
      recording: legacyRec,
      chunkReader: reader,
      pageSize: 3,
      cursorSecret: SECRET,
    });
    const p2 = await getPaginatedTranscript({
      recording: legacyRec,
      chunkReader: reader,
      cursor: p1.nextCursor!,
      pageSize: 3,
      cursorSecret: SECRET,
    });
    assert.equal(p1.source, 'legacy_inline');
    assert.equal(p1.segments.length, 3);
    assert.equal(p2.segments.length, 2);
    assert.equal(p2.hasMore, false);
  });

  await test('9. Missing chunk handling fails explicitly', async () => {
    const reader = new MockChunkReader();
    reader.seed('rec-1', 1, makeSegments(6), 3);
    reader.chunks.delete('rec-1:1:1');
    await assert.rejects(
      () =>
        getPaginatedTranscript({
          recording: {
            id: 'rec-1',
            activeTranscriptVersion: 1,
            transcriptStorageMode: 'chunked_v2',
            transcript: [],
          },
          chunkReader: reader,
          pageSize: 5,
          cursorSecret: SECRET,
        }),
      (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'MISSING_CHUNK'
    );
  });

  await test('10. Duplicate-page/retry behaviour deduplicates segments by segmentId', () => {
    const segs = createInitialVersionedSegments(makeSegments(4));
    const afterP1 = mergeTranscriptSegments([], segs.slice(0, 2));
    const afterRetryP1 = mergeTranscriptSegments(afterP1, segs.slice(0, 2));
    const afterP2 = mergeTranscriptSegments(afterRetryP1, segs.slice(2, 4));
    assert.equal(afterRetryP1.length, 2);
    assert.deepEqual(afterP2, segs);
  });

  await test('11 & 12. Express route enforces authentication, VIEW authorization, and cross-tenant rejection', async () => {
    const reader = new MockChunkReader();
    reader.seed('rec-org1', 1, makeSegments(3));

    const app = express();
    registerTranscriptPaginationRoutes({
      app,
      requireAuth: (req: any, res, next) => {
        const uid = req.headers['x-test-uid'];
        const org = req.headers['x-test-org'];
        if (!uid) return res.status(401).json({ error: 'Unauthorized' });
        req.user = { uid: String(uid), orgId: org ? String(org) : undefined };
        next();
      },
      authorizeRecordingAccess: async (user, recordingId) => {
        if (recordingId !== 'rec-org1') return { authorized: false, status: 404, message: 'Not found' };
        if (user.orgId !== 'org-1') return { authorized: false, status: 403, message: 'Cross-tenant denied' };
        return {
          authorized: true,
          status: 200,
          record: {
            id: 'rec-org1',
            activeTranscriptVersion: 1,
            transcriptStorageMode: 'chunked_v2',
            transcript: [],
          },
        };
      },
      db: {} as any,
      chunkReaderOverride: reader,
      cursorSecret: SECRET,
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;

    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/api/recordings/rec-org1/transcript`);
      assert.equal(unauth.status, 401);

      const crossTenant = await fetch(`http://127.0.0.1:${port}/api/recordings/rec-org1/transcript`, {
        headers: { 'x-test-uid': 'u2', 'x-test-org': 'org-2' },
      });
      assert.equal(crossTenant.status, 403);

      const okRes = await fetch(`http://127.0.0.1:${port}/api/recordings/rec-org1/transcript`, {
        headers: { 'x-test-uid': 'u1', 'x-test-org': 'org-1' },
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { segments: unknown[]; version: number };
      assert.equal(body.version, 1);
      assert.equal(body.segments.length, 3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await test('13. TranscriptRequestGuard rejects stale responses on recording or account switch', () => {
    const guard = new TranscriptRequestGuard();
    const reqA = guard.beginRequest('rec-1', 'acct-1');
    assert.equal(guard.isCurrent(reqA.token, reqA.key), true);

    // Switch recording
    const reqB = guard.beginRequest('rec-2', 'acct-1');
    assert.equal(guard.isCurrent(reqA.token, reqA.key), false);
    assert.equal(guard.isCurrent(reqB.token, reqB.key), true);

    // Switch account
    const reqC = guard.beginRequest('rec-2', 'acct-2');
    assert.equal(guard.isCurrent(reqB.token, reqB.key), false);
    assert.equal(guard.isCurrent(reqC.token, reqC.key), true);
  });

  await test('14, 15, 16, 17, 20. Speaker mapping, timestamps, bookmarks, multilingual text, and bounded exports', async () => {
    const reader = new MockChunkReader();
    const multilingual: TranscriptSegment[] = [
      { speaker: 'Speaker 1', text: 'こんにちは世界', startTime: 0, endTime: 3 },
      { speaker: 'Speaker 2', text: 'مرحبا بالعالم', startTime: 3, endTime: 7 },
      { speaker: 'Speaker 1', text: 'Café résumé naïve', startTime: 7, endTime: 10 },
    ];
    reader.seed('rec-ml', 1, multilingual, 2);

    const record: AudioToTextRecord = {
      id: 'rec-ml',
      userId: 'u1',
      date: '2026-05-01T00:00:00.000Z',
      fileName: 'ml.webm',
      sourceType: 'recorded',
      status: 'completed',
      readStatus: 'read',
      bookmarks: [{ id: 'bm-1', segmentIndex: 1, speaker: 'Speaker 2', text: 'مرحبا بالعالم', userName: 'Alice', timestamp: 1 }],
      ownerEmail: 'u1@example.com',
      speakerMap: { 'Speaker 1': 'Alice', 'Speaker 2': 'Tariq' },
      collaborators: [],
      group: 'General',
      transcript: [],
      activeTranscriptVersion: 1,
      transcriptStorageMode: 'chunked_v2',
    };

    const exported = await loadExportTranscriptSegments({
      record,
      pageSize: 2,
      fetcher: async (input) => {
        const url = new URL(String(input), 'http://localhost');
        const cursor = url.searchParams.get('cursor') ?? undefined;
        const limit = Number(url.searchParams.get('limit') ?? 50);
        const page = await getPaginatedTranscript({
          recording: record,
          chunkReader: reader,
          requestedVersion: 1,
          cursor,
          pageSize: limit,
          cursorSecret: SECRET,
        });
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    assert.equal(exported.length, 3);
    assert.equal(exported[0].speaker, 'Alice');
    assert.equal(exported[0].text, 'こんにちは世界');
    assert.equal(exported[1].speaker, 'Tariq');
    assert.equal(exported[1].text, 'مرحبا بالعالم');
    assert.equal(exported[1].isBookmarked, true);
    assert.equal(exported[2].startTime, 7);

    // Bounded export refusal when maxPages is exceeded
    await assert.rejects(() =>
      loadAllTranscriptSegmentsForExport({
        recording: record,
        chunkReader: reader,
        pageSize: 1,
        maxPages: 2,
        cursorSecret: SECRET,
      })
    );
  });

  await test('18. Bounded page-size enforcement rejects out-of-range page sizes', async () => {
    const reader = new MockChunkReader();
    await assert.rejects(
      () =>
        getPaginatedTranscript({
          recording: { id: 'rec-1', transcript: [] },
          chunkReader: reader,
          pageSize: MAX_TRANSCRIPT_PAGE_SIZE + 1,
          cursorSecret: SECRET,
        }),
      (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'INVALID_PAGE_SIZE'
    );
  });

  await test('21. Step 2.1.4A: Missing or empty signing secret fails closed without issuing/accepting unsigned cursors', async () => {
    const reader = new MockChunkReader();
    reader.seed('rec-1', 1, makeSegments(5), 2);

    assert.throws(
      () =>
        encodeTranscriptCursor(
          { recordingId: 'rec-1', version: 1, chunkIndex: 0, segmentOffset: 2, mode: 'versioned_chunks' },
          ''
        ),
      (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'CURSOR_SECRET_UNAVAILABLE'
    );

    await assert.rejects(
      () =>
        getPaginatedTranscript({
          recording: {
            id: 'rec-1',
            activeTranscriptVersion: 1,
            transcriptStorageMode: 'chunked_v2',
            transcript: [],
          },
          chunkReader: reader,
          cursorSecret: '   ',
        }),
      (e: unknown) =>
        e instanceof TranscriptPaginationError &&
        e.code === 'CURSOR_SECRET_UNAVAILABLE' &&
        e.status === 500
    );

    // Route-level fail-closed check when secret is empty
    const app = express();
    registerTranscriptPaginationRoutes({
      app,
      requireAuth: (req: any, _res, next) => {
        req.user = { uid: 'u1', orgId: 'org-1' };
        next();
      },
      authorizeRecordingAccess: async () => ({
        authorized: true,
        status: 200,
        record: { id: 'rec-1', activeTranscriptVersion: 1, transcriptStorageMode: 'chunked_v2', transcript: [] },
      }),
      db: {} as any,
      chunkReaderOverride: reader,
      cursorSecret: '',
    });

    // Verify single unambiguous route registration
    const routerStack = ((app as any)._router?.stack ?? (app as any).router?.stack ?? []) as Array<{
      route?: { path?: string; methods?: Record<string, boolean> };
    }>;
    const transcriptRoutes = routerStack.filter(
      (layer) => layer.route?.path === '/api/recordings/:id/transcript' || layer.route?.path === '/api/recordings/:recordingId/transcript'
    );
    assert.equal(transcriptRoutes.length, 1);
    assert.equal(transcriptRoutes[0].route?.path, '/api/recordings/:id/transcript');

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/recordings/rec-1/transcript`);
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, 'CURSOR_SECRET_UNAVAILABLE');
      assert.equal(body.message.includes('TRANSCRIPT_CURSOR_SECRET'), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await test('22. Step 2.1.4A: Tampered payload fields (chunkIndex, segmentOffset, recordingId, version, mode), unsigned cursors, and truncated signatures are rejected', () => {
    const valid = encodeTranscriptCursor(
      { recordingId: 'rec-1', version: 2, chunkIndex: 1, segmentOffset: 2, mode: 'versioned_chunks' },
      SECRET
    );
    const parsed = JSON.parse(Buffer.from(valid, 'base64url').toString('utf8'));

    const tamperCases = [
      { ...parsed, chunkIndex: 99 },
      { ...parsed, segmentOffset: 99 },
      { ...parsed, recordingId: 'rec-2' },
      { ...parsed, version: 3 },
      { ...parsed, mode: 'legacy_inline' },
      { ...parsed, sig: parsed.sig.slice(0, -4) },
      { recordingId: 'rec-1', version: 2, chunkIndex: 1, segmentOffset: 2, mode: 'versioned_chunks' }, // unsigned
    ];

    for (const badObj of tamperCases) {
      const badCursor = Buffer.from(JSON.stringify(badObj), 'utf8').toString('base64url');
      assert.throws(
        () =>
          decodeAndValidateTranscriptCursor({
            cursor: badCursor,
            expectedRecordingId: 'rec-1',
            expectedVersion: 2,
            expectedMode: 'versioned_chunks',
            cursorSecret: SECRET,
          }),
        (e: unknown) => e instanceof TranscriptPaginationError && e.code === 'TAMPERED_CURSOR'
      );
    }
  });

  console.log(`All ${passed} Step 2.1.4 / 2.1.4A test blocks passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
