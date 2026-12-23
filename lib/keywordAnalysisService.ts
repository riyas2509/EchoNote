/**
 * EchoNote Deterministic Keyword Intelligence & Analysis Service
 *
 * Phase 2, Step C.3: Foundational keyword intelligence service.
 *
 * Architecture & Guarantees:
 * 1. Semantic Discovery vs. Deterministic Frequency Separation:
 *    - Model-generated keyword candidates and relevance scores (0.0 - 1.0) represent semantic intent.
 *    - Occurrence counts, positions, timestamps, and speaker distributions are STRICTLY calculated
 *      deterministically from the canonical transcript segments.
 *    - Model confidence scores are NEVER presented or used as occurrence frequencies.
 * 2. Exact Tokenization & Unicode Standardization:
 *    - Uses native ECMA-402 `Intl.Segmenter` (Unicode UAX #29 standard) for locale-aware word boundary detection.
 *    - Normalizes all text to Unicode Normalization Form C (NFC) and canonical lowercase for matching.
 *    - Preserves combining marks, vowel signs (matras), and conjunct sequences in Indic scripts (Hindi, Gujarati).
 *    - Preserves accented characters in Latin-derived scripts (French, Spanish, German, Portuguese).
 *    - Preserves exact surface forms (original casing and punctuation) in `matchedText` for UI presentation.
 * 3. Contiguous Phrase & Multi-Word Matching:
 *    - Matches single-word and multi-word phrase candidates sequentially against segment word tokens.
 *    - Prevents false-positive matches spanning terminal punctuation (e.g. periods, question marks, newlines,
 *      Devanagari dandas '।') to avoid bridging across separate sentences or clauses.
 * 4. Language-Specific Boundaries & CJK Limitations:
 *    - For space-delimited and Indic scripts, word boundary detection is robust and deterministic.
 *    - For unsegmented scripts (Chinese, Japanese), `Intl.Segmenter` applies ICU dictionary-based segmentation;
 *      a secondary boundary-safe substring matching fallback is provided for compound technical terms.
 *      Limitations regarding domain-specific compounding without custom dictionaries are explicitly documented.
 * 5. Speaker Attribution & Provenance:
 *    - Every verified occurrence is attributed directly to the transcript segment's speaker label.
 *    - Calculates deterministic speaker distribution tallies (e.g. `{ "Speaker 1": 3, "Speaker 2": 1 }`).
 *    - Captures segment index, start/end timestamps in seconds, and character offsets.
 * 6. Hallucination Safeguard:
 *    - Model-generated candidates that do not appear in the transcript receive frequency: 0, occurrences: [],
 *      and do not increment `totalKeywordOccurrences` or `totalUniqueKeywords`.
 */

import type {
  KeywordCategory,
  KeywordOccurrence,
  MeetingKeywordIntelligence,
  MeetingKeywordRecord,
  SemanticKeywordCandidate,
  TranscriptSegment,
} from '../types.js';
import type { RawTranscriptSegment } from './geminiTranscriptionService.js';
import {
  normalizeBcp47OrUnknown,
  resolveLanguageSegmenterLocale,
} from './languageUtils.js';

interface IntlSegmentData {
  segment: string;
  index: number;
  input: string;
  isWordLike?: boolean;
}

interface IntlSegmenterInstance {
  segment(input: string): Iterable<IntlSegmentData>;
}

interface IntlSegmenterConstructor {
  new (
    locales?: string | string[],
    options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
  ): IntlSegmenterInstance;
  supportedLocalesOf(locales: string | string[]): string[];
}

const IntlSegmenter = (Intl as unknown as { Segmenter?: IntlSegmenterConstructor }).Segmenter;

/**
 * Punctuation characters considered sentence or clause terminators.
 * Words separated by these characters cannot form a single contiguous phrase.
 */
const SENTENCE_TERMINATORS = new Set<string>([
  '.',
  '!',
  '?',
  ';',
  ':',
  '\n',
  '\r',
  '\t',
  '|',
  '/',
  '\\',
  '—',
  '–',
  '।', // Devanagari danda
  '॥', // Devanagari double danda
  '。', // CJK full stop
  '！', // CJK exclamation
  '？', // CJK question
  '；', // CJK semicolon
  '：', // CJK fullwidth colon
]);

/**
 * Regex matching CJK / unsegmented character ranges:
 * - Han ideographs (\u4e00-\u9fff)
 * - Hiragana (\u3040-\u309f)
 * - Katakana (\u30a0-\u30ff)
 */
const CJK_CHAR_REGEX = /[\u4e00-\u9fff\u3040-\u30ff]/;

export interface KeywordAnalysisOptions {
  /**
   * BCP 47 language tag (e.g. 'en', 'hi', 'gu', 'fr', 'es').
   * If omitted or unsupported, falls back to 'und' (undetermined/universal UAX #29).
   */
  language?: string;

  /**
   * Whether to exclude keywords with 0 verified occurrences from the resulting keywords array.
   * Default: false (preserves all validated candidates with frequency: 0 to record negative findings).
   */
  filterZeroOccurrences?: boolean;

  /**
   * Additional explicit keywords or candidate terms to evaluate alongside model candidates.
   */
  additionalKeywords?: (string | SemanticKeywordCandidate)[];
}

/**
 * Resolves a safe, valid BCP 47 language tag supported by `Intl.Segmenter`.
 * Invalid tags never reach `Intl.Segmenter` unchecked; unsupported locales fall back to `'und'`.
 */
export function getSafeSegmenterLocale(locale?: unknown): string {
  return resolveLanguageSegmenterLocale(locale);
}

/**
 * Standardizes a raw keyword string into canonical normalized form:
 * - Unicode NFC normalization
 * - Trimmed leading/trailing whitespace
 * - Collapsed internal whitespace
 * - Canonical lowercase
 */
export function normalizeKeywordText(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export interface WordToken {
  text: string;
  lower: string;
  start: number;
  end: number;
}

/**
 * Tokenizes text into word-like tokens using Intl.Segmenter with precise character offsets.
 * Handles apostrophe-elided words (e.g. French "L'équipe", Italian "l'arte") by decomposing
 * elided words into separate constituent tokens while preserving exact character offsets.
 */
export function extractWordTokens(text: string, locale = 'und'): WordToken[] {
  if (!text || typeof text !== 'string') return [];
  const normalized = text.normalize('NFC');
  const safeLocale = getSafeSegmenterLocale(locale);
  const tokens: WordToken[] = [];

  if (IntlSegmenter) {
    const segmenter = new IntlSegmenter(safeLocale, { granularity: 'word' });

    for (const seg of segmenter.segment(normalized)) {
      if (seg.isWordLike) {
        if (seg.segment.includes("'") || seg.segment.includes('\u2019')) {
          const regex = /[^'\u2019]+/g;
          let match: RegExpExecArray | null;
          while ((match = regex.exec(seg.segment)) !== null) {
            const part = match[0];
            tokens.push({
              text: part,
              lower: part.toLowerCase(),
              start: seg.index + match.index,
              end: seg.index + match.index + part.length,
            });
          }
        } else {
          tokens.push({
            text: seg.segment,
            lower: seg.segment.toLowerCase(),
            start: seg.index,
            end: seg.index + seg.segment.length,
          });
        }
      }
    }
  } else {
    // Unicode-aware regex fallback matching word characters, letters, marks, and numbers
    const fallbackRegex = /[\p{L}\p{M}\p{N}]+/gu;
    let match: RegExpExecArray | null;
    while ((match = fallbackRegex.exec(normalized)) !== null) {
      const part = match[0];
      tokens.push({
        text: part,
        lower: part.toLowerCase(),
        start: match.index,
        end: match.index + part.length,
      });
    }
  }

  return tokens;
}

/**
 * Sanitizes and deduplicates raw keyword candidates.
 * Rejects empty strings, strings containing only punctuation, and duplicates.
 */
export function sanitizeKeywordCandidates(
  candidates?: unknown[]
): SemanticKeywordCandidate[] {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const result: SemanticKeywordCandidate[] = [];
  const seenNormalized = new Set<string>();

  for (const item of candidates) {
    let rawKeyword = '';
    let category: KeywordCategory | string = 'general';
    let relevanceScore: number | undefined = undefined;

    if (typeof item === 'string') {
      rawKeyword = item;
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (typeof obj.keyword === 'string') {
        rawKeyword = obj.keyword;
      }
      if (typeof obj.category === 'string' && obj.category.trim().length > 0) {
        category = obj.category.trim().toLowerCase();
      }
      if (typeof obj.relevanceScore === 'number' && Number.isFinite(obj.relevanceScore)) {
        relevanceScore = Math.max(0, Math.min(1, obj.relevanceScore));
      }
    }

    const trimmed = rawKeyword.normalize('NFC').trim();
    if (trimmed.length === 0) continue;

    const normalized = normalizeKeywordText(trimmed);
    if (normalized.length === 0 || seenNormalized.has(normalized)) continue;

    // Verify that the candidate contains at least one alphanumeric or Unicode word character
    const tokens = extractWordTokens(trimmed);
    const hasWordTokens = tokens.length > 0;
    const isCjk = CJK_CHAR_REGEX.test(trimmed);

    if (!hasWordTokens && !isCjk) {
      continue;
    }

    seenNormalized.add(normalized);
    result.push({
      keyword: trimmed,
      category,
      ...(relevanceScore !== undefined ? { relevanceScore } : {}),
    });
  }

  return result;
}

/**
 * Checks whether intervening text between consecutive word tokens contains
 * terminal sentence/clause punctuation.
 */
function hasInterveningSentenceTerminator(
  fullText: string,
  startOffset: number,
  endOffset: number
): boolean {
  if (startOffset >= endOffset) return false;
  const intervening = fullText.slice(startOffset, endOffset);
  for (const ch of intervening) {
    if (SENTENCE_TERMINATORS.has(ch)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a character at the specified index is whitespace, Unicode punctuation, or a symbol.
 */
function isBoundaryCharacter(ch: string): boolean {
  if (!ch) return true;
  return /[\s\p{P}\p{S}]/u.test(ch);
}

const ASCII_TOKEN_REGEX = /^[\x00-\x7F]+$/;
const UNICODE_LETTER_REGEX = /\p{L}/u;
const ENGLISH_FALLBACK_STOPWORDS = new Set<string>([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'have',
  'were',
  'been',
  'will',
  'what',
  'when',
  'your',
  'about',
]);

/**
 * Deterministically extracts keyword candidates directly from transcript segments
 * when model-generated `keywordCandidates` are unavailable.
 *
 * Level of language support:
 * - Provides Unicode-aware word tokenization (`Intl.Segmenter` UAX #29 with
 *   `\p{L}\p{M}\p{N}` fallback) and Unicode NFC normalization across Latin,
 *   accented Latin, Indic (e.g., Hindi/Devanagari, Gujarati), Cyrillic, Arabic,
 *   and CJK scripts, including mixed-language transcripts.
 * - Does NOT perform language-specific stemming, lemmatization, or part-of-speech
 *   tagging; only a minimal English stopword filter is applied to ASCII tokens.
 */
export function extractDeterministicKeywordCandidatesFromSegments(
  segments: (RawTranscriptSegment | TranscriptSegment)[],
  options?: { language?: string }
): string[] {
  if (!Array.isArray(segments) || segments.length === 0) {
    return [];
  }

  const safeLocale = getSafeSegmenterLocale(options?.language);
  const candidatesByNormalized = new Map<string, string>();

  for (const seg of segments) {
    const rawText = typeof seg?.text === 'string' ? seg.text : '';
    if (!rawText) continue;

    const tokens = extractWordTokens(rawText, safeLocale);
    for (const token of tokens) {
      const surface = token.text.normalize('NFC').trim();
      if (!surface) continue;

      // Require at least one Unicode letter so pure numbers/punctuation are excluded
      if (!UNICODE_LETTER_REGEX.test(surface)) {
        continue;
      }

      const codepointLength = Array.from(surface).length;
      const isAscii = ASCII_TOKEN_REGEX.test(surface);

      if (isAscii) {
        if (codepointLength < 3 || codepointLength > 25) {
          continue;
        }
        if (ENGLISH_FALLBACK_STOPWORDS.has(token.lower)) {
          continue;
        }
      } else {
        // Non-ASCII scripts (e.g., Devanagari, Gujarati, CJK, Arabic, Cyrillic, accented Latin):
        // Meaningful words can be 2+ Unicode codepoints (including combining marks).
        if (codepointLength < 2 || codepointLength > 50) {
          continue;
        }
      }

      const normalized = normalizeKeywordText(surface);
      if (normalized && !candidatesByNormalized.has(normalized)) {
        candidatesByNormalized.set(normalized, surface);
      }
    }
  }

  return Array.from(candidatesByNormalized.values());
}

/**
 * Deterministically analyzes transcript segments against semantic keyword candidates.
 *
 * Guarantees:
 * 1. Exact occurrence counting without model hallucination.
 * 2. Accurate segment index, timestamp, and speaker attribution.
 * 3. Speaker distribution computation.
 * 4. Locale-aware tokenization supporting Latin, accented characters, Hindi, and Gujarati.
 *
 * @param segments Canonical transcript segments.
 * @param candidates Semantic keyword candidates from Gemini or callers.
 * @param options Analysis options (language, filtering, extra keywords).
 */
export function extractDeterministicKeywordIntelligence(
  segments: (RawTranscriptSegment | TranscriptSegment)[],
  candidates?: (string | SemanticKeywordCandidate)[],
  options?: KeywordAnalysisOptions
): MeetingKeywordIntelligence {
  const language = normalizeBcp47OrUnknown(options?.language);
  const safeLocale = getSafeSegmenterLocale(language);
  const nowIso = new Date().toISOString();

  // Combine and sanitize candidates from all input sources
  const combinedRaw: unknown[] = [
    ...(Array.isArray(candidates) ? candidates : []),
    ...(Array.isArray(options?.additionalKeywords) ? options.additionalKeywords : []),
  ];
  const sanitizedCandidates = sanitizeKeywordCandidates(combinedRaw);

  if (!Array.isArray(segments) || segments.length === 0) {
    const emptyKeywords: MeetingKeywordRecord[] = options?.filterZeroOccurrences
      ? []
      : sanitizedCandidates.map((c) => ({
          keyword: c.keyword,
          normalizedKeyword: normalizeKeywordText(c.keyword),
          category: c.category,
          frequency: 0,
          ...(c.relevanceScore !== undefined ? { relevanceScore: c.relevanceScore } : {}),
          speakerDistribution: {},
          occurrences: [],
        }));

    return {
      totalUniqueKeywords: 0,
      totalKeywordOccurrences: 0,
      language,
      keywords: emptyKeywords,
      analyzedAt: nowIso,
    };
  }

  // Pre-tokenize all segments once for performance
  interface TokenizedSegment {
    index: number;
    segment: RawTranscriptSegment | TranscriptSegment;
    tokens: WordToken[];
    tokenStarts: Set<number>;
    tokenEnds: Set<number>;
    normalizedText: string;
    isCjkText: boolean;
  }

  const tokenizedSegments: TokenizedSegment[] = segments.map((seg, idx) => {
    const rawText = (seg.text || '').normalize('NFC');
    const tokens = extractWordTokens(rawText, safeLocale);
    return {
      index: idx,
      segment: seg,
      tokens,
      tokenStarts: new Set<number>(tokens.map((t) => t.start)),
      tokenEnds: new Set<number>(tokens.map((t) => t.end)),
      normalizedText: rawText,
      isCjkText: CJK_CHAR_REGEX.test(rawText),
    };
  });

  const keywordRecords: MeetingKeywordRecord[] = [];

  for (const candidate of sanitizedCandidates) {
    const normalizedCandidate = normalizeKeywordText(candidate.keyword);
    const candidateTokens = extractWordTokens(candidate.keyword, safeLocale);
    const candidateLowerTokens = candidateTokens.map((t) => t.lower);
    const tokenCount = candidateLowerTokens.length;
    const isCjkCandidate = CJK_CHAR_REGEX.test(candidate.keyword);

    const occurrences: KeywordOccurrence[] = [];
    const speakerCounts: Record<string, number> = {};

    for (const tSeg of tokenizedSegments) {
      const segText = tSeg.normalizedText;
      const segTokens = tSeg.tokens;
      const segSpeaker = tSeg.segment.speaker || 'Unknown Speaker';

      // Track character spans matched in this segment to avoid duplicates between primary and fallback
      const matchedSpansInSeg: Array<{ start: number; end: number }> = [];

      // 1. Primary Path: Sequence-based word token matching (Latin, Indic, European, and segmented CJK)
      if (tokenCount > 0 && segTokens.length >= tokenCount) {
        let i = 0;
        while (i <= segTokens.length - tokenCount) {
          let match = true;
          for (let j = 0; j < tokenCount; j++) {
            if (segTokens[i + j].lower !== candidateLowerTokens[j]) {
              match = false;
              break;
            }
          }

          if (match) {
            // Verify no intervening sentence terminators between matched tokens
            let spansSentence = false;
            for (let j = 0; j < tokenCount - 1; j++) {
              if (
                hasInterveningSentenceTerminator(
                  segText,
                  segTokens[i + j].end,
                  segTokens[i + j + 1].start
                )
              ) {
                spansSentence = true;
                break;
              }
            }

            if (!spansSentence) {
              const charStart = segTokens[i].start;
              const charEnd = segTokens[i + tokenCount - 1].end;
              const matchedText = segText.slice(charStart, charEnd);

              occurrences.push({
                segmentIndex: tSeg.index,
                startTime: tSeg.segment.startTime,
                endTime: tSeg.segment.endTime,
                speaker: segSpeaker,
                matchedText,
                characterStart: charStart,
                characterEnd: charEnd,
              });

              speakerCounts[segSpeaker] = (speakerCounts[segSpeaker] || 0) + 1;
              matchedSpansInSeg.push({ start: charStart, end: charEnd });

              // Advance index past this match to avoid overlapping self-matches of the same token
              i += tokenCount;
              continue;
            }
          }
          i++;
        }
      }

      // 2. Secondary Path: CJK boundary-defensible matching fallback
      // Evaluated independently for each segment. Activates for CJK candidates when candidate or segment
      // contains CJK ideographs/kana, handling multi-token compounds or segmentation discrepancies.
      if (isCjkCandidate && tSeg.isCjkText) {
        const lowerSegText = segText.toLowerCase();
        const lowerCand = normalizedCandidate;
        let searchIndex = 0;

        while (searchIndex < lowerSegText.length) {
          const foundIdx = lowerSegText.indexOf(lowerCand, searchIndex);
          if (foundIdx === -1) break;

          const charStart = foundIdx;
          const charEnd = foundIdx + lowerCand.length;

          // Check A: Has this span already been matched in this segment by the primary matcher?
          const alreadyMatched = matchedSpansInSeg.some(
            (span) => !(charEnd <= span.start || charStart >= span.end)
          );

          if (alreadyMatched) {
            searchIndex = charEnd;
            continue;
          }

          // Check B: Verify no intervening sentence terminators inside candidate span
          if (hasInterveningSentenceTerminator(segText, charStart, charEnd)) {
            searchIndex = charEnd;
            continue;
          }

          // Check C: Defensible Word Boundary Verification
          // Must align with genuine word/token boundaries or whitespace/punctuation boundaries.
          // Substrings inside larger indivisible compound tokens (e.g. '会' in '社会', '学' in '小学生')
          // are rejected because neither start nor end aligns with a valid boundary.
          const isLeftBoundary =
            charStart === 0 ||
            tSeg.tokenStarts.has(charStart) ||
            isBoundaryCharacter(segText[charStart - 1]);

          const isRightBoundary =
            charEnd === segText.length ||
            tSeg.tokenEnds.has(charEnd) ||
            isBoundaryCharacter(segText[charEnd]);

          if (isLeftBoundary && isRightBoundary) {
            const matchedText = segText.slice(charStart, charEnd);

            occurrences.push({
              segmentIndex: tSeg.index,
              startTime: tSeg.segment.startTime,
              endTime: tSeg.segment.endTime,
              speaker: segSpeaker,
              matchedText,
              characterStart: charStart,
              characterEnd: charEnd,
            });

            speakerCounts[segSpeaker] = (speakerCounts[segSpeaker] || 0) + 1;
            matchedSpansInSeg.push({ start: charStart, end: charEnd });
            searchIndex = charEnd;
          } else {
            // Not boundary-defensible; advance by 1 to continue scanning
            searchIndex = foundIdx + 1;
          }
        }
      }
    }

    const frequency = occurrences.length;

    if (frequency === 0 && options?.filterZeroOccurrences === true) {
      continue;
    }

    keywordRecords.push({
      keyword: candidate.keyword,
      normalizedKeyword: normalizedCandidate,
      category: candidate.category,
      frequency,
      ...(candidate.relevanceScore !== undefined
        ? { relevanceScore: candidate.relevanceScore }
        : {}),
      speakerDistribution: speakerCounts,
      occurrences,
    });
  }

  // Sort keywords: frequency descending, then relevance descending, then alphabetical
  keywordRecords.sort((a, b) => {
    if (b.frequency !== a.frequency) {
      return b.frequency - a.frequency;
    }
    const relA = a.relevanceScore ?? 0;
    const relB = b.relevanceScore ?? 0;
    if (relB !== relA) {
      return relB - relA;
    }
    return a.normalizedKeyword.localeCompare(b.normalizedKeyword);
  });

  const totalUniqueKeywords = keywordRecords.filter((k) => k.frequency > 0).length;
  const totalKeywordOccurrences = keywordRecords.reduce((sum, k) => sum + k.frequency, 0);

  return {
    totalUniqueKeywords,
    totalKeywordOccurrences,
    language,
    keywords: keywordRecords,
    analyzedAt: nowIso,
  };
}

/**
 * Sanitizes diagnostic and error messages for durable persistence:
 * - Redacts Google / Gemini API keys (AIza...)
 * - Redacts OpenAI / standard secret keys (sk-...)
 * - Redacts Bearer tokens
 * - Redacts base64 audio and Node Buffer representations
 * - Redacts credential key/value assignments
 * - Caps maximum length to 500 chars to prevent payload dumps
 */
export function sanitizeDiagnosticMessage(message?: unknown): string {
  if (typeof message !== 'string' || message.trim().length === 0) {
    return 'Unknown keyword intelligence error.';
  }

  let sanitized = message.trim();

  // Redact Google / Gemini API keys (AIza...)
  sanitized = sanitized.replace(/AIza[0-9A-Za-z-_]{35}/g, '[REDACTED_API_KEY]');

  // Redact OpenAI / standard sk- keys
  sanitized = sanitized.replace(/sk-[0-9A-Za-z-_]{20,}/g, '[REDACTED_SECRET]');

  // Redact Bearer tokens
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9-_.~+/]+=*/gi, 'Bearer [REDACTED_TOKEN]');

  // Redact base64 audio data
  sanitized = sanitized.replace(/data:audio\/[^;]+;base64,[A-Za-z0-9+/=]+/gi, '[REDACTED_AUDIO_DATA]');

  // Redact Node Buffer dumps
  sanitized = sanitized.replace(/<Buffer(?:\s+[0-9a-f]{2})+>/gi, '[REDACTED_BUFFER]');
  sanitized = sanitized.replace(/Buffer<[0-9a-fA-F\s]+>/gi, '[REDACTED_BUFFER]');

  // Redact sensitive credential assignment patterns (e.g. key=xxx, token=xxx, secret=xxx)
  sanitized = sanitized.replace(
    /(?:api[_-]?key|secret|token|password|credential)\s*[:=]\s*[^\s,;]+/gi,
    '[REDACTED_CREDENTIAL]'
  );

  // Bound maximum length to 500 characters
  if (sanitized.length > 500) {
    sanitized = sanitized.slice(0, 497) + '...';
  }

  return sanitized;
}
