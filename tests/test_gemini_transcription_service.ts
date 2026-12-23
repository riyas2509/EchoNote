/**
 * Tests for EchoNote Reusable Gemini Transcription Service
 *
 * Phase 2, Step 2.2.3B: Verification of extracted Gemini transcription service.
 * Hermetic unit test suite using mock Gemini clients.
 */

import assert from 'node:assert';
import {
  executeGeminiTranscription,
  isTransientTranscriptionError,
  sanitizeErrorMessage,
  TranscriptionServiceError,
  DEFAULT_MAX_INLINE_AUDIO_BYTES,
  GeminiClientLike,
} from '../lib/geminiTranscriptionService.js';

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
  console.log('🧪 RUNNING GEMINI TRANSCRIPTION SERVICE TEST SUITE (Step 2.2.3B)');
  console.log('======================================================================\n');

  const dummyAudio = Buffer.from('RIFF....WAVEfmt ....data....');

  // Test 1: English translation requested but source language NOT established -> no fabricated 'en'
  await it('Case 1: English translation requested with unestablished source language returns detectedLanguage: undefined', async () => {
    let capturedParams: any;
    const mockClient = createMockGeminiClient(async (params) => {
      capturedParams = params;
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'Alice', text: 'Good morning everyone.', startTime: 0.0, endTime: 1.5 },
          ],
          qualityScore: 95,
          summary: {
            mainTopic: 'Morning Sync',
            keyPoints: ['Team aligned'],
            decisions: ['Ship on Friday'],
            actionItems: ['Write tests'],
          },
          // No detectedLanguage field returned
        }),
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45 },
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/wav',
      targetLanguage: 'english',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.transcript.length, 1);
    assert.strictEqual(result.transcript[0].speaker, 'Alice');
    assert.strictEqual(result.transcript[0].text, 'Good morning everyone.');
    assert.strictEqual(result.qualityScore, 95);
    assert.strictEqual(result.summary.mainTopic, 'Morning Sync');
    // Critical Step 2.2.3B.1 correction: Must NOT fabricate 'en' simply because targetLanguage is english
    assert.strictEqual(result.detectedLanguage, undefined, 'Must not infer detected source language from targetLanguage');
    assert.strictEqual(result.inputTokens, 120);
    assert.strictEqual(result.outputTokens, 45);
    assert.ok(result.durationMs >= 0);

    // Verify language instruction was injected into prompt
    const promptText = capturedParams.contents[0].parts[1].text;
    assert.ok(promptText.includes('Translate all spoken content into English'));
  });

  // Test 1B: Explicit source language established by response is preserved correctly
  await it('Case 1B: Source language explicitly established by Gemini response is preserved correctly', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'Carlos', text: 'Buenos días a todos.', startTime: 0.0, endTime: 1.8 },
          ],
          qualityScore: 92,
          summary: {
            mainTopic: 'Reunión',
            keyPoints: ['Inicio'],
            decisions: [],
            actionItems: [],
          },
          detectedLanguage: 'es', // Explicit source audio language from model
        }),
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/wav',
      targetLanguage: 'english',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.detectedLanguage, 'es', 'Must preserve explicitly established source language');
  });

  // Test 2: Original language transcription without established source language
  await it('Case 2: Original-language mode does not fabricate a detected language when not established', async () => {
    let capturedParams: any;
    const mockClient = createMockGeminiClient(async (params) => {
      capturedParams = params;
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'Pierre', text: 'Bonjour tout le monde.', startTime: 0.5, endTime: 2.0 },
          ],
          qualityScore: 90,
          summary: {
            mainTopic: 'Bonjour',
            keyPoints: ['French audio verbatim'],
            decisions: [],
            actionItems: [],
          },
        }),
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/webm;codecs=opus',
      targetLanguage: 'original',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.transcript.length, 1);
    assert.strictEqual(result.transcript[0].text, 'Bonjour tout le monde.');
    assert.strictEqual(result.detectedLanguage, undefined, 'Must be undefined when source language is not established');

    const promptText = capturedParams.contents[0].parts[1].text;
    assert.ok(promptText.includes('Transcribe verbatim in the original spoken language'));
    // Verify normalized mime passed to Gemini
    assert.strictEqual(capturedParams.contents[0].parts[0].inlineData.mimeType, 'audio/webm');
  });

  // Test 2B: Original language transcription with explicitly established source language
  await it('Case 2B: Original-language mode preserves explicitly established source language', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'वक्ता', text: 'नमस्ते दुनिया', startTime: 0.0, endTime: 1.0 },
          ],
          qualityScore: 94,
          summary: {
            mainTopic: 'बातचीत',
            keyPoints: [],
            decisions: [],
            actionItems: [],
          },
          detectedLanguage: 'hi',
        }),
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/wav',
      targetLanguage: 'original',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.detectedLanguage, 'hi', 'Must preserve explicit source language in original-language mode');
  });

  // Test 3: Multilingual Unicode support
  await it('Case 3: Preserves multilingual Unicode text verbatim across Hindi, Japanese, Arabic', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'वक्ता 1', text: 'नमस्ते, आप कैसे हैं?', startTime: 0.0, endTime: 1.8 },
            { speaker: '話者 2', text: 'おはようございます。', startTime: 2.0, endTime: 3.5 },
            { speaker: 'المتحدث 3', text: 'مرحبا بكم في الاجتماع', startTime: 4.0, endTime: 6.0 },
          ],
          qualityScore: 98,
          summary: {
            mainTopic: 'बहुभाषी会議 (Multilingual Meeting)',
            keyPoints: ['हिंदी भाषा', '日本語の発言', 'نقاط باللغة العربية'],
            decisions: ['अंतिम निर्णय'],
            actionItems: ['متابعة المهام'],
          },
        }),
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/wav',
      targetLanguage: 'original',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.transcript.length, 3);
    assert.strictEqual(result.transcript[0].speaker, 'वक्ता 1');
    assert.strictEqual(result.transcript[0].text, 'नमस्ते, आप कैसे हैं?');
    assert.strictEqual(result.transcript[1].speaker, '話者 2');
    assert.strictEqual(result.transcript[1].text, 'おはようございます。');
    assert.strictEqual(result.transcript[2].speaker, 'المتحدث 3');
    assert.strictEqual(result.summary.mainTopic, 'बहुभाषी会議 (Multilingual Meeting)');
    assert.strictEqual(result.summary.keyPoints[0], 'हिंदी भाषा');
  });

  // Test 4: Speaker labels and timestamps
  await it('Case 4: Validates speaker labels, non-negative start/end times in seconds', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'Speaker A', text: 'Hello', startTime: 0, endTime: 1.2 },
            { speaker: 'Speaker B', text: 'World', startTime: 1.2, endTime: 2.5 },
          ],
          qualityScore: 88,
          summary: { mainTopic: 'T', keyPoints: [], decisions: [], actionItems: [] },
        }),
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.transcript.length, 2);
    assert.strictEqual(result.transcript[0].startTime, 0);
    assert.strictEqual(result.transcript[0].endTime, 1.2);
    assert.strictEqual(result.transcript[1].startTime, 1.2);
    assert.strictEqual(result.transcript[1].endTime, 2.5);
  });

  // Test 5: Summary and quality score clamping
  await it('Case 5: Normalizes and bounds quality score and summary contracts', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          transcript: [],
          qualityScore: 125, // Out of bounds
          summary: {
            mainTopic: 'Strategy Session',
            keyPoints: ['Point 1', 'Point 2'],
            decisions: ['Decision 1'],
            actionItems: ['Item 1'],
          },
        }),
      };
    });

    const result = await executeGeminiTranscription({
      audioBuffer: dummyAudio,
      mimeType: 'audio/wav',
      geminiClient: mockClient,
    });

    assert.strictEqual(result.qualityScore, 100); // Clamped to 100
    assert.strictEqual(result.summary.keyPoints.length, 2);
    assert.strictEqual(result.summary.decisions.length, 1);
    assert.strictEqual(result.summary.actionItems.length, 1);
  });

  // Test 6: Malformed JSON handling
  await it('Case 6: Fails permanently on malformed JSON response from model', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return { text: 'This is not JSON: { broken' };
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'TRANSCRIPTION_PARSE_ERROR');
        assert.strictEqual(err.isTransient, false);
        return true;
      }
    );
  });

  // Test 7: Empty or non-text response handling
  await it('Case 7: Fails permanently on empty or non-text model response', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return { text: null };
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'TRANSCRIPTION_PARSE_ERROR');
        assert.strictEqual(err.isTransient, false);
        return true;
      }
    );
  });

  // Test 8: Invalid timestamp handling
  await it('Case 8: Rejects segments with endTime < startTime or negative startTime', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          transcript: [
            { speaker: 'A', text: 'Time traveler', startTime: 10.0, endTime: 5.0 }, // endTime < startTime
          ],
          qualityScore: 50,
          summary: { mainTopic: '', keyPoints: [], decisions: [], actionItems: [] },
        }),
      };
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'SCHEMA_VALIDATION_ERROR');
        assert.strictEqual(err.isTransient, false);
        return true;
      }
    );
  });

  // Test 9: Missing transcript array
  await it('Case 9: Rejects response when transcript array is missing', async () => {
    const mockClient = createMockGeminiClient(async () => {
      return {
        text: JSON.stringify({
          qualityScore: 70,
          summary: { mainTopic: '', keyPoints: [], decisions: [], actionItems: [] },
        }),
      };
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'SCHEMA_VALIDATION_ERROR');
        assert.strictEqual(err.isTransient, false);
        return true;
      }
    );
  });

  // Test 10: Invalid target language handling
  await it('Case 10: Rejects unsupported targetLanguage before making Gemini call', async () => {
    let called = false;
    const mockClient = createMockGeminiClient(async () => {
      called = true;
      return { text: '{}' };
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          targetLanguage: 'esperanto' as any,
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'INVALID_TARGET_LANGUAGE');
        assert.strictEqual(err.isTransient, false);
        return true;
      }
    );
    assert.strictEqual(called, false);
  });

  // Test 11: Transient error classification (429, 503, RESOURCE_EXHAUSTED)
  await it('Case 11: Classifies 429, 503, and RESOURCE_EXHAUSTED as transient errors', async () => {
    const transientErrors = [
      { status: 429, message: 'Resource exhausted: quota exceeded' },
      { status: 503, message: 'The service is temporarily unavailable' },
      { code: 'RESOURCE_EXHAUSTED', message: 'Rate limit exceeded' },
      { code: 'UNAVAILABLE', message: 'Server disconnected' },
      { code: 'ETIMEDOUT', message: 'Connection timed out' },
    ];

    for (const rawErr of transientErrors) {
      assert.strictEqual(
        isTransientTranscriptionError(rawErr),
        true,
        `Expected error to be classified as transient: ${JSON.stringify(rawErr)}`
      );

      const mockClient = createMockGeminiClient(async () => {
        throw rawErr;
      });

      await assert.rejects(
        async () => {
          await executeGeminiTranscription({
            audioBuffer: dummyAudio,
            mimeType: 'audio/wav',
            geminiClient: mockClient,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptionServiceError);
          assert.strictEqual(err.isTransient, true);
          assert.strictEqual(err.code, 'GEMINI_TRANSIENT_ERROR');
          assert.strictEqual(err.status, 503);
          return true;
        }
      );
    }
  });

  // Test 12: Permanent error classification (400, 401, 403, INVALID_ARGUMENT)
  await it('Case 12: Classifies 400, 401, 403, and INVALID_ARGUMENT as permanent errors', async () => {
    const permanentErrors = [
      { status: 400, message: 'Invalid argument provided' },
      { status: 401, message: 'Unauthorized API key' },
      { status: 403, message: 'Permission denied for project' },
      { code: 'INVALID_ARGUMENT', message: 'Bad request payload' },
    ];

    for (const rawErr of permanentErrors) {
      assert.strictEqual(
        isTransientTranscriptionError(rawErr),
        false,
        `Expected error to be classified as permanent: ${JSON.stringify(rawErr)}`
      );

      const mockClient = createMockGeminiClient(async () => {
        throw rawErr;
      });

      await assert.rejects(
        async () => {
          await executeGeminiTranscription({
            audioBuffer: dummyAudio,
            mimeType: 'audio/wav',
            geminiClient: mockClient,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptionServiceError);
          assert.strictEqual(err.isTransient, false);
          assert.strictEqual(err.code, 'GEMINI_PERMANENT_ERROR');
          assert.strictEqual(err.status, 500);
          return true;
        }
      );
    }
  });

  // Test 13: Application-level inline operational cap (boundary checks: below cap, equal to cap, and above cap)
  await it('Case 13: Enforces application operational inline cap (accepts below/at cap, rejects above cap without truncation)', async () => {
    let clientInvocations = 0;
    const mockClient = createMockGeminiClient(async () => {
      clientInvocations++;
      return {
        text: JSON.stringify({
          transcript: [{ speaker: 'A', text: 'Hi', startTime: 0, endTime: 1 }],
          qualityScore: 90,
          summary: { mainTopic: 'T', keyPoints: [], decisions: [], actionItems: [] },
        }),
      };
    });

    const configuredCap = 1000;

    // Sub-case A: Payload just below the configured cap (999 bytes) -> accepted
    const belowCapBuffer = Buffer.alloc(configuredCap - 1);
    const belowCapResult = await executeGeminiTranscription({
      audioBuffer: belowCapBuffer,
      mimeType: 'audio/wav',
      maxInlineBytes: configuredCap,
      geminiClient: mockClient,
    });
    assert.strictEqual(belowCapResult.transcript.length, 1);
    assert.strictEqual(clientInvocations, 1);

    // Sub-case B: Payload exactly at the configured cap (1000 bytes) -> accepted
    const atCapBuffer = Buffer.alloc(configuredCap);
    const atCapResult = await executeGeminiTranscription({
      audioBuffer: atCapBuffer,
      mimeType: 'audio/wav',
      maxInlineBytes: configuredCap,
      geminiClient: mockClient,
    });
    assert.strictEqual(atCapResult.transcript.length, 1);
    assert.strictEqual(clientInvocations, 2);

    // Sub-case C: Payload just above the configured cap (1001 bytes) -> rejected without truncation
    const aboveCapBuffer = Buffer.alloc(configuredCap + 1);
    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: aboveCapBuffer,
          mimeType: 'audio/wav',
          maxInlineBytes: configuredCap,
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'AUDIO_EXCEEDS_INLINE_LIMIT');
        assert.strictEqual(err.isTransient, false);
        assert.strictEqual(err.status, 400);
        assert.ok(err.message.includes('exceeds application operational inline limit'));
        assert.ok(err.message.includes('Truncation is strictly prohibited'));
        return true;
      }
    );

    // Ensure client was NOT invoked for the rejected payload
    assert.strictEqual(clientInvocations, 2);
  });

  // Test 14: Sensitive data redaction in error reporting
  await it('Case 14: Redacts API keys and bearer tokens from error messages', async () => {
    const rawApiKey = ['AIza', 'SyD-', '0'.repeat(31)].join('');
    const rawBearer = 'Bearer ya29.a0AfH6SM...secret-auth-token-12345';
    const rawError = new Error(`Failed to contact Gemini with apiKey=${rawApiKey} and authorization ${rawBearer}`);

    const sanitized = sanitizeErrorMessage(rawError.message);
    assert.strictEqual(sanitized.includes(rawApiKey), false, 'API key must not appear in sanitized message');
    assert.strictEqual(sanitized.includes('ya29.'), false, 'Bearer token must not appear in sanitized message');
    assert.ok(sanitized.includes('[REDACTED]'));

    const serviceError = new TranscriptionServiceError({
      message: rawError.message,
      code: 'GEMINI_PERMANENT_ERROR',
      isTransient: false,
    });
    assert.strictEqual(serviceError.message.includes(rawApiKey), false);
    assert.strictEqual(serviceError.message.includes('ya29.'), false);
  });

  // Test 15: Empty audio buffer validation
  await it('Case 15: Rejects empty or missing audio buffer', async () => {
    const mockClient = createMockGeminiClient(async () => ({ text: '{}' }));

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: Buffer.alloc(0),
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'MISSING_AUDIO_DATA');
        return true;
      }
    );
  });

  // Test 16: SDK request timeout classification (Step C.4B.4)
  await it('Case 16: SDK request timeout is classified as retryable INFERENCE_TIMEOUT (status 504)', async () => {
    const mockClient = createMockGeminiClient(async () => {
      const timeoutErr: any = new Error('This operation was aborted');
      timeoutErr.name = 'AbortError';
      timeoutErr.code = 20;
      throw timeoutErr;
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
          timeoutMs: 60_000,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'INFERENCE_TIMEOUT');
        assert.strictEqual(err.isTransient, true);
        assert.strictEqual(err.status, 504);
        return true;
      }
    );
  });

  // Test 17: Unrelated AbortError classification (Step C.4B.4)
  await it('Case 17: Unrelated AbortError without timeout is classified as permanent error (status 500)', async () => {
    const mockClient = createMockGeminiClient(async () => {
      const cancelErr: any = new Error('User cancelled transaction');
      cancelErr.name = 'AbortError';
      throw cancelErr;
    });

    await assert.rejects(
      async () => {
        await executeGeminiTranscription({
          audioBuffer: dummyAudio,
          mimeType: 'audio/wav',
          geminiClient: mockClient,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptionServiceError);
        assert.strictEqual(err.code, 'GEMINI_PERMANENT_ERROR');
        assert.strictEqual(err.isTransient, false);
        assert.strictEqual(err.status, 500);
        return true;
      }
    );
  });

  console.log('\n======================================================================');
  console.log(`Summary: Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal error during test run:', err);
  process.exit(1);
});
