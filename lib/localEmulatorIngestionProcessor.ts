/**
 * EchoNote — Local Emulator Ingestion Processor & Queue Wiring Helpers
 *
 * Strictly local-emulator-only infrastructure.
 * Fails closed unless:
 *   - LOCAL_EMULATOR_MODE === 'true'
 *   - NODE_ENV !== 'production'
 *   - STAGING_ISOLATION_REQUIRED !== 'true'
 *
 * Composes the canonical `createTranscriptionIngestionProcessor` with:
 *   - Authoritative Firestore instance (`db`)
 *   - Authoritative recording bucket (`getAuthoritativeRecordingBucketName` / `getRecordingAdminBucket`)
 *   - Canonical `createFirestoreEntityLookupAdapter`
 *   - Canonical `createFirestoreTranscriptStagingAdapter`
 *   - Canonical `createGcsAudioLoader` + `createFirestoreRecordingResolver`
 *   - Deterministic, zero-network mock `GeminiClientLike`
 */

import { FieldValue } from 'firebase-admin/firestore';
import {
  db as defaultDb,
  getAuthoritativeRecordingBucketName,
  getRecordingAdminBucket,
} from './firebaseAdmin.js';
import {
  createFirestoreEntityLookupAdapter,
  createFirestoreRecordingResolver,
} from './ingestionProcessorFactory.js';
import { createFirestoreTranscriptStagingAdapter } from './transcriptStagingFirestoreAdapter.js';
import { createGcsAudioLoader, type GcsBucketLike } from './gcsAudioLoader.js';
import {
  createTranscriptionIngestionProcessor,
  type TranscriptionProcessorLogger,
} from './transcriptionIngestionProcessor.js';
import type { GeminiClientLike } from './geminiTranscriptionService.js';
import type { IngestionProcessor } from './ingestionWorkerRoutes.js';
import type { IngestionQueueAdapter } from './ingestionJobService.js';

export function isLocalEmulatorIngestionAllowed(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    env.LOCAL_EMULATOR_MODE === 'true' &&
    env.NODE_ENV !== 'production' &&
    env.STAGING_ISOLATION_REQUIRED !== 'true'
  );
}

export function createDeterministicMockGeminiClient(): GeminiClientLike {
  return {
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          transcript: [
            {
              speaker: 'Speaker 1',
              text: 'Local emulator deterministic transcript segment one discussing project milestones.',
              startTime: 0,
              endTime: 2.5,
            },
            {
              speaker: 'Speaker 2',
              text: 'Local emulator deterministic transcript segment two confirming action items.',
              startTime: 2.5,
              endTime: 5.0,
            },
          ],
          qualityScore: 95,
          detectedLanguage: 'English',
          summary: {
            mainTopic: 'Local Emulator Project Sync',
            keyPoints: ['Reviewed project milestones', 'Confirmed action items'],
            decisions: ['Proceed with local verification'],
            actionItems: ['Complete integration validation'],
          },
          keywordCandidates: [
            { keyword: 'milestones', category: 'topic', relevanceScore: 0.9 },
            { keyword: 'integration', category: 'topic', relevanceScore: 0.85 },
          ],
        }),
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 85,
        },
      }),
    },
  };
}

export interface LocalEmulatorIngestionProcessorOptions {
  env?: Record<string, string | undefined>;
  nowProvider?: () => number;
  logger?: TranscriptionProcessorLogger;
  maxInlineBytes?: number;
  maxInferenceTimeoutMs?: number;
  inferenceSafetyMarginMs?: number;
}

/**
 * Creates the local-emulator-only IngestionProcessor backed by real Firestore/GCS emulators
 * and a deterministic zero-network Gemini mock client.
 */
export function createLocalEmulatorIngestionProcessor(
  options?: LocalEmulatorIngestionProcessorOptions
): IngestionProcessor {
  const env = options?.env ?? process.env;
  if (!isLocalEmulatorIngestionAllowed(env)) {
    throw new Error(
      '[Local Emulator Processor]: Refusing to construct local emulator ingestion processor outside permitted local emulator mode.'
    );
  }

  const db = defaultDb;
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Local Emulator Processor]: Canonical Firestore instance is required.');
  }

  const authoritativeBucketName = getAuthoritativeRecordingBucketName();
  const canonicalBucket = getRecordingAdminBucket(authoritativeBucketName) as unknown as GcsBucketLike;

  const entityLookup = createFirestoreEntityLookupAdapter(db);
  const stagingAdapter = createFirestoreTranscriptStagingAdapter(db, {
    serverTimestampProvider: () => FieldValue.serverTimestamp(),
    nowProvider: options?.nowProvider,
  });
  const recordingResolver = createFirestoreRecordingResolver(db);
  const audioLoader = createGcsAudioLoader({
    bucket: canonicalBucket,
    recordingResolver,
  });
  const geminiClient = createDeterministicMockGeminiClient();

  const underlyingProcessor = createTranscriptionIngestionProcessor({
    entityLookup,
    audioLoader,
    stagingAdapter,
    geminiClient,
    maxInlineBytes: options?.maxInlineBytes,
    nowProvider: options?.nowProvider,
    logger: options?.logger,
    maxInferenceTimeoutMs: options?.maxInferenceTimeoutMs,
    inferenceSafetyMarginMs: options?.inferenceSafetyMarginMs,
  });

  const isReady = (): boolean => {
    if (!isLocalEmulatorIngestionAllowed(env)) {
      return false;
    }
    try {
      const currentBucket = getAuthoritativeRecordingBucketName();
      if (!currentBucket || currentBucket !== authoritativeBucketName) {
        return false;
      }
    } catch {
      return false;
    }
    if (!entityLookup || !audioLoader || !stagingAdapter || !geminiClient) {
      return false;
    }
    if (typeof underlyingProcessor.isReady === 'function') {
      return underlyingProcessor.isReady();
    }
    return true;
  };

  return {
    isReady,
    process: (context) => underlyingProcessor.process(context),
  };
}

/**
 * Selects the queue adapter for durable upload finalization:
 * - In permitted local emulator mode, returns the shared local HTTP queue adapter.
 * - Otherwise (production / staging), returns the Cloud Tasks queue adapter exclusively.
 */
export function selectDurableUploadQueueAdapter(params: {
  env?: Record<string, string | undefined>;
  localQueueAdapter: IngestionQueueAdapter | null;
  createProductionQueueAdapter: () => IngestionQueueAdapter | null;
}): IngestionQueueAdapter | null {
  const env = params.env ?? process.env;
  if (isLocalEmulatorIngestionAllowed(env)) {
    return params.localQueueAdapter;
  }
  return params.createProductionQueueAdapter();
}
