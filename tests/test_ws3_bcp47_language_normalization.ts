/**
 * Workstream 3 — BCP47 Language Normalization Tests
 *
 * Covers:
 * 1. Normalization contract (`normalizeBcp47LanguageTag`, `normalizeBcp47OrUnknown`, `resolveDetectedLanguageMetadata`)
 * 2. Runtime segmentation independence (`resolveLanguageSegmenterLocale`, `getSafeSegmenterLocale`, `extractDeterministicKeywordIntelligence`)
 * 3. Transcription metadata (`executeGeminiTranscription`)
 * 4. Folder fallback (`indexPublishedRecordingIntelligence`)
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import crypto from 'node:crypto';
import {
  normalizeBcp47LanguageTag,
  normalizeBcp47OrUnknown,
  resolveDetectedLanguageMetadata,
  resolveLanguageSegmenterLocale,
  UNKNOWN_LANGUAGE_TAG,
} from '../lib/languageUtils.ts';
import {
  extractDeterministicKeywordIntelligence,
  getSafeSegmenterLocale,
} from '../lib/keywordAnalysisService.ts';
import {
  executeGeminiTranscription,
  type GeminiClientLike,
} from '../lib/geminiTranscriptionService.ts';
import { indexPublishedRecordingIntelligence } from '../lib/folderIntelligenceService.ts';
import { seedPublishedRecordingFixture } from './fixture_folder_intelligence.ts';
import type { MonitoredSourceRecord } from '../types.ts';

function makeDummyAudioBuffer(seed = 'bcp47'): Buffer {
  return Buffer.from(`RIFF....WAVEfmt ....data....${seed}`);
}

describe('BCP47 Language Normalization Contract', () => {
  describe('1. Normalization', () => {
    it('preserves base tags and valid regional distinctions', () => {
      assert.equal(normalizeBcp47LanguageTag('en'), 'en');
      assert.equal(normalizeBcp47LanguageTag('hi-IN'), 'hi-IN');
      assert.equal(normalizeBcp47LanguageTag('gu-IN'), 'gu-IN');
      assert.equal(normalizeBcp47LanguageTag('en-US'), 'en-US');
    });

    it('canonicalizes mixed-case BCP47 tags', () => {
      assert.equal(normalizeBcp47LanguageTag('EN'), 'en');
      assert.equal(normalizeBcp47LanguageTag('EN-us'), 'en-US');
      assert.equal(normalizeBcp47LanguageTag('hi-in'), 'hi-IN');
      assert.equal(normalizeBcp47LanguageTag('GU-in'), 'gu-IN');
      assert.equal(normalizeBcp47LanguageTag('es-419'), 'es-419');
    });

    it('normalizes underscore-separated legacy tags consistently', () => {
      assert.equal(normalizeBcp47LanguageTag('hi_IN'), 'hi-IN');
      assert.equal(normalizeBcp47LanguageTag('en_us'), 'en-US');
      assert.equal(normalizeBcp47LanguageTag('gu_in'), 'gu-IN');
    });

    it('handles missing and empty values via unknown policy', () => {
      assert.equal(normalizeBcp47LanguageTag(undefined), undefined);
      assert.equal(normalizeBcp47LanguageTag(null), undefined);
      assert.equal(normalizeBcp47LanguageTag(''), undefined);
      assert.equal(normalizeBcp47LanguageTag('   '), undefined);
      assert.equal(normalizeBcp47LanguageTag('und'), undefined);

      assert.equal(normalizeBcp47OrUnknown(undefined), UNKNOWN_LANGUAGE_TAG);
      assert.equal(normalizeBcp47OrUnknown(null), UNKNOWN_LANGUAGE_TAG);
      assert.equal(normalizeBcp47OrUnknown(''), UNKNOWN_LANGUAGE_TAG);
      assert.equal(normalizeBcp47OrUnknown('   '), UNKNOWN_LANGUAGE_TAG);
    });

    it('rejects malformed tags, human-readable names, and Hinglish without guessing', () => {
      for (const bad of [
        'invalid_%%%',
        '-en',
        'en-',
        '123',
        'xx',
        'English',
        'Hindi',
        'Gujarati',
        'French',
        'Hinglish',
        'Brazilian Portuguese',
      ]) {
        assert.equal(normalizeBcp47LanguageTag(bad), undefined, `Expected ${bad} to be rejected`);
        assert.equal(normalizeBcp47OrUnknown(bad), UNKNOWN_LANGUAGE_TAG);
      }
    });

    it('handles non-string inputs safely', () => {
      for (const val of [123, true, false, {}, [], Symbol('en')]) {
        assert.equal(normalizeBcp47LanguageTag(val), undefined);
        assert.equal(normalizeBcp47OrUnknown(val), UNKNOWN_LANGUAGE_TAG);
      }
    });

    it('fails closed when Intl.DisplayNames is unavailable and restores cleanly', () => {
      const origDisplayNames = (Intl as any).DisplayNames;
      try {
        (Intl as any).DisplayNames = undefined;

        // Known valid tags must fail closed (never accepted via permissive regex fallback)
        for (const validTag of ['en', 'hi-IN', 'gu-IN', 'en-US']) {
          assert.equal(normalizeBcp47LanguageTag(validTag), undefined);
          assert.equal(normalizeBcp47OrUnknown(validTag), UNKNOWN_LANGUAGE_TAG);
        }

        // Unknown 2-letter and 3-letter subtags must also be rejected
        for (const unknownCode of ['xx', 'zz', 'xyz']) {
          assert.equal(normalizeBcp47LanguageTag(unknownCode), undefined);
          assert.equal(normalizeBcp47OrUnknown(unknownCode), UNKNOWN_LANGUAGE_TAG);
        }
      } finally {
        (Intl as any).DisplayNames = origDisplayNames;
      }

      // Deterministic restoration: valid tags work again once Intl.DisplayNames is restored
      assert.equal(normalizeBcp47LanguageTag('en'), 'en');
      assert.equal(normalizeBcp47LanguageTag('hi-IN'), 'hi-IN');
      assert.equal(normalizeBcp47LanguageTag('xx'), undefined);
    });
  });

  describe('2. Runtime segmentation independence', () => {
    it('preserves valid canonical metadata even when Intl.Segmenter falls back', () => {
      const SegmenterCtor = (Intl as any).Segmenter;
      const origSupportedLocalesOf = SegmenterCtor?.supportedLocalesOf;
      let calls: any[] = [];
      try {
        if (SegmenterCtor) {
          SegmenterCtor.supportedLocalesOf = (locales: string | string[]) => {
            calls.push(locales);
            // Simulate runtime that does not support 'gu-IN'
            const arr = Array.isArray(locales) ? locales : [locales];
            return arr.includes('gu-IN') ? [] : arr;
          };
        }

        assert.equal(resolveLanguageSegmenterLocale('gu-IN'), 'und');
        const intel = extractDeterministicKeywordIntelligence(
          [{ speaker: 'Speaker 1', text: 'અમે ગુણવત્તા સુધારીશું', startTime: 0, endTime: 3 }],
          [{ keyword: 'ગુણવત્તા', category: 'topic' }],
          { language: 'gu-IN' }
        );
        // Canonical metadata must NOT be overwritten by runtime fallback
        assert.equal(intel.language, 'gu-IN');
        assert.equal(intel.totalUniqueKeywords, 1);
      } finally {
        if (SegmenterCtor && origSupportedLocalesOf) {
          SegmenterCtor.supportedLocalesOf = origSupportedLocalesOf;
        }
      }
    });

    it('never passes invalid tags or human-readable labels to Intl.Segmenter', () => {
      const SegmenterCtor = (Intl as any).Segmenter;
      const origSupportedLocalesOf = SegmenterCtor?.supportedLocalesOf;
      const observedLocales: string[] = [];
      try {
        if (SegmenterCtor) {
          SegmenterCtor.supportedLocalesOf = (locales: string | string[]) => {
            const arr = Array.isArray(locales) ? locales : [locales];
            observedLocales.push(...arr);
            return origSupportedLocalesOf.call(SegmenterCtor, locales);
          };
        }

        assert.equal(getSafeSegmenterLocale('invalid_%%%'), 'und');
        assert.equal(getSafeSegmenterLocale('Hinglish'), 'und');
        assert.equal(getSafeSegmenterLocale('Hindi'), 'und');
        assert.equal(observedLocales.length, 0);

        const intel = extractDeterministicKeywordIntelligence(
          [{ speaker: 'Speaker 1', text: 'Testing Hinglish fallback safety.', startTime: 0, endTime: 2 }],
          [{ keyword: 'Hinglish', category: 'topic' }],
          { language: 'Hinglish' }
        );
        assert.equal(intel.language, 'und');
        assert.equal(observedLocales.length, 0);
      } finally {
        if (SegmenterCtor && origSupportedLocalesOf) {
          SegmenterCtor.supportedLocalesOf = origSupportedLocalesOf;
        }
      }
    });
  });

  describe('3. Transcription metadata separation', () => {
    it('does not falsely accept human-readable names or Hinglish as BCP47 tags', async () => {
      for (const label of ['Hindi', 'English', 'Hinglish']) {
        const client: GeminiClientLike = {
          models: {
            generateContent: async () => ({
              text: JSON.stringify({
                transcript: [{ speaker: 'Speaker 1', text: 'Hello world.', startTime: 0, endTime: 2 }],
                qualityScore: 90,
                summary: { mainTopic: 'Test', keyPoints: [], decisions: [], actionItems: [] },
                detectedLanguage: label,
              }),
            }),
          },
        };
        const res = await executeGeminiTranscription({
          audioBuffer: makeDummyAudioBuffer(label),
          mimeType: 'audio/wav',
          targetLanguage: 'original',
          geminiClient: client,
        });
        assert.equal(res.detectedLanguage, label);
        assert.equal(res.detectedLanguageTag, undefined);
      }
    });

    it('canonicalizes valid BCP47 detectedLanguage into detectedLanguageTag and handles missing', async () => {
      const validClient: GeminiClientLike = {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              transcript: [{ speaker: 'Speaker 1', text: 'नमस्ते दुनिया', startTime: 0, endTime: 2 }],
              qualityScore: 92,
              summary: { mainTopic: 'Greeting', keyPoints: [], decisions: [], actionItems: [] },
              detectedLanguage: 'hi_in',
            }),
          }),
        },
      };
      const validRes = await executeGeminiTranscription({
        audioBuffer: makeDummyAudioBuffer('hi_in'),
        mimeType: 'audio/wav',
        targetLanguage: 'original',
        geminiClient: validClient,
      });
      assert.equal(validRes.detectedLanguage, 'hi-IN');
      assert.equal(validRes.detectedLanguageTag, 'hi-IN');

      const missingClient: GeminiClientLike = {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              transcript: [{ speaker: 'Speaker 1', text: 'Hello.', startTime: 0, endTime: 2 }],
              qualityScore: 88,
              summary: { mainTopic: 'Test', keyPoints: [], decisions: [], actionItems: [] },
            }),
          }),
        },
      };
      const missingRes = await executeGeminiTranscription({
        audioBuffer: makeDummyAudioBuffer('missing'),
        mimeType: 'audio/wav',
        targetLanguage: 'original',
        geminiClient: missingClient,
      });
      assert.equal(missingRes.detectedLanguage, undefined);
      assert.equal(missingRes.detectedLanguageTag, undefined);

      const meta = resolveDetectedLanguageMetadata('  ');
      assert.deepEqual(meta, {});
    });
  });

  describe('4. Folder fallback normalization', () => {
    it('passes normalized regional sourceLanguage to deterministic extraction and isolates malformed/missing tags', async () => {
      const SegmenterCtor = (Intl as any).Segmenter;
      const origSupportedLocalesOf = SegmenterCtor?.supportedLocalesOf;

      for (const sourceLang of ['hi-IN', 'Hinglish', 'invalid_%%%', undefined]) {
        const docs = new Map<string, any>();
        const makeDocRef = (path: string): any => ({
          path,
          get: async () => ({
            exists: docs.has(path),
            id: path.split('/').pop(),
            data: () => (docs.has(path) ? JSON.parse(JSON.stringify(docs.get(path))) : undefined),
          }),
          set: async (data: any) => {
            docs.set(path, JSON.parse(JSON.stringify(data)));
          },
          collection: (sub: string) => makeColRef(`${path}/${sub}`),
        });
        const makeColRef = (colPath: string): any => ({
          doc: (id: string) => makeDocRef(`${colPath}/${id}`),
          where: () => ({
            where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
            limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
            get: async () => ({ empty: true, docs: [] }),
          }),
        });
        const db: any = {
          docs,
          collection: (name: string) => makeColRef(name),
          runTransaction: async (fn: (tx: any) => Promise<any>) => {
            const tx = {
              get: async (ref: any) => ref.get(),
              set: (ref: any, data: any) => {
                docs.set(ref.path, JSON.parse(JSON.stringify(data)));
              },
            };
            return fn(tx);
          },
        };

        const sourceId = 'src_bcp47';
        const source: MonitoredSourceRecord = {
          id: sourceId,
          organizationId: 'org_test',
          userId: 'user_test',
          sourceType: 'google_drive',
          folderId: 'folder_bcp47',
          displayName: 'BCP47 Folder',
          status: 'active',
          version: 1,
          createdAt: '2026-07-01T10:00:00.000Z',
          updatedAt: '2026-07-01T10:00:00.000Z',
        };
        docs.set(`monitoredSources/${sourceId}`, source as unknown as Record<string, unknown>);

        const recId = `rec_folder_${String(sourceLang ?? 'missing').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        seedPublishedRecordingFixture(db, {
          recordingId: recId,
          sourceId,
          transcript: [
            {
              speaker: 'Speaker 1',
              text: 'Kubernetes परियोजना roadmap समीक्षा।',
              startTime: 0,
              endTime: 5,
            },
          ],
        });

        const rec = docs.get(`recordings/${recId}`);
        if (sourceLang !== undefined) {
          rec.sourceLanguage = sourceLang;
        } else {
          delete rec.sourceLanguage;
        }
        docs.set(`recordings/${recId}`, rec);

        const observedLocales: string[] = [];
        try {
          if (SegmenterCtor) {
            SegmenterCtor.supportedLocalesOf = (locales: string | string[]) => {
              const arr = Array.isArray(locales) ? locales : [locales];
              observedLocales.push(...arr);
              return origSupportedLocalesOf.call(SegmenterCtor, locales);
            };
          }

          const res = await indexPublishedRecordingIntelligence({
            db,
            sourceId,
            recordingId: recId,
          });
          assert.equal(res.success, true, `Expected indexing to succeed for sourceLanguage=${String(sourceLang)}`);
        } finally {
          if (SegmenterCtor && origSupportedLocalesOf) {
            SegmenterCtor.supportedLocalesOf = origSupportedLocalesOf;
          }
        }

        if (sourceLang === 'hi-IN') {
          assert.ok(
            observedLocales.includes('hi-IN'),
            'Expected normalized hi-IN to reach Intl.Segmenter during deterministic extraction'
          );
        } else {
          assert.equal(
            observedLocales.length,
            0,
            `Expected ${String(sourceLang)} not to reach Intl.Segmenter unchecked`
          );
        }

        const contrib = docs.get(`monitoredSources/${sourceId}/contributions/${recId}`);
        assert.ok(contrib);
        assert.equal(contrib.transcriptVersion, 1);
        assert.ok(contrib.keywords.some((k: any) => k.normalizedKeyword === 'kubernetes'));
        assert.ok(contrib.keywords.some((k: any) => k.normalizedKeyword === 'परियोजना'));
      }
    });
  });
});
