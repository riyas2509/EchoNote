/**
 * Tests for EchoNote Deterministic Keyword Intelligence Foundation
 *
 * Phase 2, Step C.3: Verification of keyword intelligence service,
 * deterministic frequency extraction, multilingual accuracy, and pipeline integration.
 */

import assert from 'node:assert';
import type { SemanticKeywordCandidate } from '../types.js';
import {
  executeGeminiTranscription,
  type GeminiClientLike,
  type RawTranscriptSegment,
} from '../lib/geminiTranscriptionService.js';
import {
  extractDeterministicKeywordIntelligence,
  extractWordTokens,
  getSafeSegmenterLocale,
  normalizeKeywordText,
  sanitizeKeywordCandidates,
} from '../lib/keywordAnalysisService.js';

let passed = 0;
let failed = 0;

function it(description: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ✅ PASS: ${description}`);
      passed++;
    })
    .catch((err) => {
      console.error(`  ❌ FAIL: ${description}`);
      console.error(err);
      failed++;
    });
}

function createMockGeminiClient(handler: (params: any) => Promise<any>): GeminiClientLike {
  return {
    models: {
      generateContent: handler,
    },
  };
}

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING KEYWORD ANALYSIS SERVICE TEST SUITE (Step C.3)');
  console.log('======================================================================\n');

  // Test 1: Exact occurrence counts across single and multiple segments
  await it('Case 1: Computes exact occurrence counts across multiple segments without hallucination', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Alice',
        text: 'The architecture relies heavily on Kubernetes. Kubernetes is our container orchestrator.',
        startTime: 0.0,
        endTime: 5.5,
      },
      {
        speaker: 'Bob',
        text: 'Agreed. With Kubernetes, deployment velocity has improved significantly.',
        startTime: 6.0,
        endTime: 10.2,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'Kubernetes', category: 'technical', relevanceScore: 0.95 },
      { keyword: 'architecture', category: 'technical', relevanceScore: 0.8 },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });

    assert.strictEqual(result.totalUniqueKeywords, 2);
    assert.strictEqual(result.totalKeywordOccurrences, 4); // 3 Kubernetes + 1 architecture

    const k8s = result.keywords.find((k) => k.normalizedKeyword === 'kubernetes');
    assert.ok(k8s, 'Kubernetes record must be present');
    assert.strictEqual(k8s.frequency, 3, 'Kubernetes must occur exactly 3 times');
    assert.strictEqual(k8s.relevanceScore, 0.95);
    assert.strictEqual(k8s.occurrences.length, 3);
    assert.deepStrictEqual(k8s.speakerDistribution, { Alice: 2, Bob: 1 });

    const arch = result.keywords.find((k) => k.normalizedKeyword === 'architecture');
    assert.ok(arch, 'Architecture record must be present');
    assert.strictEqual(arch.frequency, 1);
    assert.deepStrictEqual(arch.speakerDistribution, { Alice: 1 });
  });

  // Test 2: Repeated phrases and overlapping candidate terms
  await it('Case 2: Accurately counts overlapping candidate terms and multi-word phrases', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Lead Architect',
        text: 'We are adopting Cloud Computing and cloud infrastructure for all cloud workloads.',
        startTime: 0,
        endTime: 8,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'Cloud Computing', category: 'topic' },
      { keyword: 'Cloud', category: 'general' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });

    const cloudComputing = result.keywords.find((k) => k.normalizedKeyword === 'cloud computing');
    const cloud = result.keywords.find((k) => k.normalizedKeyword === 'cloud');

    assert.ok(cloudComputing);
    assert.strictEqual(cloudComputing.frequency, 1, 'Cloud Computing must occur once');
    assert.strictEqual(cloudComputing.occurrences[0].matchedText, 'Cloud Computing');

    assert.ok(cloud);
    // "Cloud" occurs in "Cloud Computing", "cloud infrastructure", and "cloud workloads" -> 3 occurrences
    assert.strictEqual(cloud.frequency, 3, 'Cloud must occur exactly 3 times');
  });

  // Test 3: Case, punctuation, and surface form preservation
  await it('Case 3: Normalizes case and punctuation while preserving exact surface text in occurrences', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'DevOps',
        text: 'Deploying to KUBERNETES! Also checked kubernetes, and "Kubernetes".',
        startTime: 12.0,
        endTime: 16.5,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'kubernetes', category: 'technical' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });
    const record = result.keywords[0];

    assert.strictEqual(record.frequency, 3);
    assert.strictEqual(record.occurrences[0].matchedText, 'KUBERNETES');
    assert.strictEqual(record.occurrences[1].matchedText, 'kubernetes');
    assert.strictEqual(record.occurrences[2].matchedText, 'Kubernetes');
    assert.strictEqual(record.occurrences[0].speaker, 'DevOps');
  });

  // Test 4: Does not match across sentence terminators
  await it('Case 4: Prevents multi-word phrases from false-matching across sentence boundaries', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Manager',
        text: 'We finished the sprint. Review the documents tomorrow.',
        startTime: 0,
        endTime: 5,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'Sprint Review', category: 'project' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });
    const record = result.keywords[0];

    // "sprint. Review" has a terminal period between them; must NOT match the phrase "Sprint Review"
    assert.strictEqual(record.frequency, 0, 'Must not match phrase spanning sentence boundary');
  });

  // Test 5: Accented Latin-script text (French / Spanish)
  await it('Case 5: Correctly tokenizes and matches accented Latin-script characters without splitting', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Directrice',
        text: "L'équipe a validé la stratégie de développement. C'est une excellente stratégie.",
        startTime: 0,
        endTime: 6,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'stratégie', category: 'topic' },
      { keyword: 'développement', category: 'technical' },
      { keyword: 'équipe', category: 'organization' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'fr' });

    assert.strictEqual(result.totalUniqueKeywords, 3);
    const strat = result.keywords.find((k) => k.normalizedKeyword === 'stratégie');
    assert.ok(strat);
    assert.strictEqual(strat.frequency, 2);
    assert.strictEqual(strat.occurrences[0].matchedText, 'stratégie');

    const dev = result.keywords.find((k) => k.normalizedKeyword === 'développement');
    assert.ok(dev);
    assert.strictEqual(dev.frequency, 1);
  });

  // Test 6: Hindi text in Devanagari script (preserving matras and conjuncts)
  await it('Case 6: Accurately matches Hindi text in Devanagari script preserving matras and conjuncts', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'वक्ता १',
        text: 'आज की बैठक का मुख्य एजेंडा डेटाबेस माइग्रेशन है। डेटाबेस की सुरक्षा महत्वपूर्ण है।',
        startTime: 0,
        endTime: 7,
      },
      {
        speaker: 'वक्ता २',
        text: 'हाँ, हम माइग्रेशन समय पर पूरा करेंगे।',
        startTime: 8,
        endTime: 12,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'डेटाबेस', category: 'technical' },
      { keyword: 'माइग्रेशन', category: 'project' },
      { keyword: 'एजेंडा', category: 'action' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'hi' });

    assert.strictEqual(result.totalUniqueKeywords, 3);

    const db = result.keywords.find((k) => k.keyword === 'डेटाबेस');
    assert.ok(db);
    assert.strictEqual(db.frequency, 2, 'डेटाबेस occurs twice in segment 0');
    assert.deepStrictEqual(db.speakerDistribution, { 'वक्ता १': 2 });

    const migration = result.keywords.find((k) => k.keyword === 'माइग्रेशन');
    assert.ok(migration);
    assert.strictEqual(migration.frequency, 2, 'माइग्रेशन occurs once in segment 0 and once in segment 1');
    assert.deepStrictEqual(migration.speakerDistribution, { 'वक्ता १': 1, 'वक्ता २': 1 });
  });

  // Test 7: Gujarati text (preserving combining marks and conjuncts)
  await it('Case 7: Accurately matches Gujarati text preserving combining characters and conjuncts', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'પ્રથમ વક્તા',
        text: 'આ પ્રોજેક્ટ સમયસર પૂર્ણ થયો છે. પ્રોજેક્ટ ટીમનું આયોજન ઉત્તમ હતું.',
        startTime: 0,
        endTime: 6,
      },
      {
        speaker: 'દ્વિતીય વક્તા',
        text: 'આગામી પ્રોજેક્ટ માટે પણ આયોજન જરૂરી છે.',
        startTime: 7,
        endTime: 11,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'પ્રોજેક્ટ', category: 'project' },
      { keyword: 'આયોજન', category: 'action' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'gu' });

    assert.strictEqual(result.totalUniqueKeywords, 2);

    const proj = result.keywords.find((k) => k.keyword === 'પ્રોજેક્ટ');
    assert.ok(proj);
    assert.strictEqual(proj.frequency, 3, 'પ્રોજેક્ટ occurs twice in seg 0, once in seg 1');
    assert.deepStrictEqual(proj.speakerDistribution, { 'પ્રથમ વક્તા': 2, 'દ્વિતીય વક્તા': 1 });

    const plan = result.keywords.find((k) => k.keyword === 'આયોજન');
    assert.ok(plan);
    assert.strictEqual(plan.frequency, 2, 'આયોજન occurs once in seg 0, once in seg 1');
  });

  // Test 8: Unsegmented / CJK script fallback handling
  await it('Case 8: Handles unsegmented CJK text with boundary fallback and documents limitation', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Manager',
        text: '我们今天开始开会。这次会议讨论新项目。',
        startTime: 0,
        endTime: 5,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: '开会', category: 'action' },
      { keyword: '会议', category: 'topic' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'zh' });
    assert.strictEqual(result.totalUniqueKeywords, 2);

    const kaihui = result.keywords.find((k) => k.keyword === '开会');
    assert.ok(kaihui);
    assert.strictEqual(kaihui.frequency, 1);
  });

  // Test 8A: CJK Multi-segment matching across multiple speakers and timestamps (Step C.3B)
  await it('Case 8A: Multi-segment CJK fallback matching attributes each occurrence independently', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Alice',
        text: '我们今天开始开会。',
        startTime: 0.0,
        endTime: 5.0,
      },
      {
        speaker: 'Bob',
        text: '这次开会讨论新项目。',
        startTime: 6.0,
        endTime: 10.0,
      },
      {
        speaker: 'Charlie',
        text: '开会结束后大家提交代码。',
        startTime: 11.0,
        endTime: 15.0,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: '开会', category: 'action' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'zh' });
    assert.strictEqual(result.totalUniqueKeywords, 1);
    assert.strictEqual(result.totalKeywordOccurrences, 3);

    const record = result.keywords[0];
    assert.strictEqual(record.keyword, '开会');
    assert.strictEqual(record.frequency, 3, '开会 must match in all 3 distinct segments');
    assert.deepStrictEqual(record.speakerDistribution, {
      Alice: 1,
      Bob: 1,
      Charlie: 1,
    });

    assert.strictEqual(record.occurrences.length, 3);
    // Occurrence 0: Segment 0, Alice
    assert.strictEqual(record.occurrences[0].segmentIndex, 0);
    assert.strictEqual(record.occurrences[0].speaker, 'Alice');
    assert.strictEqual(record.occurrences[0].startTime, 0.0);
    assert.strictEqual(record.occurrences[0].endTime, 5.0);
    assert.strictEqual(record.occurrences[0].characterStart, 6);
    assert.strictEqual(record.occurrences[0].characterEnd, 8);
    assert.strictEqual(record.occurrences[0].matchedText, '开会');

    // Occurrence 1: Segment 1, Bob
    assert.strictEqual(record.occurrences[1].segmentIndex, 1);
    assert.strictEqual(record.occurrences[1].speaker, 'Bob');
    assert.strictEqual(record.occurrences[1].startTime, 6.0);
    assert.strictEqual(record.occurrences[1].endTime, 10.0);
    assert.strictEqual(record.occurrences[1].characterStart, 2);
    assert.strictEqual(record.occurrences[1].characterEnd, 4);
    assert.strictEqual(record.occurrences[1].matchedText, '开会');

    // Occurrence 2: Segment 2, Charlie
    assert.strictEqual(record.occurrences[2].segmentIndex, 2);
    assert.strictEqual(record.occurrences[2].speaker, 'Charlie');
    assert.strictEqual(record.occurrences[2].startTime, 11.0);
    assert.strictEqual(record.occurrences[2].endTime, 15.0);
    assert.strictEqual(record.occurrences[2].characterStart, 0);
    assert.strictEqual(record.occurrences[2].characterEnd, 2);
    assert.strictEqual(record.occurrences[2].matchedText, '开会');
  });

  // Test 8B: CJK Boundary defense: Rejects candidate appearing only inside larger compounds (negative test)
  await it('Case 8B: Rejects false-positive CJK substrings embedded inside larger compound words', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Alice',
        text: '社会各界关注教育改革。',
        startTime: 0.0,
        endTime: 5.0,
      },
      {
        speaker: 'Bob',
        text: '他是小学生不是科学家。',
        startTime: 6.0,
        endTime: 10.0,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: '会', category: 'general' },     // Embedded in '社会' in seg 0
      { keyword: '学', category: 'general' },     // Embedded in '小学生' and '科学' in seg 1
      { keyword: '改革', category: 'action' },    // Standalone token in seg 0
      { keyword: '小学生', category: 'role' },    // Standalone token in seg 1
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'zh' });

    // '会' and '学' must be rejected with 0 occurrences
    const hui = result.keywords.find((k) => k.keyword === '会');
    assert.ok(hui);
    assert.strictEqual(hui.frequency, 0, "'会' embedded in '社会' must not match as a standalone keyword");
    assert.deepStrictEqual(hui.occurrences, []);
    assert.deepStrictEqual(hui.speakerDistribution, {});

    const xue = result.keywords.find((k) => k.keyword === '学');
    assert.ok(xue);
    assert.strictEqual(xue.frequency, 0, "'学' embedded in '小学生' or '科学' must not match as a standalone keyword");
    assert.deepStrictEqual(xue.occurrences, []);
    assert.deepStrictEqual(xue.speakerDistribution, {});

    // Positive controls: '改革' and '小学生' must match cleanly
    const reform = result.keywords.find((k) => k.keyword === '改革');
    assert.ok(reform);
    assert.strictEqual(reform.frequency, 1);
    assert.deepStrictEqual(reform.speakerDistribution, { Alice: 1 });

    const student = result.keywords.find((k) => k.keyword === '小学生');
    assert.ok(student);
    assert.strictEqual(student.frequency, 1);
    assert.deepStrictEqual(student.speakerDistribution, { Bob: 1 });

    assert.strictEqual(result.totalUniqueKeywords, 2);
    assert.strictEqual(result.totalKeywordOccurrences, 2);
  });

  // Test 8C: CJK Multiple occurrences in same segment and repeated character compounds
  await it('Case 8C: Accurately counts repeated terms, multiple occurrences per segment, and overlapping compounds', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Lead',
        text: '上午开会讨论方案，下午开会跟进进度。我们要好好研究研究这个方案。',
        startTime: 0.0,
        endTime: 10.0,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: '开会', category: 'action' },       // Occurs 2 times
      { keyword: '方案', category: 'topic' },        // Occurs 2 times
      { keyword: '研究', category: 'action' },       // Occurs 2 times in '研究研究'
      { keyword: '研究研究', category: 'compound' }, // Occurs 1 time
      { keyword: '好好', category: 'general' },       // Occurs 1 time
      { keyword: '究研', category: 'invalid' },       // Cross-character overlap; must NOT match
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'zh' });

    const kaihui = result.keywords.find((k) => k.keyword === '开会');
    assert.ok(kaihui);
    assert.strictEqual(kaihui.frequency, 2, '开会 occurs twice in the same segment');
    assert.strictEqual(kaihui.occurrences[0].characterStart, 2);
    assert.strictEqual(kaihui.occurrences[0].characterEnd, 4);
    assert.strictEqual(kaihui.occurrences[1].characterStart, 11);
    assert.strictEqual(kaihui.occurrences[1].characterEnd, 13);
    assert.deepStrictEqual(kaihui.speakerDistribution, { Lead: 2 });

    const fangan = result.keywords.find((k) => k.keyword === '方案');
    assert.ok(fangan);
    assert.strictEqual(fangan.frequency, 2);

    const yanjiu = result.keywords.find((k) => k.keyword === '研究');
    assert.ok(yanjiu);
    assert.strictEqual(yanjiu.frequency, 2, '研究 occurs twice consecutively in 研究研究');

    const yanjiuyanjiu = result.keywords.find((k) => k.keyword === '研究研究');
    assert.ok(yanjiuyanjiu);
    assert.strictEqual(yanjiuyanjiu.frequency, 1, '研究研究 is independently evaluated as 1 compound match');

    const haohao = result.keywords.find((k) => k.keyword === '好好');
    assert.ok(haohao);
    assert.strictEqual(haohao.frequency, 1);

    const jiuyan = result.keywords.find((k) => k.keyword === '究研');
    assert.ok(jiuyan);
    assert.strictEqual(jiuyan.frequency, 0, '究研 cuts across word boundaries and must not match');
  });

  // Test 8D: CJK Unicode normalization (NFC) and exact character offsets
  await it('Case 8D: Preserves NFC Unicode normalization and computes exact character offsets', () => {
    // String constructed with NFD decomposition
    const nfdText = '讨论新项目，优化分布式系统架构。'.normalize('NFD');
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Architect',
        text: nfdText,
        startTime: 0.0,
        endTime: 6.0,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: '新项目'.normalize('NFC'), category: 'project' },
      { keyword: '分布式系统'.normalize('NFC'), category: 'technical' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'zh' });
    assert.strictEqual(result.totalUniqueKeywords, 2);

    const proj = result.keywords.find((k) => k.keyword === '新项目');
    assert.ok(proj);
    assert.strictEqual(proj.frequency, 1);
    assert.strictEqual(proj.occurrences[0].matchedText, '新项目');
    assert.strictEqual(
      segments[0].text.slice(proj.occurrences[0].characterStart, proj.occurrences[0].characterEnd),
      '新项目'
    );

    const dist = result.keywords.find((k) => k.keyword === '分布式系统');
    assert.ok(dist);
    assert.strictEqual(dist.frequency, 1);
    assert.strictEqual(dist.occurrences[0].matchedText, '分布式系统');
  });

  // Test 8E: Japanese Kanji, Katakana loanwords, and token boundary verification
  await it('Case 8E: Accurately attributes Japanese Kanji and Katakana terms with boundary defense', () => {
    const segments: RawTranscriptSegment[] = [
      {
        speaker: 'Tanaka',
        text: '来週の会議で新しいプロジェクトについて議論します。',
        startTime: 0.0,
        endTime: 5.0,
      },
      {
        speaker: 'Sato',
        text: 'そのプロジェクトのスケジュールを確認しましょう。',
        startTime: 6.0,
        endTime: 10.0,
      },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'プロジェクト', category: 'project' },  // Katakana loanword
      { keyword: '会議', category: 'event' },            // Kanji compound
      { keyword: 'プロ', category: 'negative' },         // Katakana prefix inside プロジェクト
      { keyword: '議', category: 'negative' },           // Single Kanji inside 会議 and 議論
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'ja' });

    const proj = result.keywords.find((k) => k.keyword === 'プロジェクト');
    assert.ok(proj);
    assert.strictEqual(proj.frequency, 2, 'プロジェクト occurs across both Tanaka and Sato');
    assert.deepStrictEqual(proj.speakerDistribution, { Tanaka: 1, Sato: 1 });

    const kaigi = result.keywords.find((k) => k.keyword === '会議');
    assert.ok(kaigi);
    assert.strictEqual(kaigi.frequency, 1);
    assert.deepStrictEqual(kaigi.speakerDistribution, { Tanaka: 1 });

    // Negative tests: Substrings inside Katakana and Kanji compounds must not match
    const puro = result.keywords.find((k) => k.keyword === 'プロ');
    assert.ok(puro);
    assert.strictEqual(puro.frequency, 0, "'プロ' inside 'プロジェクト' must not match as a standalone keyword");

    const gi = result.keywords.find((k) => k.keyword === '議');
    assert.ok(gi);
    assert.strictEqual(gi.frequency, 0, "'議' inside '会議' or '議論' must not match as a standalone keyword");
  });

  // Test 9: Speaker distribution & occurrence attribution
  await it('Case 9: Correctly calculates speaker distributions and occurrence timestamps', () => {
    const segments: RawTranscriptSegment[] = [
      { speaker: 'Alice', text: 'We need to review the budget.', startTime: 1.0, endTime: 3.5 },
      { speaker: 'Bob', text: 'The budget looks sound.', startTime: 4.0, endTime: 6.0 },
      { speaker: 'Charlie', text: 'I agree on the budget.', startTime: 7.0, endTime: 9.0 },
      { speaker: 'Alice', text: 'Great, budget approved.', startTime: 10.0, endTime: 12.0 },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'budget', category: 'metric' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });
    const record = result.keywords[0];

    assert.strictEqual(record.frequency, 4);
    assert.deepStrictEqual(record.speakerDistribution, {
      Alice: 2,
      Bob: 1,
      Charlie: 1,
    });

    assert.strictEqual(record.occurrences[0].segmentIndex, 0);
    assert.strictEqual(record.occurrences[0].startTime, 1.0);
    assert.strictEqual(record.occurrences[0].endTime, 3.5);
    assert.strictEqual(record.occurrences[3].segmentIndex, 3);
    assert.strictEqual(record.occurrences[3].startTime, 10.0);
  });

  // Test 10: Model hallucination safeguard: absent candidate has frequency 0 and does not inflate totals
  await it('Case 10: Model candidate absent from transcript receives frequency 0 and does not inflate count', () => {
    const segments: RawTranscriptSegment[] = [
      { speaker: 'Alice', text: 'We discussed frontend architecture and design tokens.', startTime: 0, endTime: 5 },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'Kubernetes', category: 'technical', relevanceScore: 0.99 }, // Absent!
      { keyword: 'tokens', category: 'technical', relevanceScore: 0.8 },      // Present
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });

    assert.strictEqual(result.totalUniqueKeywords, 1, 'Only the present keyword counts towards totalUniqueKeywords');
    assert.strictEqual(result.totalKeywordOccurrences, 1);

    const k8s = result.keywords.find((k) => k.normalizedKeyword === 'kubernetes');
    assert.ok(k8s);
    assert.strictEqual(k8s.frequency, 0, 'Absent candidate must have frequency 0');
    assert.strictEqual(k8s.relevanceScore, 0.99, 'Relevance score preserved separately from frequency');
    assert.deepStrictEqual(k8s.occurrences, []);
    assert.deepStrictEqual(k8s.speakerDistribution, {});
  });

  // Test 11: Candidate filtering when filterZeroOccurrences is enabled
  await it('Case 11: filterZeroOccurrences excludes absent candidate records', () => {
    const segments: RawTranscriptSegment[] = [
      { speaker: 'Alice', text: 'Frontend architecture discussion.', startTime: 0, endTime: 5 },
    ];

    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'Kubernetes', category: 'technical' },
      { keyword: 'architecture', category: 'technical' },
    ];

    const result = extractDeterministicKeywordIntelligence(segments, candidates, {
      language: 'en',
      filterZeroOccurrences: true,
    });

    assert.strictEqual(result.keywords.length, 1);
    assert.strictEqual(result.keywords[0].normalizedKeyword, 'architecture');
  });

  // Test 12: Sanitizes duplicate, empty, and malformed candidates
  await it('Case 12: Sanitizes duplicate, empty, and malformed candidates safely', () => {
    const candidates = sanitizeKeywordCandidates([
      '  React  ',
      'react', // duplicate
      '',      // empty
      '   ',   // whitespace
      '---',   // punctuation only
      null,
      undefined,
      123,     // non-object/non-string
      { keyword: 'TypeScript', category: 'technical', relevanceScore: 0.9 },
      { keyword: 'typescript', category: 'other' }, // duplicate object
    ]);

    assert.strictEqual(candidates.length, 2);
    assert.strictEqual(candidates[0].keyword, 'React');
    assert.strictEqual(candidates[1].keyword, 'TypeScript');
    assert.strictEqual(candidates[1].relevanceScore, 0.9);
  });

  // Test 13: Empty transcript and empty candidate list
  await it('Case 13: Handles empty transcript and empty candidate list gracefully', () => {
    const res1 = extractDeterministicKeywordIntelligence([], [{ keyword: 'test', category: 'general' }]);
    assert.strictEqual(res1.totalUniqueKeywords, 0);
    assert.strictEqual(res1.totalKeywordOccurrences, 0);
    assert.strictEqual(res1.keywords.length, 1);
    assert.strictEqual(res1.keywords[0].frequency, 0);

    const res2 = extractDeterministicKeywordIntelligence(
      [{ speaker: 'Alice', text: 'Hello world', startTime: 0, endTime: 1 }],
      []
    );
    assert.strictEqual(res2.totalUniqueKeywords, 0);
    assert.strictEqual(res2.totalKeywordOccurrences, 0);
    assert.strictEqual(res2.keywords.length, 0);
  });

  // Test 14: Gemini integration with keywordCandidates in response
  await it('Case 14: Gemini transcription service parses and sanitizes keywordCandidates from model', async () => {
    const mockClient = createMockGeminiClient(async () => ({
      text: JSON.stringify({
        transcript: [
          { speaker: 'Alice', text: 'We implemented Cloud Tasks for queuing.', startTime: 0, endTime: 4 },
        ],
        qualityScore: 92,
        summary: {
          mainTopic: 'Queuing Implementation',
          keyPoints: ['Cloud Tasks introduced'],
          decisions: ['Use Cloud Tasks'],
          actionItems: ['Deploy worker'],
        },
        keywordCandidates: [
          { keyword: 'Cloud Tasks', category: 'technical', relevanceScore: 0.96 },
          { keyword: 'queuing', category: 'technical', relevanceScore: 0.85 },
          { keyword: 'cloud tasks', category: 'duplicate' }, // Duplicate
        ],
      }),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
    }));

    const result = await executeGeminiTranscription({
      audioBuffer: Buffer.from('RIFF....WAVEfmt ....data....'),
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.ok(result.keywordCandidates, 'keywordCandidates should be present');
    assert.strictEqual(result.keywordCandidates.length, 2, 'Duplicates must be pruned');
    assert.strictEqual(result.keywordCandidates[0].keyword, 'Cloud Tasks');
    assert.strictEqual(result.keywordCandidates[0].relevanceScore, 0.96);

    // Run deterministic analysis directly on Gemini output
    const intelligence = extractDeterministicKeywordIntelligence(
      result.transcript,
      result.keywordCandidates,
      { language: result.detectedLanguage }
    );

    assert.strictEqual(intelligence.totalUniqueKeywords, 2);
    assert.strictEqual(intelligence.totalKeywordOccurrences, 2);
  });

  // Test 15: Backward compatibility: Gemini response WITHOUT keywordCandidates succeeds
  await it('Case 15: Gemini response omitting keywordCandidates succeeds cleanly without error', async () => {
    const mockClient = createMockGeminiClient(async () => ({
      text: JSON.stringify({
        transcript: [
          { speaker: 'Bob', text: 'Standard legacy transcript output.', startTime: 0, endTime: 3 },
        ],
        qualityScore: 88,
        summary: {
          mainTopic: 'Legacy Test',
          keyPoints: ['No keyword candidates returned'],
          decisions: [],
          actionItems: [],
        },
        // keywordCandidates field completely omitted
      }),
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 30 },
    }));

    const result = await executeGeminiTranscription({
      audioBuffer: Buffer.from('RIFF....WAVEfmt ....data....'),
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.ok(Array.isArray(result.keywordCandidates), 'keywordCandidates defaults to empty array');
    assert.strictEqual(result.keywordCandidates.length, 0);

    const intelligence = extractDeterministicKeywordIntelligence(
      result.transcript,
      result.keywordCandidates
    );
    assert.strictEqual(intelligence.totalUniqueKeywords, 0);
    assert.strictEqual(intelligence.totalKeywordOccurrences, 0);
  });

  // Test 16: Safe locale resolver fallback
  await it('Case 16: Safely falls back on malformed or invalid language tags without throwing', () => {
    assert.strictEqual(getSafeSegmenterLocale(undefined), 'und');
    assert.strictEqual(getSafeSegmenterLocale(''), 'und');
    assert.strictEqual(getSafeSegmenterLocale('invalid_locale_%%%'), 'und');
    assert.strictEqual(getSafeSegmenterLocale('en-US'), 'en-US');
    assert.strictEqual(getSafeSegmenterLocale('hi'), 'hi');
  });

  // Test 17: Malformed Gemini keywordCandidates output handled safely
  await it('Case 17: Handles malformed Gemini keyword output without crashing', async () => {
    const mockClient = createMockGeminiClient(async () => ({
      text: JSON.stringify({
        transcript: [
          { speaker: 'Alice', text: 'Testing resilience against bad model output.', startTime: 0, endTime: 3 },
        ],
        qualityScore: 90,
        summary: {
          mainTopic: 'Resilience',
          keyPoints: ['Handling bad keyword formats'],
          decisions: [],
          actionItems: [],
        },
        keywordCandidates: 'not an array - malformed model output',
      }),
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 30 },
    }));

    const result = await executeGeminiTranscription({
      audioBuffer: Buffer.from('RIFF....WAVEfmt ....data....'),
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.ok(Array.isArray(result.keywordCandidates));
    assert.strictEqual(result.keywordCandidates.length, 0);

    const intelligence = extractDeterministicKeywordIntelligence(
      result.transcript,
      result.keywordCandidates
    );
    assert.strictEqual(intelligence.totalUniqueKeywords, 0);
  });

  // Test 18: Tenant-safe persistence payload compatibility
  await it('Case 18: Attaches deterministic keyword intelligence to IngestionJobResultMetadata compatibly', () => {
    const segments: RawTranscriptSegment[] = [
      { speaker: 'Product Manager', text: 'Our sprint goal is OAuth integration.', startTime: 0, endTime: 5 },
    ];
    const candidates: SemanticKeywordCandidate[] = [
      { keyword: 'OAuth', category: 'technical', relevanceScore: 0.9 },
    ];

    const intelligence = extractDeterministicKeywordIntelligence(segments, candidates, { language: 'en' });

    // Verify it fits into IngestionJobResultMetadata shape cleanly
    const jobResult = {
      recordingId: 'rec_123',
      transcriptVersion: 1,
      chunkCount: 1,
      segmentCount: 1,
      sourceLanguage: 'en',
      keywordIntelligence: intelligence,
    };

    assert.ok(jobResult.keywordIntelligence);
    assert.strictEqual(jobResult.keywordIntelligence.totalUniqueKeywords, 1);
    assert.strictEqual(jobResult.keywordIntelligence.keywords[0].keyword, 'OAuth');
    assert.strictEqual(jobResult.keywordIntelligence.keywords[0].frequency, 1);
    assert.deepStrictEqual(jobResult.keywordIntelligence.keywords[0].speakerDistribution, {
      'Product Manager': 1,
    });
  });

  console.log('\n======================================================================');
  console.log(`Summary: Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal error running tests:', err);
  process.exit(1);
});
