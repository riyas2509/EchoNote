import assert from 'node:assert';
import { describe, it } from 'node:test';
import type {
  MeetingIntelligence,
  MeetingKeywordIntelligence,
  KeywordAnalysisStatus,
  MeetingKeywordRecord,
  KeywordOccurrence
} from '../types';
import {
  formatTimestamp,
  getCategoryBadgeClass,
  resolveEffectiveKeywordPresentation
} from '../components/MeetingIntelligenceView';

describe('Keyword Intelligence Presentation & View Model', () => {
  const sampleOccurrences: KeywordOccurrence[] = [
    {
      segmentIndex: 0,
      startTime: 12.5,
      endTime: 16.0,
      speaker: 'Alice',
      matchedText: 'Let us migrate to the cloud-native infrastructure architecture.',
      characterStart: 21,
      characterEnd: 62
    },
    {
      segmentIndex: 1,
      startTime: 75.2,
      endTime: 78.4,
      speaker: 'Bob',
      matchedText: 'The architecture looks scalable.',
      characterStart: 4,
      characterEnd: 16
    },
    {
      segmentIndex: 2,
      startTime: 125.0,
      endTime: 130.5,
      speaker: 'Alice',
      matchedText: 'We agreed on the architecture.',
      characterStart: 17,
      characterEnd: 29
    }
  ];

  const sampleKeywords: MeetingKeywordRecord[] = [
    {
      keyword: 'architecture',
      normalizedKeyword: 'architecture',
      category: 'technical',
      frequency: 3,
      relevanceScore: 0.95,
      speakerDistribution: { Alice: 2, Bob: 1 },
      occurrences: sampleOccurrences
    },
    {
      keyword: 'budget approval',
      normalizedKeyword: 'budget approval',
      category: 'decision',
      frequency: 1,
      relevanceScore: 0.88,
      speakerDistribution: { Carol: 1 },
      occurrences: [
        {
          segmentIndex: 3,
          startTime: 185.0,
          endTime: 190.0,
          speaker: 'Carol',
          matchedText: 'We obtained budget approval today.',
          characterStart: 11,
          characterEnd: 26
        }
      ]
    }
  ];

  const canonicalRootIntelligence: MeetingKeywordIntelligence = {
    totalUniqueKeywords: 2,
    totalKeywordOccurrences: 4,
    keywords: sampleKeywords,
    analyzedAt: '2026-11-15T15:00:00.000Z',
    language: 'en'
  };

  const legacyNestedIntelligence: MeetingKeywordIntelligence = {
    totalUniqueKeywords: 1,
    totalKeywordOccurrences: 1,
    keywords: [
      {
        keyword: 'legacy keyword',
        normalizedKeyword: 'legacy keyword',
        category: 'legacy',
        frequency: 1,
        relevanceScore: 0.5,
        speakerDistribution: { LegacyUser: 1 },
        occurrences: []
      }
    ],
    analyzedAt: '2026-11-10T10:00:00.000Z',
    language: 'en'
  };

  const sampleMeetingIntelligence: MeetingIntelligence = {
    productivityScore: 85,
    productivityExplanation: 'Efficient discussion.',
    clarityScore: 90,
    clarityExplanation: 'Clear alignment.',
    actionabilityScore: 80,
    actionabilityExplanation: 'Action items assigned.',
    effectivenessSummary: 'High effectiveness meeting.',
    keyStrengths: ['Punctual', 'Clear ownership'],
    keyWeaknesses: ['Need follow-up on budget'],
    keywordIntelligence: legacyNestedIntelligence
  };

  it('1. Root-level record.keywordIntelligence takes precedence over nested record.meetingIntelligence.keywordIntelligence', () => {
    const presentation = resolveEffectiveKeywordPresentation(
      sampleMeetingIntelligence,
      canonicalRootIntelligence,
      'completed'
    );

    assert.strictEqual(presentation.effectiveStatus, 'completed');
    assert.strictEqual(presentation.totalUniqueKeywords, 2);
    assert.strictEqual(presentation.totalKeywordOccurrences, 4);
    assert.strictEqual(presentation.keywords.length, 2);
    assert.strictEqual(presentation.keywords[0].keyword, 'architecture');
    assert.strictEqual(presentation.keywords[1].keyword, 'budget approval');
    assert.notStrictEqual(presentation.keywords[0].keyword, 'legacy keyword');
  });

  it('2. Legacy fallback to record.meetingIntelligence.keywordIntelligence when root-level is absent', () => {
    const presentation = resolveEffectiveKeywordPresentation(
      sampleMeetingIntelligence,
      undefined, // No root-level keywordIntelligence
      undefined // No explicit status
    );

    assert.strictEqual(presentation.effectiveStatus, 'completed');
    assert.strictEqual(presentation.totalUniqueKeywords, 1);
    assert.strictEqual(presentation.totalKeywordOccurrences, 1);
    assert.strictEqual(presentation.keywords.length, 1);
    assert.strictEqual(presentation.keywords[0].keyword, 'legacy keyword');
  });

  it('3. Total unique keywords and total occurrences correctly computed/displayed', () => {
    const presentation = resolveEffectiveKeywordPresentation(
      undefined,
      canonicalRootIntelligence,
      'completed'
    );

    assert.strictEqual(presentation.totalUniqueKeywords, 2);
    assert.strictEqual(presentation.totalKeywordOccurrences, 4);
    assert.strictEqual(presentation.isAvailable, true);

    // Test fallback computation when total counts omitted on object
    const partialData: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 0,
      totalKeywordOccurrences: 0,
      keywords: sampleKeywords,
      analyzedAt: '2026-11-15T15:00:00.000Z'
    };
    const fallbackPresentation = resolveEffectiveKeywordPresentation(
      undefined,
      partialData,
      'completed'
    );
    assert.strictEqual(fallbackPresentation.totalUniqueKeywords, 0); // Preserves exact value if present
  });

  it('4. Keywords displayed with exact frequencies and categories', () => {
    const presentation = resolveEffectiveKeywordPresentation(
      undefined,
      canonicalRootIntelligence,
      'completed'
    );

    const kw1 = presentation.keywords[0];
    assert.strictEqual(kw1.keyword, 'architecture');
    assert.strictEqual(kw1.frequency, 3);
    assert.strictEqual(kw1.category, 'technical');
    assert.strictEqual(getCategoryBadgeClass(kw1.category), 'bg-sky-50 text-sky-700 border-sky-200');

    const kw2 = presentation.keywords[1];
    assert.strictEqual(kw2.keyword, 'budget approval');
    assert.strictEqual(kw2.frequency, 1);
    assert.strictEqual(kw2.category, 'decision');
    assert.strictEqual(getCategoryBadgeClass(kw2.category), 'bg-purple-50 text-purple-700 border-purple-200');

    // Test category badge fallback for arbitrary categories
    assert.strictEqual(getCategoryBadgeClass('action'), 'bg-amber-50 text-amber-700 border-amber-200');
    assert.strictEqual(getCategoryBadgeClass('business'), 'bg-emerald-50 text-emerald-700 border-emerald-200');
    assert.strictEqual(getCategoryBadgeClass('risk'), 'bg-rose-50 text-rose-700 border-rose-200');
    assert.strictEqual(getCategoryBadgeClass('custom-tag'), 'bg-slate-100 text-slate-700 border-slate-200');
  });

  it('5. Speaker distribution correctly aggregated and exposed per keyword', () => {
    const presentation = resolveEffectiveKeywordPresentation(
      undefined,
      canonicalRootIntelligence,
      'completed'
    );

    const kw1 = presentation.keywords[0];
    assert.deepStrictEqual(kw1.speakerDistribution, { Alice: 2, Bob: 1 });
    assert.strictEqual(kw1.speakerDistribution['Alice'], 2);
    assert.strictEqual(kw1.speakerDistribution['Bob'], 1);

    const kw2 = presentation.keywords[1];
    assert.deepStrictEqual(kw2.speakerDistribution, { Carol: 1 });
  });

  it('6. Occurrence timestamps and speaker attribution formatted/displayed correctly', () => {
    const presentation = resolveEffectiveKeywordPresentation(
      undefined,
      canonicalRootIntelligence,
      'completed'
    );

    const occ1 = presentation.keywords[0].occurrences[0];
    assert.strictEqual(occ1.speaker, 'Alice');
    assert.strictEqual(formatTimestamp(occ1.startTime), '00:12');
    assert.strictEqual(formatTimestamp(occ1.endTime), '00:16');
    assert.ok(occ1.matchedText.includes('cloud-native infrastructure'));

    const occ2 = presentation.keywords[0].occurrences[1];
    assert.strictEqual(occ2.speaker, 'Bob');
    assert.strictEqual(formatTimestamp(occ2.startTime), '01:15');
    assert.strictEqual(formatTimestamp(occ2.endTime), '01:18');

    // Test timestamp format variations: mm:ss and hh:mm:ss
    assert.strictEqual(formatTimestamp(0), '00:00');
    assert.strictEqual(formatTimestamp(59), '00:59');
    assert.strictEqual(formatTimestamp(65), '01:05');
    assert.strictEqual(formatTimestamp(3665), '1:01:05');
    assert.strictEqual(formatTimestamp(-1), '00:00');
    assert.strictEqual(formatTimestamp(NaN), '00:00');
  });

  it('7. Status completed rendering behavior with active and empty keywords', () => {
    // With active keywords
    const activePresentation = resolveEffectiveKeywordPresentation(
      undefined,
      canonicalRootIntelligence,
      'completed'
    );
    assert.strictEqual(activePresentation.effectiveStatus, 'completed');
    assert.strictEqual(activePresentation.isAvailable, true);
    assert.strictEqual(activePresentation.isPending, false);
    assert.strictEqual(activePresentation.isFailed, false);

    // With empty keywords
    const emptyIntelligence: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 0,
      totalKeywordOccurrences: 0,
      keywords: [],
      analyzedAt: '2026-11-15T15:00:00.000Z'
    };
    const emptyPresentation = resolveEffectiveKeywordPresentation(
      undefined,
      emptyIntelligence,
      'completed'
    );
    assert.strictEqual(emptyPresentation.effectiveStatus, 'completed');
    assert.strictEqual(emptyPresentation.keywords.length, 0);
    assert.strictEqual(emptyPresentation.isAvailable, false);
  });

  it('8. Status pending rendering behavior (in-progress state)', () => {
    const pendingPresentation = resolveEffectiveKeywordPresentation(
      sampleMeetingIntelligence,
      undefined,
      'pending'
    );

    assert.strictEqual(pendingPresentation.effectiveStatus, 'pending');
    assert.strictEqual(pendingPresentation.isPending, true);
    assert.strictEqual(pendingPresentation.isAvailable, false);
    assert.strictEqual(pendingPresentation.isFailed, false);
  });

  it('9. Status failed rendering behavior (keywords unavailable, no internal diagnostic leak)', () => {
    // Even if legacy nested data exists, status 'failed' must suppress keyword presentation
    const failedPresentation = resolveEffectiveKeywordPresentation(
      sampleMeetingIntelligence, // contains legacy keywordIntelligence
      canonicalRootIntelligence,
      'failed'
    );

    assert.strictEqual(failedPresentation.effectiveStatus, 'failed');
    assert.strictEqual(failedPresentation.isFailed, true);
    assert.strictEqual(failedPresentation.isPending, false);
    assert.strictEqual(failedPresentation.isAvailable, false);
    assert.strictEqual(failedPresentation.keywords.length, 0);
    assert.strictEqual(failedPresentation.keywordIntelligence, undefined);
  });

  it('10. Backward compatibility when MeetingIntelligence is absent or only partial data is provided', () => {
    // Case A: Only keywordIntelligence is provided (no MeetingIntelligence scores)
    const onlyKeywordsPresentation = resolveEffectiveKeywordPresentation(
      undefined,
      canonicalRootIntelligence,
      undefined
    );
    assert.strictEqual(onlyKeywordsPresentation.effectiveStatus, 'completed');
    assert.strictEqual(onlyKeywordsPresentation.isAvailable, true);
    assert.strictEqual(onlyKeywordsPresentation.keywords.length, 2);

    // Case B: Completely undefined props
    const unanalyzedPresentation = resolveEffectiveKeywordPresentation(
      undefined,
      undefined,
      undefined
    );
    assert.strictEqual(unanalyzedPresentation.effectiveStatus, 'unprocessed');
    assert.strictEqual(unanalyzedPresentation.isAvailable, false);
    assert.strictEqual(unanalyzedPresentation.isPending, false);
    assert.strictEqual(unanalyzedPresentation.isFailed, false);
    assert.strictEqual(unanalyzedPresentation.keywords.length, 0);

    // Case C: Legacy MeetingIntelligence provided with no keywordIntelligence inside it
    const intelligenceWithoutKeywords: MeetingIntelligence = {
      productivityScore: 70,
      productivityExplanation: 'Moderate.',
      clarityScore: 75,
      clarityExplanation: 'Moderate.',
      actionabilityScore: 80,
      actionabilityExplanation: 'Actionable.',
      effectivenessSummary: 'Productive.',
      keyStrengths: [],
      keyWeaknesses: []
    };
    const legacyWithoutKw = resolveEffectiveKeywordPresentation(
      intelligenceWithoutKeywords,
      undefined,
      undefined
    );
    assert.strictEqual(legacyWithoutKw.effectiveStatus, 'unprocessed');
    assert.strictEqual(legacyWithoutKw.isAvailable, false);
    assert.strictEqual(legacyWithoutKw.keywords.length, 0);
  });
});
