import type { AudioToTextRecord, TranscriptExportOptions, TranscriptVersionMetadata } from '../types.ts';

export const UNKNOWN_LANGUAGE_TAG = 'und' as const;

const ISO_639_PRIMARY_TAG_REGEX = /^[a-z]{2,3}$/;

interface IntlDisplayNamesInstance {
  of(code: string): string | undefined;
}

interface IntlDisplayNamesConstructor {
  new (
    locales: string | string[],
    options: { type: 'language'; fallback?: 'code' | 'none' }
  ): IntlDisplayNamesInstance;
}

interface IntlSegmenterConstructorLike {
  supportedLocalesOf(locales: string | string[]): string[];
}

let cachedDisplayNamesCtor: unknown = undefined;
let cachedLanguageDisplayNames: IntlDisplayNamesInstance | null = null;

function getLanguageDisplayNames(): IntlDisplayNamesInstance | null {
  const DisplayNamesCtor = (Intl as unknown as { DisplayNames?: IntlDisplayNamesConstructor })
    .DisplayNames;
  if (!DisplayNamesCtor) {
    cachedDisplayNamesCtor = undefined;
    cachedLanguageDisplayNames = null;
    return null;
  }
  if (cachedDisplayNamesCtor === DisplayNamesCtor && cachedLanguageDisplayNames) {
    return cachedLanguageDisplayNames;
  }
  try {
    cachedDisplayNamesCtor = DisplayNamesCtor;
    cachedLanguageDisplayNames = new DisplayNamesCtor(['en'], {
      type: 'language',
      fallback: 'none',
    });
  } catch {
    cachedDisplayNamesCtor = undefined;
    cachedLanguageDisplayNames = null;
  }
  return cachedLanguageDisplayNames;
}

function isKnownPrimaryLanguageSubtag(primarySubtag: string): boolean {
  if (!ISO_639_PRIMARY_TAG_REGEX.test(primarySubtag)) {
    return false;
  }
  const dn = getLanguageDisplayNames();
  if (!dn) {
    // Fail closed when Intl.DisplayNames is unavailable rather than accepting arbitrary 2-3 letter codes.
    return false;
  }
  try {
    const resolved = dn.of(primarySubtag);
    return typeof resolved === 'string' && resolved.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Validates and canonicalizes a BCP47 language tag without inferring regions,
 * guessing from human-readable names (e.g. "Hindi", "English", "Hinglish"),
 * or conflating `Intl.Segmenter` runtime support with tag validity.
 *
 * - Accepts hyphenated or legacy underscore-separated BCP47 tags (e.g. `hi-IN`, `hi_IN`, `en-US`).
 * - Preserves valid regional distinctions (`hi-IN`, `gu-IN`, `en-US`) and language-only tags (`en`).
 * - Returns `undefined` for null, undefined, empty, non-string, malformed, `'und'`,
 *   or human-readable language labels.
 */
export function normalizeBcp47LanguageTag(rawLanguage: unknown): string | undefined {
  if (typeof rawLanguage !== 'string') {
    return undefined;
  }
  const trimmed = rawLanguage.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const candidate = trimmed.replace(/_/g, '-');
  if (candidate.toLowerCase() === UNKNOWN_LANGUAGE_TAG) {
    return undefined;
  }
  // Reject whitespace or non-ASCII / punctuation outside BCP47 subtag characters
  if (!/^[A-Za-z0-9-]+$/.test(candidate) || candidate.startsWith('-') || candidate.endsWith('-')) {
    return undefined;
  }
  try {
    const canonicalList = Intl.getCanonicalLocales(candidate);
    if (!Array.isArray(canonicalList) || canonicalList.length === 0) {
      return undefined;
    }
    const canonical = canonicalList[0];
    if (!canonical || canonical.toLowerCase() === UNKNOWN_LANGUAGE_TAG) {
      return undefined;
    }
    const primarySubtag = canonical.split('-')[0].toLowerCase();
    if (!isKnownPrimaryLanguageSubtag(primarySubtag)) {
      return undefined;
    }
    return canonical;
  } catch {
    return undefined;
  }
}

/**
 * Normalizes a language input to a canonical BCP47 tag, or `'und'` when unknown/invalid.
 */
export function normalizeBcp47OrUnknown(rawLanguage: unknown): string {
  return normalizeBcp47LanguageTag(rawLanguage) ?? UNKNOWN_LANGUAGE_TAG;
}

/**
 * Resolves a runtime locale supported by `Intl.Segmenter` independently from
 * stored canonical language metadata. Invalid tags never reach `Intl.Segmenter`.
 * Unsupported valid tags fall back safely to `'und'`.
 */
export function resolveLanguageSegmenterLocale(rawLanguage: unknown): string {
  const canonical = normalizeBcp47LanguageTag(rawLanguage);
  if (!canonical) {
    return UNKNOWN_LANGUAGE_TAG;
  }
  try {
    const SegmenterCtor = (Intl as unknown as { Segmenter?: IntlSegmenterConstructorLike })
      .Segmenter;
    if (SegmenterCtor && typeof SegmenterCtor.supportedLocalesOf === 'function') {
      const supported = SegmenterCtor.supportedLocalesOf([canonical]);
      return supported.length > 0 ? supported[0] : UNKNOWN_LANGUAGE_TAG;
    }
    return UNKNOWN_LANGUAGE_TAG;
  } catch {
    return UNKNOWN_LANGUAGE_TAG;
  }
}

/**
 * Separates validated canonical BCP47 metadata from human-readable detected-language labels.
 */
export function resolveDetectedLanguageMetadata(rawLanguage: unknown): {
  detectedLanguage?: string;
  detectedLanguageTag?: string;
} {
  if (typeof rawLanguage !== 'string') {
    return {};
  }
  const trimmed = rawLanguage.trim();
  if (trimmed.length === 0) {
    return {};
  }
  const canonicalTag = normalizeBcp47LanguageTag(trimmed);
  if (canonicalTag) {
    return {
      detectedLanguage: canonicalTag,
      detectedLanguageTag: canonicalTag,
    };
  }
  return {
    detectedLanguage: trimmed,
  };
}

export const CANONICAL_LANGUAGE_MAP: Record<string, string> = {
  english: 'English',
  en: 'English',
  hindi: 'Hindi',
  hi: 'Hindi',
  gujarati: 'Gujarati',
  gu: 'Gujarati',
  spanish: 'Spanish',
  es: 'Spanish',
  french: 'French',
  fr: 'French',
  german: 'German',
  de: 'German',
  arabic: 'Arabic',
  ar: 'Arabic',
  chinese: 'Chinese',
  zh: 'Chinese',
  mandarin: 'Chinese',
  japanese: 'Japanese',
  ja: 'Japanese',
  italian: 'Italian',
  it: 'Italian',
  portuguese: 'Portuguese',
  pt: 'Portuguese',
  russian: 'Russian',
  ru: 'Russian',
  korean: 'Korean',
  ko: 'Korean',
  tamil: 'Tamil',
  ta: 'Tamil',
  telugu: 'Telugu',
  te: 'Telugu',
  bengali: 'Bengali',
  bn: 'Bengali',
  marathi: 'Marathi',
  mr: 'Marathi',
  urdu: 'Urdu',
  ur: 'Urdu',
  punjabi: 'Punjabi',
  pa: 'Punjabi',
  kannada: 'Kannada',
  kn: 'Kannada',
  malayalam: 'Malayalam',
  ml: 'Malayalam',
};

export function resolveLanguageLabel(rawLang?: unknown): string | undefined {
  if (typeof rawLang !== 'string') return undefined;
  const trimmed = rawLang.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (CANONICAL_LANGUAGE_MAP[lower]) {
    return CANONICAL_LANGUAGE_MAP[lower];
  }
  // If well-formed single or multi-word alphabetical language name (e.g. "Brazilian Portuguese")
  if (/^[A-Za-z]+(\s+[A-Za-z]+)*$/.test(trimmed) && trimmed.length <= 40) {
    return trimmed
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(' ');
  }
  return undefined;
}

export function resolveExportLanguageOptions(
  record: Pick<AudioToTextRecord, 'sourceLanguage'> & {
    sourceType?: string;
    targetLanguage?: string;
    targetLanguageStrategy?: string;
  },
  versionMetadata?: TranscriptVersionMetadata | null,
  currentSessionContext?: {
    strategy?: string | null;
  }
): TranscriptExportOptions {
  // 1. Authoritative version metadata (from published transcript version doc)
  if (versionMetadata) {
    const rawStrat = typeof versionMetadata.targetLanguageStrategy === 'string'
      ? versionMetadata.targetLanguageStrategy.trim().toLowerCase()
      : '';

    if (rawStrat && rawStrat !== 'original' && rawStrat !== 'original_transcript') {
      const resolved = resolveLanguageLabel(rawStrat);
      if (resolved) {
        return { languageLabel: resolved, isTranslation: true };
      }
    }

    // Original transcript (or strategy === 'original')
    const sourceLang = resolveLanguageLabel(versionMetadata.sourceLanguage || record.sourceLanguage);
    if (sourceLang) {
      return { languageLabel: sourceLang, isTranslation: false };
    }
    return { isTranslation: false };
  }

  // 2. Current-session context (unsaved recordings in liveQueue / recordedQueue)
  if (currentSessionContext?.strategy) {
    const strat = currentSessionContext.strategy.trim().toLowerCase();
    if (strat && strat !== 'original' && strat !== 'original_transcript') {
      const resolved = resolveLanguageLabel(strat);
      if (resolved) {
        return { languageLabel: resolved, isTranslation: true };
      }
    }
    const sourceLang = resolveLanguageLabel(record.sourceLanguage);
    if (sourceLang) {
      return { languageLabel: sourceLang, isTranslation: false };
    }
    return { isTranslation: false };
  }

  // 3. Stored recording-level metadata (persisted records or records with targetLanguage/sourceLanguage)
  const recStrat = (record.targetLanguageStrategy || record.targetLanguage || '').trim().toLowerCase();
  if (recStrat && recStrat !== 'original' && recStrat !== 'original_transcript') {
    const resolved = resolveLanguageLabel(recStrat);
    if (resolved) {
      return { languageLabel: resolved, isTranslation: true };
    }
  }

  const recSourceLang = resolveLanguageLabel(record.sourceLanguage);
  if (recSourceLang) {
    return { languageLabel: recSourceLang, isTranslation: false };
  }

  // No authoritative language metadata -> do not make false language claim
  return { isTranslation: false };
}

