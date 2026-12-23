/**
 * Hermetic Regression Suite: Multilingual Transcript Export & Download (Step 1.2B)
 *
 * Validates:
 * - TXT UTF-8 encoding, BOM, timestamps, language metadata, and filename sanitization
 * - Genuine OOXML DOCX ZIP/XML structure, XML escaping, RTL properties, and Unicode preservation
 * - PDF Latin-1 support and explicit rejection of unsupported non-Latin-1 scripts
 * - Transcription language prompt construction (original vs english vs missing/invalid)
 * - Blob URL ownership, single-revocation lifecycle, error cleanup, and caller safety
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  executeDownload,
  generateTranscriptBlob,
  revokeOwnedBlobUrl,
  sanitizeDownloadFileName,
  type ExportTranscriptSegment,
} from '../services/downloadService.ts';
import {
  buildTranscriptionLanguageInstruction,
  normalizeTranscriptionLanguageStrategy,
} from '../lib/transcriptionPrompt.ts';

const blobRegistry = new Map<string, Blob>();
const revokedUrls: string[] = [];
let blobCounter = 0;

function installDomAndUrlMocks() {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalDocument = (globalThis as any).document;
  const originalWindow = (globalThis as any).window;

  blobRegistry.clear();
  revokedUrls.length = 0;
  blobCounter = 0;

  (URL as any).createObjectURL = (blob: Blob): string => {
    const url = `blob:echonote-test-${++blobCounter}`;
    blobRegistry.set(url, blob);
    return url;
  };

  (URL as any).revokeObjectURL = (url: string): void => {
    revokedUrls.push(url);
    blobRegistry.delete(url);
  };

  const createdAnchors: Array<{ href: string; download: string; clicked: boolean }> = [];
  let throwOnClick = false;

  (globalThis as any).window = {
    location: { host: 'localhost:3000' },
  };

  (globalThis as any).document = {
    createElement: (tag: string) => {
      assert.equal(tag, 'a');
      const anchor = {
        href: '',
        download: '',
        clicked: false,
        click() {
          if (throwOnClick) {
            throw new Error('Simulated click failure');
          }
          anchor.clicked = true;
        },
      };
      createdAnchors.push(anchor);
      return anchor;
    },
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
  };

  return {
    createdAnchors,
    setThrowOnClick: (val: boolean) => {
      throwOnClick = val;
    },
    restore: () => {
      (URL as any).createObjectURL = originalCreateObjectURL;
      (URL as any).revokeObjectURL = originalRevokeObjectURL;
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
    },
  };
}

const MULTILINGUAL_SEGMENTS: ExportTranscriptSegment[] = [
  {
    speaker: 'Alice (Lead)',
    text: 'Welcome everyone! Let us review Q4 targets & milestones <priority="high">.',
    startTime: 0,
    endTime: 12,
    isBookmarked: true,
  },
  {
    speaker: 'राहुल शर्मा',
    text: 'आज की बैठक में हम हिंदी और देवनागरी लिपि की जांच कर रहे हैं।\nदूसरी पंक्ति यहाँ है।',
    startTime: 13,
    endTime: 65,
    isBookmarked: false,
  },
  {
    speaker: 'પટેલ',
    text: 'ગુજરાતી લખાણ અને વિરામચિહ્નો: બધું બરાબર છે!',
    startTime: 66,
    endTime: 125,
    isBookmarked: false,
  },
  {
    speaker: 'أحمد',
    text: 'مرحبا بكم في الاجتماع، هل الصوت واضح؟',
    startTime: 126,
    endTime: 180,
    isBookmarked: false,
  },
  {
    speaker: '张伟',
    text: '中文转录测试：请确保标点符号与段落完整。',
    startTime: 181,
    endTime: 240,
    isBookmarked: false,
  },
  {
    speaker: '佐藤',
    text: '日本語の文字起こしテスト：ひらがな・カタカナ・漢字。',
    startTime: 241,
    endTime: 300,
    isBookmarked: false,
  },
  {
    speaker: 'Mixed Speaker',
    text: 'API latency is 25ms, लेकिन डेटाबेस लोड बढ़ा है & "quotes" need escaping.\x00\x07',
    startTime: 3661,
    endTime: 3725,
    isBookmarked: false,
  },
];

async function runTxtTests() {
  console.log('--- 1. TXT Export Regression Tests ---');
  const urlNoMeta = generateTranscriptBlob(MULTILINGUAL_SEGMENTS, 'txt');
  const blobNoMeta = blobRegistry.get(urlNoMeta);
  assert(blobNoMeta, 'TXT Blob should be created');
  assert.equal(blobNoMeta.type, 'text/plain;charset=utf-8');

  const rawBytes = new Uint8Array(await blobNoMeta.arrayBuffer());
  assert.equal(rawBytes[0], 0xef, 'TXT should start with UTF-8 BOM byte 0xEF');
  assert.equal(rawBytes[1], 0xbb, 'TXT should have UTF-8 BOM byte 0xBB');
  assert.equal(rawBytes[2], 0xbf, 'TXT should have UTF-8 BOM byte 0xBF');

  const decoded = new TextDecoder('utf-8').decode(rawBytes);
  assert(decoded.includes('**[00:00:00 - 00:00:12] [Alice (Lead)]: Welcome everyone!'), 'Bookmarked English segment with timestamp');
  assert(decoded.includes('[00:00:13 - 00:01:05] [राहुल शर्मा]: आज की बैठक में हम हिंदी और देवनागरी लिपि की जांच कर रहे हैं।\nदूसरी पंक्ति यहाँ है।'), 'Hindi Devanagari & newline preserved');
  assert(decoded.includes('[00:01:06 - 00:02:05] [પટેલ]: ગુજરાતી લખાણ અને વિરામચિહ્નો: બધું બરાબર છે!'), 'Gujarati preserved');
  assert(decoded.includes('[00:02:06 - 00:03:00] [أحمد]: مرحبا بكم في الاجتماع، هل الصوت واضح؟'), 'Arabic with RTL punctuation preserved');
  assert(decoded.includes('[00:03:01 - 00:04:00] [张伟]: 中文转录测试：请确保标点符号与段落完整。'), 'Chinese preserved');
  assert(decoded.includes('[00:04:01 - 00:05:00] [佐藤]: 日本語の文字起こしテスト：ひらがな・カタカナ・漢字。'), 'Japanese preserved');
  assert(decoded.includes('[01:01:01 - 01:02:05] [Mixed Speaker]: API latency is 25ms, लेकिन डेटाबेस लोड बढ़ा है'), 'Mixed script & >1hr timestamp preserved');
  assert(!decoded.includes('Language:'), 'Language metadata must NOT appear when not supplied');

  const urlWithMeta = generateTranscriptBlob(MULTILINGUAL_SEGMENTS.slice(0, 1), 'txt', {
    languageLabel: 'Hindi',
    isTranslation: true,
  });
  const decodedWithMeta = new TextDecoder('utf-8').decode(await blobRegistry.get(urlWithMeta)!.arrayBuffer());
  assert(decodedWithMeta.startsWith('Language: Hindi (Translated)\n\n'), 'Optional language metadata appears when supplied');

  // Filename sanitization
  assert.equal(sanitizeDownloadFileName('meeting.mp3', 'TXT'), 'meeting.txt');
  assert.equal(sanitizeDownloadFileName('meeting.mp3_transcript', 'docx'), 'meeting_transcript.docx');
  assert.equal(sanitizeDownloadFileName('Q4: Review / <Draft>*?', 'pdf'), 'Q4_ Review _ _Draft___.pdf');
  assert.equal(sanitizeDownloadFileName('बैठक_2026.wav', 'txt'), 'बैठक_2026.txt');
  assert.equal(sanitizeDownloadFileName('   ...   ', 'txt'), 'echonote_export.txt');
  assert.equal(sanitizeDownloadFileName('', 'docx'), 'echonote_export.docx');

  revokeOwnedBlobUrl(urlNoMeta, 0);
  revokeOwnedBlobUrl(urlWithMeta, 0);
  console.log('PASS: TXT export encoding, Unicode, timestamps, metadata & filenames verified.');
}

async function runDocxTests() {
  console.log('--- 2. DOCX OOXML ZIP/XML Regression Tests ---');
  const url = generateTranscriptBlob(MULTILINGUAL_SEGMENTS, 'docx', {
    languageLabel: 'Multilingual',
    isTranslation: false,
  });
  const blob = blobRegistry.get(url);
  assert(blob, 'DOCX Blob should be created');
  assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const zip = await JSZip.loadAsync(bytes);

  const requiredParts = [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/_rels/document.xml.rels',
    'word/styles.xml',
    'word/document.xml',
  ];
  for (const part of requiredParts) {
    const entry = zip.file(part);
    assert(entry, `DOCX ZIP must contain ${part}`);
    const xml = await entry.async('string');
    assert.equal(XMLValidator.validate(xml), true, `${part} must be well-formed XML`);
  }

  const contentTypesXml = await zip.file('[Content_Types].xml')!.async('string');
  assert(contentTypesXml.includes('wordprocessingml.document.main+xml'), 'Content_Types must declare main document type');

  const relsXml = await zip.file('_rels/.rels')!.async('string');
  assert(relsXml.includes('word/document.xml'), '_rels/.rels must reference word/document.xml');

  const docXml = await zip.file('word/document.xml')!.async('string');
  assert(!docXml.toLowerCase().includes('<html'), 'DOCX must not be disguised HTML');
  assert(!docXml.includes('\x00') && !docXml.includes('\x07'), 'Invalid XML control chars must be stripped');
  assert(docXml.includes('&amp;') && docXml.includes('&lt;') && docXml.includes('&gt;') && docXml.includes('&quot;'), 'XML entities must be escaped');
  assert(docXml.includes('<w:br/>'), 'Multi-line segment must produce <w:br/>');

  const parser = new XMLParser({ ignoreAttributes: false, preserveOrder: false });
  const parsedDoc = parser.parse(docXml);
  const paragraphs = parsedDoc['w:document']?.['w:body']?.['w:p'];
  assert(Array.isArray(paragraphs) && paragraphs.length === MULTILINGUAL_SEGMENTS.length + 1, 'Expected 1 metadata + 7 segment paragraphs');

  // Verify RTL properties on Arabic paragraph only, and not on English paragraph
  const englishParaXml = docXml.split('<w:p>').find((p) => p.includes('Alice (Lead)')) || '';
  const arabicParaXml = docXml.split('<w:p>').find((p) => p.includes('مرحبا بكم')) || '';
  assert(!englishParaXml.includes('<w:bidi/>'), 'English paragraph should not have <w:bidi/>');
  assert(arabicParaXml.includes('<w:bidi/>') && arabicParaXml.includes('<w:rtl/>'), 'Arabic paragraph must include <w:bidi/> and <w:rtl/>');

  // Verify all Unicode scripts survive extraction
  assert(docXml.includes('Language: Multilingual (Original)'));
  assert(docXml.includes('आज की बैठक में हम हिंदी और देवनागरी लिपि की जांच कर रहे हैं।'));
  assert(docXml.includes('ગુજરાતી લખાણ અને વિરામચિહ્નો: બધું બરાબર છે!'));
  assert(docXml.includes('مرحبا بكم في الاجتماع، هل الصوت واضح؟'));
  assert(docXml.includes('中文转录测试：请确保标点符号与段落完整。'));
  assert(docXml.includes('日本語の文字起こしテスト：ひらがな・カタカナ・漢字。'));
  assert(docXml.includes('[01:01:01 - 01:02:05] [Mixed Speaker]: '));

  revokeOwnedBlobUrl(url, 0);
  console.log('PASS: DOCX OOXML ZIP/XML structure, escaping, RTL & Unicode preservation verified.');
}

async function runPdfTests() {
  console.log('--- 3. PDF Supported Script & Explicit Rejection Tests ---');
  const latinOnly: ExportTranscriptSegment[] = [
    { speaker: 'Speaker 1', text: 'Quarterly engineering review completed.', startTime: 5, endTime: 18, isBookmarked: false },
  ];
  const pdfUrl = generateTranscriptBlob(latinOnly, 'pdf');
  const pdfBlob = blobRegistry.get(pdfUrl);
  assert(pdfBlob, 'Latin-1 PDF Blob should be created');
  const pdfText = new TextDecoder('latin1').decode(new Uint8Array(await pdfBlob.arrayBuffer()));
  assert(pdfText.startsWith('%PDF-'), 'Output must be a valid PDF header');
  assert(pdfText.includes('00:00:05 - 00:00:18') && pdfText.includes('Speaker 1'), 'PDF must contain timestamp and speaker');
  revokeOwnedBlobUrl(pdfUrl, 0);

  const unsupportedScripts: Array<[string, string]> = [
    ['Hindi (Devanagari)', 'नमस्ते दुनिया'],
    ['Gujarati', 'નમસ્તે દુનિયા'],
    ['Arabic', 'مرحبا بالعالم'],
    ['Chinese', '你好世界'],
    ['Japanese', 'こんにちは世界'],
    ['Mixed Latin + Hindi', 'Hello नमस्ते'],
  ];

  for (const [label, sample] of unsupportedScripts) {
    assert.throws(
      () => generateTranscriptBlob([{ speaker: 'Speaker 1', text: sample, isBookmarked: false }], 'pdf'),
      (err: any) => {
        assert(err instanceof Error);
        assert(err.message.includes('Client-side PDF generation does not support non-Latin scripts'));
        assert(err.message.includes('exportTranscriptPdf'));
        return true;
      },
      `${label} must be explicitly rejected for PDF rather than silently corrupted`
    );
  }
  console.log('PASS: PDF Latin-1 generation and explicit non-Latin-1 rejection verified.');
}

function runPromptTests() {
  console.log('--- 4. Transcription Prompt Regression Tests ---');
  const originalPrompt = buildTranscriptionLanguageInstruction('original');
  assert(!originalPrompt.toLowerCase().includes('hinglish'), 'original prompt must not force Hinglish');
  assert(originalPrompt.includes('native script'), 'original prompt must request native script');

  const englishPrompt = buildTranscriptionLanguageInstruction('english');
  assert(englishPrompt.includes('Translate all spoken content into English'), 'english prompt must enforce English translation');

  assert.equal(normalizeTranscriptionLanguageStrategy(undefined), 'original');
  assert.equal(normalizeTranscriptionLanguageStrategy(null), 'original');
  assert.equal(normalizeTranscriptionLanguageStrategy(''), 'original');

  for (const bad of ['french', 'hinglish', 'English', 123]) {
    assert.throws(
      () => buildTranscriptionLanguageInstruction(bad),
      /Unsupported targetLanguage strategy/,
      `Unexpected strategy ${String(bad)} must throw`
    );
  }
  console.log('PASS: Transcription language prompt & strategy validation verified.');
}

async function runLifecycleAndCallerTests(mocks: ReturnType<typeof installDomAndUrlMocks>) {
  console.log('--- 5. Blob URL Lifecycle & Caller Contract Tests ---');

  // Owned URL revoked exactly once
  const ownedUrl = generateTranscriptBlob([{ speaker: 'S1', text: 'Hello', isBookmarked: false }], 'txt');
  await executeDownload('hello.mp3', ownedUrl, 'txt');
  assert.equal(mocks.createdAnchors[mocks.createdAnchors.length - 1].download, 'hello.txt');

  // External URL is NOT revoked
  const externalUrl = 'blob:external-do-not-revoke';
  await executeDownload('external', externalUrl, 'txt');

  // Cleanup on error
  const failingOwnedUrl = generateTranscriptBlob([{ speaker: 'S1', text: 'Hello', isBookmarked: false }], 'txt');
  mocks.setThrowOnClick(true);
  await assert.rejects(() => executeDownload('fail_test', failingOwnedUrl, 'txt'), /Simulated click failure/);
  mocks.setThrowOnClick(false);

  // Wait past the 1500ms browser-initiation revocation delay
  await new Promise((resolve) => setTimeout(resolve, 1650));

  assert.equal(revokedUrls.filter((u) => u === ownedUrl).length, 1, 'Owned URL must be revoked exactly once');
  revokeOwnedBlobUrl(ownedUrl, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(revokedUrls.filter((u) => u === ownedUrl).length, 1, 'Repeated revoke must not revoke twice');
  assert.equal(revokedUrls.includes(externalUrl), false, 'External URL must never be revoked');
  assert.equal(revokedUrls.filter((u) => u === failingOwnedUrl).length, 1, 'Owned URL must still be revoked on error');

  // Legacy missing speakerMap / bookmarks safety via caller contract inspection
  const audioViewSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/AudioToTextView.tsx'), 'utf8');
  const historySrc = fs.readFileSync(path.resolve(process.cwd(), 'components/HistoryDashboard.tsx'), 'utf8');
  assert(
    (audioViewSrc.includes('resolveSpeakerDisplayName(q.speakerMap, s.speaker)') || audioViewSrc.includes('q.speakerMap?.[s.speaker]')) &&
      audioViewSrc.includes('startTime: s.startTime'),
    'AudioToTextView must guard speakerMap and pass timestamps'
  );
  assert(
    (historySrc.includes('resolveSpeakerDisplayName(record.speakerMap, s.speaker)') || historySrc.includes('record.speakerMap?.[s.speaker]')) &&
      historySrc.includes('startTime: s.startTime'),
    'HistoryDashboard must guard speakerMap and pass timestamps'
  );

  console.log('PASS: Blob URL lifecycle and caller safety verified.');
}

export async function runMultilingualExportRegressionTests() {
  const mocks = installDomAndUrlMocks();
  try {
    await runTxtTests();
    await runDocxTests();
    await runPdfTests();
    runPromptTests();
    await runLifecycleAndCallerTests(mocks);
    console.log('\n=== ALL MULTILINGUAL EXPORT REGRESSION TESTS PASSED ===');
  } finally {
    mocks.restore();
  }
}

runMultilingualExportRegressionTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ MULTILINGUAL EXPORT REGRESSION SUITE FAILED:', err);
    process.exit(1);
  });
