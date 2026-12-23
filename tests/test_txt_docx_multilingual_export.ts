/**
 * Focused Verification Suite: TXT/DOCX Language Metadata & Multilingual Export Consistency (Step A.4)
 *
 * Verifies:
 * 1. TXT export includes language metadata when available.
 * 2. DOCX export includes language metadata when available.
 * 3. Original transcript is not labelled as a translation.
 * 4. Translated transcript is labelled correctly when authoritative metadata is available.
 * 5. Missing metadata does not cause a false language claim.
 * 6. Hindi, Gujarati, Arabic, Chinese, and Japanese content survives TXT export.
 * 7. Multilingual content survives DOCX generation.
 * 8. Speaker names and timestamps remain intact.
 * 9. Existing PDF export behavior remains unchanged.
 * 10. resolveExportLanguageOptions handles current-session and persisted metadata authoritatively.
 */

import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  generateTranscriptBlob,
  type ExportTranscriptSegment,
  type TranscriptExportOptions,
} from '../services/downloadService.ts';
import {
  resolveLanguageLabel,
  resolveExportLanguageOptions,
  CANONICAL_LANGUAGE_MAP,
} from '../lib/languageUtils.ts';
import { loadExportTranscriptSegments } from '../lib/transcriptClient.ts';

const blobRegistry = new Map<string, Blob>();
let blobCounter = 0;

function setupDomMocks() {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  blobRegistry.clear();
  blobCounter = 0;

  (URL as any).createObjectURL = (blob: Blob): string => {
    const url = `blob:test-export-${++blobCounter}`;
    blobRegistry.set(url, blob);
    return url;
  };

  (URL as any).revokeObjectURL = (url: string): void => {
    blobRegistry.delete(url);
  };

  return {
    restore: () => {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    },
  };
}

const MULTILINGUAL_FIXTURES: ExportTranscriptSegment[] = [
  {
    speaker: 'Alice (Lead)',
    text: 'Welcome everyone! Let us review Q4 targets.',
    startTime: 0,
    endTime: 10,
    isBookmarked: true,
  },
  {
    speaker: 'राहुल शर्मा',
    text: 'आज की बैठक में हम हिंदी और देवनागरी लिपि की जांच कर रहे हैं।',
    startTime: 11,
    endTime: 30,
    isBookmarked: false,
  },
  {
    speaker: 'પટેલ',
    text: 'ગુજરાતી લખાણ અને વિરામચિહ્નો: બધું બરાબર છે!',
    startTime: 31,
    endTime: 50,
    isBookmarked: false,
  },
  {
    speaker: 'أحمد',
    text: 'مرحبا بكم في الاجتماع، هل الصوت واضح؟',
    startTime: 51,
    endTime: 70,
    isBookmarked: false,
  },
  {
    speaker: '张伟',
    text: '中文转录测试：请确保标点符号与段落完整。',
    startTime: 71,
    endTime: 90,
    isBookmarked: false,
  },
  {
    speaker: '佐藤',
    text: '日本語の文字起こしテスト：ひらがな・カタカナ・漢字。',
    startTime: 91,
    endTime: 120,
    isBookmarked: false,
  },
];

export async function runTxtDocxMultilingualExportTests() {
  console.log('=== RUNNING TXT/DOCX MULTILINGUAL EXPORT & METADATA TESTS (STEP A.4) ===');
  const dom = setupDomMocks();

  try {
    // ------------------------------------------------------------------------
    // 1. TXT export includes language metadata
    // ------------------------------------------------------------------------
    console.log('--- 1. TXT export includes language metadata ---');
    const txtUrlWithMeta = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 2), 'txt', {
      languageLabel: 'Hindi',
      isTranslation: true,
    });
    const txtBlobWithMeta = blobRegistry.get(txtUrlWithMeta)!;
    assert.equal(txtBlobWithMeta.type, 'text/plain;charset=utf-8');
    const txtContentWithMeta = new TextDecoder('utf-8').decode(await txtBlobWithMeta.arrayBuffer());
    assert(txtContentWithMeta.startsWith('Language: Hindi (Translated)\n\n'), 'TXT must include language metadata header');
    assert(txtContentWithMeta.includes('[00:00:11 - 00:00:30] [राहुल शर्मा]: आज की बैठक में हम हिंदी और देवनागरी लिपि کی जांच कर रहे हैं।'.slice(0, 30)));
    console.log('  PASS: TXT export includes language and translation status in header');

    // ------------------------------------------------------------------------
    // 2. DOCX export includes language metadata
    // ------------------------------------------------------------------------
    console.log('--- 2. DOCX export includes language metadata ---');
    const docxUrlWithMeta = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 2), 'docx', {
      languageLabel: 'Gujarati',
      isTranslation: false,
    });
    const docxBlobWithMeta = blobRegistry.get(docxUrlWithMeta)!;
    assert.equal(docxBlobWithMeta.type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

    const docxBytes = new Uint8Array(await docxBlobWithMeta.arrayBuffer());
    const zip = await JSZip.loadAsync(docxBytes);
    const docXml = await zip.file('word/document.xml')!.async('string');
    assert.equal(XMLValidator.validate(docXml), true, 'word/document.xml must be valid XML');
    assert(docXml.includes('Language: Gujarati (Original)'), 'DOCX XML must include language metadata in header run');
    console.log('  PASS: DOCX export includes language and original status in OOXML document body');

    // ------------------------------------------------------------------------
    // 3. Original transcript is not labelled as a translation
    // ------------------------------------------------------------------------
    console.log('--- 3. Original transcript is not labelled as a translation ---');
    // TXT original
    const txtOrigUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'txt', {
      languageLabel: 'English',
      isTranslation: false,
    });
    const txtOrigContent = new TextDecoder('utf-8').decode(await blobRegistry.get(txtOrigUrl)!.arrayBuffer());
    assert(txtOrigContent.startsWith('Language: English (Original)\n\n'), 'Original transcript must be marked (Original)');
    assert(!txtOrigContent.includes('(Translated)'), 'Original transcript must not contain (Translated)');

    // DOCX original
    const docxOrigUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'docx', {
      languageLabel: 'English',
      isTranslation: false,
    });
    const docxOrigXml = await (await JSZip.loadAsync(await blobRegistry.get(docxOrigUrl)!.arrayBuffer()))
      .file('word/document.xml')!
      .async('string');
    assert(docxOrigXml.includes('Language: English (Original)'), 'DOCX must be marked (Original)');
    assert(!docxOrigXml.includes('Translated'), 'DOCX original must not contain Translated');
    console.log('  PASS: Original transcripts are marked (Original) and never as (Translated)');

    // ------------------------------------------------------------------------
    // 4. Translated transcript is labelled correctly when authoritative metadata is available
    // ------------------------------------------------------------------------
    console.log('--- 4. Translated transcript is labelled correctly ---');
    const txtTransUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'txt', {
      languageLabel: 'Spanish',
      isTranslation: true,
    });
    const txtTransContent = new TextDecoder('utf-8').decode(await blobRegistry.get(txtTransUrl)!.arrayBuffer());
    assert(txtTransContent.startsWith('Language: Spanish (Translated)\n\n'));

    const docxTransUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'docx', {
      languageLabel: 'Spanish',
      isTranslation: true,
    });
    const docxTransXml = await (await JSZip.loadAsync(await blobRegistry.get(docxTransUrl)!.arrayBuffer()))
      .file('word/document.xml')!
      .async('string');
    assert(docxTransXml.includes('Language: Spanish (Translated)'));
    console.log('  PASS: Translated transcripts correctly include language label and (Translated) status');

    // ------------------------------------------------------------------------
    // 5. Missing metadata does not cause a false language claim
    // ------------------------------------------------------------------------
    console.log('--- 5. Missing metadata does not cause a false language claim ---');
    // Without options
    const txtNoOptUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'txt');
    const txtNoOptContent = new TextDecoder('utf-8').decode(await blobRegistry.get(txtNoOptUrl)!.arrayBuffer());
    assert(!txtNoOptContent.includes('Language:'), 'TXT must not claim language when metadata is missing');

    const docxNoOptUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'docx');
    const docxNoOptXml = await (await JSZip.loadAsync(await blobRegistry.get(docxNoOptUrl)!.arrayBuffer()))
      .file('word/document.xml')!
      .async('string');
    assert(!docxNoOptXml.includes('Language:'), 'DOCX must not claim language when metadata is missing');

    // With empty options
    const txtEmptyOptUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES.slice(0, 1), 'txt', { isTranslation: false });
    const txtEmptyOptContent = new TextDecoder('utf-8').decode(await blobRegistry.get(txtEmptyOptUrl)!.arrayBuffer());
    assert(!txtEmptyOptContent.includes('Language:'), 'TXT with empty options must not claim language');
    console.log('  PASS: Missing language metadata produces no false language claim');

    // ------------------------------------------------------------------------
    // 6. Hindi, Gujarati, Arabic, Chinese, and Japanese content survives TXT export
    // ------------------------------------------------------------------------
    console.log('--- 6. Multilingual content survives TXT export ---');
    const txtMultiUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES, 'txt', {
      languageLabel: 'Multilingual',
      isTranslation: false,
    });
    const txtMultiBytes = new Uint8Array(await blobRegistry.get(txtMultiUrl)!.arrayBuffer());
    // Verify UTF-8 BOM
    assert.equal(txtMultiBytes[0], 0xef);
    assert.equal(txtMultiBytes[1], 0xbb);
    assert.equal(txtMultiBytes[2], 0xbf);
    const txtMultiText = new TextDecoder('utf-8').decode(txtMultiBytes);

    assert(txtMultiText.includes('Alice (Lead)'), 'English speaker preserved');
    assert(txtMultiText.includes('Welcome everyone! Let us review Q4 targets.'), 'English text preserved');
    assert(txtMultiText.includes('राहुल शर्मा'), 'Hindi speaker preserved');
    assert(txtMultiText.includes('आज की बैठक में हम हिंदी और देवनागरी लिपि की जांच कर रहे हैं।'), 'Hindi text preserved');
    assert(txtMultiText.includes('પટેલ'), 'Gujarati speaker preserved');
    assert(txtMultiText.includes('ગુજરાતી લખાણ અને વિરામચિહ્નો: બધું બરાબર છે!'), 'Gujarati text preserved');
    assert(txtMultiText.includes('أحمد'), 'Arabic speaker preserved');
    assert(txtMultiText.includes('مرحبا بكم في الاجتماع، هل الصوت واضح؟'), 'Arabic text preserved');
    assert(txtMultiText.includes('张伟'), 'Chinese speaker preserved');
    assert(txtMultiText.includes('中文转录测试：请确保标点符号与段落完整。'), 'Chinese text preserved');
    assert(txtMultiText.includes('佐藤'), 'Japanese speaker preserved');
    assert(txtMultiText.includes('日本語の文字起こしテスト：ひらがな・カタカナ・漢字。'), 'Japanese text preserved');
    console.log('  PASS: English, Hindi, Gujarati, Arabic, Chinese, and Japanese survive TXT export verbatim');

    // ------------------------------------------------------------------------
    // 7. Multilingual content survives DOCX generation
    // ------------------------------------------------------------------------
    console.log('--- 7. Multilingual content survives DOCX generation ---');
    const docxMultiUrl = generateTranscriptBlob(MULTILINGUAL_FIXTURES, 'docx', {
      languageLabel: 'Multilingual',
      isTranslation: false,
    });
    const docxMultiBytes = new Uint8Array(await blobRegistry.get(docxMultiUrl)!.arrayBuffer());
    const multiZip = await JSZip.loadAsync(docxMultiBytes);
    const multiDocXml = await multiZip.file('word/document.xml')!.async('string');

    assert(multiDocXml.includes('Alice (Lead)'));
    assert(multiDocXml.includes('Welcome everyone! Let us review Q4 targets.'));
    assert(multiDocXml.includes('राहुल शर्मा'));
    assert(multiDocXml.includes('आज की बैठक में हम हिंदी और देवनागरी लिपि की जांच कर रहे हैं।'));
    assert(multiDocXml.includes('પટેલ'));
    assert(multiDocXml.includes('ગુજરાતી લખાણ અને વિરામચિહ્નો: બધું બરાબર છે!'));
    assert(multiDocXml.includes('أحمد'));
    assert(multiDocXml.includes('مرحبا بكم في الاجتماع، هل الصوت واضح؟'));
    assert(multiDocXml.includes('张伟'));
    assert(multiDocXml.includes('中文转录测试：请确保标点符号与段落完整。'));
    assert(multiDocXml.includes('佐藤'));
    assert(multiDocXml.includes('日本語の文字起こしテスト：ひらがな・カタカナ・漢字。'));
    // Verify Arabic paragraph has RTL / BiDi tags
    const arabicPara = multiDocXml.split('<w:p>').find((p) => p.includes('أحمد')) || '';
    assert(arabicPara.includes('<w:rtl/>') && arabicPara.includes('<w:bidi/>'), 'Arabic in DOCX must have RTL tags');
    console.log('  PASS: Multilingual scripts and RTL properties survive DOCX generation');

    // ------------------------------------------------------------------------
    // 8. Speaker names, timestamps, and bookmarks remain intact
    // ------------------------------------------------------------------------
    console.log('--- 8. Speaker names, timestamps, and bookmarks remain intact ---');
    assert(txtMultiText.includes('**[00:00:00 - 00:00:10] [Alice (Lead)]: Welcome everyone! Let us review Q4 targets.**'), 'Bookmarked segment bolded in TXT');
    assert(txtMultiText.includes('[00:00:11 - 00:00:30] [राहुल शर्मा]: '), 'Timestamp format preserved');

    // In DOCX, bookmarked segment has bold tag
    const alicePara = multiDocXml.split('<w:p>').find((p) => p.includes('Alice (Lead)')) || '';
    assert(alicePara.includes('<w:b/>'), 'Bookmarked segment has <w:b/> run in DOCX');
    console.log('  PASS: Speaker names, timestamps [HH:MM:SS - HH:MM:SS], and bookmarks intact');

    // ------------------------------------------------------------------------
    // 9. Existing PDF export behavior remains unchanged
    // ------------------------------------------------------------------------
    console.log('--- 9. Existing PDF export behavior remains unchanged ---');
    // Client-side PDF with non-Latin-1 throws redirect to server-side PDF
    assert.throws(
      () => generateTranscriptBlob(MULTILINGUAL_FIXTURES, 'pdf'),
      /Client-side PDF generation does not support non-Latin scripts. Use server-side exportTranscriptPdf\(\) instead./
    );
    // Client-side PDF with pure Latin-1 generates blob
    const latinOnly: ExportTranscriptSegment[] = [
      { speaker: 'Presenter', text: 'Hello Latin-1 World', startTime: 0, endTime: 5, isBookmarked: false },
    ];
    const pdfUrl = generateTranscriptBlob(latinOnly, 'pdf');
    assert(blobRegistry.has(pdfUrl));
    console.log('  PASS: Client-side PDF non-Latin-1 check and Latin-1 generation intact');

    // ------------------------------------------------------------------------
    // 10. resolveExportLanguageOptions handles current-session & persisted metadata
    // ------------------------------------------------------------------------
    console.log('--- 10. resolveExportLanguageOptions metadata resolution ---');
    // 10a: Current-session live recording translated to English
    const optsLiveTrans = resolveExportLanguageOptions(
      { sourceType: 'live' },
      null,
      { strategy: 'english' }
    );
    assert.equal(optsLiveTrans.languageLabel, 'English');
    assert.equal(optsLiveTrans.isTranslation, true);

    // 10b: Current-session recorded file with original strategy and sourceLanguage = 'hi'
    const optsRecOrig = resolveExportLanguageOptions(
      { sourceType: 'recorded', sourceLanguage: 'hi' },
      null,
      { strategy: 'original' }
    );
    assert.equal(optsRecOrig.languageLabel, 'Hindi');
    assert.equal(optsRecOrig.isTranslation, false);

    // 10c: Current-session with original strategy but no sourceLanguage
    const optsRecNoLang = resolveExportLanguageOptions(
      { sourceType: 'recorded' },
      null,
      { strategy: 'original' }
    );
    assert.equal(optsRecNoLang.languageLabel, undefined);
    assert.equal(optsRecNoLang.isTranslation, false);

    // 10d: Persisted recording with authoritative versionMetadata (translation)
    const optsPersistedTrans = resolveExportLanguageOptions(
      { sourceLanguage: 'en' },
      {
        version: 2,
        recordingId: 'rec-1',
        userId: 'u-1',
        storageMode: 'chunked_v2',
        segmentCount: 5,
        chunkCount: 1,
        totalBytes: 100,
        createdAt: new Date().toISOString(),
        targetLanguageStrategy: 'gujarati',
        published: true,
      }
    );
    assert.equal(optsPersistedTrans.languageLabel, 'Gujarati');
    assert.equal(optsPersistedTrans.isTranslation, true);

    // 10e: Persisted recording with authoritative versionMetadata (original)
    const optsPersistedOrig = resolveExportLanguageOptions(
      { sourceLanguage: 'en' },
      {
        version: 1,
        recordingId: 'rec-1',
        userId: 'u-1',
        storageMode: 'chunked_v2',
        segmentCount: 5,
        chunkCount: 1,
        totalBytes: 100,
        createdAt: new Date().toISOString(),
        targetLanguageStrategy: 'original',
        sourceLanguage: 'ja',
        published: true,
      }
    );
    assert.equal(optsPersistedOrig.languageLabel, 'Japanese');
    assert.equal(optsPersistedOrig.isTranslation, false);

    // 10f: Persisted legacy recording with recording-level metadata
    const optsLegacy = resolveExportLanguageOptions({
      sourceLanguage: 'Arabic',
    });
    assert.equal(optsLegacy.languageLabel, 'Arabic');
    assert.equal(optsLegacy.isTranslation, false);

    // 10g: Missing metadata returns no language label
    const optsNone = resolveExportLanguageOptions({});
    assert.equal(optsNone.languageLabel, undefined);
    assert.equal(optsNone.isTranslation, false);

    console.log('  PASS: resolveExportLanguageOptions handles all session & persisted scenarios authoritatively');

    // ------------------------------------------------------------------------
    // 11. loadExportTranscriptSegments attaches exportOptions
    // ------------------------------------------------------------------------
    console.log('--- 11. loadExportTranscriptSegments attaches exportOptions ---');
    const mockFetcher = async (url: RequestInfo | URL) => {
      const urlStr = String(url);
      if (urlStr.includes('/transcript')) {
        return new Response(
          JSON.stringify({
            recordingId: 'rec-test',
            version: 1,
            source: 'versioned_chunks',
            versionMetadata: {
              version: 1,
              targetLanguageStrategy: 'french',
              published: true,
            },
            segments: [
              { segmentId: 's1', speaker: 'Speaker 1', text: 'Bonjour', startTime: 0, endTime: 2 },
            ],
            nextCursor: null,
            hasMore: false,
            pageSize: 50,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 404 });
    };

    const loaded = await loadExportTranscriptSegments({
      record: {
        id: 'rec-test',
        activeTranscriptVersion: 1,
        transcriptStorageMode: 'chunked_v2',
        transcript: [],
        speakerMap: {},
        bookmarks: [],
      },
      fetcher: mockFetcher as any,
    });
    assert.equal(loaded.length, 1);
    const attachedOpts = (loaded as any).exportOptions;
    assert(attachedOpts, 'loadExportTranscriptSegments must attach exportOptions');
    assert.equal(attachedOpts.languageLabel, 'French');
    assert.equal(attachedOpts.isTranslation, true);
    console.log('  PASS: loadExportTranscriptSegments successfully propagates server versionMetadata options');

  } finally {
    dom.restore();
  }

  console.log('=== ALL 11 TXT/DOCX MULTILINGUAL EXPORT TESTS PASSED ===');
}

if (process.argv[1]?.endsWith('test_txt_docx_multilingual_export.ts') || process.argv[1]?.endsWith('test_txt_docx_multilingual_export.js')) {
  runTxtDocxMultilingualExportTests()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error('FAILED:', err);
      process.exit(1);
    });
}

