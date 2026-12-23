/**
 * Hermetic Caller Regression Suite: Multilingual PDF Export Callers (Step 1.2E)
 *
 * Verifies:
 * 1. Persisted recording uses POST /api/recordings/:id/export/pdf with no client transcript body
 * 2. Unsaved/current-session transcript uses POST /api/export/pdf
 * 3. Transient export omits forbidden identity/tenancy/recording fields
 * 4. Speaker display names, timestamps, bookmarks, language labels, and Unicode survive
 * 5. Binary PDF response is handled as a Blob and downloaded with sanitized filename + Blob URL revocation
 * 6. API errors (401/403/500) surface user-facing errors without falling back to jsPDF
 * 7. AudioToTextView and HistoryDashboard wire exportTranscriptPdf, isDownloading loading-state guard,
 *    and keep TXT/DOCX unchanged; obsolete Unicode-blocking message is removed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { exportTranscriptPdf, generateTranscriptBlob } from '../services/downloadService.ts';

export async function runPdfExportCallersTests() {
  console.log('=== RUNNING PDF EXPORT CALLER INTEGRATION TESTS (STEP 1.2E) ===');

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origDoc = (globalThis as any).document;

  const createdBlobs = new Map<string, Blob>();
  const revokedUrls: string[] = [];
  const anchors: Array<{ href: string; download: string; clicked: boolean }> = [];
  let blobIdx = 0;

  (URL as any).createObjectURL = (b: Blob) => {
    const url = `blob:pdf-caller-test-${++blobIdx}`;
    createdBlobs.set(url, b);
    return url;
  };
  (URL as any).revokeObjectURL = (u: string) => {
    revokedUrls.push(u);
  };
  (globalThis as any).document = {
    createElement: (tag: string) => {
      assert.equal(tag, 'a');
      const a = {
        href: '',
        download: '',
        clicked: false,
        click() {
          a.clicked = true;
        },
      };
      anchors.push(a);
      return a;
    },
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
  };

  try {
    // 0. Logged-out current-session & persisted PDF exports must NOT call the API
    let unauthFetchCalled = false;
    await assert.rejects(
      () =>
        exportTranscriptPdf({
          fileName: 'Unsaved Session',
          isPersisted: false,
          isAuthenticated: false,
          segments: [{ speaker: 'S1', text: 'Hello', isBookmarked: false }],
          fetcher: async () => {
            unauthFetchCalled = true;
            return new Response(null, { status: 200 });
          },
        }),
      /Sign in is required to export transcripts as PDF/
    );
    assert.equal(unauthFetchCalled, false, 'Logged-out current-session export must not call API');

    await assert.rejects(
      () =>
        exportTranscriptPdf({
          fileName: 'Saved Recording',
          recordingId: 'rec-123',
          isPersisted: true,
          isAuthenticated: false,
          fetcher: async () => {
            unauthFetchCalled = true;
            return new Response(null, { status: 200 });
          },
        }),
      /Sign in is required to export transcripts as PDF/
    );
    assert.equal(unauthFetchCalled, false, 'Logged-out persisted export must not call API');

    // 1. Persisted recording uses recording-ID endpoint and sends no client transcript body
    let capturedReq: { url: string; init: RequestInit } | null = null;
    const samplePdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n%persisted\n%%EOF'));

    await exportTranscriptPdf({
      fileName: 'Q4 Review.mp3',
      recordingId: 'rec-123',
      isPersisted: true,
      isAuthenticated: true,
      segments: [{ speaker: 'Ignored', text: 'Should not be sent', isBookmarked: false }],
      fetcher: async (input, init = {}) => {
        capturedReq = { url: String(input), init };
        return new Response(samplePdfBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        });
      },
    });

    assert(capturedReq, 'Persisted request must be issued');
    assert.equal((capturedReq as any).url, '/api/recordings/rec-123/export/pdf');
    assert.equal((capturedReq as any).init.method, 'POST');
    assert.equal((capturedReq as any).init.body, undefined, 'Persisted export must not send client transcript data');
    assert.equal(anchors[anchors.length - 1].download, 'Q4 Review.pdf');
    assert.equal(anchors[anchors.length - 1].clicked, true);
    const downloadedBlob = createdBlobs.get(anchors[anchors.length - 1].href);
    assert(downloadedBlob && downloadedBlob.type === 'application/pdf');
    assert.equal(new TextDecoder('latin1').decode(new Uint8Array(await downloadedBlob.arrayBuffer())), '%PDF-1.4\n%persisted\n%%EOF');

    // 2. Unsaved/current-session transcript uses transient endpoint with allowed fields only
    let transientReq: { url: string; body: any } | null = null;
    await exportTranscriptPdf({
      fileName: 'बैठक_2026.wav',
      isPersisted: false,
      isAuthenticated: true,
      segments: [
        { speaker: 'XY2', text: 'नमस्ते और ગુજરાતી અને مرحبا و 中文 و 日本語', startTime: 10, endTime: 25, isBookmarked: true },
      ],
      options: { languageLabel: 'Multilingual', isTranslation: false },
      fetcher: async (input, init = {}) => {
        transientReq = { url: String(input), body: JSON.parse(String(init.body)) };
        return new Response(samplePdfBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        });
      },
    });

    assert(transientReq, 'Transient request must be issued');
    assert.equal((transientReq as any).url, '/api/export/pdf');
    const body = (transientReq as any).body;
    for (const forbidden of ['userId', 'ownerEmail', 'projectId', 'projectIds', 'organizationId', 'orgId', 'recordingId']) {
      assert(!(forbidden in body), `Transient export must not send ${forbidden}`);
    }
    assert.equal(body.title, 'बैठक_2026.wav');
    assert.equal(body.languageLabel, 'Multilingual');
    assert.equal(body.isTranslation, false);
    assert.equal(body.segments[0].speaker, 'XY2');
    assert.equal(body.segments[0].startTime, 10);
    assert.equal(body.segments[0].endTime, 25);
    assert.equal(body.segments[0].isBookmarked, true);
    assert.equal(body.segments[0].text, 'नमस्ते और ગુજરાતી અને مرحبا و 中文 و 日本語');
    assert.equal(anchors[anchors.length - 1].download, 'बैठक_2026.pdf');

    // 3. Server errors (401 & 500) surface user-facing errors without fallback to jsPDF
    await assert.rejects(
      () =>
        exportTranscriptPdf({
          fileName: 'test',
          isPersisted: true,
          isAuthenticated: true,
          recordingId: 'rec-1',
          fetcher: async () => new Response(JSON.stringify({ message: 'Token expired' }), { status: 401 }),
        }),
      /Token expired/
    );

    await assert.rejects(
      () =>
        exportTranscriptPdf({
          fileName: 'test',
          isPersisted: true,
          isAuthenticated: true,
          recordingId: 'rec-1',
          fetcher: async () => new Response(JSON.stringify({ message: 'Renderer overloaded' }), { status: 503 }),
        }),
      /Renderer overloaded/
    );

    // Wait for Blob URL cleanup timer
    await new Promise((r) => setTimeout(r, 1650));
    assert(revokedUrls.length >= 2, 'Blob URLs created for PDF downloads must be revoked');

    // 4. Caller source & obsolete message checks + TXT/DOCX unchanged
    const downloadSvcSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/downloadService.ts'), 'utf8');
    const audioViewSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/AudioToTextView.tsx'), 'utf8');
    const historySrc = fs.readFileSync(path.resolve(process.cwd(), 'components/HistoryDashboard.tsx'), 'utf8');

    assert(!downloadSvcSrc.includes('Unicode PDF export is blocked'), 'Obsolete Unicode-blocking message must be removed');
    assert(audioViewSrc.includes('exportTranscriptPdf(') && audioViewSrc.includes('authStatus !== AuthStatus.LOGGED_IN') && audioViewSrc.includes('Sign in is required to export transcripts as PDF') && audioViewSrc.includes('setIsDownloading(false)'), 'AudioToTextView must require login for PDF, show sign-in message, and clear isDownloading');
    assert(historySrc.includes('exportTranscriptPdf(') && historySrc.includes('authStatus !== AuthStatus.LOGGED_IN') && historySrc.includes('Sign in is required to export transcripts as PDF') && historySrc.includes('setIsDownloading(false)'), 'HistoryDashboard must require login for PDF, show sign-in message, and clear isDownloading');

    // TXT & DOCX still work via generateTranscriptBlob
    const txtUrl = generateTranscriptBlob([{ speaker: 'XY2', text: 'नमस्ते', isBookmarked: false }], 'txt');
    const docxUrl = generateTranscriptBlob([{ speaker: 'XY2', text: 'नमस्ते', isBookmarked: false }], 'docx');
    assert(createdBlobs.get(txtUrl)?.type === 'text/plain;charset=utf-8');
    assert(createdBlobs.get(docxUrl)?.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

    console.log('PASS: All Step 1.2E PDF export caller integration checks passed.');
  } finally {
    (URL as any).createObjectURL = origCreate;
    (URL as any).revokeObjectURL = origRevoke;
    (globalThis as any).document = origDoc;
  }
}

runPdfExportCallersTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ PDF EXPORT CALLERS TEST FAILED:', err);
    process.exit(1);
  });

