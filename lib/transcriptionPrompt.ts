export type TranscriptionLanguageStrategy = 'original' | 'english';

export function normalizeTranscriptionLanguageStrategy(targetLanguage?: unknown): TranscriptionLanguageStrategy {
  if (targetLanguage === undefined || targetLanguage === null || targetLanguage === '') {
    return 'original';
  }
  if (targetLanguage === 'original' || targetLanguage === 'english') {
    return targetLanguage;
  }
  throw new Error(`Unsupported targetLanguage strategy: ${String(targetLanguage)}`);
}

export function buildTranscriptionLanguageInstruction(targetLanguage?: unknown): string {
  const strategy = normalizeTranscriptionLanguageStrategy(targetLanguage);
  if (strategy === 'english') {
    return "MANDATORY: Translate all spoken content into English. The final transcript and summary MUST be in English, regardless of the input language.";
  }
  return "Transcribe verbatim in the original spoken language(s) and native script(s) (e.g., Devanagari for Hindi, Gujarati script for Gujarati, Arabic script for Arabic, Chinese characters for Chinese, Japanese scripts for Japanese, and native scripts for mixed-language speech). Do NOT romanize, transliterate, or translate into English.";
}

