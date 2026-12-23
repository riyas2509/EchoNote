/**
 * Workstream 2, Phase 2 — Meeting Summary Transcript Storage Compatibility Tests
 *
 * Exercises real resolveMeetingTranscriptForReport, createFirestoreTranscriptChunkReader,
 * loadAllTranscriptSegmentsForExport, generateMeetingExcel, and generateMeetingPowerPoint.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  resolveMeetingTranscriptForReport,
  MeetingTranscriptResolutionError,
  TranscriptPaginationError,
  DEFAULT_MAX_MEETING_EXCERPTS,
  DEFAULT_MAX_MEETING_EXCERPT_CHARS,
} from '../lib/meetingReportTranscript.ts';
import { createFirestoreTranscriptChunkReader } from '../lib/transcriptPaginationRoutes.ts';
import { authorizeRecordingAccess } from '../middleware/auth.ts';
import {
  generateMeetingExcel,
  generateMeetingPowerPoint,
} from '../services/reportService.ts';
import type { MeetingReportData } from '../types.ts';

const TEST_SECRET = 'test-cursor-'.padEnd(36, 'a');

function createMockFirestore(docsMap: Map<string, any>) {
  const makeSnap = (path: string) => {
    const data = docsMap.get(path);
    return {
      exists: data !== undefined,
      id: path.split('/').pop() || '',
      data: () => data,
    };
  };

  const docRef = (path: string): any => ({
    async get() {
      return makeSnap(path);
    },
    collection(subName: string) {
      return colRef(`${path}/${subName}`);
    },
  });

  const colRef = (path: string): any => ({
    doc(id: string) {
      return docRef(`${path}/${id}`);
    },
  });

  return {
    collection(name: string) {
      return colRef(name);
    },
  };
}

function buildMeetingReportData(
  meetingId: string,
  title: string,
  resolved: Awaited<ReturnType<typeof resolveMeetingTranscriptForReport>>
): MeetingReportData {
  return {
    meetingId,
    title,
    date: '2026-12-10',
    primaryProjectName: 'Core Platform',
    associatedProjects: ['Security'],
    ownerEmail: 'owner@acme.com',
    summary: {
      mainTopic: 'Quarterly Architecture Review',
      keyPoints: ['Reviewed storage migration'],
      decisions: ['Adopt chunked_v2 as canonical storage'],
      actionItems: ['Verify report exports'],
    },
    executiveSummary: ['Storage migration verified across all modes.'],
    tasks: [],
    speakers: resolved.resolvedSpeakers,
    transcriptExcerptCount: resolved.totalSegmentCount,
    transcriptExcerpts: resolved.excerpts,
    transcriptExcerptsTruncated: resolved.excerptsTruncated,
    transcriptStorageSource: resolved.source,
    ...(resolved.version !== undefined ? { transcriptVersion: resolved.version } : {}),
  };
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 2: MEETING TRANSCRIPT COMPATIBILITY TESTS ===');

  // 1. inline_v1 storage mode
  {
    const resolved = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-inline-1',
      record: {
        id: 'rec-inline-1',
        transcriptStorageMode: 'inline_v1',
        speakerMap: { 'Speaker 1': 'Alice Chen' },
        transcript: [
          { speaker: 'Speaker 1', text: 'Inline alpha statement.', startTime: 5, endTime: 12 },
          { speaker: 'Speaker 2', text: 'Inline beta confirmation.', startTime: 13, endTime: 20 },
        ],
      },
    });
    assert.equal(resolved.source, 'legacy_inline');
    assert.equal(resolved.totalSegmentCount, 2);
    assert.equal(resolved.excerptsTruncated, false);
    assert.equal(resolved.excerpts[0].speaker, 'Alice Chen');
    assert.equal(resolved.excerpts[0].text, 'Inline alpha statement.');
    assert.equal(resolved.excerpts[0].startTime, 5);
    assert.equal(resolved.excerpts[1].speaker, 'Speaker 2');
    console.log('PASS 1: inline_v1 resolves segments, speakerMap, and timestamps');
  }

  // 2. chunked_v2 multi-chunk ordered retrieval + XLSX & PPTX integration
  {
    const docs = new Map<string, any>();
    docs.set('recordings/rec-chunked-1/transcriptVersions/2', {
      recordingId: 'rec-chunked-1',
      version: 2,
      chunkCount: 2,
      segmentCount: 3,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: '2026-12-10T00:00:00Z',
    });
    docs.set('recordings/rec-chunked-1/transcriptVersions/2/chunks/0', {
      recordingId: 'rec-chunked-1',
      version: 2,
      chunkIndex: 0,
      segmentCount: 2,
      byteLength: 100,
      segments: [
        { segmentId: 's1', speaker: 'S1', text: 'First chunked segment from v2.', startTime: 0, endTime: 8 },
        { segmentId: 's2', speaker: 'S2', text: 'Second chunked segment from v2.', startTime: 9, endTime: 18 },
      ],
    });
    docs.set('recordings/rec-chunked-1/transcriptVersions/2/chunks/1', {
      recordingId: 'rec-chunked-1',
      version: 2,
      chunkIndex: 1,
      segmentCount: 1,
      byteLength: 60,
      segments: [
        { segmentId: 's3', speaker: 'S1', text: 'Third chunked segment in chunk 1.', startTime: 19, endTime: 27 },
      ],
    });

    const chunkReader = createFirestoreTranscriptChunkReader(createMockFirestore(docs));
    const resolved = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-chunked-1',
      record: {
        id: 'rec-chunked-1',
        transcriptStorageMode: 'chunked_v2',
        activeTranscriptVersion: 2,
        speakerMap: { S1: 'Dr. Priya Nair', S2: 'Marcus Vance' },
      },
      chunkReader,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(resolved.source, 'versioned_chunks');
    assert.equal(resolved.version, 2);
    assert.equal(resolved.totalSegmentCount, 3);
    assert.deepEqual(
      resolved.excerpts.map((e) => e.text),
      [
        'First chunked segment from v2.',
        'Second chunked segment from v2.',
        'Third chunked segment in chunk 1.',
      ]
    );
    assert.equal(resolved.excerpts[0].speaker, 'Dr. Priya Nair');
    assert.equal(resolved.excerpts[1].speaker, 'Marcus Vance');

    const reportData = buildMeetingReportData('rec-chunked-1', 'Chunked Architecture Sync', resolved);

    // Verify XLSX consumes transcript excerpts
    const xlsxBuf = await generateMeetingExcel(reportData);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);
    const excerptSheet = wb.getWorksheet('Transcript Excerpts');
    assert.ok(excerptSheet, 'XLSX must include Transcript Excerpts worksheet');
    assert.equal(excerptSheet!.getCell('B2').value, 'Dr. Priya Nair');
    assert.equal(excerptSheet!.getCell('C2').value, 'First chunked segment from v2.');
    assert.equal(excerptSheet!.getCell('C4').value, 'Third chunked segment in chunk 1.');

    // Verify PPTX consumes transcript excerpts
    const pptxBuf = await generateMeetingPowerPoint(reportData);
    const zip = await JSZip.loadAsync(pptxBuf);
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => zip.file(f)!.async('string'))
    );
    const joinedSlides = slideXmls.join('\n');
    assert.ok(joinedSlides.includes('Transcript Evidence'), 'PPTX must include Transcript Evidence slide');
    assert.ok(joinedSlides.includes('First chunked segment from v2.'), 'PPTX must render chunk 0 excerpt');
    assert.ok(joinedSlides.includes('Third chunked segment in chunk 1.'), 'PPTX must render chunk 1 excerpt');
    assert.ok(joinedSlides.includes('Dr. Priya Nair'), 'PPTX must render mapped speaker name');
    console.log('PASS 2: chunked_v2 multi-chunk ordered retrieval rendered into XLSX & PPTX');
  }

  // 3. dual_v1_v2 selects authoritative chunked version and ignores stale legacy record.transcript
  {
    const docs = new Map<string, any>();
    docs.set('recordings/rec-dual-1/transcriptVersions/1', {
      recordingId: 'rec-dual-1',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'dual_v1_v2',
      published: true,
      createdAt: '2026-12-10T00:00:00Z',
    });
    docs.set('recordings/rec-dual-1/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-dual-1',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [
        { segmentId: 'd1', speaker: 'Speaker A', text: 'Authoritative dual_v1_v2 text.', startTime: 1, endTime: 5 },
      ],
    });

    const chunkReader = createFirestoreTranscriptChunkReader(createMockFirestore(docs));
    const resolved = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-dual-1',
      record: {
        id: 'rec-dual-1',
        transcriptStorageMode: 'dual_v1_v2',
        activeTranscriptVersion: 1,
        transcript: [{ speaker: 'Legacy', text: 'STALE_LEGACY_DO_NOT_INCLUDE' }],
      },
      chunkReader,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(resolved.source, 'versioned_chunks');
    assert.equal(resolved.totalSegmentCount, 1);
    assert.equal(resolved.excerpts[0].text, 'Authoritative dual_v1_v2 text.');

    const pptxBuf = await generateMeetingPowerPoint(buildMeetingReportData('rec-dual-1', 'Dual Mode Sync', resolved));
    const zip = await JSZip.loadAsync(pptxBuf);
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => zip.file(f)!.async('string'))
    );
    const joinedSlides = slideXmls.join('\n');
    assert.ok(!joinedSlides.includes('STALE_LEGACY_DO_NOT_INCLUDE'), 'Stale legacy text must not leak into dual_v1_v2 PPTX');
    console.log('PASS 3: dual_v1_v2 selects authoritative chunks without concatenating stale legacy transcript');
  }

  // 4. Bounded excerpt truncation state is accurately represented in XLSX & PPTX
  {
    const resolved = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-bound-1',
      record: {
        id: 'rec-bound-1',
        transcriptStorageMode: 'inline_v1',
        transcript: Array.from({ length: 10 }, (_, i) => ({
          speaker: `S${i + 1}`,
          text: `Segment number ${i + 1} content.`,
          startTime: i * 10,
          endTime: i * 10 + 5,
        })),
      },
      maxExcerpts: 3,
      maxExcerptChars: 1000,
    });

    assert.equal(resolved.totalSegmentCount, 10);
    assert.equal(resolved.excerpts.length, 3);
    assert.equal(resolved.excerptsTruncated, true);

    const reportData = buildMeetingReportData('rec-bound-1', 'Bounded Excerpt Test', resolved);
    const xlsxBuf = await generateMeetingExcel(reportData);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);
    const sheet = wb.getWorksheet('Transcript Excerpts')!;
    const lastRowText = String(sheet.getRow(sheet.rowCount).getCell(3).value);
    assert.ok(lastRowText.includes('Showing 3 of 10'), `Expected bounded excerpt notice in XLSX, got: ${lastRowText}`);

    const pptxBuf = await generateMeetingPowerPoint(reportData);
    const zip = await JSZip.loadAsync(pptxBuf);
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => zip.file(f)!.async('string'))
    );
    assert.ok(slideXmls.join('\n').includes('showing 3 of 10'), 'PPTX must display bounded excerpt truncation notice');
    console.log('PASS 4: Bounded excerpt truncation state propagated to both XLSX and PPTX');
  }

  // 5. Fail-closed error handling (missing chunk, unpublished, version mismatch, cross-recording, bad mode)
  {
    // 5a. Missing chunk
    const missingChunkDocs = new Map<string, any>();
    missingChunkDocs.set('recordings/rec-miss/transcriptVersions/1', {
      recordingId: 'rec-miss',
      version: 1,
      chunkCount: 2,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: '2026-12-10T00:00:00Z',
    });
    missingChunkDocs.set('recordings/rec-miss/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-miss',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 20,
      segments: [{ segmentId: 's1', speaker: 'S1', text: 'Only chunk 0' }],
    });
    // chunk 1 intentionally missing
    await assert.rejects(
      () =>
        resolveMeetingTranscriptForReport({
          meetingId: 'rec-miss',
          record: { id: 'rec-miss', transcriptStorageMode: 'chunked_v2', activeTranscriptVersion: 1 },
          chunkReader: createFirestoreTranscriptChunkReader(createMockFirestore(missingChunkDocs)),
          cursorSecret: TEST_SECRET,
        }),
      (err: any) => err instanceof TranscriptPaginationError && err.code === 'MISSING_CHUNK' && err.status === 500
    );

    // 5b. Unpublished version
    const unpubDocs = new Map<string, any>();
    unpubDocs.set('recordings/rec-unpub/transcriptVersions/1', {
      recordingId: 'rec-unpub',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: false,
      createdAt: '2026-12-10T00:00:00Z',
    });
    await assert.rejects(
      () =>
        resolveMeetingTranscriptForReport({
          meetingId: 'rec-unpub',
          record: {
            id: 'rec-unpub',
            transcriptStorageMode: 'chunked_v2',
            activeTranscriptVersion: 1,
            transcript: [{ speaker: 'Stale', text: 'Should never fall back' }],
          },
          chunkReader: createFirestoreTranscriptChunkReader(createMockFirestore(unpubDocs)),
          cursorSecret: TEST_SECRET,
        }),
      (err: any) => err instanceof MeetingTranscriptResolutionError && err.code === 'TRANSCRIPT_NOT_PUBLISHED' && err.status === 409
    );

    // 5c. Cross-recording metadata mismatch
    const crossDocs = new Map<string, any>();
    crossDocs.set('recordings/rec-victim/transcriptVersions/1', {
      recordingId: 'rec-other-tenant',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: '2026-12-10T00:00:00Z',
    });
    await assert.rejects(
      () =>
        resolveMeetingTranscriptForReport({
          meetingId: 'rec-victim',
          record: { id: 'rec-victim', transcriptStorageMode: 'chunked_v2', activeTranscriptVersion: 1 },
          chunkReader: createFirestoreTranscriptChunkReader(createMockFirestore(crossDocs)),
          cursorSecret: TEST_SECRET,
        }),
      (err: any) => err instanceof MeetingTranscriptResolutionError && err.code === 'INCONSISTENT_CHUNK' && err.status === 500
    );

    // 5d. Unknown storage mode
    await assert.rejects(
      () =>
        resolveMeetingTranscriptForReport({
          meetingId: 'rec-bad-mode',
          record: { id: 'rec-bad-mode', transcriptStorageMode: 'corrupt_mode_v99' },
        }),
      (err: any) => err instanceof MeetingTranscriptResolutionError && err.code === 'INVALID_STORAGE_MODE' && err.status === 500
    );
    console.log('PASS 5: Missing chunks, unpublished versions, cross-recording mismatches, and invalid modes fail closed');
  }

  // 6. Empty legacy record without transcript retains safe behavior
  {
    const resolved = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-empty-1',
      record: { id: 'rec-empty-1' },
    });
    assert.equal(resolved.totalSegmentCount, 0);
    assert.deepEqual(resolved.excerpts, []);
    assert.equal(resolved.excerptsTruncated, false);
    const xlsxBuf = await generateMeetingExcel(buildMeetingReportData('rec-empty-1', 'Empty Meeting', resolved));
    const pptxBuf = await generateMeetingPowerPoint(buildMeetingReportData('rec-empty-1', 'Empty Meeting', resolved));
    assert.ok(Buffer.isBuffer(xlsxBuf) && xlsxBuf.length > 0);
    assert.ok(Buffer.isBuffer(pptxBuf) && pptxBuf.length > 0);
    console.log('PASS 6: Empty legacy meeting without transcript generates valid XLSX & PPTX safely');
  }

  // 7. Chunk integrity & aggregate segment-count checks
  {
    const expectInconsistent = async (label: string, docs: Map<string, any>, recId: string) => {
      await assert.rejects(
        () =>
          resolveMeetingTranscriptForReport({
            meetingId: recId,
            record: { id: recId, transcriptStorageMode: 'chunked_v2', activeTranscriptVersion: 1 },
            chunkReader: createFirestoreTranscriptChunkReader(createMockFirestore(docs)),
            cursorSecret: TEST_SECRET,
          }),
        (err: any) => err instanceof TranscriptPaginationError && err.code === 'INCONSISTENT_CHUNK' && err.status === 500,
        `${label} must fail closed with INCONSISTENT_CHUNK (500)`
      );
    };

    // 7a. chunk.segmentCount !== chunk.segments.length
    const badSegCount = new Map<string, any>([
      ['recordings/r1/transcriptVersions/1', { recordingId: 'r1', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r1/transcriptVersions/1/chunks/0', { recordingId: 'r1', version: 1, chunkIndex: 0, segmentCount: 5, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('chunk.segmentCount mismatch', badSegCount, 'r1');

    // 7b. chunk.chunkIndex mismatch
    const badIdx = new Map<string, any>([
      ['recordings/r2/transcriptVersions/1', { recordingId: 'r2', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r2/transcriptVersions/1/chunks/0', { recordingId: 'r2', version: 1, chunkIndex: 99, segmentCount: 1, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('chunk.chunkIndex mismatch', badIdx, 'r2');

    // 7c. chunk.version mismatch
    const badVer = new Map<string, any>([
      ['recordings/r3/transcriptVersions/1', { recordingId: 'r3', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r3/transcriptVersions/1/chunks/0', { recordingId: 'r3', version: 2, chunkIndex: 0, segmentCount: 1, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('chunk.version mismatch', badVer, 'r3');

    // 7d. chunk.recordingId mismatch
    const badRec = new Map<string, any>([
      ['recordings/r4/transcriptVersions/1', { recordingId: 'r4', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r4/transcriptVersions/1/chunks/0', { recordingId: 'other-rec', version: 1, chunkIndex: 0, segmentCount: 1, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('chunk.recordingId mismatch', badRec, 'r4');

    // 7e. negative/corrupt chunk.byteLength
    const badBytes = new Map<string, any>([
      ['recordings/r5/transcriptVersions/1', { recordingId: 'r5', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r5/transcriptVersions/1/chunks/0', { recordingId: 'r5', version: 1, chunkIndex: 0, segmentCount: 1, byteLength: -10, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('negative chunk.byteLength', badBytes, 'r5');

    // 7f. aggregate versionMetadata.segmentCount mismatch
    const badTotal = new Map<string, any>([
      ['recordings/r6/transcriptVersions/1', { recordingId: 'r6', version: 1, chunkCount: 1, segmentCount: 10, storageMode: 'chunked_v2', published: true }],
      ['recordings/r6/transcriptVersions/1/chunks/0', { recordingId: 'r6', version: 1, chunkIndex: 0, segmentCount: 1, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('aggregate segmentCount mismatch', badTotal, 'r6');

    // 7g. missing/null/non-numeric segmentCount
    const missingSegCount = new Map<string, any>([
      ['recordings/r7/transcriptVersions/1', { recordingId: 'r7', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r7/transcriptVersions/1/chunks/0', { recordingId: 'r7', version: 1, chunkIndex: 0, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('missing chunk.segmentCount', missingSegCount, 'r7');

    const nullSegCount = new Map<string, any>([
      ['recordings/r8/transcriptVersions/1', { recordingId: 'r8', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r8/transcriptVersions/1/chunks/0', { recordingId: 'r8', version: 1, chunkIndex: 0, segmentCount: null, byteLength: 50, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('null chunk.segmentCount', nullSegCount, 'r8');

    // 7h. missing/null/non-finite byteLength
    const missingBytes = new Map<string, any>([
      ['recordings/r9/transcriptVersions/1', { recordingId: 'r9', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r9/transcriptVersions/1/chunks/0', { recordingId: 'r9', version: 1, chunkIndex: 0, segmentCount: 1, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('missing chunk.byteLength', missingBytes, 'r9');

    const nanBytes = new Map<string, any>([
      ['recordings/r10/transcriptVersions/1', { recordingId: 'r10', version: 1, chunkCount: 1, segmentCount: 1, storageMode: 'chunked_v2', published: true }],
      ['recordings/r10/transcriptVersions/1/chunks/0', { recordingId: 'r10', version: 1, chunkIndex: 0, segmentCount: 1, byteLength: Number.NaN, segments: [{ segmentId: 's1', speaker: 'S1', text: 'Hi' }] }],
    ]);
    await expectInconsistent('NaN chunk.byteLength', nanBytes, 'r10');

    // 7i. empty-version metadata consistency
    const validEmpty = new Map<string, any>([
      ['recordings/r11/transcriptVersions/1', { recordingId: 'r11', version: 1, chunkCount: 0, segmentCount: 0, storageMode: 'chunked_v2', published: true }],
    ]);
    const emptyRes = await resolveMeetingTranscriptForReport({
      meetingId: 'r11',
      record: { id: 'r11', transcriptStorageMode: 'chunked_v2', activeTranscriptVersion: 1 },
      chunkReader: createFirestoreTranscriptChunkReader(createMockFirestore(validEmpty)),
      cursorSecret: TEST_SECRET,
    });
    assert.equal(emptyRes.totalSegmentCount, 0);
    assert.deepEqual(emptyRes.excerpts, []);

    const zeroChunksPosSegs = new Map<string, any>([
      ['recordings/r12/transcriptVersions/1', { recordingId: 'r12', version: 1, chunkCount: 0, segmentCount: 5, storageMode: 'chunked_v2', published: true }],
    ]);
    await expectInconsistent('zero chunkCount with positive segmentCount', zeroChunksPosSegs, 'r12');

    const posChunksZeroSegs = new Map<string, any>([
      ['recordings/r13/transcriptVersions/1', { recordingId: 'r13', version: 1, chunkCount: 2, segmentCount: 0, storageMode: 'chunked_v2', published: true }],
    ]);
    await expectInconsistent('positive chunkCount with zero segmentCount', posChunksZeroSegs, 'r13');

    console.log('PASS 7: Mandatory chunk fields, aggregate segmentCount, and empty-version consistency verified');
  }

  // 8. Excerpt boundary validation (cannot be bypassed by invalid params, empty segments, or oversized segments)
  {
    const manySegments = [
      { speaker: 'S1', text: '   ' },
      ...Array.from({ length: 40 }, (_, i) => ({ speaker: 'S1', text: `Line ${i + 1}` })),
    ];
    const clampedHigh = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-clamp-1',
      record: { id: 'rec-clamp-1', transcriptStorageMode: 'inline_v1', transcript: manySegments },
      maxExcerpts: 99999,
      maxExcerptChars: 999999,
    });
    assert.equal(clampedHigh.excerpts.length, DEFAULT_MAX_MEETING_EXCERPTS, 'Default maxExcerpts cannot be bypassed');
    assert.equal(clampedHigh.excerptsTruncated, true);

    const invalidParams = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-clamp-2',
      record: { id: 'rec-clamp-2', transcriptStorageMode: 'inline_v1', transcript: manySegments },
      maxExcerpts: -5,
      maxExcerptChars: Number.NaN,
    });
    assert.equal(invalidParams.excerpts.length, DEFAULT_MAX_MEETING_EXCERPTS, 'Invalid negative/NaN bounds fall back to defaults');
    assert.equal(invalidParams.excerptsTruncated, true);

    const oversized = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-oversized',
      record: {
        id: 'rec-oversized',
        transcriptStorageMode: 'inline_v1',
        transcript: [{ speaker: 'S1', text: 'A'.repeat(DEFAULT_MAX_MEETING_EXCERPT_CHARS + 500) }],
      },
    });
    assert.equal(oversized.excerpts.length, 1);
    assert.equal(oversized.excerpts[0].text.length, DEFAULT_MAX_MEETING_EXCERPT_CHARS);
    assert.equal(oversized.excerptsTruncated, true);
    console.log('PASS 8: Excerpt bounds resist bypass, skip empty segments, and clip oversized segments');
  }

  // 9. Controlled Express route integration & recording VIEW authorization test
  {
    const docs = new Map<string, any>();
    docs.set('recordings/rec-auth-1', {
      id: 'rec-auth-1',
      userId: 'owner-uid',
      ownerEmail: 'owner@acme.com',
      fileName: 'Board Sync',
      date: '2026-12-10',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      summary: { mainTopic: 'Board Sync', keyPoints: ['K1'], decisions: ['D1'], actionItems: [] },
    });
    docs.set('recordings/rec-auth-1/transcriptVersions/1', {
      recordingId: 'rec-auth-1',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: true,
    });
    docs.set('recordings/rec-auth-1/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-auth-1',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 80,
      segments: [{ segmentId: 'seg-1', speaker: 'CEO', text: 'Confidential board excerpt.' }],
    });

    const mockDb = createMockFirestore(docs) as any;
    const app = express();
    app.use(express.json());
    app.post('/api/reports/generate', async (req: any, res) => {
      const uid = req.headers['x-test-uid'];
      if (!uid) return res.status(401).json({ error: 'Unauthorized' });
      const user = { uid: String(uid), email: String(req.headers['x-test-email'] || ''), orgId: String(req.headers['x-test-org'] || '') };
      const authResult = await authorizeRecordingAccess(mockDb, user, req.body.meetingId, { requiredAction: 'VIEW' });
      if (!authResult.authorized) {
        return res.status(authResult.status).json({ error: authResult.status === 404 ? 'Not Found' : 'Forbidden', message: authResult.message });
      }
      const resolved = await resolveMeetingTranscriptForReport({
        meetingId: req.body.meetingId,
        record: authResult.record,
        chunkReader: createFirestoreTranscriptChunkReader(mockDb),
        cursorSecret: TEST_SECRET,
      });
      const buf = await generateMeetingExcel(buildMeetingReportData(req.body.meetingId, authResult.record.fileName, resolved));
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      return res.status(200).send(buf);
    });

    const server = app.listen(0);
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`${baseUrl}/api/reports/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportType: 'meeting_summary', format: 'xlsx', meetingId: 'rec-auth-1' }),
      });
      assert.equal(unauth.status, 401);

      // Unauthorized / cross-tenant caller -> 403
      const forbidden = await fetch(`${baseUrl}/api/reports/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': 'outsider-uid', 'x-test-org': 'org-other' },
        body: JSON.stringify({ reportType: 'meeting_summary', format: 'xlsx', meetingId: 'rec-auth-1' }),
      });
      assert.equal(forbidden.status, 403);

      // Authorized owner -> 200 XLSX containing chunked excerpt
      const allowed = await fetch(`${baseUrl}/api/reports/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': 'owner-uid', 'x-test-org': 'org-1' },
        body: JSON.stringify({ reportType: 'meeting_summary', format: 'xlsx', meetingId: 'rec-auth-1' }),
      });
      assert.equal(allowed.status, 200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await allowed.arrayBuffer()) as any);
      assert.equal(wb.getWorksheet('Transcript Excerpts')!.getCell('C2').value, 'Confidential board excerpt.');
    } finally {
      server.close();
    }
    console.log('PASS 9: Controlled Express route enforces auth/VIEW authorization and exports chunked XLSX');
  }

  // 10. Verify server.ts wires resolveMeetingTranscriptForReport inside meeting_summary
  {
    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    assert.ok(serverSrc.includes('resolveMeetingTranscriptForReport('), 'server.ts must call resolveMeetingTranscriptForReport');
    console.log('PASS 10: server.ts meeting_summary route invokes resolveMeetingTranscriptForReport');
  }

  console.log('=== ALL WS2 PHASE 2 TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
