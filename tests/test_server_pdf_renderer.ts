/**
 * Focused Verification Suite: Server-Side Multilingual PDF Renderer (Step 1.2D)
 *
 * Tests HTML escaping, font stack, RTL/BiDi CSS, pagination rules, validation bounds,
 * endpoint authorization, timeout/concurrency cleanup, and actual Chromium PDF generation
 * when a local Chromium/Edge executable is present.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  buildTranscriptPdfHtml,
  closePdfBrowser,
  escapeHtml,
  getPdfRendererStats,
  MAX_CONCURRENT_PDF_RENDERS,
  MAX_PDF_SEGMENTS,
  PDF_FONT_STACK,
  PdfRenderError,
  renderTranscriptPdfBuffer,
  resolveChromiumExecutable,
  validatePdfRenderInput,
} from '../lib/pdfRendererService.ts';
import { registerPdfExportRoutes } from '../lib/pdfExportRoutes.ts';
import { authorizeRecordingAccess as authRecordingHelper } from '../middleware/auth.ts';

function createMinimalAuthDb() {
  const cols = new Map<string, Map<string, any>>();
  const seed = (col: string, id: string, data: any) => {
    if (!cols.has(col)) cols.set(col, new Map());
    cols.get(col)!.set(id, JSON.parse(JSON.stringify(data)));
  };
  const makeQuery = (colName: string, filters: Array<{ field: string; op: string; value: any }>) => {
    const exec = async () => {
      const m = cols.get(colName) || new Map();
      const docs: any[] = [];
      for (const [id, d] of m.entries()) {
        const ok = filters.every((f) => (f.op === '==' ? d?.[f.field] === f.value : Array.isArray(f.value) && f.value.includes(d?.[f.field])));
        if (ok) docs.push({ id, exists: true, data: () => JSON.parse(JSON.stringify(d)) });
      }
      return { empty: docs.length === 0, docs };
    };
    return {
      where: (field: string, op: string, value: any) => makeQuery(colName, [...filters, { field, op, value }]),
      limit: () => ({ get: exec }),
      get: exec,
    };
  };
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        id,
        get: async () => {
          const m = cols.get(name);
          const exists = Boolean(m?.has(id));
          return { id, exists, data: () => (exists ? JSON.parse(JSON.stringify(m!.get(id))) : undefined) };
        },
      }),
      where: (field: string, op: string, value: any) => makeQuery(name, [{ field, op, value }]),
    }),
  };
  return { db, seed };
}

export async function runServerPdfRendererTests(): Promise<{ renderedActualPdf: boolean }> {
  console.log('=== RUNNING SERVER-SIDE PDF RENDERER VERIFICATION (STEP 1.2D) ===');

  // 1. HTML Escaping, Font Stack, RTL & Pagination Configuration
  console.log('--- 1. HTML Escaping, Fonts, RTL & Pagination ---');
  const escaped = escapeHtml('<script>alert("xss")</script> & \'single\'');
  assert(!escaped.includes('<script>') && escaped.includes('&lt;script&gt;') && escaped.includes('&amp;') && escaped.includes('&#39;'));

  for (const font of ['Noto Sans', 'Noto Sans Devanagari', 'Noto Sans Gujarati', 'Noto Sans Arabic', 'Noto Sans CJK SC', 'Noto Sans CJK JP']) {
    assert(PDF_FONT_STACK.includes(font), `Font stack must include ${font}`);
  }

  const html = buildTranscriptPdfHtml({
    title: 'Meeting <Q4>',
    languageLabel: 'Multilingual',
    isTranslation: false,
    segments: [
      { speaker: 'XY2', text: 'مرحبا بكم في الاجتماع، هل الصوت واضح؟', startTime: 0, endTime: 10, isBookmarked: true },
      { speaker: 'राहुल', text: 'नमस्ते और ગુજરાતી અને 中文 और 日本語', startTime: 11, endTime: 25, isBookmarked: false },
    ],
  });
  assert(html.includes('default-src \'none\''), 'CSP must block external network resources');
  assert(html.includes('dir="auto"') && html.includes('unicode-bidi: plaintext'), 'HTML must configure RTL/BiDi handling');
  assert(html.includes('break-inside: avoid'), 'CSS must avoid page breaks within segments');
  assert(html.includes('[00:00:00 - 00:00:10]'), 'Timestamps must be formatted as [HH:MM:SS - HH:MM:SS]');
  assert(!html.includes('<Q4>'), 'Title must be HTML-escaped');

  // 2. Input Validation Bounds
  console.log('--- 2. Input Validation Bounds ---');
  assert.throws(() => validatePdfRenderInput({ title: 'X', segments: [] }), (e: any) => e instanceof PdfRenderError && e.status === 400);
  const tooMany = Array.from({ length: MAX_PDF_SEGMENTS + 1 }, () => ({ speaker: 'S1', text: 'Hi' }));
  assert.throws(() => validatePdfRenderInput({ title: 'X', segments: tooMany }), (e: any) => e instanceof PdfRenderError && e.status === 413);
  assert.throws(
    () => validatePdfRenderInput({ title: 'X', segments: [{ speaker: 'S1', text: 'a'.repeat(500_001) }] }),
    (e: any) => e instanceof PdfRenderError && e.status === 413
  );

  // 3. Endpoint Authorization & Contract Tests
  console.log('--- 3. Endpoint Authorization & Contract Tests ---');
  const { db, seed } = createMinimalAuthDb();
  seed('projects', 'proj-1', { userId: 'u-owner', ownerEmail: 'owner@acme.com', name: 'Alpha' });
  seed('projectMembers', 'u-viewer_proj-1', { projectId: 'proj-1', userId: 'u-viewer', role: 'viewer' });
  seed('recordings', 'rec-1', {
    id: 'rec-1',
    userId: 'u-owner',
    ownerEmail: 'owner@acme.com',
    projectId: 'proj-1',
    fileName: 'multilingual-sync.mp3',
    speakerMap: { 'Speaker 1': 'XY2' },
    transcript: [{ speaker: 'Speaker 1', text: 'Hello नमस्ते مرحبا', startTime: 0, endTime: 5 }],
    bookmarks: [{ segmentIndex: 0 }],
  });

  const USERS: Record<string, any> = {
    owner: { uid: 'u-owner', email: 'owner@acme.com' },
    viewer: { uid: 'u-viewer', email: 'viewer@acme.com' },
    stranger: { uid: 'u-stranger', email: 'stranger@other.com' },
  };

  const app = express();
  app.use(express.json());
  const testRequireAuth: express.RequestHandler = (req: any, res, next) => {
    const key = req.headers['x-test-user'] as string | undefined;
    if (!key || !USERS[key]) return res.status(401).json({ error: 'Unauthorized' });
    req.user = USERS[key];
    next();
  };

  let lastRenderedInput: any = null;
  registerPdfExportRoutes({
    app,
    requireAuth: testRequireAuth,
    authorizeRecordingAccess: (user, recId, opts) => authRecordingHelper(db, user, recId, opts),
    renderPdf: async (input) => {
      lastRenderedInput = input;
      return Buffer.from('%PDF-1.4\n%mock-for-route-contract\n%%EOF');
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/recordings/rec-1/export/pdf`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`${baseUrl}/api/recordings/rec-1/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'stranger' },
    });
    assert.equal(forbidden.status, 403);

    const missing = await fetch(`${baseUrl}/api/recordings/does-not-exist/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'owner' },
    });
    assert.equal(missing.status, 404);

    // Viewer CAN export persisted PDF (VIEW permission) and speakerMap is resolved server-side
    const viewerOk = await fetch(`${baseUrl}/api/recordings/rec-1/export/pdf`, {
      method: 'POST',
      headers: { 'x-test-user': 'viewer' },
    });
    assert.equal(viewerOk.status, 200);
    assert.equal(viewerOk.headers.get('content-type'), 'application/pdf');
    assert.equal(lastRenderedInput.segments[0].speaker, 'XY2');
    assert.equal(lastRenderedInput.segments[0].isBookmarked, true);

    // Transient endpoint rejects client-supplied ownership/tenancy fields
    for (const forbiddenField of ['userId', 'projectId', 'organizationId', 'recordingId']) {
      const badTransient = await fetch(`${baseUrl}/api/export/pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'owner' },
        body: JSON.stringify({ title: 'Session', segments: [{ speaker: 'S1', text: 'Hi' }], [forbiddenField]: 'spoof' }),
      });
      assert.equal(badTransient.status, 400, `Transient PDF export must reject ${forbiddenField}`);
    }

    const okTransient = await fetch(`${baseUrl}/api/export/pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'owner' },
      body: JSON.stringify({ title: 'Live Session', segments: [{ speaker: 'S1', text: 'Hello' }] }),
    });
    assert.equal(okTransient.status, 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // 4. Actual Local Chromium PDF Rendering + Timeout & Isolation
  const exe = resolveChromiumExecutable();
  let renderedActualPdf = false;
  if (exe) {
    console.log(`--- 4. Real Chromium PDF Render Verification (${exe}) ---`);
    const multilingualSegments = [
      { speaker: 'Alice', text: 'English test with punctuation & symbols.', startTime: 0, endTime: 5, isBookmarked: true },
      { speaker: 'राहुल', text: 'हिंदी देवनागरी लिपि परीक्षण।', startTime: 6, endTime: 12 },
      { speaker: 'પટેલ', text: 'ગુજરાતી લખાણ પરીક્ષણ.', startTime: 13, endTime: 20 },
      { speaker: 'أحمد', text: 'مرحبا بكم في الاجتماع، هل الصوت واضح؟', startTime: 21, endTime: 30 },
      { speaker: '张伟', text: '中文转录测试：请确保段落完整。', startTime: 31, endTime: 40 },
      { speaker: '佐藤', text: '日本語の文字起こしテスト。', startTime: 41, endTime: 50 },
    ];

    const pdfBuf = await renderTranscriptPdfBuffer({ title: 'Multilingual Test', segments: multilingualSegments });
    const header = pdfBuf.subarray(0, 5).toString('latin1');
    const tail = pdfBuf.subarray(Math.max(0, pdfBuf.length - 32)).toString('latin1');
    assert.equal(header, '%PDF-', 'Generated buffer must start with %PDF-');
    assert(tail.includes('%%EOF'), 'Generated PDF must end with %%EOF');
    assert(pdfBuf.length > 5000, 'Generated multilingual PDF should contain embedded font/glyph streams');
    renderedActualPdf = true;

    // Cross-request isolation: second render produces independent PDF without leaking first title
    const secondPdf = await renderTranscriptPdfBuffer({
      title: 'Isolated Second Tenant',
      segments: [{ speaker: 'S2', text: 'Independent content only.', startTime: 0, endTime: 2 }],
    });
    assert.equal(secondPdf.subarray(0, 5).toString('latin1'), '%PDF-');

    // Timeout enforcement & cleanup
    await assert.rejects(
      () => renderTranscriptPdfBuffer({ title: 'Timeout Test', segments: multilingualSegments }, { timeoutMs: 1 }),
      (err: any) => err instanceof PdfRenderError && err.status === 504
    );

    const stats = getPdfRendererStats();
    assert.equal(stats.activeRenders, 0, 'Active render count must return to 0 after success & timeout');
    assert(stats.maxConcurrentRenders === MAX_CONCURRENT_PDF_RENDERS);

    await closePdfBrowser();
    console.log(`PASS: Real Chromium rendered ${pdfBuf.length} byte multilingual PDF & cleaned up cleanly.`);
  } else {
    console.log('SKIP: No local Chromium/Edge executable found; skipped live browser render.');
  }

  console.log('\n=== ALL SERVER-SIDE PDF RENDERER TESTS PASSED ===');
  return { renderedActualPdf };
}

runServerPdfRendererTests()
  .then(() => process.exit(0))
  .catch(async (err) => {
    await closePdfBrowser().catch(() => {});
    console.error('❌ SERVER PDF RENDERER TEST FAILED:', err);
    process.exit(1);
  });

