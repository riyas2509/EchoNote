import fs from 'node:fs';
import puppeteer, { type Browser } from 'puppeteer-core';

export interface PdfTranscriptSegment {
  speaker: string;
  text: string;
  startTime?: number;
  endTime?: number;
  isBookmarked?: boolean;
}

export interface PdfRenderInput {
  title: string;
  segments: PdfTranscriptSegment[];
  languageLabel?: string;
  isTranslation?: boolean;
}

export const MAX_PDF_SEGMENTS = 5000;
export const MAX_PDF_TOTAL_CHARS = 500_000;
export const PDF_RENDER_TIMEOUT_MS = 30_000;
export const MAX_CONCURRENT_PDF_RENDERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_PDF_RENDERS || '3', 10) || 3
);

export const PDF_FONT_STACK = [
  "'Noto Sans'",
  "'Noto Sans Devanagari'",
  "'Noto Sans Gujarati'",
  "'Noto Sans Arabic'",
  "'Noto Sans CJK SC'",
  "'Noto Sans CJK JP'",
  "'Noto Sans SC'",
  "'Noto Sans JP'",
  "'Nirmala UI'",
  "'Segoe UI'",
  "'DejaVu Sans'",
  'sans-serif',
].join(', ');

export class PdfRenderError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 500, code = 'PDF_RENDER_ERROR') {
    super(message);
    this.name = 'PdfRenderError';
    this.status = status;
    this.code = code;
  }
}

export function escapeHtml(raw: string): string {
  return (raw || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatPdfTimestamp(seconds?: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '';
  }
  const totalSec = Math.floor(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
}

export function formatPdfSegmentTimestamp(seg: Pick<PdfTranscriptSegment, 'startTime' | 'endTime'>): string {
  const start = formatPdfTimestamp(seg.startTime);
  const end = formatPdfTimestamp(seg.endTime);
  if (start && end) return `[${start} - ${end}]`;
  if (start) return `[${start}]`;
  return '';
}

export function validatePdfRenderInput(input: unknown): PdfRenderInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PdfRenderError('Invalid PDF render payload.', 400, 'INVALID_PAYLOAD');
  }
  const obj = input as Record<string, unknown>;
  const rawTitle = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 200) : 'Transcript';
  if (!Array.isArray(obj.segments) || obj.segments.length === 0) {
    throw new PdfRenderError('Transcript must contain at least one segment.', 400, 'EMPTY_TRANSCRIPT');
  }
  if (obj.segments.length > MAX_PDF_SEGMENTS) {
    throw new PdfRenderError(
      `Transcript exceeds maximum of ${MAX_PDF_SEGMENTS} segments for PDF rendering.`,
      413,
      'PAYLOAD_TOO_LARGE'
    );
  }

  let totalChars = rawTitle.length;
  const segments: PdfTranscriptSegment[] = [];

  for (let i = 0; i < obj.segments.length; i++) {
    const seg = obj.segments[i] as Record<string, unknown>;
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
      throw new PdfRenderError(`Invalid segment at index ${i}.`, 400, 'INVALID_SEGMENT');
    }
    const speaker = typeof seg.speaker === 'string' && seg.speaker.trim() ? seg.speaker.trim().slice(0, 120) : 'Speaker';
    const text = typeof seg.text === 'string' ? seg.text : '';
    totalChars += speaker.length + text.length;
    if (totalChars > MAX_PDF_TOTAL_CHARS) {
      throw new PdfRenderError(
        `Transcript exceeds maximum text size of ${MAX_PDF_TOTAL_CHARS} characters for PDF rendering.`,
        413,
        'PAYLOAD_TOO_LARGE'
      );
    }
    segments.push({
      speaker,
      text,
      startTime: typeof seg.startTime === 'number' && Number.isFinite(seg.startTime) ? seg.startTime : undefined,
      endTime: typeof seg.endTime === 'number' && Number.isFinite(seg.endTime) ? seg.endTime : undefined,
      isBookmarked: Boolean(seg.isBookmarked),
    });
  }

  const languageLabel =
    typeof obj.languageLabel === 'string' && obj.languageLabel.trim()
      ? obj.languageLabel.trim().slice(0, 80)
      : undefined;

  return {
    title: rawTitle,
    segments,
    languageLabel,
    isTranslation: Boolean(obj.isTranslation),
  };
}

export function buildTranscriptPdfHtml(input: PdfRenderInput): string {
  const safeTitle = escapeHtml(input.title);
  const metaBadge = input.languageLabel
    ? `<div class="meta-badge" dir="auto">Language: ${escapeHtml(input.languageLabel)} (${
        input.isTranslation ? 'Translated' : 'Original'
      })</div>`
    : '';

  const segmentBlocks = input.segments
    .map((seg) => {
      const ts = formatPdfSegmentTimestamp(seg);
      const tsHtml = ts ? `<span class="timestamp">${escapeHtml(ts)}</span>` : '';
      const bookmarkBadge = seg.isBookmarked ? `<span class="bookmark-tag">Bookmarked</span>` : '';
      return `<article class="segment${seg.isBookmarked ? ' bookmarked' : ''}" dir="auto">
  <header class="segment-header" dir="auto">
    <span class="speaker" dir="auto">${escapeHtml(seg.speaker)}</span>
    <span class="segment-meta">${tsHtml}${bookmarkBadge}</span>
  </header>
  <p class="segment-text" dir="auto">${escapeHtml(seg.text)}</p>
</article>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>${safeTitle}</title>
  <style>
    @page {
      size: A4;
      margin: 18mm 16mm 20mm 16mm;
    }
    * {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      font-family: ${PDF_FONT_STACK};
      font-size: 10.5pt;
      line-height: 1.55;
      color: #0f172a;
      background: #ffffff;
    }
    .doc-header {
      border-bottom: 1.5px solid #cbd5e1;
      padding-bottom: 10px;
      margin-bottom: 16px;
    }
    .doc-title {
      margin: 0 0 6px 0;
      font-size: 15pt;
      font-weight: 700;
      color: #0f172a;
      word-break: break-word;
    }
    .meta-badge {
      display: inline-block;
      font-size: 8.5pt;
      font-weight: 600;
      color: #334155;
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      padding: 2px 8px;
    }
    .segment {
      margin-bottom: 12px;
      padding: 9px 11px;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      background: #f8fafc;
      break-inside: avoid;
      page-break-inside: avoid;
      unicode-bidi: plaintext;
    }
    .segment.bookmarked {
      border-color: #60a5fa;
      background: #eff6ff;
    }
    .segment-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 10px;
      margin-bottom: 5px;
    }
    .speaker {
      font-weight: 700;
      font-size: 9.5pt;
      color: #1e293b;
      unicode-bidi: plaintext;
    }
    .segment-meta {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .timestamp {
      font-family: monospace;
      font-size: 8.5pt;
      color: #64748b;
    }
    .bookmark-tag {
      font-size: 7.5pt;
      font-weight: 700;
      color: #1d4ed8;
      background: #dbeafe;
      padding: 1px 5px;
      border-radius: 3px;
    }
    .segment-text {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      unicode-bidi: plaintext;
      text-align: start;
    }
  </style>
</head>
<body>
  <div class="doc-header">
    <h1 class="doc-title" dir="auto">${safeTitle}</h1>
    ${metaBadge}
  </div>
  <main>
    ${segmentBlocks}
  </main>
</body>
</html>`;
}

export function resolveChromiumExecutable(): string | null {
  const candidates = [
    process.env.CHROMIUM_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of candidates) {
    if (c && c.trim() && fs.existsSync(c.trim())) {
      return c.trim();
    }
  }
  return null;
}

let sharedBrowser: Browser | null = null;
let browserLaunchPromise: Promise<Browser> | null = null;
let activeRenders = 0;

async function getOrLaunchBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.connected) {
    return sharedBrowser;
  }
  if (browserLaunchPromise) {
    return browserLaunchPromise;
  }

  const executablePath = resolveChromiumExecutable();
  if (!executablePath) {
    throw new PdfRenderError(
      'PDF rendering runtime is unavailable in this environment.',
      503,
      'PDF_RENDERER_UNAVAILABLE'
    );
  }

  browserLaunchPromise = puppeteer
    .launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--no-first-run',
      ],
    })
    .then((b) => {
      sharedBrowser = b;
      b.on('disconnected', () => {
        if (sharedBrowser === b) sharedBrowser = null;
      });
      return b;
    })
    .finally(() => {
      browserLaunchPromise = null;
    });

  return browserLaunchPromise;
}

export async function closePdfBrowser(): Promise<void> {
  const b = sharedBrowser;
  sharedBrowser = null;
  if (b) {
    await b.close().catch(() => {});
  }
}

export function getPdfRendererStats() {
  return {
    activeRenders,
    maxConcurrentRenders: MAX_CONCURRENT_PDF_RENDERS,
    browserConnected: Boolean(sharedBrowser?.connected),
  };
}

export async function renderTranscriptPdfBuffer(
  rawInput: PdfRenderInput,
  options?: { timeoutMs?: number }
): Promise<Buffer> {
  const input = validatePdfRenderInput(rawInput);

  if (activeRenders >= MAX_CONCURRENT_PDF_RENDERS) {
    throw new PdfRenderError(
      'PDF rendering service is currently busy. Please retry shortly.',
      429,
      'PDF_CONCURRENCY_LIMIT'
    );
  }

  activeRenders += 1;
  const timeoutMs = options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : PDF_RENDER_TIMEOUT_MS;
  const html = buildTranscriptPdfHtml(input);

  let context: Awaited<ReturnType<Browser['createBrowserContext']>> | null = null;
  let page: Awaited<ReturnType<Browser['newPage']>> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const browser = await getOrLaunchBrowser();
    context = await browser.createBrowserContext();
    page = await context.newPage();

    // Block all network requests, file:// access, and external assets inside Chromium
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (url === 'about:blank' || url.startsWith('data:text/html')) {
        req.continue().catch(() => {});
      } else {
        req.abort('blockedbyclient').catch(() => {});
      }
    });

    const renderWork = async (): Promise<Buffer> => {
      await page!.setContent(html, { waitUntil: 'load', timeout: timeoutMs });
      const uint8 = await page!.pdf({
        format: 'A4',
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: '<div></div>',
        footerTemplate:
          '<div style="width:100%;font-size:8px;color:#64748b;text-align:center;font-family:sans-serif;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
        margin: { top: '18mm', right: '16mm', bottom: '20mm', left: '16mm' },
      });
      return Buffer.from(uint8);
    };

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new PdfRenderError('PDF rendering timed out.', 504, 'PDF_RENDER_TIMEOUT'));
      }, timeoutMs);
    });

    return await Promise.race([renderWork(), timeoutPromise]);
  } catch (err: any) {
    if (err instanceof PdfRenderError) {
      throw err;
    }
    throw new PdfRenderError('Failed to render transcript PDF.', 500, 'PDF_RENDER_FAILED');
  } finally {
    if (timer) clearTimeout(timer);
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    activeRenders = Math.max(0, activeRenders - 1);
  }
}

