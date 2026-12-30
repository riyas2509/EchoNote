/**
 * Workstream 3, Batch 3: Manual Transcription Keyword Parity Test Suite
 *
 * Exercises the real production services:
 * - `executeGeminiTranscription` (schema, prompt, parsing, validation)
 * - `executeMeteredTranscription` + `TranscriptionQuotaService` (single-charge accounting)
 * - `processManualTranscriptionKeywordsAndPersistence` (canonical versioned publication,
 *   deterministic keyword extraction, provenance verification, failure isolation)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { AuthStatus, type AudioToTextRecord, type TranscriptChunkDocument, type TranscriptVersionMetadata } from '../types';
import { executeGeminiTranscription, type GeminiClientLike } from '../lib/geminiTranscriptionService';
import { processManualTranscriptionKeywordsAndPersistence } from '../lib/manualTranscriptionService';
import { executeMeteredTranscription } from '../lib/transcriptionQuotaCoordinator';
import { TranscriptionQuotaService } from '../lib/transcriptionQuotaService';
import {
  buildTranscribeAudioRequestPayload,
  createDurableRecordingTranscriptionContext,
  resolvePersistedRecordingContext,
} from '../lib/manualTranscriptionClient';

class InMemoryManualFirestoreMock {
  docs = new Map<string, Record<string, any>>();
  private txChain: Promise<unknown> = Promise.resolve();

  seed(path: string, data: Record<string, any>) {
    this.docs.set(path, structuredClone(data));
  }

  getDoc(path: string): Record<string, any> | null {
    const d = this.docs.get(path);
    return d ? structuredClone(d) : null;
  }

  private createDocRef(path: string): any {
    const id = path.split('/').pop()!;
    return {
      id,
      path,
      collection: (subName: string) => this.createCollectionRef(`${path}/${subName}`),
      get: async () => {
        const data = this.docs.get(path);
        return {
          exists: Boolean(data),
          id,
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: async (data: Record<string, any>) => {
        this.docs.set(path, structuredClone(data));
      },
    };
  }

  private createCollectionRef(basePath: string): any {
    return {
      doc: (id: string) => this.createDocRef(`${basePath}/${id}`),
      get: async () => {
        const prefix = `${basePath}/`;
        const matching: Array<{ id: string; data: () => Record<string, any> }> = [];
        for (const [k, v] of this.docs.entries()) {
          if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
            const docId = k.slice(prefix.length);
            matching.push({
              id: docId,
              data: () => structuredClone(v),
            });
          }
        }
        return { docs: matching };
      },
    };
  }

  collection(name: string) {
    return this.createCollectionRef(name);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const run = this.txChain.then(async () => {
      const stagedWrites: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => {
          const data = this.docs.get(ref.path);
          return {
            exists: Boolean(data),
            id: ref.id,
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
          stagedWrites.push(() => {
            if (options?.merge) {
              const existing = this.docs.get(ref.path) || {};
              this.docs.set(ref.path, { ...existing, ...structuredClone(data) });
            } else {
              this.docs.set(ref.path, structuredClone(data));
            }
          });
        },
        update: (ref: any, patch: Record<string, any>) => {
          stagedWrites.push(() => {
            const existing = this.docs.get(ref.path) || {};
            this.docs.set(ref.path, { ...existing, ...structuredClone(patch) });
          });
        },
        delete: (ref: any) => {
          stagedWrites.push(() => {
            this.docs.delete(ref.path);
          });
        },
      };

      const res = await fn(tx);
      for (const apply of stagedWrites) {
        apply();
      }
      return res;
    });
    this.txChain = run.catch(() => undefined);
    return run;
  }
}

function makeRecording(id = 'rec_manual_001', overrides: Partial<AudioToTextRecord> = {}): AudioToTextRecord {
  return {
    id,
    userId: 'user_1',
    date: '2026-12-14',
    fileName: 'manual_sync.wav',
    sourceType: 'recorded',
    status: 'processing',
    readStatus: 'not-read',
    bookmarks: [],
    ownerEmail: 'user1@example.com',
    speakerMap: {},
    collaborators: [],
    group: 'General',
    transcript: [],
    ...overrides,
  };
}

function makeDummyWavBuffer(tag = 'default'): Buffer {
  return Buffer.from(`RIFF....WAVEfmt ....data....${tag}`);
}

describe('Workstream 3, Batch 3: Manual Transcription Keyword Parity', () => {
  it('0. Newly durable live recordings are bound to canonical authenticated transcription', () => {
    const context = createDurableRecordingTranscriptionContext({
      isAuthenticated: true,
      isGuest: false,
      recordingId: 'durable_rec_001',
      projectId: 'project_001',
    });
    assert.deepEqual(context, {
      recordingId: 'durable_rec_001',
      projectId: 'project_001',
    });

    const payload = buildTranscribeAudioRequestPayload({
      base64Data: 'YXVkaW8=',
      mimeType: 'audio/webm',
      targetLanguage: 'original',
      isGuest: false,
      options: context,
    });
    assert.equal(payload.recordingId, 'durable_rec_001');
    assert.equal(payload.projectId, 'project_001');

    assert.equal(createDurableRecordingTranscriptionContext({
      isAuthenticated: false,
      isGuest: false,
      recordingId: 'durable_rec_001',
    }), undefined, 'Unauthenticated callers must not receive persisted recording context');
    assert.equal(createDurableRecordingTranscriptionContext({
      isAuthenticated: true,
      isGuest: true,
      recordingId: 'durable_rec_001',
    }), undefined, 'Guest callers must remain ad-hoc');
    assert.equal(createDurableRecordingTranscriptionContext({
      isAuthenticated: true,
      isGuest: false,
      recordingId: '../other-account/recording',
    }), undefined, 'Malformed recording IDs must fail closed');
  });

  it('1. Successful manual transcription persists keyword intelligence and completed status', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_1', makeRecording('rec_1'));
    const audioBuf = makeDummyWavBuffer('case1');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const geminiClient: GeminiClientLike = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            transcript: [
              { speaker: 'Alice', text: 'Our Kubernetes deployment is ready for staging.', startTime: 0, endTime: 4 },
              { speaker: 'Bob', text: 'Let us verify Kubernetes alerts before launch.', startTime: 5, endTime: 9 },
            ],
            qualityScore: 94,
            summary: {
              mainTopic: 'Staging Readiness',
              keyPoints: ['Kubernetes deployment ready'],
              decisions: ['Verify alerts'],
              actionItems: ['Check Kubernetes alerts'],
            },
            detectedLanguage: 'English',
            keywordCandidates: [
              { keyword: 'Kubernetes', category: 'technical', relevanceScore: 0.95 },
            ],
          }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
        }),
      },
    };

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      targetLanguage: 'english',
      geminiClient,
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_1',
      targetLanguage: 'english',
      authoritativeHash: hash,
      transcriptionResult,
    });

    assert.equal(payload.keywordAnalysisStatus, 'completed');
    assert.equal(payload.keywordAnalysis.status, 'completed');
    assert.equal(payload.transcriptVersion, 1);
    assert.equal(payload.contentHash, hash);
    assert.ok(payload.keywordIntelligence);
    assert.equal(payload.keywordIntelligence!.keywords[0].keyword, 'Kubernetes');
    assert.equal(payload.keywordIntelligence!.keywords[0].frequency, 2);

    const savedRec = db.getDoc('recordings/rec_1') as AudioToTextRecord;
    assert.equal(savedRec.status, 'completed');
    assert.equal(savedRec.activeTranscriptVersion, 1);
    assert.equal(savedRec.keywordAnalysisStatus, 'completed');
    assert.equal(savedRec.keywordAnalysis?.status, 'completed');
    assert.equal(savedRec.keywordIntelligence?.transcriptVersion, 1);
    assert.equal(savedRec.keywordIntelligence?.contentHash, hash);
  });

  it('2. Gemini-provided multi-word keyword candidates are retained and counted correctly', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_2', makeRecording('rec_2'));
    const audioBuf = makeDummyWavBuffer('case2');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const geminiClient: GeminiClientLike = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            transcript: [
              { speaker: 'Alice', text: 'We reviewed the Annual Recurring Revenue target today.', startTime: 0, endTime: 4 },
              { speaker: 'Bob', text: 'Annual Recurring Revenue grew 18 percent.', startTime: 5, endTime: 8 },
            ],
            qualityScore: 92,
            summary: { mainTopic: 'ARR Review', keyPoints: [], decisions: [], actionItems: [] },
            detectedLanguage: 'English',
            keywordCandidates: [
              { keyword: 'Annual Recurring Revenue', category: 'metric', relevanceScore: 0.98 },
            ],
          }),
        }),
      },
    };

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      geminiClient,
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_2',
      authoritativeHash: hash,
      transcriptionResult,
    });

    const arrKw = payload.keywordIntelligence?.keywords.find(
      (k) => k.keyword === 'Annual Recurring Revenue'
    );
    assert.ok(arrKw, 'Multi-word phrase candidate must be retained');
    assert.equal(arrKw!.frequency, 2);
    assert.deepEqual(arrKw!.speakerDistribution, { Alice: 1, Bob: 1 });
    assert.equal(arrKw!.occurrences.length, 2);
    assert.equal(arrKw!.occurrences[0].segmentIndex, 0);
    assert.equal(arrKw!.occurrences[1].segmentIndex, 1);
  });

  it('3. Detected language is requested in Gemini schema/prompt and passed to deterministic extraction', async () => {
    let capturedParams: any;
    let passedLanguage: string | undefined;
    const audioBuf = makeDummyWavBuffer('case3');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const geminiClient: GeminiClientLike = {
      models: {
        generateContent: async (params: any) => {
          capturedParams = params;
          return {
            text: JSON.stringify({
              transcript: [
                { speaker: 'Speaker 1', text: 'La stratégie produit est claire.', startTime: 0, endTime: 3 },
              ],
              qualityScore: 90,
              summary: { mainTopic: 'Stratégie', keyPoints: [], decisions: [], actionItems: [] },
              detectedLanguage: 'French',
              keywordCandidates: [{ keyword: 'stratégie produit', category: 'topic' }],
            }),
          };
        },
      },
    };

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      targetLanguage: 'original',
      geminiClient,
    });

    // Verify prompt & schema both include detectedLanguage
    const promptText = capturedParams.contents[0].parts[1].text as string;
    assert.ok(promptText.includes('detectedLanguage'), 'Prompt must request detectedLanguage');
    assert.ok(
      capturedParams.config.responseSchema.properties.detectedLanguage,
      'Response schema must define detectedLanguage'
    );
    assert.equal(transcriptionResult.detectedLanguage, 'French');

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      userId: 'user_1',
      authoritativeHash: hash,
      transcriptionResult,
      extractKeywordsFn: (segments, candidates, options) => {
        passedLanguage = options?.language;
        return {
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          language: options?.language,
          keywords: [
            {
              keyword: 'stratégie produit',
              normalizedKeyword: 'stratégie produit',
              category: 'topic',
              frequency: 1,
              speakerDistribution: { 'Speaker 1': 1 },
              occurrences: [
                { segmentIndex: 0, startTime: 0, endTime: 3, speaker: 'Speaker 1', matchedText: 'stratégie produit' },
              ],
            },
          ],
          analyzedAt: new Date().toISOString(),
        };
      },
    });

    assert.equal(passedLanguage, 'French');
    assert.equal(payload.detectedLanguage, 'French');
    assert.equal(payload.keywordIntelligence?.language, 'French');
  });

  it('4. Missing optional keyword candidates do not break transcription', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_4', makeRecording('rec_4'));
    const audioBuf = makeDummyWavBuffer('case4');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const geminiClient: GeminiClientLike = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            transcript: [{ speaker: 'Alice', text: 'Simple meeting check-in.', startTime: 0, endTime: 2 }],
            qualityScore: 88,
            summary: { mainTopic: 'Check-in', keyPoints: [], decisions: [], actionItems: [] },
          }),
        }),
      },
    };

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      geminiClient,
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_4',
      authoritativeHash: hash,
      transcriptionResult,
    });

    assert.equal(payload.keywordAnalysisStatus, 'completed');
    assert.equal(payload.keywordIntelligence?.totalUniqueKeywords, 0);
    assert.deepEqual(payload.keywordIntelligence?.keywords, []);
    assert.equal(payload.transcript[0].text, 'Simple meeting check-in.');
  });

  it('5. Malformed keyword candidates do not corrupt transcript or create false occurrences', async () => {
    const audioBuf = makeDummyWavBuffer('case5');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const geminiClient: GeminiClientLike = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            transcript: [{ speaker: 'Alice', text: 'Budget approval is complete.', startTime: 0, endTime: 3 }],
            qualityScore: 91,
            summary: { mainTopic: 'Budget', keyPoints: [], decisions: [], actionItems: [] },
            keywordCandidates: [
              null,
              123,
              { keyword: '' },
              { keyword: 456, category: 'technical' },
              { keyword: 'NonExistentPhantomTerm', category: 'technical', relevanceScore: 0.99 },
              { keyword: 'Budget approval', category: 'topic', relevanceScore: 0.9 },
            ],
          }),
        }),
      },
    };

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      geminiClient,
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      userId: 'user_1',
      authoritativeHash: hash,
      transcriptionResult,
    });

    assert.equal(payload.transcript.length, 1);
    assert.equal(payload.transcript[0].text, 'Budget approval is complete.');
    const phantom = payload.keywordIntelligence?.keywords.find(
      (k) => k.keyword === 'NonExistentPhantomTerm'
    );
    assert.equal(phantom?.frequency ?? 0, 0, 'Hallucinated candidate must have 0 occurrences');
    const valid = payload.keywordIntelligence?.keywords.find(
      (k) => k.keyword === 'Budget approval'
    );
    assert.equal(valid?.frequency, 1);
  });

  it('6 & 9. Keyword extraction failure does not mark analysis completed and preserves existing completed transcript data', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_6', makeRecording('rec_6'));
    const audioBuf = makeDummyWavBuffer('case6');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      geminiClient: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              transcript: [{ speaker: 'Alice', text: 'Critical roadmap milestone.', startTime: 0, endTime: 3 }],
              qualityScore: 95,
              summary: { mainTopic: 'Roadmap', keyPoints: ['Milestone'], decisions: [], actionItems: [] },
              detectedLanguage: 'English',
              keywordCandidates: [{ keyword: 'roadmap', category: 'project' }],
            }),
          }),
        },
      },
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_6',
      authoritativeHash: hash,
      transcriptionResult,
      extractKeywordsFn: () => {
        throw new Error('Simulated deterministic extractor failure');
      },
    });

    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.status, 'failed');
    assert.equal(payload.keywordIntelligence, undefined);
    assert.equal(payload.keywordAnalysis.completedAt, null);
    assert.ok(payload.keywordAnalysis.errorMessage?.includes('Simulated deterministic extractor failure'));

    const savedRec = db.getDoc('recordings/rec_6') as AudioToTextRecord;
    assert.equal(savedRec.status, 'completed', 'Completed transcript status must be preserved');
    assert.equal(savedRec.activeTranscriptVersion, 1);
    assert.equal(savedRec.transcript?.length, 1);
    assert.equal(savedRec.transcript?.[0].text, 'Critical roadmap milestone.');
    assert.equal(savedRec.summary?.mainTopic, 'Roadmap');
    assert.equal(savedRec.keywordAnalysisStatus, 'failed');
    assert.equal(savedRec.keywordIntelligence, undefined);
  });

  it('7. Keyword intelligence carries the exact authoritative transcript version and content hash', async () => {
    const db = new InMemoryManualFirestoreMock();
    // Pre-existing v1 recording so manual re-transcription publishes v2
    db.seed('recordings/rec_7', makeRecording('rec_7', { activeTranscriptVersion: 1, status: 'completed' }));
    const audioBuf = makeDummyWavBuffer('case7');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      geminiClient: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              transcript: [{ speaker: 'Alice', text: 'Version two telemetry check.', startTime: 0, endTime: 3 }],
              qualityScore: 93,
              summary: { mainTopic: 'Telemetry', keyPoints: [], decisions: [], actionItems: [] },
              keywordCandidates: [{ keyword: 'telemetry', category: 'technical' }],
            }),
          }),
        },
      },
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_7',
      authoritativeHash: hash,
      transcriptionResult,
    });

    assert.equal(payload.transcriptVersion, 2);
    assert.equal(payload.keywordIntelligence?.transcriptVersion, 2);
    assert.equal(payload.keywordIntelligence?.contentHash, hash);

    const versionMeta = db.getDoc('recordings/rec_7/transcriptVersions/2') as TranscriptVersionMetadata;
    assert.ok(versionMeta);
    assert.equal(versionMeta.version, 2);
    assert.equal(versionMeta.published, true);
    assert.equal(versionMeta.contentHash, hash);

    const chunkDoc = db.getDoc('recordings/rec_7/transcriptVersions/2/chunks/0') as TranscriptChunkDocument;
    assert.ok(chunkDoc);
    assert.equal(chunkDoc.version, 2);
    assert.equal(chunkDoc.segments[0].text, 'Version two telemetry check.');
  });

  it('8. Transcript/version mismatch prevents keyword intelligence from being persisted against the wrong version', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_8', makeRecording('rec_8'));
    const audioBuf = makeDummyWavBuffer('case8');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const transcriptionResult = await executeGeminiTranscription({
      audioBuffer: audioBuf,
      mimeType: 'audio/wav',
      geminiClient: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              transcript: [{ speaker: 'Alice', text: 'Version one content.', startTime: 0, endTime: 2 }],
              qualityScore: 90,
              summary: { mainTopic: 'V1', keyPoints: [], decisions: [], actionItems: [] },
              keywordCandidates: [{ keyword: 'content', category: 'topic' }],
            }),
          }),
        },
      },
    });

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_8',
      authoritativeHash: hash,
      transcriptionResult,
      beforeKeywordPersistence: async (publishedVersion) => {
        assert.equal(publishedVersion, 1);
        // Simulate concurrent newer version publication before keyword persistence commits
        const rec = db.getDoc('recordings/rec_8')!;
        db.seed('recordings/rec_8', {
          ...rec,
          activeTranscriptVersion: 2,
          keywordAnalysisStatus: 'pending',
        });
      },
    });

    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.errorCode, 'TRANSCRIPT_VERSION_MISMATCH');
    assert.equal(payload.keywordIntelligence, undefined);

    const savedRec = db.getDoc('recordings/rec_8') as AudioToTextRecord;
    assert.equal(savedRec.activeTranscriptVersion, 2);
    assert.equal(savedRec.keywordIntelligence, undefined, 'Stale v1 keywords must NOT be written onto v2 recording');
    assert.equal(savedRec.keywordAnalysisStatus, 'pending');
  });

  it('10. Usage accounting is not charged twice by the new keyword processing path', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('users/user_quota', {
      uid: 'user_quota',
      email: 'quota@example.com',
      plan: 'pro',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      minuteTopupBalance: 0,
      extraMinutes: 0,
      transcriptionReservedMinutes: 0,
      minutesUsed: 0,
    });
    db.seed('recordings/rec_10', makeRecording('rec_10', { userId: 'user_quota' }));

    const quotaService = new TranscriptionQuotaService(db as any);
    const audioBuf = makeDummyWavBuffer('case10');
    const hash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    let geminiCalls = 0;
    const metered = await executeMeteredTranscription({
      quotaService,
      userId: 'user_quota',
      reservationId: `manual_rec_10_${hash.slice(0, 16)}`,
      audioDurationSeconds: 125, // 3 billable minutes
      extractTokenUsage: (r: any) => ({
        promptTokenCount: r.inputTokens,
        candidatesTokenCount: r.outputTokens,
        totalTokenCount: r.inputTokens + r.outputTokens,
      }),
      runInference: () => {
        geminiCalls++;
        return executeGeminiTranscription({
          audioBuffer: audioBuf,
          mimeType: 'audio/wav',
          geminiClient: {
            models: {
              generateContent: async () => ({
                text: JSON.stringify({
                  transcript: [{ speaker: 'Alice', text: 'Billing check.', startTime: 0, endTime: 2 }],
                  qualityScore: 95,
                  summary: { mainTopic: 'Billing', keyPoints: [], decisions: [], actionItems: [] },
                  keywordCandidates: [{ keyword: 'Billing', category: 'topic' }],
                }),
                usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 25 },
              }),
            },
          },
        });
      },
    });

    assert.equal(metered.ok, true);
    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_quota',
      recordingId: 'rec_10',
      authoritativeHash: hash,
      transcriptionResult: metered.result!,
    });

    assert.equal(payload.keywordAnalysisStatus, 'completed');
    assert.equal(geminiCalls, 1);

    const userDoc = db.getDoc('users/user_quota')!;
    assert.equal(userDoc.monthlyMinutesUsed, 3, 'Should charge exactly 3 minutes once');
    assert.equal(userDoc.transcriptionReservedMinutes, 0);
  });
});

describe('Workstream 3, Batch 3: Targeted Corrections', () => {
  const makeSampleTranscription = (text = 'Canonical chunk verification segment.') => ({
    transcript: [{ speaker: 'Alice', text, startTime: 0, endTime: 3 }],
    qualityScore: 95,
    summary: { mainTopic: 'Canonical Topic', keyPoints: ['Point 1'], decisions: [], actionItems: [] },
    detectedLanguage: 'English',
    keywordCandidates: [{ keyword: 'Canonical', category: 'technical', relevanceScore: 0.9 }],
    inputTokens: 40,
    outputTokens: 20,
    durationMs: 100,
    modelUsed: 'gemini-3.5-flash',
  });

  it('C1. AudioToTextView persisted recording passes its actual recordingId and preserves keyword metadata through save', async () => {
    const audioHistory: AudioToTextRecord[] = [
      makeRecording('rec_persisted_atv_1', { userId: 'user_atv', projectId: 'proj_atv' }),
      makeRecording('rec_missing_owner', { userId: '' }),
    ];

    const ctx = resolvePersistedRecordingContext({
      isAuthenticated: true,
      isGuest: false,
      userId: 'user_atv',
      candidateRecordId: 'rec_persisted_atv_1',
      persistedRecords: audioHistory,
    });
    assert.deepEqual(ctx, { recordingId: 'rec_persisted_atv_1', projectId: 'proj_atv' });

    // Cross-user record must NOT pass recordingId
    const crossUserCtx = resolvePersistedRecordingContext({
      isAuthenticated: true,
      isGuest: false,
      userId: 'other_user',
      candidateRecordId: 'rec_persisted_atv_1',
      persistedRecords: audioHistory,
    });
    assert.equal(crossUserCtx, undefined);

    // Record missing userId OR missing authenticated userId must be rejected
    assert.equal(
      resolvePersistedRecordingContext({
        isAuthenticated: true,
        isGuest: false,
        userId: 'user_atv',
        candidateRecordId: 'rec_missing_owner',
        persistedRecords: audioHistory,
      }),
      undefined
    );
    assert.equal(
      resolvePersistedRecordingContext({
        isAuthenticated: true,
        isGuest: false,
        userId: '',
        candidateRecordId: 'rec_persisted_atv_1',
        persistedRecords: audioHistory,
      }),
      undefined
    );

    const payload = buildTranscribeAudioRequestPayload({
      base64Data: 'ZmFrZQ==',
      mimeType: 'audio/wav',
      targetLanguage: 'english',
      fileName: 'test.wav',
      allowDuplicate: false,
      isGuest: false,
      options: ctx,
    });
    assert.equal(payload.recordingId, 'rec_persisted_atv_1');
    assert.equal(payload.projectId, 'proj_atv');

    // Verify executeSaveAudioRecord preserves keyword/version metadata on save
    process.env.VITE_USE_FIREBASE_EMULATOR = process.env.VITE_USE_FIREBASE_EMULATOR || 'true';
    const { executeSaveAudioRecord } = await import('../lib/archiveSessionManager');
    let persistedPayload: Record<string, any> | null = null;
    let archiveItems: AudioToTextRecord[] = [];
    const saveRes = await executeSaveAudioRecord({
      record: makeRecording('rec_persisted_atv_1', {
        userId: 'user_atv',
        status: 'completed',
        sourceLanguage: 'English',
        activeTranscriptVersion: 2,
        contentHash: 'abc123',
        keywordAnalysisStatus: 'completed',
        keywordAnalysis: { status: 'completed', attemptCount: 1, errorCode: null, errorMessage: null },
        keywordIntelligence: {
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          keywords: [],
          analyzedAt: '2026-12-14T00:00:00.000Z',
          transcriptVersion: 2,
          contentHash: 'abc123',
        },
        selectedModules: ['summary'],
        summary: { mainTopic: 'Sync', keyPoints: [], decisions: [], actionItems: [] },
      }),
      authStatus: AuthStatus.LOGGED_IN,
      user: { uid: 'user_atv', email: 'atv@example.com' } as any,
      userProfile: { uid: 'user_atv', email: 'atv@example.com', displayName: 'ATV User' } as any,
      currentOrg: null,
      archiveSession: {
        getSessionGen: () => 1,
        mutateAudioHistory: (_uid, _gen, updater) => {
          archiveItems = updater(archiveItems);
          return true;
        },
        setAudioHistory: (updater) => {
          archiveItems = typeof updater === 'function' ? updater(archiveItems) : updater;
        },
      },
      persistRecord: async (_id, data) => {
        persistedPayload = data;
      },
    });

    assert.equal(saveRes.applied, true);
    assert.equal(persistedPayload!.sourceLanguage, 'English');
    assert.equal(persistedPayload!.activeTranscriptVersion, 2);
    assert.equal(persistedPayload!.contentHash, 'abc123');
    assert.equal(persistedPayload!.keywordAnalysisStatus, 'completed');
    assert.equal(persistedPayload!.keywordIntelligence.transcriptVersion, 2);
  });

  it('C2. FirstValueActivation persisted recording passes its actual recordingId and preserves keyword metadata', async () => {
    const existingRecords: AudioToTextRecord[] = [
      makeRecording('rec_persisted_fva_1', { userId: 'user_fva', projectId: 'proj_fva' }),
    ];

    const ctx = resolvePersistedRecordingContext({
      isAuthenticated: true,
      isGuest: false,
      userId: 'user_fva',
      candidateRecordId: 'rec_persisted_fva_1',
      persistedRecords: existingRecords,
    });
    assert.deepEqual(ctx, { recordingId: 'rec_persisted_fva_1', projectId: 'proj_fva' });

    const payload = buildTranscribeAudioRequestPayload({
      base64Data: 'ZmFrZQ==',
      mimeType: 'audio/wav',
      targetLanguage: 'original',
      fileName: 'fva.wav',
      allowDuplicate: false,
      isGuest: false,
      options: ctx,
    });
    assert.equal(payload.recordingId, 'rec_persisted_fva_1');
    assert.equal(payload.projectId, 'proj_fva');
  });

  it('C3. Ad-hoc transcription without recordingId works in-memory and guest mode omits recordingId', async () => {
    const guestCtx = resolvePersistedRecordingContext({
      isAuthenticated: false,
      isGuest: true,
      userId: null,
      candidateRecordId: 'rec_persisted_atv_1',
      persistedRecords: [makeRecording('rec_persisted_atv_1')],
    });
    assert.equal(guestCtx, undefined);

    const adhocCtx = resolvePersistedRecordingContext({
      isAuthenticated: true,
      isGuest: false,
      userId: 'user_1',
      candidateRecordId: 'unsaved_local_id',
      persistedRecords: [makeRecording('rec_persisted_atv_1')],
    });
    assert.equal(adhocCtx, undefined);

    const hash = crypto.createHash('sha256').update('adhoc').digest('hex');
    const payload = await processManualTranscriptionKeywordsAndPersistence({
      userId: 'user_1',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription('Adhoc Canonical keyword check.'),
    });

    assert.equal(payload.keywordAnalysisStatus, 'completed');
    assert.equal(payload.transcriptVersion, undefined);
    assert.equal(payload.keywordIntelligence?.keywords[0].keyword, 'Canonical');
  });

  it('C4. Missing canonical chunks fail keyword analysis and preserve published transcript', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_c4', makeRecording('rec_c4'));
    const hash = crypto.createHash('sha256').update('c4').digest('hex');

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c4',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      beforeCanonicalReadback: async (ver) => {
        db.docs.delete(`recordings/rec_c4/transcriptVersions/${ver}/chunks/0`);
      },
    });

    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.errorCode, 'CHUNK_COUNT_MISMATCH');
    assert.equal(payload.keywordIntelligence, undefined);

    const saved = db.getDoc('recordings/rec_c4') as AudioToTextRecord;
    assert.equal(saved.status, 'completed');
    assert.equal(saved.activeTranscriptVersion, 1);
    assert.equal(saved.summary?.mainTopic, 'Canonical Topic');
    assert.equal(saved.keywordAnalysisStatus, 'failed');
  });

  it('C5. Incorrect chunk indices fail verification', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_c5', makeRecording('rec_c5'));
    const hash = crypto.createHash('sha256').update('c5').digest('hex');

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c5',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      beforeCanonicalReadback: async (ver) => {
        const chunkPath = `recordings/rec_c5/transcriptVersions/${ver}/chunks/0`;
        const chunk = db.getDoc(chunkPath)!;
        db.seed(chunkPath, { ...chunk, chunkIndex: 2 });
      },
    });

    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.errorCode, 'INVALID_CHUNK_INDEX');
    assert.equal(payload.keywordIntelligence, undefined);
  });

  it('C6. Incorrect chunk segmentCount fails verification', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_c6', makeRecording('rec_c6'));
    const hash = crypto.createHash('sha256').update('c6').digest('hex');

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c6',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      beforeCanonicalReadback: async (ver) => {
        const chunkPath = `recordings/rec_c6/transcriptVersions/${ver}/chunks/0`;
        const chunk = db.getDoc(chunkPath)!;
        db.seed(chunkPath, { ...chunk, segmentCount: 99 });
      },
    });

    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.errorCode, 'CHUNK_SEGMENT_COUNT_MISMATCH');
    assert.equal(payload.keywordIntelligence, undefined);
  });

  it('C7. Incorrect version or recording identity on chunk fails verification', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_c7', makeRecording('rec_c7'));
    const hash = crypto.createHash('sha256').update('c7').digest('hex');

    const payloadWrongVer = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c7',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      beforeCanonicalReadback: async (ver) => {
        const chunkPath = `recordings/rec_c7/transcriptVersions/${ver}/chunks/0`;
        const chunk = db.getDoc(chunkPath)!;
        db.seed(chunkPath, { ...chunk, version: 999 });
      },
    });

    assert.equal(payloadWrongVer.keywordAnalysisStatus, 'failed');
    assert.equal(payloadWrongVer.keywordAnalysis.errorCode, 'CHUNK_VERSION_MISMATCH');

    const payloadWrongRec = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c7',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      beforeCanonicalReadback: async (ver) => {
        const chunkPath = `recordings/rec_c7/transcriptVersions/${ver}/chunks/0`;
        const chunk = db.getDoc(chunkPath)!;
        db.seed(chunkPath, { ...chunk, recordingId: 'rec_other' });
      },
    });

    assert.equal(payloadWrongRec.keywordAnalysisStatus, 'failed');
    assert.equal(payloadWrongRec.keywordAnalysis.errorCode, 'CHUNK_RECORDING_MISMATCH');
  });

  it('C8. Reconstructed segment count mismatch against TranscriptVersionMetadata.segmentCount fails verification', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_c8', makeRecording('rec_c8'));
    const hash = crypto.createHash('sha256').update('c8').digest('hex');

    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c8',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      beforeCanonicalReadback: async (ver) => {
        const metaPath = `recordings/rec_c8/transcriptVersions/${ver}`;
        const meta = db.getDoc(metaPath)!;
        db.seed(metaPath, { ...meta, segmentCount: 5 });
      },
    });

    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.errorCode, 'RECONSTRUCTED_SEGMENT_COUNT_MISMATCH');
    assert.equal(payload.keywordIntelligence, undefined);
  });

  it('C9. Failed publication with supplied recordingId does not downgrade to ad-hoc mode', async () => {
    const db = new InMemoryManualFirestoreMock();
    const hash = crypto.createHash('sha256').update('c9').digest('hex');

    // Case 9a: Missing recording in Firestore
    const missingRes = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_does_not_exist',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
    });
    assert.equal(missingRes.keywordAnalysisStatus, 'failed');
    assert.equal(missingRes.keywordAnalysis.errorCode, 'RECORDING_NOT_FOUND');
    assert.equal(missingRes.keywordIntelligence, undefined);
    assert.equal(missingRes.transcriptVersion, undefined);

    // Case 9b: Unavailable DB adapter
    const noDbRes = await processManualTranscriptionKeywordsAndPersistence({
      db: undefined,
      userId: 'user_1',
      recordingId: 'rec_supplied',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
    });
    assert.equal(noDbRes.keywordAnalysisStatus, 'failed');
    assert.equal(noDbRes.keywordAnalysis.errorCode, 'PERSISTENCE_ADAPTER_UNAVAILABLE');
    assert.equal(noDbRes.keywordIntelligence, undefined);
  });

  it('C10. Previously completed transcript and summary remain preserved on keyword-processing failure', async () => {
    const db = new InMemoryManualFirestoreMock();
    db.seed('recordings/rec_c10', makeRecording('rec_c10'));
    const hash = crypto.createHash('sha256').update('c10').digest('hex');

    let extractorCalls = 0;
    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c10',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription('Preserved segment text.'),
      extractKeywordsFn: () => {
        extractorCalls++;
        throw new Error('Should not run extractor');
      },
      beforeCanonicalReadback: async (ver) => {
        db.docs.delete(`recordings/rec_c10/transcriptVersions/${ver}`);
      },
    });

    assert.equal(extractorCalls, 0, 'Extractor must never be called when canonical verification fails');
    assert.equal(payload.persistenceStatus, 'persisted');
    assert.equal(payload.keywordAnalysisStatus, 'failed');
    assert.equal(payload.keywordAnalysis.errorCode, 'VERSION_METADATA_NOT_FOUND');

    const saved = db.getDoc('recordings/rec_c10') as AudioToTextRecord;
    assert.equal(saved.status, 'completed');
    assert.equal(saved.activeTranscriptVersion, 1);
    assert.equal(saved.transcript?.[0].text, 'Preserved segment text.');
    assert.equal(saved.summary?.mainTopic, 'Canonical Topic');
    assert.equal(saved.keywordAnalysisStatus, 'failed');
    assert.equal(saved.keywordIntelligence, undefined);
  });

  it('C11. Unpublished metadata, wrong version metadata, malformed segments, and publication error never invoke extraction', async () => {
    const hash = crypto.createHash('sha256').update('c11').digest('hex');

    const runWithMutation = async (
      recId: string,
      mutate: (db: InMemoryManualFirestoreMock, ver: number) => void
    ) => {
      const db = new InMemoryManualFirestoreMock();
      db.seed(`recordings/${recId}`, makeRecording(recId));
      let extractorCalls = 0;
      const res = await processManualTranscriptionKeywordsAndPersistence({
        db,
        userId: 'user_1',
        recordingId: recId,
        authoritativeHash: hash,
        transcriptionResult: makeSampleTranscription(),
        extractKeywordsFn: () => {
          extractorCalls++;
          throw new Error('Should not run');
        },
        beforeCanonicalReadback: async (ver) => mutate(db, ver),
      });
      assert.equal(extractorCalls, 0);
      assert.equal(res.keywordAnalysisStatus, 'failed');
      assert.equal(res.keywordIntelligence, undefined);
      return res;
    };

    const unpub = await runWithMutation('rec_unpub', (db, ver) => {
      const p = `recordings/rec_unpub/transcriptVersions/${ver}`;
      db.seed(p, { ...db.getDoc(p)!, published: false });
    });
    assert.equal(unpub.keywordAnalysis.errorCode, 'TRANSCRIPT_NOT_PUBLISHED');

    const wrongMetaVer = await runWithMutation('rec_metaver', (db, ver) => {
      const p = `recordings/rec_metaver/transcriptVersions/${ver}`;
      db.seed(p, { ...db.getDoc(p)!, version: 42 });
    });
    assert.equal(wrongMetaVer.keywordAnalysis.errorCode, 'VERSION_IDENTITY_MISMATCH');

    const wrongMetaRec = await runWithMutation('rec_metarec', (db, ver) => {
      const p = `recordings/rec_metarec/transcriptVersions/${ver}`;
      db.seed(p, { ...db.getDoc(p)!, recordingId: 'rec_wrong' });
    });
    assert.equal(wrongMetaRec.keywordAnalysis.errorCode, 'RECORDING_IDENTITY_MISMATCH');

    const badSegs = await runWithMutation('rec_badsegs', (db, ver) => {
      const p = `recordings/rec_badsegs/transcriptVersions/${ver}/chunks/0`;
      db.seed(p, { ...db.getDoc(p)!, segments: 'not-an-array' });
    });
    assert.equal(badSegs.keywordAnalysis.errorCode, 'MALFORMED_CHUNK_SEGMENTS');

    // Publication transaction throw -> persistence_failed, no ad-hoc fallback
    const failingDb = {
      collection: () => ({ doc: () => ({}) }),
      runTransaction: async () => {
        throw new Error('Firestore tx aborted');
      },
    };
    let txFailExtractorCalls = 0;
    const txFailRes = await processManualTranscriptionKeywordsAndPersistence({
      db: failingDb,
      userId: 'user_1',
      recordingId: 'rec_tx_fail',
      authoritativeHash: hash,
      transcriptionResult: makeSampleTranscription(),
      extractKeywordsFn: () => {
        txFailExtractorCalls++;
        throw new Error('Should not run');
      },
    });
    assert.equal(txFailExtractorCalls, 0);
    assert.equal(txFailRes.persistenceStatus, 'persistence_failed');
    assert.equal(txFailRes.keywordAnalysisStatus, 'failed');
    assert.equal(txFailRes.keywordAnalysis.errorCode, 'TRANSCRIPT_PUBLICATION_FAILED');
  });

  it('C12. ContentHash provenance mismatches (different, missing, invalid) fail before extraction and preserve transcript', async () => {
    const authoritativeHash = crypto.createHash('sha256').update('authoritative-audio').digest('hex');
    const differentHash = crypto.createHash('sha256').update('other-audio').digest('hex');

    const runHashCase = async (
      recId: string,
      mutateMeta: (meta: Record<string, any>) => Record<string, any>,
      expectedErrorCode: string
    ) => {
      const db = new InMemoryManualFirestoreMock();
      db.seed(`recordings/${recId}`, makeRecording(recId));
      let extractorCalls = 0;

      const res = await processManualTranscriptionKeywordsAndPersistence({
        db,
        userId: 'user_1',
        recordingId: recId,
        authoritativeHash,
        transcriptionResult: makeSampleTranscription('Preserved hash check segment.'),
        extractKeywordsFn: () => {
          extractorCalls++;
          throw new Error('Extractor must not run on contentHash provenance failure');
        },
        beforeCanonicalReadback: async (ver) => {
          const metaPath = `recordings/${recId}/transcriptVersions/${ver}`;
          const meta = db.getDoc(metaPath)!;
          db.seed(metaPath, mutateMeta(meta));
        },
      });

      assert.equal(extractorCalls, 0);
      assert.equal(res.persistenceStatus, 'persisted');
      assert.equal(res.keywordAnalysisStatus, 'failed');
      assert.equal(res.keywordIntelligence, undefined);
      assert.equal(res.keywordAnalysis.errorCode, expectedErrorCode);

      const saved = db.getDoc(`recordings/${recId}`) as AudioToTextRecord;
      assert.equal(saved.status, 'completed');
      assert.equal(saved.activeTranscriptVersion, 1);
      assert.equal(saved.transcript?.[0].text, 'Preserved hash check segment.');
      assert.equal(saved.summary?.mainTopic, 'Canonical Topic');
      assert.equal(saved.keywordAnalysisStatus, 'failed');
      assert.equal(saved.keywordIntelligence, undefined);
    };

    await runHashCase(
      'rec_hash_diff',
      (meta) => ({ ...meta, contentHash: differentHash }),
      'CONTENT_HASH_MISMATCH'
    );

    await runHashCase(
      'rec_hash_missing',
      (meta) => {
        const copy = { ...meta };
        delete copy.contentHash;
        return copy;
      },
      'MISSING_CONTENT_HASH'
    );

    await runHashCase(
      'rec_hash_invalid',
      (meta) => ({ ...meta, contentHash: 'not-a-valid-sha256!' }),
      'INVALID_CONTENT_HASH'
    );
  });

  it('C13. Failed keyword persistence removes prior version keywordIntelligence from stored recording', async () => {
    const db = new InMemoryManualFirestoreMock();
    const oldHash = crypto.createHash('sha256').update('old-v1-audio').digest('hex');
    const newHash = crypto.createHash('sha256').update('new-v2-audio').digest('hex');
    const mismatchedHash = crypto.createHash('sha256').update('other-audio').digest('hex');

    db.seed(
      'recordings/rec_c13',
      makeRecording('rec_c13', {
        status: 'completed',
        activeTranscriptVersion: 1,
        contentHash: oldHash,
        keywordAnalysisStatus: 'completed',
        keywordAnalysis: {
          status: 'completed',
          attemptedAt: '2026-12-13T00:00:00.000Z',
          completedAt: '2026-12-13T00:00:01.000Z',
          errorCode: null,
          errorMessage: null,
          attemptCount: 1,
        },
        keywordIntelligence: {
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          keywords: [
            {
              keyword: 'LegacyTerm',
              normalizedKeyword: 'legacyterm',
              category: 'topic',
              frequency: 1,
              speakerDistribution: { Alice: 1 },
              occurrences: [
                { segmentIndex: 0, startTime: 0, endTime: 1, speaker: 'Alice', matchedText: 'LegacyTerm' },
              ],
            },
          ],
          analyzedAt: '2026-12-13T00:00:01.000Z',
          transcriptVersion: 1,
          contentHash: oldHash,
        },
      })
    );

    let extractorCalls = 0;
    const res = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: 'rec_c13',
      authoritativeHash: newHash,
      transcriptionResult: makeSampleTranscription('New version two transcript.'),
      extractKeywordsFn: () => {
        extractorCalls++;
        throw new Error('Extractor must not run on contentHash mismatch');
      },
      beforeCanonicalReadback: async (ver) => {
        assert.equal(ver, 2);
        const metaPath = `recordings/rec_c13/transcriptVersions/${ver}`;
        const meta = db.getDoc(metaPath)!;
        db.seed(metaPath, { ...meta, contentHash: mismatchedHash });
      },
    });

    assert.equal(extractorCalls, 0);
    assert.equal(res.persistenceStatus, 'persisted');
    assert.equal(res.keywordAnalysisStatus, 'failed');
    assert.equal(res.keywordAnalysis.errorCode, 'CONTENT_HASH_MISMATCH');
    assert.equal(res.keywordIntelligence, undefined);

    const saved = db.getDoc('recordings/rec_c13')!;
    assert.equal(saved.status, 'completed');
    assert.equal(saved.activeTranscriptVersion, 2);
    assert.equal(saved.transcript[0].text, 'New version two transcript.');
    assert.equal(saved.summary.mainTopic, 'Canonical Topic');
    assert.equal(saved.keywordAnalysisStatus, 'failed');
    assert.equal(saved.keywordAnalysis.errorCode, 'CONTENT_HASH_MISMATCH');
    assert.equal('keywordIntelligence' in saved, false, 'Stored recording must not retain stale keywordIntelligence');
    assert.equal(saved.keywordIntelligence, undefined);
  });
});
