import assert from 'node:assert/strict';
import {
  MAX_CHUNK_BYTES,
  MAX_LEGACY_INLINE_BYTES,
  MAX_LEGACY_INLINE_SEGMENTS,
  MAX_SEGMENTS_PER_CHUNK,
  TranscriptChunkError,
  buildLegacyInlineProjection,
  createInitialVersionedSegments,
  generateSegmentId,
  getSerializedUtf8ByteLength,
  resolveLegacySegmentsWithSyntheticIds,
  resolveTranscriptForRead,
  splitSegmentsIntoChunks,
  synthesizeLegacySegmentId,
  validateTranscriptChunks,
  validateTranslationAlignment,
  validateVersionedSegments,
} from '../lib/transcriptChunkService';
import type {
  TranscriptChunkDocument,
  TranscriptSegment,
  TranslationSegment,
  VersionedTranscriptSegment,
} from '../types';

function makeLegacySegments(count: number, textSize = 32): TranscriptSegment[] {
  const pad = 'a'.repeat(textSize);
  return Array.from({ length: count }, (_, i) => ({
    speaker: `Speaker ${(i % 3) + 1}`,
    text: `Segment ${i} ${pad}`,
    startTime: i * 2,
    endTime: i * 2 + 1.5,
  }));
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running Step 2.1.1 Transcript Chunk Service Tests...');

test('1. generateSegmentId produces unique UUIDv4-formatted identifiers', () => {
  const ids = new Set<string>();
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  for (let i = 0; i < 50; i++) {
    const id = generateSegmentId();
    assert.match(id, uuidRegex);
    assert.equal(ids.has(id), false);
    ids.add(id);
  }
});

test('2. createInitialVersionedSegments assigns segmentIds and preserves fields', () => {
  const legacy = makeLegacySegments(3);
  const versioned = createInitialVersionedSegments(legacy);
  assert.equal(versioned.length, 3);
  const ids = new Set(versioned.map((s) => s.segmentId));
  assert.equal(ids.size, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(versioned[i].speaker, legacy[i].speaker);
    assert.equal(versioned[i].text, legacy[i].text);
    assert.equal(versioned[i].startTime, legacy[i].startTime);
    assert.equal(versioned[i].endTime, legacy[i].endTime);
    assert.equal(legacy[i].segmentId, undefined);
  }
});

test('3. synthesizeLegacySegmentId and resolveLegacySegmentsWithSyntheticIds are deterministic and non-mutating', () => {
  const legacy = makeLegacySegments(2);
  const snapshot = JSON.stringify(legacy);

  const idA1 = synthesizeLegacySegmentId('rec-1', 0, legacy[0]);
  const idA2 = synthesizeLegacySegmentId('rec-1', 0, legacy[0]);
  const idB = synthesizeLegacySegmentId('rec-2', 0, legacy[0]);
  assert.equal(idA1, idA2);
  assert.notEqual(idA1, idB);

  const resolved1 = resolveLegacySegmentsWithSyntheticIds('rec-1', legacy);
  const resolved2 = resolveLegacySegmentsWithSyntheticIds('rec-1', legacy);
  assert.deepEqual(resolved1, resolved2);
  assert.equal(JSON.stringify(legacy), snapshot);
});

test('4. splitSegmentsIntoChunks enforces MAX_SEGMENTS_PER_CHUNK (200)', () => {
  const versioned = createInitialVersionedSegments(makeLegacySegments(450, 10));
  const chunks = splitSegmentsIntoChunks('rec-1', 1, versioned);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].segmentCount, MAX_SEGMENTS_PER_CHUNK);
  assert.equal(chunks[1].segmentCount, MAX_SEGMENTS_PER_CHUNK);
  assert.equal(chunks[2].segmentCount, 50);
  assert.deepEqual(
    chunks.map((c) => c.chunkIndex),
    [0, 1, 2]
  );
});

test('5. splitSegmentsIntoChunks enforces MAX_CHUNK_BYTES (256 KiB)', () => {
  // Each segment ~20 KB -> ~12 segments per 256 KiB chunk
  const versioned = createInitialVersionedSegments(makeLegacySegments(30, 20_000));
  const chunks = splitSegmentsIntoChunks('rec-1', 1, versioned);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.byteLength <= MAX_CHUNK_BYTES);
    assert.ok(getSerializedUtf8ByteLength(chunk.segments) <= MAX_CHUNK_BYTES);
  }
  const flattened = chunks.flatMap((c) => c.segments);
  assert.equal(flattened.length, 30);
});

test('6. splitSegmentsIntoChunks preserves order, speakers, timestamps, and lineage', () => {
  const segs: VersionedTranscriptSegment[] = [
    {
      segmentId: 'seg-1',
      speaker: 'Alice',
      text: 'First',
      startTime: 0,
      endTime: 1,
      derivedFrom: ['old-0'],
    },
    {
      segmentId: 'seg-2',
      speaker: 'Bob',
      text: 'Second',
      startTime: 1.5,
      endTime: 3,
      supersededBy: ['seg-2a'],
    },
  ];
  const chunks = splitSegmentsIntoChunks('rec-1', 2, segs);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].startSegmentId, 'seg-1');
  assert.equal(chunks[0].endSegmentId, 'seg-2');
  assert.equal(chunks[0].startTime, 0);
  assert.equal(chunks[0].endTime, 3);
  assert.deepEqual(chunks[0].segments, segs);
});

test('7. splitSegmentsIntoChunks rejects oversized single segment explicitly without truncation', () => {
  const oversized = createInitialVersionedSegments(
    makeLegacySegments(1, MAX_CHUNK_BYTES + 1024)
  );
  assert.throws(
    () => splitSegmentsIntoChunks('rec-1', 1, oversized),
    (err: unknown) =>
      err instanceof TranscriptChunkError && err.code === 'SEGMENT_TOO_LARGE'
  );
});

test('8. validateVersionedSegments catches invalid IDs, duplicates, speakers, timestamps, and ordering', () => {
  const badSegments: VersionedTranscriptSegment[] = [
    { segmentId: '', speaker: '', text: 'a', startTime: -1, endTime: -2 },
    { segmentId: 'dup', speaker: 'S1', text: 'b', startTime: 10, endTime: 12 },
    { segmentId: 'dup', speaker: 'S1', text: 'c', startTime: 5, endTime: 6 },
  ];
  const res = validateVersionedSegments(badSegments);
  assert.equal(res.valid, false);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has('INVALID_SEGMENT_ID'));
  assert.ok(codes.has('INVALID_SPEAKER'));
  assert.ok(codes.has('INVALID_TIMESTAMPS'));
  assert.ok(codes.has('DUPLICATE_SEGMENT_ID'));
  assert.ok(codes.has('NON_MONOTONIC_TIMESTAMPS'));
});

test('9. validateTranscriptChunks validates valid chunks and detects chunk-level violations', () => {
  const versioned = createInitialVersionedSegments(makeLegacySegments(5));
  const validChunks = splitSegmentsIntoChunks('rec-1', 1, versioned);
  assert.equal(validateTranscriptChunks(validChunks).valid, true);

  const badChunks: TranscriptChunkDocument[] = [
    {
      ...validChunks[0],
      chunkIndex: 2, // non-contiguous
      segments: [], // empty
    },
  ];
  const res = validateTranscriptChunks(badChunks);
  assert.equal(res.valid, false);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has('INVALID_CHUNK_INDEX'));
  assert.ok(codes.has('EMPTY_CHUNKS'));
});

test('10. buildLegacyInlineProjection returns dual_v1_v2 when within 400 segments and 200 KiB', () => {
  const versioned = createInitialVersionedSegments(makeLegacySegments(50, 20));
  const proj = buildLegacyInlineProjection(versioned);
  assert.equal(proj.storageMode, 'dual_v1_v2');
  assert.equal(proj.segmentCount, 50);
  assert.ok(proj.byteLength <= MAX_LEGACY_INLINE_BYTES);
  assert.equal(proj.inlineTranscript?.length, 50);
});

test('11. buildLegacyInlineProjection returns chunked_v2 with no inlineTranscript when > 400 segments', () => {
  const versioned = createInitialVersionedSegments(
    makeLegacySegments(MAX_LEGACY_INLINE_SEGMENTS + 1, 5)
  );
  const proj = buildLegacyInlineProjection(versioned);
  assert.equal(proj.storageMode, 'chunked_v2');
  assert.equal(proj.inlineTranscript, undefined);
  assert.equal(proj.segmentCount, MAX_LEGACY_INLINE_SEGMENTS + 1);
});

test('12. buildLegacyInlineProjection returns chunked_v2 with no inlineTranscript when > 200 KiB', () => {
  const versioned = createInitialVersionedSegments(makeLegacySegments(20, 12_000));
  const proj = buildLegacyInlineProjection(versioned);
  assert.ok(proj.segmentCount <= MAX_LEGACY_INLINE_SEGMENTS);
  assert.ok(proj.byteLength > MAX_LEGACY_INLINE_BYTES);
  assert.equal(proj.storageMode, 'chunked_v2');
  assert.equal(proj.inlineTranscript, undefined);
});

test('13. resolveTranscriptForRead prefers versioned chunks matching activeTranscriptVersion in chunkIndex order', () => {
  const v2Segments = createInitialVersionedSegments(makeLegacySegments(4));
  const v2Chunks = splitSegmentsIntoChunks('rec-1', 2, v2Segments, {
    maxSegmentsPerChunk: 2,
  });
  // Reverse chunk order and include a stale v1 chunk
  const v1Chunks = splitSegmentsIntoChunks(
    'rec-1',
    1,
    createInitialVersionedSegments(makeLegacySegments(1))
  );
  const resolved = resolveTranscriptForRead({
    recording: {
      id: 'rec-1',
      activeTranscriptVersion: 2,
      transcriptStorageMode: 'chunked_v2',
      transcript: [],
    },
    versionedChunks: [v2Chunks[1], v1Chunks[0], v2Chunks[0]],
  });
  assert.equal(resolved.source, 'versioned_chunks');
  assert.equal(resolved.version, 2);
  assert.deepEqual(resolved.segments, v2Segments);
});

test('14. resolveTranscriptForRead falls back to legacy inline transcript without mutating source', () => {
  const legacy = makeLegacySegments(3);
  const snapshot = JSON.stringify(legacy);
  const resolved = resolveTranscriptForRead({
    recording: {
      id: 'rec-legacy',
      transcript: legacy,
    },
  });
  assert.equal(resolved.source, 'legacy_inline');
  assert.equal(resolved.version, 0);
  assert.equal(resolved.storageMode, 'inline_v1');
  assert.equal(resolved.segments.length, 3);
  assert.ok(resolved.segments[0].segmentId.startsWith('legacy_0_'));
  assert.equal(JSON.stringify(legacy), snapshot);
});

test('15. validateTranslationAlignment verifies 1:1 sourceSegmentId mapping and detects mismatches', () => {
  const source = createInitialVersionedSegments(makeLegacySegments(2));
  const aligned: TranslationSegment[] = source.map((s, idx) => ({
    segmentId: `tr-${idx}`,
    sourceSegmentId: s.segmentId,
    speaker: s.speaker,
    text: `Translated ${idx}`,
    startTime: s.startTime,
    endTime: s.endTime,
  }));
  assert.equal(validateTranslationAlignment(source, aligned).valid, true);

  const misaligned: TranslationSegment[] = [
    aligned[0],
    { ...aligned[1], sourceSegmentId: 'non-existent-id' },
  ];
  const res = validateTranslationAlignment(source, misaligned);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.code === 'ALIGNMENT_MISMATCH'));
});

console.log(`All ${passed} Step 2.1.1 tests passed.`);

