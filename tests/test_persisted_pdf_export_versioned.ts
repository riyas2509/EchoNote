/**
 * Comprehensive Hermetic Verification Suite: Version-Aware Persisted PDF Export (Step A.3B)
 *
 * Verifies:
 * 1. Legacy `inline_v1` PDF export.
 * 2. Single-chunk published version export.
 * 3. Multi-chunk published version export.
 * 4. Published staged-attempt chunk resolution.
 * 5. Unpublished version returns 409 (TRANSCRIPT_NOT_PUBLISHED).
 * 6. Unpublished version does not fall back to stale inline text.
 * 7. Missing requested version returns 404 (VERSION_NOT_FOUND).
 * 8. Missing active version metadata fails closed (404).
 * 9. Missing or corrupt chunk fails without partial PDF (500 MISSING_CHUNK).
 * 10. Explicit version selection retrieves that version, not another.
 * 11. Speaker mapping appears in rendered input.
 * 12. Translation version selection (with targetLanguageStrategy).
 * 13. Missing requested translation fails without exporting original.
 * 14. Existing authorization & tenant isolation intact (401/403/404/400).
 * 15. Legacy PDF caller contract remains compatible (empty body, headers, attachment).
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { registerPdfExportRoutes } from '../lib/pdfExportRoutes.ts';
import { authorizeRecordingAccess as authRecordingHelper } from '../middleware/auth.ts';
import type { PdfRenderInput } from '../lib/pdfRendererService.ts';

function createMockFirestore() {
  const docs = new Map<string, any>();

  const normalize = (p: string) => p.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');

  const setDoc = (path: string, data: any) => {
    docs.set(normalize(path), JSON.parse(JSON.stringify(data)));
  };

  const getDoc = (path: string) => {
    const data = docs.get(normalize(path));
    return data ? JSON.parse(JSON.stringify(data)) : undefined;
  };

  const makeDocRef = (docPath: string): any => {
    const normPath = normalize(docPath);
    const parts = normPath.split('/');
    const docId = parts[parts.length - 1];

    return {
      id: docId,
      path: normPath,
      get: async () => {
        const data = docs.get(normPath);
        return {
          id: docId,
          exists: data !== undefined,
          data: () => (data !== undefined ? JSON.parse(JSON.stringify(data)) : undefined),
        };
      },
      collection: (subCol: string) => makeColRef(`${normPath}/${subCol}`),
    };
  };

  const makeColRef = (colPath: string): any => {
    const normCol = normalize(colPath);
    return {
      doc: (docId: string) => makeDocRef(`${normCol}/${docId}`),
      where: (field: string, op: string, value: any) => {
        const filters = [{ field, op, value }];
        const whereChain = {
          where: (f2: string, op2: string, val2: any) => {
            filters.push({ field: f2, op: op2, value: val2 });
            return whereChain;
          },
          limit: () => ({ get: () => execQuery(filters) }),
          get: () => execQuery(filters),
        };

        const execQuery = async (queryFilters: Array<{ field: string; op: string; value: any }>) => {
          const matchedDocs: any[] = [];
          for (const [p, d] of docs.entries()) {
            const parts = p.split('/');
            // Collection match: doc is direct child of normCol
            const parent = parts.slice(0, -1).join('/');
            if (parent !== normCol) continue;

            const matches = queryFilters.every((flt) => {
              const val = d?.[flt.field];
              if (flt.op === '==') return val === flt.value;
              if (flt.op === 'in') return Array.isArray(flt.value) && flt.value.includes(val);
              return false;
            });

            if (matches) {
              matchedDocs.push({
                id: parts[parts.length - 1],
                exists: true,
                data: () => JSON.parse(JSON.stringify(d)),
              });
            }
          }
          return { empty: matchedDocs.length === 0, docs: matchedDocs };
        };

        return whereChain;
      },
    };
  };

  const db: any = {
    collection: (name: string) => makeColRef(name),
  };

  return { db, setDoc, getDoc, docs };
}

export async function runPersistedPdfExportVersionedTests() {
  console.log('=== RUNNING VERSION-AWARE PERSISTED PDF EXPORT TESTS (STEP A.3B) ===');

  const { db, setDoc } = createMockFirestore();

  // Seed base tenancy
  setDoc('projects/proj-1', { userId: 'u-owner', ownerEmail: 'owner@acme.com', name: 'Alpha' });
  setDoc('projectMembers/u-viewer_proj-1', { projectId: 'proj-1', userId: 'u-viewer', role: 'viewer' });

  const USERS: Record<string, any> = {
    owner: { uid: 'u-owner', email: 'owner@acme.com' },
    viewer: { uid: 'u-viewer', email: 'viewer@acme.com' },
    stranger: { uid: 'u-stranger', email: 'stranger@other.com' },
  };

  const app = express();
  app.use(express.json());

  const testRequireAuth: express.RequestHandler = (req: any, res, next) => {
    const key = req.headers['x-test-user'] as string | undefined;
    if (!key || !USERS[key]) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required.' });
    }
    req.user = USERS[key];
    next();
  };

  let lastRenderedInput: PdfRenderInput | null = null;
  let renderPdfCallCount = 0;

  registerPdfExportRoutes({
    app,
    requireAuth: testRequireAuth,
    authorizeRecordingAccess: (user, recId, opts) => authRecordingHelper(db, user, recId, opts),
    db,
    cursorSecret: 'test-transcript-secret-for-export',
    renderPdf: async (input) => {
      renderPdfCallCount++;
      lastRenderedInput = input;
      return Buffer.from(`%PDF-1.4\n%rendered-title:${input.title}\n%%EOF`);
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // ------------------------------------------------------------------------
    // 1. Legacy inline_v1 PDF export
    // ------------------------------------------------------------------------
    console.log('--- 1. Legacy inline_v1 PDF export ---');
    setDoc('recordings/rec-legacy', {
      id: 'rec-legacy',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'legacy-call.mp3',
      transcriptStorageMode: 'inline_v1',
      speakerMap: { 'Speaker 1': 'Alice' },
      transcript: [
        { speaker: 'Speaker 1', text: 'Legacy inline sentence 1', startTime: 0, endTime: 5 },
        { speaker: 'Speaker 1', text: 'Legacy inline sentence 2', startTime: 6, endTime: 10 },
      ],
      bookmarks: [{ segmentIndex: 1 }],
    });

    renderPdfCallCount = 0;
    lastRenderedInput = null;
    const res1 = await fetch(`${baseUrl}/api/recordings/rec-legacy/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('content-type'), 'application/pdf');
    assert.equal(res1.headers.get('content-disposition'), 'attachment; filename="legacy-call.mp3_transcript.pdf"');
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.title, 'legacy-call.mp3');
    assert.equal(lastRenderedInput?.segments.length, 2);
    assert.equal(lastRenderedInput?.segments[0].speaker, 'Alice');
    assert.equal(lastRenderedInput?.segments[0].text, 'Legacy inline sentence 1');
    assert.equal(lastRenderedInput?.segments[0].isBookmarked, false);
    assert.equal(lastRenderedInput?.segments[1].isBookmarked, true);
    console.log('  PASS: Legacy inline_v1 exported correctly with speaker mapping & bookmarks');

    // ------------------------------------------------------------------------
    // 2. Single-chunk published version export
    // ------------------------------------------------------------------------
    console.log('--- 2. Single-chunk published version export ---');
    setDoc('recordings/rec-chunk-1', {
      id: 'rec-chunk-1',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'single-chunk.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      speakerMap: { 'spk-a': 'Bob' },
      bookmarks: [{ segmentIndex: 0 }],
    });
    setDoc('recordings/rec-chunk-1/transcriptVersions/1', {
      recordingId: 'rec-chunk-1',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: true,
      totalBytes: 100,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-chunk-1/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-chunk-1',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 100,
      segments: [
        { segmentId: 'seg-1', speaker: 'spk-a', text: 'Single chunk text content', startTime: 1, endTime: 4 },
      ],
    });

    renderPdfCallCount = 0;
    const res2 = await fetch(`${baseUrl}/api/recordings/rec-chunk-1/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'viewer' },
    });
    assert.equal(res2.status, 200);
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.segments.length, 1);
    assert.equal(lastRenderedInput?.segments[0].speaker, 'Bob');
    assert.equal(lastRenderedInput?.segments[0].text, 'Single chunk text content');
    assert.equal(lastRenderedInput?.segments[0].isBookmarked, true);
    console.log('  PASS: Single-chunk published transcript exported correctly');

    // ------------------------------------------------------------------------
    // 3. Multi-chunk published version export
    // ------------------------------------------------------------------------
    console.log('--- 3. Multi-chunk published version export ---');
    setDoc('recordings/rec-multi-chunk', {
      id: 'rec-multi-chunk',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'multichunk.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      speakerMap: { 'S1': 'Charlie', 'S2': 'Dave' },
    });
    setDoc('recordings/rec-multi-chunk/transcriptVersions/1', {
      recordingId: 'rec-multi-chunk',
      version: 1,
      chunkCount: 3,
      segmentCount: 6,
      storageMode: 'chunked_v2',
      published: true,
      totalBytes: 300,
      createdAt: new Date().toISOString(),
    });
    for (let c = 0; c < 3; c++) {
      setDoc(`recordings/rec-multi-chunk/transcriptVersions/1/chunks/${c}`, {
        recordingId: 'rec-multi-chunk',
        version: 1,
        chunkIndex: c,
        segmentCount: 2,
        byteLength: 100,
        segments: [
          { segmentId: `seg-${c * 2}`, speaker: 'S1', text: `Chunk ${c} Part A`, startTime: c * 10, endTime: c * 10 + 4 },
          { segmentId: `seg-${c * 2 + 1}`, speaker: 'S2', text: `Chunk ${c} Part B`, startTime: c * 10 + 5, endTime: c * 10 + 9 },
        ],
      });
    }

    renderPdfCallCount = 0;
    const res3 = await fetch(`${baseUrl}/api/recordings/rec-multi-chunk/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res3.status, 200);
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.segments.length, 6);
    assert.equal(lastRenderedInput?.segments[0].text, 'Chunk 0 Part A');
    assert.equal(lastRenderedInput?.segments[1].text, 'Chunk 0 Part B');
    assert.equal(lastRenderedInput?.segments[4].text, 'Chunk 2 Part A');
    assert.equal(lastRenderedInput?.segments[5].text, 'Chunk 2 Part B');
    console.log('  PASS: Multi-chunk published version collected all segments in order');

    // ------------------------------------------------------------------------
    // 4. Published staged-attempt chunk resolution
    // ------------------------------------------------------------------------
    console.log('--- 4. Published staged-attempt chunk resolution ---');
    const stagedAttemptKey = 'rec-staged_att_att-123_gen_2';
    setDoc('recordings/rec-staged', {
      id: 'rec-staged',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'staged-rec.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
    });
    setDoc('recordings/rec-staged/transcriptVersions/1', {
      recordingId: 'rec-staged',
      version: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      published: true,
      stagedAttemptKey,
      transcriptionAttemptId: 'att-123',
      leaseGeneration: 2,
      totalBytes: 200,
      createdAt: new Date().toISOString(),
    });
    const stagedChunkId = 'rec-staged_att_att-123_gen_2_v1_chk_0';
    setDoc(`recordings/rec-staged/stagedAttempts/${stagedAttemptKey}/chunks/${stagedChunkId}`, {
      recordingId: 'rec-staged',
      version: 1,
      chunkIndex: 0,
      segmentCount: 2,
      byteLength: 200,
      segments: [
        { segmentId: 'stg-seg-0', speaker: 'Speaker 1', text: 'Authoritative staged chunk text', startTime: 0, endTime: 3 },
        { segmentId: 'stg-seg-1', speaker: 'Speaker 1', text: 'Second staged segment', startTime: 4, endTime: 8 },
      ],
    });

    renderPdfCallCount = 0;
    const res4 = await fetch(`${baseUrl}/api/recordings/rec-staged/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res4.status, 200);
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.segments[0].text, 'Authoritative staged chunk text');
    console.log('  PASS: Published staged-attempt chunks resolved authoritatively');

    // ------------------------------------------------------------------------
    // 5. Unpublished version returns 409
    // ------------------------------------------------------------------------
    console.log('--- 5. Unpublished version returns 409 ---');
    setDoc('recordings/rec-unpub', {
      id: 'rec-unpub',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'unpub.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
    });
    setDoc('recordings/rec-unpub/transcriptVersions/1', {
      recordingId: 'rec-unpub',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: false,
      totalBytes: 50,
      createdAt: new Date().toISOString(),
    });

    renderPdfCallCount = 0;
    const res5 = await fetch(`${baseUrl}/api/recordings/rec-unpub/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res5.status, 409);
    const body5 = await res5.json();
    assert.equal(body5.error, 'TRANSCRIPT_NOT_PUBLISHED');
    assert.equal(renderPdfCallCount, 0, 'PDF renderer must not be invoked for unpublished transcripts');
    console.log('  PASS: Unpublished version returns 409 TRANSCRIPT_NOT_PUBLISHED');

    // ------------------------------------------------------------------------
    // 6. Unpublished version does not fall back to stale inline text
    // ------------------------------------------------------------------------
    console.log('--- 6. Unpublished version does not fall back to stale inline text ---');
    setDoc('recordings/rec-unpub-inline', {
      id: 'rec-unpub-inline',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'stale-inline.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      transcript: [
        { speaker: 'S1', text: 'STALE INLINE TRANSCRIPT FROM 2024 THAT SHOULD NEVER EXPORT' },
      ],
    });
    setDoc('recordings/rec-unpub-inline/transcriptVersions/1', {
      recordingId: 'rec-unpub-inline',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: false,
      createdAt: new Date().toISOString(),
    });

    renderPdfCallCount = 0;
    const res6 = await fetch(`${baseUrl}/api/recordings/rec-unpub-inline/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res6.status, 409);
    assert.equal(renderPdfCallCount, 0, 'Must fail closed and never fall back to stale parent transcript');
    console.log('  PASS: Unpublished version fails closed without leaking stale inline transcript');

    // ------------------------------------------------------------------------
    // 7. Missing requested version returns 404
    // ------------------------------------------------------------------------
    console.log('--- 7. Missing requested version returns 404 ---');
    const res7 = await fetch(`${baseUrl}/api/recordings/rec-chunk-1/export/pdf?version=99`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res7.status, 404);
    const body7 = await res7.json();
    assert.equal(body7.error, 'VERSION_NOT_FOUND');
    console.log('  PASS: Non-existent requested version returns 404 VERSION_NOT_FOUND');

    // ------------------------------------------------------------------------
    // 8. Missing active version metadata fails closed (404)
    // ------------------------------------------------------------------------
    console.log('--- 8. Missing active version metadata fails closed ---');
    setDoc('recordings/rec-missing-meta', {
      id: 'rec-missing-meta',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'corrupt-meta.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 3, // Version doc 3 does not exist
    });

    const res8 = await fetch(`${baseUrl}/api/recordings/rec-missing-meta/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res8.status, 404);
    const body8 = await res8.json();
    assert.equal(body8.error, 'VERSION_NOT_FOUND');
    console.log('  PASS: Missing active version doc fails closed with 404');

    // ------------------------------------------------------------------------
    // 9. Missing or corrupt chunk fails without partial PDF (500)
    // ------------------------------------------------------------------------
    console.log('--- 9. Missing or corrupt chunk fails without partial PDF (500) ---');
    setDoc('recordings/rec-missing-chk', {
      id: 'rec-missing-chk',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'missing-chunk.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
    });
    setDoc('recordings/rec-missing-chk/transcriptVersions/1', {
      recordingId: 'rec-missing-chk',
      version: 1,
      chunkCount: 2, // declares 2 chunks, but chunk 1 is missing
      segmentCount: 4,
      storageMode: 'chunked_v2',
      published: true,
      totalBytes: 200,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-missing-chk/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-missing-chk',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 100,
      segments: [
        { segmentId: 'c0-s0', speaker: 'S1', text: 'Partial text that must not export', startTime: 0, endTime: 2 },
      ],
    });

    renderPdfCallCount = 0;
    const res9 = await fetch(`${baseUrl}/api/recordings/rec-missing-chk/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res9.status, 500);
    const body9 = await res9.json();
    assert.equal(body9.error, 'MISSING_CHUNK');
    assert.equal(renderPdfCallCount, 0, 'No partial PDF buffer may be rendered');
    console.log('  PASS: Missing chunk aborts export with 500 MISSING_CHUNK');

    // ------------------------------------------------------------------------
    // 10. Explicit version selection retrieves that version, not another
    // ------------------------------------------------------------------------
    console.log('--- 10. Explicit version selection retrieves that version ---');
    setDoc('recordings/rec-versions', {
      id: 'rec-versions',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'two-versions.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 2,
    });
    // Version 1: published
    setDoc('recordings/rec-versions/transcriptVersions/1', {
      recordingId: 'rec-versions',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-versions/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-versions',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [{ segmentId: 'v1-s1', speaker: 'S1', text: 'Version 1 Draft Text', startTime: 0, endTime: 5 }],
    });
    // Version 2: published
    setDoc('recordings/rec-versions/transcriptVersions/2', {
      recordingId: 'rec-versions',
      version: 2,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-versions/transcriptVersions/2/chunks/0', {
      recordingId: 'rec-versions',
      version: 2,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [{ segmentId: 'v2-s1', speaker: 'S1', text: 'Version 2 Edited Text', startTime: 0, endTime: 5 }],
    });

    // Request version 1 explicitly (active is 2)
    renderPdfCallCount = 0;
    const res10 = await fetch(`${baseUrl}/api/recordings/rec-versions/export/pdf?version=1`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res10.status, 200);
    assert.equal(lastRenderedInput?.segments[0].text, 'Version 1 Draft Text');

    // Request without query param -> gets active version (2)
    const res10Active = await fetch(`${baseUrl}/api/recordings/rec-versions/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res10Active.status, 200);
    assert.equal(lastRenderedInput?.segments[0].text, 'Version 2 Edited Text');
    console.log('  PASS: Version selection ?version=1 accurately targets requested version');

    // ------------------------------------------------------------------------
    // 11. Speaker mapping appears in rendered input
    // ------------------------------------------------------------------------
    console.log('--- 11. Speaker mapping appears in rendered input ---');
    setDoc('recordings/rec-speakers', {
      id: 'rec-speakers',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'speakers.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      speakerMap: {
        'Speaker 1': 'Dr. Aris Thorne',
        'Speaker 2': 'Prof. Elena Rostova',
      },
    });
    setDoc('recordings/rec-speakers/transcriptVersions/1', {
      recordingId: 'rec-speakers',
      version: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-speakers/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-speakers',
      version: 1,
      chunkIndex: 0,
      segmentCount: 2,
      byteLength: 100,
      segments: [
        { segmentId: 'spk-1', speaker: 'Speaker 1', text: 'Good morning, Professor.', startTime: 0, endTime: 3 },
        { segmentId: 'spk-2', speaker: 'Speaker 2', text: 'Good morning, Dr. Thorne.', startTime: 4, endTime: 7 },
      ],
    });

    renderPdfCallCount = 0;
    const res11 = await fetch(`${baseUrl}/api/recordings/rec-speakers/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res11.status, 200);
    assert.equal(lastRenderedInput?.segments[0].speaker, 'Dr. Aris Thorne');
    assert.equal(lastRenderedInput?.segments[1].speaker, 'Prof. Elena Rostova');
    console.log('  PASS: Speaker mapping correctly applied to rendered PDF segments');

    // ------------------------------------------------------------------------
    // 12. Translation version selection (with targetLanguageStrategy)
    // ------------------------------------------------------------------------
    console.log('--- 12. Translation version selection ---');
    setDoc('recordings/rec-translation', {
      id: 'rec-translation',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'intl-call.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
    });
    // Version 1: Original (English)
    setDoc('recordings/rec-translation/transcriptVersions/1', {
      recordingId: 'rec-translation',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      targetLanguageStrategy: 'original',
      published: true,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-translation/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-translation',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [{ segmentId: 'orig-1', speaker: 'Speaker 1', text: 'Welcome to the conference', startTime: 0, endTime: 3 }],
    });
    // Version 2: Translation (Hindi)
    setDoc('recordings/rec-translation/transcriptVersions/2', {
      recordingId: 'rec-translation',
      version: 2,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      targetLanguageStrategy: 'hindi',
      published: true,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-translation/transcriptVersions/2/chunks/0', {
      recordingId: 'rec-translation',
      version: 2,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [{ segmentId: 'trans-1', speaker: 'Speaker 1', text: 'सम्मेलन में आपका स्वागत है', startTime: 0, endTime: 3 }],
    });

    renderPdfCallCount = 0;
    const res12 = await fetch(`${baseUrl}/api/recordings/rec-translation/export/pdf?version=2`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res12.status, 200);
    assert.equal(lastRenderedInput?.languageLabel, 'Hindi');
    assert.equal(lastRenderedInput?.isTranslation, true);
    assert.equal(lastRenderedInput?.segments[0].text, 'सम्मेलन में आपका स्वागत है');
    console.log('  PASS: Translation version 2 exports with Hindi label, isTranslation=true, and Unicode text');

    // ------------------------------------------------------------------------
    // 13. Missing requested translation fails without exporting original
    // ------------------------------------------------------------------------
    console.log('--- 13. Missing requested translation fails without exporting original ---');
    renderPdfCallCount = 0;
    const res13 = await fetch(`${baseUrl}/api/recordings/rec-translation/export/pdf?version=5`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res13.status, 404);
    assert.equal(renderPdfCallCount, 0, 'Must not export original version 1 when version 5 is missing');
    console.log('  PASS: Missing translation version fails closed (404) without falling back to original');

    // ------------------------------------------------------------------------
    // 14. Existing authorization & tenant isolation intact
    // ------------------------------------------------------------------------
    console.log('--- 14. Existing authorization & tenant isolation intact ---');
    // 401 unauthenticated
    const resUnauth = await fetch(`${baseUrl}/api/recordings/rec-chunk-1/export/pdf`, { method: 'POST' });
    assert.equal(resUnauth.status, 401);

    // 403 unauthorized tenant/user
    const resStranger = await fetch(`${baseUrl}/api/recordings/rec-chunk-1/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'stranger' },
    });
    assert.equal(resStranger.status, 403);

    // 404 non-existent recording
    const resNotFound = await fetch(`${baseUrl}/api/recordings/rec-not-real/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(resNotFound.status, 404);

    // 400 invalid recording ID with slashes
    const resBadId = await fetch(`${baseUrl}/api/recordings/rec%2Finvalid/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(resBadId.status, 400);

    // 400 invalid version query param (non-integer or negative)
    const resBadVer = await fetch(`${baseUrl}/api/recordings/rec-chunk-1/export/pdf?version=-3`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(resBadVer.status, 400);
    const bodyBadVer = await resBadVer.json();
    assert.equal(bodyBadVer.error, 'INVALID_VERSION');
    console.log('  PASS: 401, 403, 404, and 400 validation and tenant controls fully intact');

    // ------------------------------------------------------------------------
    // 15. Legacy PDF caller contract compatibility
    // ------------------------------------------------------------------------
    console.log('--- 15. Legacy PDF caller contract compatibility ---');
    const res15 = await fetch(`${baseUrl}/api/recordings/rec-chunk-1/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'viewer' },
      body: JSON.stringify({ ignored: 'Client body should be ignored on persisted export' }),
    });
    assert.equal(res15.status, 200);
    assert.equal(res15.headers.get('content-type'), 'application/pdf');
    assert.equal(res15.headers.get('cache-control'), 'private, no-store');
    const binary = await res15.arrayBuffer();
    assert(binary.byteLength > 0);
    const textPrefix = new TextDecoder().decode(new Uint8Array(binary.slice(0, 8)));
    assert.equal(textPrefix, '%PDF-1.4');
    console.log('  PASS: Persisted PDF route responds with binary PDF, headers, and ignores request body');

    // ========================================================================
    // STEP A.3B.1 REGRESSION TESTS: STRICT FAIL-CLOSED CONTRACT CORRECTION
    // ========================================================================

    // ------------------------------------------------------------------------
    // 16. Original version cannot be labelled as a translation by query parameters
    // ------------------------------------------------------------------------
    console.log('--- 16. Original version cannot be labelled as a translation by query params ---');
    renderPdfCallCount = 0;
    lastRenderedInput = null;
    const res16 = await fetch(
      `${baseUrl}/api/recordings/rec-translation/export/pdf?version=1&isTranslation=true&languageLabel=French`,
      {
        method: 'POST',
        headers: { 'x-test-user': 'owner' },
      }
    );
    assert.equal(res16.status, 200);
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.isTranslation, undefined, 'Original version must not have isTranslation=true');
    assert.notEqual(lastRenderedInput?.languageLabel, 'French', 'Client languageLabel must not be accepted');
    console.log('  PASS: Stored original strategy prevents query params from labelling it as translation');

    // ------------------------------------------------------------------------
    // 17. Client-supplied languageLabel cannot override stored language metadata
    // ------------------------------------------------------------------------
    console.log('--- 17. Client-supplied languageLabel cannot override stored metadata ---');
    renderPdfCallCount = 0;
    lastRenderedInput = null;
    const res17 = await fetch(
      `${baseUrl}/api/recordings/rec-translation/export/pdf?version=2&languageLabel=German&isTranslation=false`,
      {
        method: 'POST',
        headers: { 'x-test-user': 'owner' },
      }
    );
    assert.equal(res17.status, 200);
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.languageLabel, 'Hindi', 'Authoritative Hindi must not be overwritten by German');
    assert.equal(lastRenderedInput?.isTranslation, true, 'Authoritative translation status must remain true');
    console.log('  PASS: Client query params cannot override stored translation or language metadata');

    // ------------------------------------------------------------------------
    // 18. A translation version gets its label and translation status from stored metadata
    // ------------------------------------------------------------------------
    console.log('--- 18. Translation version gets label and status from stored metadata ---');
    renderPdfCallCount = 0;
    lastRenderedInput = null;
    const res18 = await fetch(`${baseUrl}/api/recordings/rec-translation/export/pdf?version=2`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res18.status, 200);
    assert.equal(lastRenderedInput?.languageLabel, 'Hindi');
    assert.equal(lastRenderedInput?.isTranslation, true);
    console.log('  PASS: Stored targetLanguageStrategy="hindi" authoritatively provides label and status');

    // ------------------------------------------------------------------------
    // 19. chunked_v2 with missing active version fails closed, even if stale inline text exists
    // ------------------------------------------------------------------------
    console.log('--- 19. chunked_v2 with missing active version fails closed ---');
    setDoc('recordings/rec-chunked-no-active', {
      id: 'rec-chunked-no-active',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'chunked-no-active.mp3',
      transcriptStorageMode: 'chunked_v2',
      // activeTranscriptVersion is undefined
      transcript: [
        { speaker: 'S1', text: 'STALE INLINE TEXT THAT MUST NEVER BE RETURNED FOR CHUNKED_V2' },
      ],
    });

    renderPdfCallCount = 0;
    const res19 = await fetch(`${baseUrl}/api/recordings/rec-chunked-no-active/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res19.status, 404);
    const body19 = await res19.json();
    assert.equal(body19.error, 'VERSION_NOT_FOUND');
    assert.equal(renderPdfCallCount, 0, 'PDF render must not be invoked');
    console.log('  PASS: chunked_v2 with missing active version fails closed with 404 VERSION_NOT_FOUND');

    // ------------------------------------------------------------------------
    // 20. dual_v1_v2 with missing active version fails closed, even if inline projection exists
    // ------------------------------------------------------------------------
    console.log('--- 20. dual_v1_v2 with missing active version fails closed ---');
    setDoc('recordings/rec-dual-no-active', {
      id: 'rec-dual-no-active',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'dual-no-active.mp3',
      transcriptStorageMode: 'dual_v1_v2',
      // activeTranscriptVersion is undefined
      transcript: [
        { speaker: 'S1', text: 'BOUNDED INLINE PROJECTION THAT MUST NEVER BE EXPORTED AS FALLBACK' },
      ],
    });

    renderPdfCallCount = 0;
    const res20 = await fetch(`${baseUrl}/api/recordings/rec-dual-no-active/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res20.status, 404);
    const body20 = await res20.json();
    assert.equal(body20.error, 'VERSION_NOT_FOUND');
    assert.equal(renderPdfCallCount, 0, 'PDF render must not be invoked');
    console.log('  PASS: dual_v1_v2 with missing active version fails closed without inline fallback');

    // ------------------------------------------------------------------------
    // 21. An explicitly requested missing version never falls back to inline text
    // ------------------------------------------------------------------------
    console.log('--- 21. Explicitly requested missing version never falls back to inline text ---');
    renderPdfCallCount = 0;
    const res21 = await fetch(`${baseUrl}/api/recordings/rec-legacy/export/pdf?version=5`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res21.status, 404);
    const body21 = await res21.json();
    assert.equal(body21.error, 'VERSION_NOT_FOUND');
    assert.equal(renderPdfCallCount, 0, 'PDF render must not be invoked');
    console.log('  PASS: ?version=5 on legacy inline record returns 404 and does not export inline text');

    // ------------------------------------------------------------------------
    // 22. Genuine inline_v1 legacy export continues to work
    // ------------------------------------------------------------------------
    console.log('--- 22. Genuine inline_v1 legacy export continues to work ---');
    renderPdfCallCount = 0;
    lastRenderedInput = null;
    const res22 = await fetch(`${baseUrl}/api/recordings/rec-legacy/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res22.status, 200);
    assert.equal(renderPdfCallCount, 1);
    assert.equal(lastRenderedInput?.segments[0].text, 'Legacy inline sentence 1');
    console.log('  PASS: Genuine inline_v1 record without requested version exports inline transcript');

    // ------------------------------------------------------------------------
    // 23. Unknown or inconsistent storage mode fails closed
    // ------------------------------------------------------------------------
    console.log('--- 23. Unknown or inconsistent storage mode fails closed ---');
    // 23a: Unknown string storage mode
    setDoc('recordings/rec-unknown-mode', {
      id: 'rec-unknown-mode',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'unknown-mode.mp3',
      transcriptStorageMode: 'bogus_future_mode_v3',
    });
    const res23a = await fetch(`${baseUrl}/api/recordings/rec-unknown-mode/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res23a.status, 500);
    const body23a = await res23a.json();
    assert.equal(body23a.error, 'INVALID_STORAGE_MODE');

    // 23b: Missing storage mode on a versioned record (has activeTranscriptVersion: 1)
    setDoc('recordings/rec-missing-mode-versioned', {
      id: 'rec-missing-mode-versioned',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'versioned-missing-mode.mp3',
      // transcriptStorageMode is absent
      activeTranscriptVersion: 1,
      transcript: [{ speaker: 'S1', text: 'Should not export' }],
    });
    const res23b = await fetch(`${baseUrl}/api/recordings/rec-missing-mode-versioned/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res23b.status, 500);
    const body23b = await res23b.json();
    assert.equal(body23b.error, 'INVALID_STORAGE_MODE');

    // 23c: Inconsistent / unrecognized targetLanguageStrategy
    setDoc('recordings/rec-bad-strat', {
      id: 'rec-bad-strat',
      userId: 'u-owner',
      ownerEmail: 'owner@acme.com',
      projectId: 'proj-1',
      fileName: 'bad-strat.mp3',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
    });
    setDoc('recordings/rec-bad-strat/transcriptVersions/1', {
      recordingId: 'rec-bad-strat',
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      storageMode: 'chunked_v2',
      targetLanguageStrategy: 'unsupported_unknown_strat_xyz',
      published: true,
      createdAt: new Date().toISOString(),
    });
    setDoc('recordings/rec-bad-strat/transcriptVersions/1/chunks/0', {
      recordingId: 'rec-bad-strat',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [{ segmentId: 'bad-1', speaker: 'S1', text: 'text', startTime: 0, endTime: 1 }],
    });
    const res23c = await fetch(`${baseUrl}/api/recordings/rec-bad-strat/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(res23c.status, 500);
    const body23c = await res23c.json();
    assert.equal(body23c.error, 'INCONSISTENT_LANGUAGE_METADATA');
    console.log('  PASS: Unknown storage modes, inconsistent legacy records, and bad strategies fail closed (500)');

  } finally {
    server.close();
  }

  console.log('=== ALL 23 VERSION-AWARE PERSISTED PDF EXPORT TESTS PASSED ===');
}

if (process.argv[1]?.endsWith('test_persisted_pdf_export_versioned.ts') || process.argv[1]?.endsWith('test_persisted_pdf_export_versioned.js')) {
  runPersistedPdfExportVersionedTests().catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
}
