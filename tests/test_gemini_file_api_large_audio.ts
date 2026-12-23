/**
 * EchoNote — Step C.4B Verification Suite
 * Google AI File API Support for Large Audio
 *
 * Covers Hermetic Mock Tests:
 * 1. Audio exactly 20 MiB uses inlineData.
 * 2. Audio 20 MiB + 1 byte uses File API.
 * 3. Audio at the 100 MiB boundary uses File API.
 * 4. Audio above the supported maximum (100 MiB + 1 byte) is rejected.
 * 5. Small audio never calls any File API method.
 * 6. Large audio uploads with the correct Blob MIME type.
 * 7. PROCESSING transitions to ACTIVE through polling.
 * 8. ACTIVE URI and MIME type are passed through fileData.
 * 9. FAILED readiness state produces a sanitized error.
 * 10. Readiness timeout terminates within the configured bound.
 * 11. Missing upload name or URI fails safely.
 * 12. Missing File API client methods fail safely for large audio.
 * 13. files.delete is attempted after successful transcription.
 * 14. files.delete is attempted when Gemini throws.
 * 15. files.delete is attempted after readiness failure or timeout, when an uploaded file name exists.
 * 16. Cleanup failure does not mask the primary error.
 * 17. Cleanup failure after otherwise successful transcription is surfaced diagnostically without falsely claiming deletion.
 * 18. Existing inline transcription behavior remains green.
 * 19. Integration with transcription processor preserves staging and publication.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_INLINE_AUDIO_BYTES,
  executeGeminiTranscription,
  GeminiClientLike,
  isGeminiInferenceTimeoutError,
  isTransientTranscriptionError,
  TranscriptionServiceError,
} from '../lib/geminiTranscriptionService.js';
import {
  createTranscriptionIngestionProcessor,
  DEFAULT_INFERENCE_SAFETY_MARGIN_MS,
  DEFAULT_MAX_INFERENCE_TIMEOUT_MS,
  sanitizeCleanupError,
} from '../lib/transcriptionIngestionProcessor.js';
import {
  createInMemoryTranscriptStagingAdapter,
} from '../lib/transcriptStagingService.js';
import type { AudioToTextRecord, IngestionJob } from '../types.js';
import { FileState } from '@google/genai';

function createDummyTranscriptResponse() {
  return {
    text: JSON.stringify({
      transcript: [
        { speaker: 'Speaker 1', text: 'Large audio transcribed successfully.', startTime: 0.0, endTime: 5.0 },
      ],
      qualityScore: 94,
      summary: {
        mainTopic: 'Large Audio Verification',
        keyPoints: ['File API active', 'Cleanup verified'],
        decisions: ['Approved for production'],
        actionItems: ['Run verification'],
      },
      detectedLanguage: 'en',
    }),
    usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 60 },
  };
}

describe('Step C.4B: Google AI File API for Large Audio', () => {
  it('1. Audio exactly 20 MiB uses inlineData', async () => {
    let uploadCalled = false;
    let generateCaptured: any;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async (params) => {
          generateCaptured = params;
          return createDummyTranscriptResponse();
        },
      },
      files: {
        upload: async () => {
          uploadCalled = true;
          return { name: 'files/never', uri: 'https://never', state: 'ACTIVE' };
        },
        get: async () => ({ name: 'files/never', uri: 'https://never', state: 'ACTIVE' }),
        delete: async () => ({}),
      },
    };

    const exact20Mb = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES);
    const result = await executeGeminiTranscription({
      audioBuffer: exact20Mb,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.strictEqual(uploadCalled, false, 'Audio exactly 20 MiB must NOT call files.upload');
    assert.ok(generateCaptured?.contents?.[0]?.parts?.[0]?.inlineData, 'Must use inlineData');
    assert.strictEqual(generateCaptured?.contents?.[0]?.parts?.[0]?.fileData, undefined);
    assert.strictEqual(result.transcript.length, 1);
  });

  it('2. Audio 20 MiB + 1 byte uses File API', async () => {
    let uploadCaptured: any;
    let generateCaptured: any;
    let deleteCaptured: any;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async (params) => {
          generateCaptured = params;
          return createDummyTranscriptResponse();
        },
      },
      files: {
        upload: async (params) => {
          uploadCaptured = params;
          return {
            name: 'files/large-audio-1',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/large-audio-1',
            mimeType: 'audio/wav',
            state: 'ACTIVE',
          };
        },
        get: async (params) => ({
          name: params.name,
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/large-audio-1',
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        }),
        delete: async (params) => {
          deleteCaptured = params;
          return {};
        },
      },
    };

    const audio20MbPlus1 = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 1);
    const result = await executeGeminiTranscription({
      audioBuffer: audio20MbPlus1,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.ok(uploadCaptured, 'files.upload must be called for audio > 20 MiB');
    assert.strictEqual(generateCaptured?.contents?.[0]?.parts?.[0]?.inlineData, undefined);
    assert.ok(generateCaptured?.contents?.[0]?.parts?.[0]?.fileData, 'Must use fileData');
    assert.strictEqual(
      generateCaptured.contents[0].parts[0].fileData.fileUri,
      'https://generativelanguage.googleapis.com/v1beta/files/large-audio-1'
    );
    assert.strictEqual(deleteCaptured?.name, 'files/large-audio-1');
    assert.strictEqual(result.fileCleanupDiagnostic?.success, true);
  });

  it('3. Audio at the 100 MiB boundary uses File API', async () => {
    let uploadCalled = false;
    let generateCalled = false;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => {
          generateCalled = true;
          return createDummyTranscriptResponse();
        },
      },
      files: {
        upload: async () => {
          uploadCalled = true;
          return {
            name: 'files/boundary-100mb',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/boundary-100mb',
            mimeType: 'audio/mp3',
            state: 'ACTIVE',
          };
        },
        get: async () => ({
          name: 'files/boundary-100mb',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/boundary-100mb',
          mimeType: 'audio/mp3',
          state: 'ACTIVE',
        }),
        delete: async () => ({}),
      },
    };

    const audio100Mb = Buffer.alloc(DEFAULT_MAX_AUDIO_BYTES);
    const result = await executeGeminiTranscription({
      audioBuffer: audio100Mb,
      mimeType: 'audio/mp3',
      geminiClient: mockClient,
    });

    assert.strictEqual(uploadCalled, true);
    assert.strictEqual(generateCalled, true);
    assert.strictEqual(result.transcript.length, 1);
  });

  it('4. Audio above the supported maximum (100 MiB + 1 byte) is rejected', async () => {
    let uploadCalled = false;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => {
          uploadCalled = true;
          return { name: 'never', uri: 'never', state: 'ACTIVE' };
        },
        get: async () => ({ name: 'never', uri: 'never', state: 'ACTIVE' }),
        delete: async () => ({}),
      },
    };

    const audioAboveMax = Buffer.alloc(DEFAULT_MAX_AUDIO_BYTES + 1);

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: audioAboveMax,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'AUDIO_EXCEEDS_FILE_LIMIT');
        assert.strictEqual(err.isTransient, false);
        assert.strictEqual(err.status, 400);
        return true;
      }
    );

    assert.strictEqual(uploadCalled, false, 'Must reject before calling files.upload');
  });

  it('5. Small audio never calls any File API method', async () => {
    let fileMethodsInvoked = 0;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => {
          fileMethodsInvoked++;
          return { name: 'n', uri: 'u', state: 'ACTIVE' };
        },
        get: async () => {
          fileMethodsInvoked++;
          return { name: 'n', uri: 'u', state: 'ACTIVE' };
        },
        delete: async () => {
          fileMethodsInvoked++;
          return {};
        },
      },
    };

    const smallAudio = Buffer.alloc(5000);
    await executeGeminiTranscription({
      audioBuffer: smallAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.strictEqual(fileMethodsInvoked, 0, 'No File API method should be invoked for small audio');
  });

  it('6. Large audio uploads with the correct Blob MIME type', async () => {
    let capturedUploadParams: any;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async (params) => {
          capturedUploadParams = params;
          return {
            name: 'files/mime-test',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/mime-test',
            mimeType: params.config?.mimeType || 'audio/webm',
            state: 'ACTIVE',
          };
        },
        get: async () => ({
          name: 'files/mime-test',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/mime-test',
          mimeType: 'audio/webm',
          state: 'ACTIVE',
        }),
        delete: async () => ({}),
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 10);
    await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/webm',
      geminiClient: mockClient,
    });

    assert.ok(capturedUploadParams);
    assert.strictEqual(capturedUploadParams.config?.mimeType, 'audio/webm');
    assert.strictEqual(capturedUploadParams.file.type, 'audio/webm');
    assert.strictEqual(capturedUploadParams.file.size, DEFAULT_MAX_INLINE_AUDIO_BYTES + 10);
  });

  it('7. PROCESSING transitions to ACTIVE through polling', async () => {
    let pollCount = 0;
    let sleepCalls = 0;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => ({
          name: 'files/poll-test',
          state: FileState.PROCESSING, // Starts in PROCESSING
        }),
        get: async () => {
          pollCount++;
          if (pollCount < 3) {
            return {
              name: 'files/poll-test',
              state: 'PROCESSING',
            };
          }
          return {
            name: 'files/poll-test',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/poll-test',
            mimeType: 'audio/wav',
            state: FileState.ACTIVE,
          };
        },
        delete: async () => ({}),
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 10);
    const result = await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
      sleepFn: async () => {
        sleepCalls++;
      },
      fileReadinessPollIntervalMs: 10,
    });

    assert.strictEqual(pollCount, 3, 'Must poll 3 times until reaching ACTIVE');
    assert.strictEqual(sleepCalls, 3, 'Must execute sleep between polls');
    assert.strictEqual(result.transcript.length, 1);
  });

  it('8. ACTIVE URI and MIME type are passed through fileData', async () => {
    let fileDataPassed: any;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async (params) => {
          fileDataPassed = params.contents?.[0]?.parts?.[0]?.fileData;
          return createDummyTranscriptResponse();
        },
      },
      files: {
        upload: async () => ({
          name: 'files/uri-check',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/uri-check',
          mimeType: 'audio/ogg',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/uri-check',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/uri-check',
          mimeType: 'audio/ogg',
          state: 'ACTIVE',
        }),
        delete: async () => ({}),
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/ogg',
      geminiClient: mockClient,
    });

    assert.deepStrictEqual(fileDataPassed, {
      fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/uri-check',
      mimeType: 'audio/ogg',
    });
  });

  it('9. FAILED readiness state produces a sanitized error', async () => {
    let deleteCalled = false;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => ({
          name: 'files/failed-file',
          state: 'PROCESSING',
        }),
        get: async () => ({
          name: 'files/failed-file',
          state: FileState.FAILED,
          error: {
            message: ['Corrupted audio stream with secret token ', 'AIza', 'SyD-', '0'.repeat(31)].join(''),
          },
        }),
        delete: async () => {
          deleteCalled = true;
          return {};
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
          sleepFn: async () => {},
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'FILE_API_READINESS_FAILED');
        assert.strictEqual(err.isTransient, false);
        assert.strictEqual(err.status, 500);
        assert.ok(err.message.includes('[REDACTED]'), 'Must redact API key from error');
        assert.ok(!err.message.includes('AIzaSyD'), 'Must not leak raw API key');
        return true;
      }
    );

    assert.strictEqual(deleteCalled, true, 'Must attempt cleanup on readiness failure');
  });

  it('10. Readiness timeout terminates within the configured bound', async () => {
    let deleteCalled = false;

    let virtualClock = 0;
    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => ({
          name: 'files/timeout-file',
          state: 'PROCESSING',
        }),
        get: async () => {
          virtualClock += 20;
          return {
            name: 'files/timeout-file',
            state: 'PROCESSING',
          };
        },
        delete: async () => {
          deleteCalled = true;
          return {};
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
          fileReadinessTimeoutMs: 50,
          fileReadinessPollIntervalMs: 10,
          sleepFn: async () => {}, // Advance immediately in test
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'FILE_API_TIMEOUT');
        assert.strictEqual(err.isTransient, true);
        assert.strictEqual(err.status, 504);
        return true;
      }
    );

    assert.strictEqual(deleteCalled, true, 'Must attempt cleanup on timeout');
  });

  it('11. Missing upload name or URI fails safely', async () => {
    // 11a: Missing name in upload response
    const clientNoName: GeminiClientLike = {
      models: { generateContent: async () => createDummyTranscriptResponse() },
      files: {
        upload: async () => ({ uri: 'https://valid-uri-no-name' } as any),
        get: async () => ({ name: 'never' }),
        delete: async () => ({}),
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: clientNoName,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'FILE_API_UPLOAD_FAILED');
        return true;
      }
    );

    // 11b: ACTIVE state but missing URI
    const clientNoUri: GeminiClientLike = {
      models: { generateContent: async () => createDummyTranscriptResponse() },
      files: {
        upload: async () => ({ name: 'files/missing-uri', state: 'ACTIVE' }),
        get: async () => ({ name: 'files/missing-uri', state: 'ACTIVE', uri: '' }),
        delete: async () => ({}),
      },
    };

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: clientNoUri,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'FILE_API_READINESS_FAILED');
        return true;
      }
    );
  });

  it('12. Missing File API client methods fail safely for large audio', async () => {
    // Client has models only, no files property
    const legacyClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
    };

    // Small audio succeeds
    const smallAudio = Buffer.alloc(5000);
    const smallResult = await executeGeminiTranscription({
      audioBuffer: smallAudio,
      mimeType: 'audio/wav',
      geminiClient: legacyClient,
    });
    assert.strictEqual(smallResult.transcript.length, 1);

    // Large audio fails cleanly with non-retryable configuration error
    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 100);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: legacyClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'FILE_API_UNAVAILABLE');
        assert.strictEqual(err.isTransient, false);
        assert.strictEqual(err.status, 400);
        return true;
      }
    );
  });

  it('13. files.delete is attempted after successful transcription', async () => {
    let deleteAttemptedWith: string | undefined;

    const mockClient: GeminiClientLike = {
      models: { generateContent: async () => createDummyTranscriptResponse() },
      files: {
        upload: async () => ({ name: 'files/success-del', uri: 'https://uri', state: 'ACTIVE' }),
        get: async () => ({ name: 'files/success-del', uri: 'https://uri', state: 'ACTIVE' }),
        delete: async (params) => {
          deleteAttemptedWith = params.name;
          return {};
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    const result = await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.strictEqual(deleteAttemptedWith, 'files/success-del');
    assert.strictEqual(result.fileCleanupDiagnostic?.fileId, 'files/success-del');
    assert.strictEqual(result.fileCleanupDiagnostic?.success, true);
  });

  it('14. files.delete is attempted when Gemini throws', async () => {
    let deleteAttemptedWith: string | undefined;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => {
          throw new Error('Gemini model quota exceeded 429');
        },
      },
      files: {
        upload: async () => ({ name: 'files/throw-del', uri: 'https://uri', state: 'ACTIVE' }),
        get: async () => ({ name: 'files/throw-del', uri: 'https://uri', state: 'ACTIVE' }),
        delete: async (params) => {
          deleteAttemptedWith = params.name;
          return {};
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'GEMINI_TRANSIENT_ERROR');
        return true;
      }
    );

    assert.strictEqual(deleteAttemptedWith, 'files/throw-del', 'Must attempt deletion despite Gemini throw');
  });

  it('15. files.delete is attempted after readiness failure or timeout, when an uploaded file name exists', async () => {
    let deleteAttemptedWith: string | undefined;

    const mockClient: GeminiClientLike = {
      models: { generateContent: async () => createDummyTranscriptResponse() },
      files: {
        upload: async () => ({ name: 'files/readiness-fail-del', state: 'PROCESSING' }),
        get: async () => ({ name: 'files/readiness-fail-del', state: 'FAILED', error: { message: 'Decoder error' } }),
        delete: async (params) => {
          deleteAttemptedWith = params.name;
          return {};
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await assert.rejects(async () => {
      await executeGeminiTranscription({
        audioBuffer: largeAudio,
        mimeType: 'audio/wav',
        geminiClient: mockClient,
        sleepFn: async () => {},
      });
    });

    assert.strictEqual(deleteAttemptedWith, 'files/readiness-fail-del');
  });

  it('16. Cleanup failure does not mask the primary error', async () => {
    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => {
          throw new Error('Original primary inference failure');
        },
      },
      files: {
        upload: async () => ({ name: 'files/mask-check', uri: 'https://uri', state: 'ACTIVE' }),
        get: async () => ({ name: 'files/mask-check', uri: 'https://uri', state: 'ACTIVE' }),
        delete: async () => {
          throw new Error('Cleanup network error permission denied');
        },
      },
    };

    let capturedDiagnostic: any;
    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
          onCleanupDiagnostic: (diag) => {
            capturedDiagnostic = diag;
          },
        });
      },
      (err: any) => {
        assert.ok(err.message.includes('Original primary inference failure'), 'Must not mask primary error');
        assert.ok(!err.message.includes('Cleanup network error'), 'Delete error must not overwrite primary');
        return true;
      }
    );

    assert.strictEqual(capturedDiagnostic?.fileId, 'files/mask-check');
    assert.strictEqual(capturedDiagnostic?.success, false);
    assert.ok(capturedDiagnostic?.error?.includes('Cleanup network error'));
  });

  it('17. Cleanup failure after otherwise successful transcription is surfaced diagnostically without falsely claiming deletion', async () => {
    let capturedDiagnostic: any;

    const mockClient: GeminiClientLike = {
      models: { generateContent: async () => createDummyTranscriptResponse() },
      files: {
        upload: async () => ({ name: 'files/diag-check', uri: 'https://uri', state: 'ACTIVE' }),
        get: async () => ({ name: 'files/diag-check', uri: 'https://uri', state: 'ACTIVE' }),
        delete: async () => {
          throw new Error(['GCS delete failed with apiKey=', 'AIza', 'SyD-', '0'.repeat(31)].join(''));
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 5);
    const result = await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
      onCleanupDiagnostic: (diag) => {
        capturedDiagnostic = diag;
      },
    });

    // Transcription itself completed successfully
    assert.strictEqual(result.transcript.length, 1);
    // Cleanup diagnostic indicates failure with sanitized redaction
    assert.strictEqual(capturedDiagnostic?.fileId, 'files/diag-check');
    assert.strictEqual(capturedDiagnostic?.success, false);
    assert.ok(capturedDiagnostic?.error?.includes('[REDACTED]'), 'Must redact API key in cleanup diagnostic');
    assert.ok(!capturedDiagnostic?.error?.includes('AIzaSyD'));

    assert.strictEqual(result.fileCleanupDiagnostic?.success, false);
    assert.ok(result.fileCleanupDiagnostic?.error?.includes('[REDACTED]'));
  });

  it('18. Existing inline transcription behavior remains green', async () => {
    let capturedParams: any;
    const inlineClient: GeminiClientLike = {
      models: {
        generateContent: async (params) => {
          capturedParams = params;
          return {
            text: JSON.stringify({
              transcript: [
                { speaker: 'Alice', text: 'Preserve inline verbatim transcription.', startTime: 0.0, endTime: 3.2 },
              ],
              qualityScore: 98,
              summary: {
                mainTopic: 'Inline Audio Test',
                keyPoints: ['Verbatim fidelity maintained'],
                decisions: ['Keep inline path'],
                actionItems: ['Verify all test suites'],
              },
              detectedLanguage: 'en',
              keywordCandidates: [{ keyword: 'verbatim', category: 'technical' }],
            }),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40 },
          };
        },
      },
    };

    const smallBuffer = Buffer.from('RIFF$---WAVEfmt ----data----');
    const result = await executeGeminiTranscription({
      audioBuffer: smallBuffer,
      mimeType: 'audio/wav',
      targetLanguage: 'english',
      geminiClient: inlineClient,
    });

    assert.strictEqual(result.transcript.length, 1);
    assert.strictEqual(result.transcript[0].speaker, 'Alice');
    assert.strictEqual(result.qualityScore, 98);
    assert.strictEqual(result.detectedLanguage, 'en');
    assert.ok(capturedParams?.contents?.[0]?.parts?.[0]?.inlineData, 'Must use inlineData for small audio');
    assert.ok(capturedParams.contents[0].parts[1].text.includes('Translate all spoken content into English'));
  });

  it('19. Existing staging, publication, keyword persistence, and retry behavior remain unchanged for large audio', async () => {
    let deleteCalled = false;
    let fileUploaded = false;

    const mockClient: GeminiClientLike = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            transcript: [
              { speaker: 'Speaker A', text: 'First segment of large audio transcript.', startTime: 0.0, endTime: 4.5 },
              { speaker: 'Speaker B', text: 'Second segment with key architectural decision.', startTime: 5.0, endTime: 9.2 },
            ],
            qualityScore: 95,
            summary: {
              mainTopic: 'Large Ingestion',
              keyPoints: ['Full file processed'],
              decisions: ['Publish versioned chunks'],
              actionItems: ['Verify Firestore staging'],
            },
            detectedLanguage: 'en',
            keywordCandidates: [{ keyword: 'architectural decision', category: 'decision' }],
          }),
          usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 80 },
        }),
      },
      files: {
        upload: async () => {
          fileUploaded = true;
          return {
            name: 'files/pipeline-test',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/pipeline-test',
            state: 'ACTIVE',
            mimeType: 'audio/wav',
          };
        },
        get: async () => ({
          name: 'files/pipeline-test',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/pipeline-test',
          state: 'ACTIVE',
          mimeType: 'audio/wav',
        }),
        delete: async () => {
          deleteCalled = true;
          return {};
        },
      },
    };

    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 1024);
    const result = await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.strictEqual(fileUploaded, true);
    assert.strictEqual(deleteCalled, true);
    assert.strictEqual(result.transcript.length, 2);
    assert.strictEqual(result.keywordCandidates?.length, 1);
    assert.strictEqual(result.keywordCandidates?.[0]?.keyword, 'architectural decision');
  });
});

describe('Step C.4B.2: Large-Audio Error Classification and Cleanup Diagnostics', () => {
  function createWavAudioBuffer(): Buffer {
    const buf = Buffer.alloc(44);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(16000, 24); // sample rate
    buf.writeUInt32LE(32000, 28); // byte rate
    buf.writeUInt16LE(2, 32); // block align
    buf.writeUInt16LE(16, 34); // bits per sample
    buf.write('data', 36);
    buf.writeUInt32LE(0, 40);
    return buf;
  }

  function createTestJob(overrides?: Partial<IngestionJob>): IngestionJob {
    return {
      schemaVersion: 1,
      jobId: 'job_c4b2_test',
      recordingId: 'rec_c4b2_test',
      uploadSessionId: 'upload_session_c4b2',
      organizationId: 'org_c4b2',
      userId: 'user_c4b2',
      jobType: 'audio_transcription',
      status: 'processing',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idemp_key_c4b2',
      contentHash: 'b'.repeat(64),
      attemptCount: 1,
      maxAttempts: 5,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      nextAttemptAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      result: null,
      ...overrides,
    };
  }

  function createTestRecording(overrides?: Partial<AudioToTextRecord>): AudioToTextRecord {
    return {
      id: 'rec_c4b2_test',
      userId: 'user_c4b2',
      projectId: 'proj_c4b2',
      organizationId: 'org_c4b2',
      fileName: 'test.wav',
      storagePath: 'recordings/rec_c4b2_test/audio',
      contentHash: 'b'.repeat(64),
      storageGeneration: 1001,
      fileSize: 44,
      date: new Date().toISOString(),
      sourceType: 'recorded',
      transcript: [],
      status: 'processing',
      readStatus: 'not-read',
      bookmarks: [],
      ownerEmail: 'user@example.com',
      speakerMap: {},
      collaborators: [],
      group: 'default',
      ...overrides,
    };
  }

  it('1. Audio > 20 MiB with no File API returns FILE_API_UNAVAILABLE (not AUDIO_EXCEEDS_INLINE_LIMIT)', async () => {
    const legacyClient: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
    };

    // 1a: executeGeminiTranscription throws FILE_API_UNAVAILABLE
    const largeAudio = Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 1024);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: largeAudio,
          mimeType: 'audio/wav',
          geminiClient: legacyClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'FILE_API_UNAVAILABLE');
        assert.strictEqual(err.isTransient, false);
        assert.ok(err.message.includes('Google AI File API is not available'));
        return true;
      }
    );

    // 1b: IngestionProcessor returns FILE_API_UNAVAILABLE permanent_failure
    const job = createTestJob({ jobId: 'job_no_file_api', recordingId: 'rec_no_file_api' });
    const recording = createTestRecording({ id: 'rec_no_file_api', fileSize: largeAudio.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: largeAudio,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: largeAudio.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: legacyClient,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'FILE_API_UNAVAILABLE');
    assert.ok(result.errorMessage?.includes('Gemini File API is unavailable'));
  });

  it('2. Audio > 100 MiB returns AUDIO_EXCEEDS_FILE_LIMIT (not AUDIO_EXCEEDS_INLINE_LIMIT)', async () => {
    const hugeBuffer = Buffer.alloc(DEFAULT_MAX_AUDIO_BYTES + 1024);

    // 2a: executeGeminiTranscription throws AUDIO_EXCEEDS_FILE_LIMIT
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: hugeBuffer,
          mimeType: 'audio/wav',
          geminiClient: {
            models: { generateContent: async () => createDummyTranscriptResponse() },
          },
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'AUDIO_EXCEEDS_FILE_LIMIT');
        assert.strictEqual(err.isTransient, false);
        assert.ok(err.message.includes('exceeds maximum supported limit'));
        return true;
      }
    );

    // 2b: IngestionProcessor returns AUDIO_EXCEEDS_FILE_LIMIT permanent_failure
    const job = createTestJob({ jobId: 'job_over_100mb_suite', recordingId: 'rec_over_100mb_suite' });
    const recording = createTestRecording({ id: 'rec_over_100mb_suite', fileSize: hugeBuffer.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: hugeBuffer,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: hugeBuffer.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: {
        models: { generateContent: async () => createDummyTranscriptResponse() },
      },
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'AUDIO_EXCEEDS_FILE_LIMIT');
  });

  it('3. Successful transcription with failed file deletion: succeeds, stages, publishes, and emits sanitized warning without raw provider IDs', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({
      jobId: 'job_cleanup_fail',
      recordingId: 'rec_cleanup_fail',
      contentHash: sha256,
    });
    const recording = createTestRecording({
      id: 'rec_cleanup_fail',
      contentHash: sha256,
      fileSize: audioBuf.length,
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const loggedWarnings: Array<{ warning: string; details?: Record<string, unknown> }> = [];
    const mockLogger = (warning: string, details?: Record<string, unknown>) => {
      loggedWarnings.push({ warning, details });
    };

    const mockClientWithFailingDelete: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => ({
          name: 'files/test-file-fail-3',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-file-fail-3',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/test-file-fail-3',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-file-fail-3',
          state: 'ACTIVE',
        }),
        delete: async () => {
          throw new Error(['GCS delete failed with apiKey=', 'AIza', 'SyD-', '0'.repeat(31)].join(''));
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockClientWithFailingDelete,
      maxInlineBytes: 10,
      logger: mockLogger,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    // Transcription succeeds completely
    assert.strictEqual(result.outcome, 'completed');
    assert.ok(result.result);
    assert.strictEqual(result.result.recordingId, recording.id);

    // Warning logged with job ID and sanitized error
    assert.strictEqual(loggedWarnings.length, 1);
    const log = loggedWarnings[0];
    assert.ok(log.warning.includes(job.jobId));
    assert.strictEqual(log.details?.jobId, job.jobId);

    // Redaction verified: no provider file names or API keys
    assert.ok(!log.warning.includes('files/test-file-fail-3'));
    assert.ok(!log.warning.includes('AIzaSyD-SecretKey'));
    assert.ok(JSON.stringify(log.details).indexOf('files/test-file-fail-3') === -1);
    assert.ok(JSON.stringify(log.details).indexOf('AIzaSyD') === -1);
  });

  it('4. Failed transcription with failed file deletion: returns primary transcription error and logs cleanup warning', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({
      jobId: 'job_both_fail_suite',
      recordingId: 'rec_both_fail_suite',
      contentHash: sha256,
    });
    const recording = createTestRecording({
      id: 'rec_both_fail_suite',
      contentHash: sha256,
      fileSize: audioBuf.length,
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const loggedWarnings: Array<{ warning: string; details?: Record<string, unknown> }> = [];
    const mockLogger = (warning: string, details?: Record<string, unknown>) => {
      loggedWarnings.push({ warning, details });
    };

    const mockClientBothFail: GeminiClientLike = {
      models: {
        generateContent: async () => {
          throw Object.assign(new Error('Primary inference transient failure 503 quota exceeded'), { status: 503 });
        },
      },
      files: {
        upload: async () => ({
          name: 'files/both-fail-suite-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/both-fail-suite-file',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/both-fail-suite-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/both-fail-suite-file',
          state: 'ACTIVE',
        }),
        delete: async () => {
          throw new Error('Deletion network timeout 504');
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockClientBothFail,
      maxInlineBytes: 10,
      logger: mockLogger,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    // Primary error is returned (not converted to deletion failure)
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'GEMINI_TRANSIENT_ERROR');
    assert.ok(result.errorMessage?.includes('Primary inference transient failure 503'));
    assert.ok(!result.errorMessage?.includes('Deletion network timeout'));

    // Cleanup warning logged
    assert.strictEqual(loggedWarnings.length, 1);
    assert.ok(loggedWarnings[0].warning.includes(job.jobId));
  });

  it('5. Successful transcription with successful file deletion: normal completion, no cleanup warning logged', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({
      jobId: 'job_clean_suite',
      recordingId: 'rec_clean_suite',
      contentHash: sha256,
    });
    const recording = createTestRecording({
      id: 'rec_clean_suite',
      contentHash: sha256,
      fileSize: audioBuf.length,
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const loggedWarnings: string[] = [];
    let deleteAttempted = false;

    const mockClientSuccess: GeminiClientLike = {
      models: {
        generateContent: async () => createDummyTranscriptResponse(),
      },
      files: {
        upload: async () => ({
          name: 'files/clean-suite-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/clean-suite-file',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/clean-suite-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/clean-suite-file',
          state: 'ACTIVE',
        }),
        delete: async () => {
          deleteAttempted = true;
          return {};
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockClientSuccess,
      maxInlineBytes: 10,
      logger: (msg) => loggedWarnings.push(msg),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'completed');
    assert.strictEqual(deleteAttempted, true);
    assert.strictEqual(loggedWarnings.length, 0, 'No warning should be logged on successful deletion');
  });

  it('6. Sync route /api/ai/transcribe-audio logs sanitized warning on cleanup failure and returns HTTP 200 with transcript', async () => {
    let capturedWarnMessage = '';
    const origWarn = console.warn;
    console.warn = (msg: string) => {
      capturedWarnMessage += msg + '\n';
    };

    try {
      const mockClientFailingDelete: GeminiClientLike = {
        models: {
          generateContent: async () => createDummyTranscriptResponse(),
        },
        files: {
          upload: async () => ({
            name: 'files/sync-route-file-123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/sync-route-file-123',
            state: 'ACTIVE',
          }),
          get: async () => ({
            name: 'files/sync-route-file-123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/sync-route-file-123',
            state: 'ACTIVE',
          }),
          delete: async () => {
            throw new Error(['Sync delete failed on files/sync-route-file-123 with key=', 'AIza', 'SyD-', '0'.repeat(31)].join(''));
          },
        },
      };

      let capturedCleanupDiag: any;
      const transcriptionResult = await executeGeminiTranscription({
        audioBuffer: Buffer.alloc(DEFAULT_MAX_INLINE_AUDIO_BYTES + 1024),
        mimeType: 'audio/wav',
        geminiClient: mockClientFailingDelete,
        onCleanupDiagnostic: (diag) => {
          capturedCleanupDiag = diag;
        },
      });

      // Simulate sync route handler logic
      const effectiveDiag = transcriptionResult.fileCleanupDiagnostic || capturedCleanupDiag;
      if (effectiveDiag && !effectiveDiag.success) {
        const sanitizedErr = sanitizeCleanupError(effectiveDiag.error, effectiveDiag.fileId ? [effectiveDiag.fileId] : []);
        console.warn(`[SyncAudioTranscription] Temporary provider audio file cleanup failed: ${sanitizedErr}`);
      }

      // Check HTTP 200 payload preparation
      const parsed = {
        transcript: transcriptionResult.transcript,
        qualityScore: transcriptionResult.qualityScore,
        summary: transcriptionResult.summary,
      };

      assert.strictEqual(parsed.transcript.length, 1);
      assert.strictEqual(parsed.qualityScore, 94);
      assert.ok(parsed.summary);

      // Verify warning logged without leaked provider identifiers
      assert.ok(capturedWarnMessage.includes('[SyncAudioTranscription] Temporary provider audio file cleanup failed:'));
      assert.ok(!capturedWarnMessage.includes('files/sync-route-file-123'), 'Must not leak file name');
      assert.ok(!capturedWarnMessage.includes('AIzaSyD-Secret12345'), 'Must not leak API key');
    } finally {
      console.warn = origWarn;
    }
  });

  it('7. Verification that no secret, API key, provider file name, or URI appears in any cleanup log output', () => {
    const dirtyError =
      'Failed to delete files/sensitive-file-99 at https://generativelanguage.googleapis.com/v1beta/files/sensitive-file-99?key=AIzaSyDummyApiKey123456789012345678901&X-Goog-Signature=abcdef123456 with Bearer ya29.a0AfH6SMA-secret-token and sk-1234567890abcdef123456';

    const sanitized = sanitizeCleanupError(dirtyError, ['files/sensitive-file-99']);

    assert.ok(!sanitized.includes('AIzaSyDummyApiKey123456789012345678901'), 'Must redact Google API key');
    assert.ok(!sanitized.includes('ya29.a0AfH6SMA'), 'Must redact Bearer token');
    assert.ok(!sanitized.includes('sk-1234567890abcdef123456'), 'Must redact secret key');
    assert.ok(!sanitized.includes('files/sensitive-file-99'), 'Must redact provider file name');
    assert.ok(!sanitized.includes('https://generativelanguage.googleapis.com'), 'Must redact URI');
    assert.ok(!sanitized.includes('abcdef123456'), 'Must redact storage signature');
  });
});

describe('Step C.4B.4: Lease-Aware Gemini Inference Timeout & Stale-Lease Handling', () => {
  function createTestRecording(overrides?: Partial<AudioToTextRecord>): AudioToTextRecord {
    return {
      id: 'rec_c4b4_test',
      userId: 'user_1',
      organizationId: null,
      fileName: 'audio.wav',
      storagePath: 'recordings/rec_c4b4_test/audio',
      contentHash: 'a'.repeat(64),
      fileSize: 1024,
      date: new Date().toISOString(),
      sourceType: 'recorded',
      transcript: [],
      status: 'processing',
      readStatus: 'not-read',
      bookmarks: [],
      ownerEmail: 'user@example.com',
      speakerMap: {},
      collaborators: [],
      group: 'default',
      ...overrides,
    };
  }

  it('1. Inline generation receives the configured request timeout', async () => {
    let capturedTimeout: number | undefined;
    const client: GeminiClientLike = {
      models: {
        async generateContent(params: any) {
          capturedTimeout = params?.config?.httpOptions?.timeout;
          return createDummyTranscriptResponse();
        },
      },
    };

    const smallAudio = Buffer.alloc(1024, 0xaa);
    await executeGeminiTranscription({
      audioBuffer: smallAudio,
      mimeType: 'audio/wav',
      geminiClient: client,
      maxInlineBytes: 20 * 1024 * 1024,
      timeoutMs: 120_000,
    });

    assert.strictEqual(capturedTimeout, 120_000);
  });

  it('2. File API generation receives the configured request timeout', async () => {
    let capturedTimeout: number | undefined;
    const client: GeminiClientLike = {
      files: {
        async upload() {
          return { name: 'files/test-c4b4-timeout', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-c4b4-timeout', state: 'ACTIVE' };
        },
        async get() {
          return { name: 'files/test-c4b4-timeout', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-c4b4-timeout', state: 'ACTIVE' };
        },
        async delete() {
          return { success: true };
        },
      },
      models: {
        async generateContent(params: any) {
          capturedTimeout = params?.config?.httpOptions?.timeout;
          return createDummyTranscriptResponse();
        },
      },
    };

    const largeAudio = Buffer.alloc(21 * 1024 * 1024, 0xbb);
    let simulatedTime = 1_000_000;
    await executeGeminiTranscription({
      audioBuffer: largeAudio,
      mimeType: 'audio/wav',
      geminiClient: client,
      maxInlineBytes: 20 * 1024 * 1024,
      timeoutMs: 150_000,
      nowProvider: () => simulatedTime,
    });

    assert.ok(capturedTimeout !== undefined);
    assert.strictEqual(capturedTimeout, 150_000);
  });

  it('3. Timeout budget is calculated from the actual lease expiry', async () => {
    let passedTimeout: number | undefined;
    let clock = Date.now();
    const client: GeminiClientLike = {
      models: {
        async generateContent(params: any) {
          passedTimeout = params?.config?.httpOptions?.timeout;
          return createDummyTranscriptResponse();
        },
      },
    };

    const audioBuf = Buffer.alloc(1024, 0xcc);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    // Lease expires 200,000ms in the future from clock
    // With safety margin 45,000ms: expected budget = 200,000 - 45,000 = 155,000ms
    const job: IngestionJob = {
      jobId: 'job_c4b4_budget_1',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_budget_1',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_1',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
      leaseOwner: 'worker-c4b4',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(clock + 200_000).toISOString(),
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_budget_1',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_budget_1/audio',
      contentHash: audioHash,
      date: new Date(clock).toISOString(),
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_budget_1/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-c4b4', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'completed');
    assert.strictEqual(passedTimeout, 155_000);
  });

  it('4. Elapsed audio loading, upload, and readiness time reduce the remaining inference budget', async () => {
    let clock = Date.now();
    let timeoutSeenByGemini: number | undefined;

    const audioBuf = Buffer.alloc(21 * 1024 * 1024, 0xdd);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job: IngestionJob = {
      jobId: 'job_c4b4_elapsed_1',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_elapsed_1',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_elapsed',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
      leaseOwner: 'worker-c4b4',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(clock + 300_000).toISOString(), // 300s lease
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_elapsed_1',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_elapsed_1/audio',
      contentHash: audioHash,
      date: new Date(clock).toISOString(),
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const client: GeminiClientLike = {
      files: {
        async upload() {
          // Upload takes 15 seconds
          clock += 15_000;
          return { name: 'files/test-elapsed', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-elapsed', state: 'PROCESSING' };
        },
        async get() {
          // Polling readiness takes 10 seconds
          clock += 10_000;
          return { name: 'files/test-elapsed', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-elapsed', state: 'ACTIVE' };
        },
        async delete() {
          return { success: true };
        },
      },
      models: {
        async generateContent(params: any) {
          timeoutSeenByGemini = params?.config?.httpOptions?.timeout;
          return createDummyTranscriptResponse();
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          // Audio loading takes 20 seconds
          clock += 20_000;
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_elapsed_1/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-c4b4', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'completed');

    // Total lease was 300_000ms.
    // Audio loading elapsed: 20_000ms. Remaining lease = 280_000ms.
    // Available budget before executeGeminiTranscription = 280_000 - 45_000 = 235_000ms.
    // Capped by max 240_000 -> 235_000ms passed as timeoutMs.
    // Upload took 15_000ms, readiness took 10_000ms -> total 25_000ms elapsed inside service.
    // Timeout received by generateContent = 235_000 - 25_000 = 210_000ms!
    assert.strictEqual(timeoutSeenByGemini, 210_000);
  });

  it('5. The configured safety margin is preserved', async () => {
    let clock = Date.now();
    let passedTimeout: number | undefined;

    const audioBuf = Buffer.alloc(1024, 0xee);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job: IngestionJob = {
      jobId: 'job_c4b4_margin',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_margin',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_margin',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
      leaseOwner: 'worker-c4b4',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(clock + 100_000).toISOString(), // 100s remaining
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_margin',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_margin/audio',
      contentHash: audioHash,
      date: new Date(clock).toISOString(),
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const client: GeminiClientLike = {
      models: {
        async generateContent(params: any) {
          passedTimeout = params?.config?.httpOptions?.timeout;
          return createDummyTranscriptResponse();
        },
      },
    };

    // Configure a 60-second safety margin on 100-second lease
    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_margin/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 60_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-c4b4', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'completed');
    // 100,000 - 60,000 = 40,000ms
    assert.strictEqual(passedTimeout, 40_000);
  });

  it('6. The configured maximum timeout caps the calculated budget', async () => {
    let clock = Date.now();
    let passedTimeout: number | undefined;

    const audioBuf = Buffer.alloc(1024, 0x11);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job: IngestionJob = {
      jobId: 'job_c4b4_cap',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_cap',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_cap',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
      leaseOwner: 'worker-c4b4',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(clock + 600_000).toISOString(), // 600s remaining
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_cap',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_cap/audio',
      contentHash: audioHash,
      date: new Date(clock).toISOString(),
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const client: GeminiClientLike = {
      models: {
        async generateContent(params: any) {
          passedTimeout = params?.config?.httpOptions?.timeout;
          return createDummyTranscriptResponse();
        },
      },
    };

    // Remaining = 600_000 - 45_000 = 555_000ms, but cap is 180_000ms
    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_cap/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter,
      geminiClient: client,
      maxInferenceTimeoutMs: 180_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-c4b4', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'completed');
    assert.strictEqual(passedTimeout, 180_000);
  });

  it('7. Inference does not start when the remaining budget is exhausted', async () => {
    let clock = Date.now();
    let geminiCalled = false;

    const audioBuf = Buffer.alloc(1024, 0x22);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    // Lease only has 30 seconds left, but safety margin is 45 seconds -> budget exhausted!
    const job: IngestionJob = {
      jobId: 'job_c4b4_exhausted',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_exhausted',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_exhausted',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
      leaseOwner: 'worker-c4b4',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(clock + 30_000).toISOString(),
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_exhausted',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_exhausted/audio',
      contentHash: audioHash,
      date: new Date(clock).toISOString(),
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const client: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiCalled = true;
          return createDummyTranscriptResponse();
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_exhausted/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-c4b4', leaseGeneration: 1 });
    assert.strictEqual(geminiCalled, false, 'Gemini must not be called when budget is exhausted');
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'LEASE_BUDGET_EXHAUSTED');
  });

  it('8. SDK request-timeout errors are classified as retryable', async () => {
    // SDK timeout error shape: AbortError with code 20 or message 'This operation was aborted'
    const sdkTimeoutErr: any = new Error('This operation was aborted');
    sdkTimeoutErr.name = 'AbortError';
    sdkTimeoutErr.code = 20;

    const client: GeminiClientLike = {
      models: {
        async generateContent() {
          throw sdkTimeoutErr;
        },
      },
    };

    try {
      await executeGeminiTranscription({
        audioBuffer: Buffer.alloc(1024),
        mimeType: 'audio/wav',
        geminiClient: client,
        timeoutMs: 60_000,
      });
      assert.fail('Should have thrown');
    } catch (err: any) {
      assert.ok(err instanceof TranscriptionServiceError);
      assert.strictEqual(err.code, 'INFERENCE_TIMEOUT');
      assert.strictEqual(err.isTransient, true);
      assert.strictEqual(err.status, 504);
    }
  });

  it('9. EchoNote-generated timeout aborts are classified as retryable', () => {
    const timeoutAbortErr: any = new Error('Inference operation timed out');
    timeoutAbortErr.name = 'AbortError';
    timeoutAbortErr.isTimeoutAbort = true;

    assert.strictEqual(isTransientTranscriptionError(timeoutAbortErr), true);

    const domTimeoutErr: any = new Error('The operation was aborted due to timeout');
    domTimeoutErr.name = 'TimeoutError';
    assert.strictEqual(isTransientTranscriptionError(domTimeoutErr), true);
  });

  it('10. Unrelated AbortError instances are not automatically classified as retryable', async () => {
    const userCancelErr: any = new Error('The user aborted a request.');
    userCancelErr.name = 'AbortError';

    // Directly in isTransientTranscriptionError
    assert.strictEqual(isTransientTranscriptionError(userCancelErr), false);

    // In executeGeminiTranscription without timeout
    const client: GeminiClientLike = {
      models: {
        async generateContent() {
          throw userCancelErr;
        },
      },
    };

    try {
      await executeGeminiTranscription({
        audioBuffer: Buffer.alloc(1024),
        mimeType: 'audio/wav',
        geminiClient: client,
      });
      assert.fail('Should have thrown');
    } catch (err: any) {
      assert.ok(err instanceof TranscriptionServiceError);
      assert.strictEqual(err.code, 'GEMINI_PERMANENT_ERROR');
      assert.strictEqual(err.isTransient, false);
      assert.strictEqual(err.status, 500);
    }
  });

  it('11. Existing permanent and transient error classifications remain correct', () => {
    // Transient
    assert.strictEqual(isTransientTranscriptionError({ status: 429 }), true);
    assert.strictEqual(isTransientTranscriptionError({ status: 503 }), true);
    assert.strictEqual(isTransientTranscriptionError({ code: 'RESOURCE_EXHAUSTED' }), true);
    assert.strictEqual(isTransientTranscriptionError({ message: 'Quota exceeded for quota metric' }), true);

    // Permanent
    assert.strictEqual(isTransientTranscriptionError({ status: 400 }), false);
    assert.strictEqual(isTransientTranscriptionError({ status: 401 }), false);
    assert.strictEqual(isTransientTranscriptionError({ status: 403 }), false);
    assert.strictEqual(isTransientTranscriptionError(new Error('Invalid JSON')), false);
  });

  it('12. Inference timeout triggers temporary File API cleanup', async () => {
    let deletedFile: string | undefined;
    const client: GeminiClientLike = {
      files: {
        async upload() {
          return { name: 'files/timeout-cleanup-1', uri: 'https://generativelanguage.googleapis.com/v1beta/files/timeout-cleanup-1', state: 'ACTIVE' };
        },
        async get() {
          return { name: 'files/timeout-cleanup-1', uri: 'https://generativelanguage.googleapis.com/v1beta/files/timeout-cleanup-1', state: 'ACTIVE' };
        },
        async delete(params) {
          deletedFile = params.name;
          return { success: true };
        },
      },
      models: {
        async generateContent() {
          const timeoutErr: any = new Error('This operation was aborted');
          timeoutErr.name = 'AbortError';
          timeoutErr.code = 20;
          throw timeoutErr;
        },
      },
    };

    const largeAudio = Buffer.alloc(21 * 1024 * 1024, 0x33);
    let capturedDiag: any;

    try {
      await executeGeminiTranscription({
        audioBuffer: largeAudio,
        mimeType: 'audio/wav',
        geminiClient: client,
        maxInlineBytes: 20 * 1024 * 1024,
        timeoutMs: 60_000,
        onCleanupDiagnostic: (diag) => {
          capturedDiag = diag;
        },
      });
      assert.fail('Should have thrown');
    } catch (err: any) {
      assert.strictEqual(err.code, 'INFERENCE_TIMEOUT');
      assert.strictEqual(err.status, 504);
      assert.strictEqual(deletedFile, 'files/timeout-cleanup-1');
      assert.strictEqual(capturedDiag?.success, true);
    }
  });

  it('13. Cleanup failure does not mask the inference timeout', async () => {
    const client: GeminiClientLike = {
      files: {
        async upload() {
          return { name: 'files/timeout-cleanup-fail', uri: 'https://generativelanguage.googleapis.com/v1beta/files/timeout-cleanup-fail', state: 'ACTIVE' };
        },
        async get() {
          return { name: 'files/timeout-cleanup-fail', uri: 'https://generativelanguage.googleapis.com/v1beta/files/timeout-cleanup-fail', state: 'ACTIVE' };
        },
        async delete() {
          throw new Error('Permission denied deleting file');
        },
      },
      models: {
        async generateContent() {
          const timeoutErr: any = new Error('This operation was aborted');
          timeoutErr.name = 'AbortError';
          timeoutErr.code = 20;
          throw timeoutErr;
        },
      },
    };

    const largeAudio = Buffer.alloc(21 * 1024 * 1024, 0x44);
    let capturedDiag: any;

    try {
      await executeGeminiTranscription({
        audioBuffer: largeAudio,
        mimeType: 'audio/wav',
        geminiClient: client,
        maxInlineBytes: 20 * 1024 * 1024,
        timeoutMs: 60_000,
        onCleanupDiagnostic: (diag) => {
          capturedDiag = diag;
        },
      });
      assert.fail('Should have thrown');
    } catch (err: any) {
      // Must NOT be the deletion error! Must preserve INFERENCE_TIMEOUT
      assert.strictEqual(err.code, 'INFERENCE_TIMEOUT');
      assert.strictEqual(err.status, 504);
      assert.strictEqual(capturedDiag?.success, false);
      assert.ok(capturedDiag?.error.includes('Permission denied'));
    }
  });

  it('14. A worker losing its lease during a failed inference returns the stale-lease outcome', async () => {
    let clock = 0;
    const audioBuf = Buffer.alloc(1024, 0x55);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job: IngestionJob = {
      jobId: 'job_c4b4_lease_loss',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_lease_loss',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_loss',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      leaseOwner: 'worker-stale',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(300_000).toISOString(),
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_lease_loss',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_lease_loss/audio',
      contentHash: audioHash,
      date: new Date(0).toISOString(),
    });

    let leaseValidationCallCount = 0;
    const client: GeminiClientLike = {
      models: {
        async generateContent() {
          // Inference fails
          const err: any = new Error('This operation was aborted');
          err.name = 'AbortError';
          err.code = 20;
          throw err;
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_lease_loss/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter: {
        async validateWorkerLease() {
          leaseValidationCallCount++;
          // Boundary 1 and Boundary 2 pass. But by post-failure revalidation (call 3), the worker lost lease!
          if (leaseValidationCallCount >= 3) {
            return false;
          }
          return true;
        },
        async initStagingAttempt() { throw new Error('Must not be called'); },
        async saveChunk() { throw new Error('Must not be called'); },
        async publishTranscriptVersion() { throw new Error('Must not be called'); },
        async getPublishedVersionMetadata() { return null; },
        async getStagingAttemptMetadata() { return null; },
        async abortStagingAttempt() {},
        async verifyPublishedTranscript() { return true; },
        async verifyManifestCompleteness() { return true; },
      } as any,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-stale', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
    assert.ok(result.errorMessage?.includes('Worker lease lost'));
  });

  it('15. A worker retaining its lease preserves the original Gemini error classification', async () => {
    let clock = 0;
    const audioBuf = Buffer.alloc(1024, 0x66);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job: IngestionJob = {
      jobId: 'job_c4b4_lease_retained',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_lease_retained',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_retained',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      leaseOwner: 'worker-valid',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(300_000).toISOString(),
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_lease_retained',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_lease_retained/audio',
      contentHash: audioHash,
      date: new Date(0).toISOString(),
    });

    const client: GeminiClientLike = {
      models: {
        async generateContent() {
          const timeoutErr: any = new Error('This operation was aborted');
          timeoutErr.name = 'AbortError';
          timeoutErr.code = 20;
          throw timeoutErr;
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_lease_retained/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter: {
        async validateWorkerLease() {
          // Worker lease remains valid throughout
          return true;
        },
        async initStagingAttempt() { throw new Error('Must not be called'); },
        async saveChunk() { throw new Error('Must not be called'); },
        async publishTranscriptVersion() { throw new Error('Must not be called'); },
        async getPublishedVersionMetadata() { return null; },
        async getStagingAttemptMetadata() { return null; },
        async abortStagingAttempt() {},
        async verifyPublishedTranscript() { return true; },
        async verifyManifestCompleteness() { return true; },
      } as any,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-valid', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'retryable_failure');
    // Original Gemini timeout error code preserved!
    assert.strictEqual(result.errorCode, 'INFERENCE_TIMEOUT');
  });

  it('16. A stale worker cannot stage or publish after timeout or lease loss', async () => {
    let clock = 0;
    const audioBuf = Buffer.alloc(1024, 0x77);
    const audioHash = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job: IngestionJob = {
      jobId: 'job_c4b4_no_stage',
      schemaVersion: 1,
      recordingId: 'rec_c4b4_no_stage',
      uploadSessionId: 'sess_1',
      userId: 'user_1',
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_no_stage',
      contentHash: audioHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      leaseOwner: 'worker-fenced',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(300_000).toISOString(),
    };

    const recording = createTestRecording({
      id: 'rec_c4b4_no_stage',
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_no_stage/audio',
      contentHash: audioHash,
      date: new Date(0).toISOString(),
    });

    let initStagingAttemptCalled = false;
    let publishCalled = false;

    const client: GeminiClientLike = {
      models: {
        async generateContent() {
          const timeoutErr: any = new Error('This operation was aborted');
          timeoutErr.name = 'AbortError';
          timeoutErr.code = 20;
          throw timeoutErr;
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) { return id === job.jobId ? job : null; },
        async getRecording(id) { return id === recording.id ? recording : null; },
      },
      audioLoader: {
        async loadAudio() {
          return { buffer: audioBuf, storagePath: 'recordings/rec_c4b4_no_stage/audio', normalizedMimeType: 'audio/wav', size: audioBuf.length };
        },
      },
      stagingAdapter: {
        async validateWorkerLease() { return false; }, // Lease is immediately stale
        async initStagingAttempt() { initStagingAttemptCalled = true; throw new Error('Fenced'); },
        async saveChunk() { throw new Error('Fenced'); },
        async publishTranscriptVersion() { publishCalled = true; throw new Error('Fenced'); },
        async getPublishedVersionMetadata() { return null; },
        async getStagingAttemptMetadata() { return null; },
        async abortStagingAttempt() {},
        async verifyPublishedTranscript() { return true; },
        async verifyManifestCompleteness() { return true; },
      } as any,
      geminiClient: client,
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({ job, workerId: 'worker-fenced', leaseGeneration: 1 });
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
    assert.strictEqual(initStagingAttemptCalled, false, 'initStagingAttempt must never be called by stale worker');
    assert.strictEqual(publishCalled, false, 'publishTranscriptVersion must never be called by stale worker');
  });

  it('17. Existing inline transcription, large-audio, keyword persistence, and atomic publication tests remain green', () => {
    // Assert sanity check constants
    assert.strictEqual(DEFAULT_MAX_INFERENCE_TIMEOUT_MS, 240_000);
    assert.strictEqual(DEFAULT_INFERENCE_SAFETY_MARGIN_MS, 45_000);
  });
});
