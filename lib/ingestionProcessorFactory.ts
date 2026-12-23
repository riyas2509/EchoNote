/**
 * EchoNote — Production Transcription Processor Factory
 *
 * Phase 2, Step 2.2.4F.2B: Production factory injection boundary separation.
 *
 * Architecture & Guarantees:
 * 1. Strict Production Factory (`createProductionTranscriptionProcessor`):
 *    - Accepts ONLY non-resource operational tuning (e.g. maxInlineBytes, nowProvider).
 *    - Unconditionally binds canonical Firestore `db`, authoritative bucket, canonical entity lookup,
 *      canonical transcript staging adapter (with `FieldValue.serverTimestamp()`), canonical
 *      GCS audio loader, and canonical `aiGen` Gemini client.
 *    - Strictly prohibits resource overrides at compile-time and runtime.
 * 2. Separate Configurable Factory (`createConfigurableTranscriptionProcessor`):
 *    - Explicit lower-level entry point accepting test doubles for hermetic unit testing.
 *    - Never invoked by `server.ts` or production entrypoints.
 * 3. Authoritative Zero-Network Readiness:
 *    - Fails closed if GEMINI_API_KEY is missing or whitespace-only.
 *    - Fails closed if authoritative bucket configuration cannot be resolved or conflicts.
 *    - Makes zero network requests and never triggers model generation.
 */

import { FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI } from '@google/genai';
import type { AudioToTextRecord, IngestionJob } from '../types.js';
import {
  db as defaultDb,
  getRecordingAdminBucket,
  getAuthoritativeRecordingBucketName,
} from './firebaseAdmin.js';
import {
  createFirestoreTranscriptStagingAdapter,
  type FirestoreLike,
} from './transcriptStagingFirestoreAdapter.js';
import type { TranscriptStagingPersistenceAdapter } from './transcriptStagingService.js';
import {
  createGcsAudioLoader,
  type GcsBucketLike,
} from './gcsAudioLoader.js';
import {
  createTranscriptionIngestionProcessor,
  type CanonicalEntityLookupAdapter,
  type AudioLoaderStorageAdapter,
  type TranscriptionProcessorLogger,
} from './transcriptionIngestionProcessor.js';
import { getTranscriptionQuotaService } from './transcriptionQuotaService.js';
import { probeAudioDurationSeconds } from './audioUtils.js';
import type { GeminiClientLike } from './geminiTranscriptionService.js';
import type { IngestionProcessor } from './ingestionWorkerRoutes.js';

// ============================================================================
// Canonical Firestore Entity Lookup Adapter
// ============================================================================

export interface FirestoreEntityLookupOptions {
  jobsCollectionName?: string;
  recordingsCollectionName?: string;
}

/**
 * Lightweight Firestore-backed canonical entity lookup.
 * Reads single documents by ID without collection scans or duplicate state-machine logic.
 */
export function createFirestoreEntityLookupAdapter(
  db: FirestoreLike,
  options?: FirestoreEntityLookupOptions
): CanonicalEntityLookupAdapter {
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Entity Lookup]: Valid Firestore instance is required.');
  }

  const jobsColl = options?.jobsCollectionName ?? 'ingestionJobs';
  const recColl = options?.recordingsCollectionName ?? 'recordings';

  return {
    async getJob(jobId: string): Promise<IngestionJob | null> {
      if (!jobId || typeof jobId !== 'string') return null;
      const snap = await db.collection(jobsColl).doc(jobId).get();
      if (!snap || !snap.exists) return null;
      return snap.data() as IngestionJob;
    },

    async getRecording(recordingId: string): Promise<AudioToTextRecord | null> {
      if (!recordingId || typeof recordingId !== 'string') return null;
      const snap = await db.collection(recColl).doc(recordingId).get();
      if (!snap || !snap.exists) return null;
      return snap.data() as AudioToTextRecord;
    },
  };
}

// ============================================================================
// Canonical Firestore Recording Resolver & Validator
// ============================================================================

export interface FirestoreRecordingResolverOptions {
  recordingsCollectionName?: string;
}

export type CanonicalStoragePathClassification =
  | { type: 'organization'; organizationId: string; recordingId: string; fileName: string }
  | { type: 'user'; userId: string; recordingId: string; fileName: string }
  | { type: 'flat'; recordingId: string };

/**
 * Validates and strictly classifies a storage path against the three canonical EchoNote formats:
 * 1. Organization-owned: orgs/{orgId}/recordings/{recordingId}/{fileName} (5 segments)
 * 2. User-owned: recordings/{userId}/{recordingId}/{fileName} (4 segments)
 * 3. Flat/default recording: recordings/{recordingId}/... (>= 3 segments)
 *
 * Rejects arbitrary, malformed, empty-segment, or whitespace-containing paths (internal, leading, or trailing).
 * Does NOT silently normalize or collapse paths.
 */
export function classifyCanonicalStoragePath(
  path: unknown
): CanonicalStoragePathClassification | null {
  if (typeof path !== 'string') {
    return null;
  }

  // Reject whitespace padding, leading/trailing slashes, backslashes, empty segments, traversal
  if (
    path.length === 0 ||
    path !== path.trim() ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    path.includes('\\') ||
    path.includes('//') ||
    path.includes('..')
  ) {
    return null;
  }

  const segments = path.split('/');
  for (const seg of segments) {
    if (!seg || seg.length === 0 || /\s/.test(seg)) {
      return null;
    }
  }

  // Format 1: Organization-owned (orgs/{orgId}/recordings/{recordingId}/{fileName})
  if (segments.length === 5 && segments[0] === 'orgs' && segments[2] === 'recordings') {
    return {
      type: 'organization',
      organizationId: segments[1],
      recordingId: segments[3],
      fileName: segments[4],
    };
  }

  // Format 2: User-owned (recordings/{userId}/{recordingId}/{fileName})
  if (segments.length === 4 && segments[0] === 'recordings') {
    return {
      type: 'user',
      userId: segments[1],
      recordingId: segments[2],
      fileName: segments[3],
    };
  }

  // Format 3: Flat / default recording (recordings/{recordingId}/...)
  if (segments.length >= 3 && segments[0] === 'recordings') {
    return {
      type: 'flat',
      recordingId: segments[1],
    };
  }

  // Any other structure is unsupported
  return null;
}

/**
 * Authoritative Canonical Recording Validator.
 *
 * Enforces unified validation across all resolver lookup routes (direct doc ID & query fallback):
 * 1. Strict path classification against the 3 established canonical formats.
 *    Arbitrary paths (even those containing a rec_* identifier) fail closed.
 * 2. Exact canonical storage-path equality (`rec.storagePath === requestedStoragePath`).
 *    No path normalization, alias guessing, or fallback to storageUrl.
 * 3. Organization ownership validation for `orgs/{orgId}/recordings/{recordingId}/{fileName}`
 *    against the canonical schema field `record.organizationId`.
 * 4. User ownership validation for `recordings/{userId}/{recordingId}/{fileName}`
 *    against the canonical schema field `record.userId`.
 * 5. Recording ID alignment between path segment and canonical `record.id`.
 * 6. Authoritative generation pinning (`record.storageGeneration` positive integer).
 * 7. Authoritative exact SHA-256 formatting (`record.contentHash` exactly 64 lowercase hex chars).
 *    No trim, no lowercase, and no repair of malformed metadata.
 */
export function validateCanonicalRecording(
  record: unknown,
  requestedStoragePath: string
): AudioToTextRecord | null {
  if (!record || typeof record !== 'object') {
    return null;
  }

  // Classify path strictly; fail closed if path is not one of the 3 canonical formats
  const classification = classifyCanonicalStoragePath(requestedStoragePath);
  if (!classification) {
    return null;
  }

  const rec = record as AudioToTextRecord;

  // 1. Mandatory Canonical Recording ID
  if (!rec.id || typeof rec.id !== 'string' || rec.id.length === 0 || rec.id !== rec.id.trim()) {
    return null;
  }

  // 2. Exact Canonical Storage Path Equality (aliases & storageUrl prohibited)
  if (typeof rec.storagePath !== 'string' || rec.storagePath !== requestedStoragePath) {
    return null;
  }

  // 3. Mandatory Canonical Generation Pinning Metadata
  if (rec.storageGeneration === undefined || rec.storageGeneration === null) {
    return null;
  }
  let genStr: string;
  if (typeof rec.storageGeneration === 'number') {
    if (!Number.isInteger(rec.storageGeneration) || rec.storageGeneration <= 0) {
      return null;
    }
    genStr = String(rec.storageGeneration);
  } else if (typeof rec.storageGeneration === 'string') {
    genStr = rec.storageGeneration;
  } else {
    return null;
  }
  if (!/^[1-9]\d*$/.test(genStr)) {
    return null;
  }

  // 4. Mandatory Exact Canonical SHA-256 Content Hash (No trim, no lowercase repair)
  if (typeof rec.contentHash !== 'string') {
    return null;
  }
  if (!/^[0-9a-f]{64}$/.test(rec.contentHash)) {
    return null;
  }

  // 5. Format-Specific Ownership & Identity Boundaries Validation
  switch (classification.type) {
    case 'organization': {
      if (rec.id !== classification.recordingId) {
        return null;
      }
      if (
        !rec.organizationId ||
        typeof rec.organizationId !== 'string' ||
        rec.organizationId !== classification.organizationId
      ) {
        return null;
      }
      break;
    }

    case 'user': {
      // For 4-segment recordings/... paths:
      // Could be User-owned (rec.id === classification.recordingId && rec.userId === classification.userId)
      // OR Flat recording (rec.id === classification.userId)
      const matchesUser =
        rec.id === classification.recordingId &&
        typeof rec.userId === 'string' &&
        rec.userId === classification.userId;

      const matchesFlat = rec.id === classification.userId;

      if (!matchesUser && !matchesFlat) {
        return null;
      }
      break;
    }

    case 'flat': {
      if (rec.id !== classification.recordingId) {
        return null;
      }
      break;
    }
  }

  return rec;
}

/**
 * Creates a canonical recording resolver for GcsAudioLoader.
 *
 * Resolves a storagePath to its authoritative AudioToTextRecord in Firestore,
 * enabling GcsAudioLoader to strictly enforce generation pinning and SHA-256
 * integrity checks before loading audio.
 *
 * Guarantees:
 * 1. Strictly recognizes only the 3 canonical formats (org-owned, user-owned, flat).
 * 2. Fetches the recording document directly by ID (O(1) read, no collection scans).
 * 3. Supports query-by-storagePath fallback when collection querying is available.
 * 4. Strictly validates exact storagePath equality, organization/user ownership,
 *    and exact lowercase SHA-256 formatting through the unified `validateCanonicalRecording`
 *    function for ALL lookup routes.
 * 5. Fails closed (returns null) for missing documents, path traversals, or mismatches.
 */
export function createFirestoreRecordingResolver(
  db: FirestoreLike,
  options?: FirestoreRecordingResolverOptions
): (storagePath: string) => Promise<AudioToTextRecord | null> {
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Recording Resolver]: Valid Firestore instance is required.');
  }

  const recColl = options?.recordingsCollectionName ?? 'recordings';

  return async function resolveRecording(storagePath: string): Promise<AudioToTextRecord | null> {
    // 1. Strictly classify path; fail closed if not a supported format or malformed
    const classification = classifyCanonicalStoragePath(storagePath);
    if (!classification) {
      return null;
    }

    // 2. Extract candidate IDs strictly from the classified format
    const candidateIds: string[] = [];
    if (classification.type === 'organization') {
      candidateIds.push(classification.recordingId);
    } else if (classification.type === 'user') {
      candidateIds.push(classification.recordingId);
      candidateIds.push(classification.userId); // In case 4-segment path was a flat recording
    } else if (classification.type === 'flat') {
      candidateIds.push(classification.recordingId);
    }

    // 3. Direct document-ID lookup route (O(1) read)
    const uniqueCandidates = [...new Set(candidateIds)];
    for (const candidateId of uniqueCandidates) {
      try {
        const snap = await db.collection(recColl).doc(candidateId).get();
        if (snap && snap.exists) {
          const validated = validateCanonicalRecording(snap.data(), storagePath);
          if (validated) {
            return validated;
          }
        }
      } catch {
        // Continue to next candidate or query fallback
      }
    }

    // 4. Fallback: Query by canonical storagePath field ONLY
    // Must pass through the exact same validateCanonicalRecording validation
    const coll = db.collection(recColl);
    if (typeof (coll as any).where === 'function') {
      try {
        const querySnap = await (coll as any).where('storagePath', '==', storagePath).limit(1).get();
        if (querySnap && !querySnap.empty && querySnap.docs?.[0]?.exists) {
          const validated = validateCanonicalRecording(querySnap.docs[0].data(), storagePath);
          if (validated) {
            return validated;
          }
        }
      } catch {
        // Query failed or not supported in mock environment
      }
    }

    return null;
  };
}

// ============================================================================
// Default Lazy Gemini Client Singleton
// ============================================================================

let _defaultAiGen: GeminiClientLike | null = null;

export function getDefaultAiGen(): GeminiClientLike {
  if (!_defaultAiGen) {
    let _genAiInstance: GoogleGenAI | null = null;
    const getInstance = (): GoogleGenAI => {
      if (!_genAiInstance) {
        const apiKey = process.env.GEMINI_API_KEY?.trim();
        if (!apiKey) {
          throw new Error('GEMINI_API_KEY environment variable is required to use the Gemini API.');
        }
        _genAiInstance = new GoogleGenAI({ apiKey });
      }
      return _genAiInstance;
    };

    _defaultAiGen = {
      get models() {
        return getInstance().models;
      },
      get files() {
        return getInstance().files as any;
      },
    };
  }
  return _defaultAiGen;
}

// ============================================================================
// 1. Strict Production Transcription Processor Factory
// ============================================================================

/**
 * Non-resource operational tuning for the strict production factory.
 * Callers cannot override infrastructure or storage dependencies.
 */
export interface ProductionTranscriptionProcessorTuning {
  /** Operational maximum inline audio byte cap (defaults to DEFAULT_MAX_INLINE_AUDIO_BYTES) */
  maxInlineBytes?: number;
  /** Wall-clock provider for timestamping operations (non-resource operational tuning) */
  nowProvider?: () => number;
  /** Optional operational logger for warnings and diagnostics */
  logger?: TranscriptionProcessorLogger;
  /** Maximum duration allocated for a single Gemini inference call */
  maxInferenceTimeoutMs?: number;
  /** Safety buffer reserved for staging, verification, and completion operations */
  inferenceSafetyMarginMs?: number;
}

/**
 * Creates the production-configured IngestionProcessor.
 *
 * STRICT PRODUCTION GUARANTEES:
 * - Unconditionally binds canonical Firestore `defaultDb`.
 * - Unconditionally resolves authoritative recording bucket via `getAuthoritativeRecordingBucketName()`.
 * - Unconditionally creates canonical recording bucket reference via `getRecordingAdminBucket()`.
 * - Unconditionally creates canonical entity lookup adapter.
 * - Unconditionally wires `createFirestoreTranscriptStagingAdapter` with `FieldValue.serverTimestamp()`.
 * - Unconditionally wires `createGcsAudioLoader` with the authoritative bucket and canonical recording resolver.
 * - Unconditionally binds `getDefaultAiGen()`.
 * - Does NOT accept resource overrides in its public signature.
 */
export function createProductionTranscriptionProcessor(
  tuning?: ProductionTranscriptionProcessorTuning
): IngestionProcessor {
  // 1. Unconditionally bind canonical Firestore instance
  const db = defaultDb;
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Production Processor Factory]: Canonical Firestore instance is required.');
  }

  // 2. Unconditionally resolve authoritative recording bucket & canonical bucket reference
  const authoritativeBucketName = getAuthoritativeRecordingBucketName();
  const canonicalBucket = getRecordingAdminBucket(authoritativeBucketName) as unknown as GcsBucketLike;

  // 3. Unconditionally bind canonical entity lookup
  const entityLookup = createFirestoreEntityLookupAdapter(db);

  // 4. Unconditionally bind canonical transcript staging adapter with canonical server timestamp provider
  const stagingAdapter = createFirestoreTranscriptStagingAdapter(db, {
    serverTimestampProvider: () => FieldValue.serverTimestamp(),
    nowProvider: tuning?.nowProvider,
  });

  // 5. Unconditionally bind canonical GCS audio loader with canonical recording resolver
  const recordingResolver = createFirestoreRecordingResolver(db);
  const audioLoader = createGcsAudioLoader({
    bucket: canonicalBucket,
    recordingResolver,
  });

  // 6. Unconditionally bind canonical lazy Gemini client
  const geminiClient = getDefaultAiGen();

  // 6.5. Unconditionally bind canonical quota service
  const quotaService = getTranscriptionQuotaService(db as any);

  // 7. Construct underlying processor with non-resource tuning
  const underlyingProcessor = createTranscriptionIngestionProcessor({
    entityLookup,
    audioLoader,
    stagingAdapter,
    geminiClient,
    quotaService,
    audioDurationProber: (buf, opts) => probeAudioDurationSeconds(buf, opts),
    maxInlineBytes: tuning?.maxInlineBytes,
    nowProvider: tuning?.nowProvider,
    logger: tuning?.logger,
    maxInferenceTimeoutMs: tuning?.maxInferenceTimeoutMs,
    inferenceSafetyMarginMs: tuning?.inferenceSafetyMarginMs,
  });

  // 8. Authoritative Production Readiness Predicate
  const isReady = (): boolean => {
    // 8.1 Validate GEMINI_API_KEY without making API requests
    const rawKey = process.env.GEMINI_API_KEY;
    if (!rawKey || typeof rawKey !== 'string' || rawKey.trim().length === 0) {
      return false;
    }

    // 8.2 Validate authoritative recording bucket configuration synchronously without network calls
    try {
      const currentAuthoritativeBucket = getAuthoritativeRecordingBucketName();
      if (!currentAuthoritativeBucket || currentAuthoritativeBucket !== authoritativeBucketName) {
        return false;
      }
    } catch {
      return false;
    }

    // 8.3 Validate canonical dependencies presence
    if (!entityLookup || !audioLoader || !stagingAdapter || !geminiClient) {
      return false;
    }

    // 8.4 Validate underlying processor readiness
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

// ============================================================================
// 2. Separate Configurable Factory (Used Exclusively for Hermetic Tests)
// ============================================================================

/**
 * Injected dependencies for hermetic testing and isolated evaluation.
 * Kept strictly separated from the production factory.
 */
export interface ConfigurableTranscriptionProcessorOptions {
  /** Optional Firestore instance override */
  db?: FirestoreLike | null;
  /** Optional pre-resolved GCS bucket override */
  bucket?: GcsBucketLike;
  /** Optional Gemini client override */
  geminiClient?: GeminiClientLike;
  /** Optional API key provider for testing readiness checks */
  apiKeyProvider?: () => string | undefined;
  /** Optional server timestamp provider override */
  serverTimestampProvider?: () => unknown;
  /** Optional now provider override */
  nowProvider?: () => number;
  /** Optional maximum inline audio bytes override */
  maxInlineBytes?: number;
  /** Optional injected entity lookup adapter */
  entityLookup?: CanonicalEntityLookupAdapter;
  /** Optional canonical recording resolver override */
  recordingResolver?: (storagePath: string) => Promise<AudioToTextRecord | null>;
  /** Optional injected audio loader adapter */
  audioLoader?: AudioLoaderStorageAdapter;
  /** Optional injected staging persistence adapter */
  stagingAdapter?: TranscriptStagingPersistenceAdapter;
  /** Optional operational logger for warnings and diagnostics */
  logger?: TranscriptionProcessorLogger;
  /** Maximum duration allocated for a single Gemini inference call */
  maxInferenceTimeoutMs?: number;
  /** Safety buffer reserved for staging, verification, and completion operations */
  inferenceSafetyMarginMs?: number;
}

/**
 * Creates a configurable IngestionProcessor for hermetic testing.
 *
 * DO NOT CALL THIS FROM server.ts OR PRODUCTION CODE.
 */
export function createConfigurableTranscriptionProcessor(
  options: ConfigurableTranscriptionProcessorOptions
): IngestionProcessor {
  // 1. Resolve Firestore instance: fail closed if missing/null/invalid
  const db = options?.db !== undefined ? options.db : defaultDb;
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Configurable Processor Factory]: Valid Firestore instance is required.');
  }

  // 2. Canonical Entity Lookup Adapter
  const entityLookup = options?.entityLookup ?? createFirestoreEntityLookupAdapter(db);

  // 3. Firestore Transcript Staging Adapter
  const stagingAdapter =
    options?.stagingAdapter ??
    createFirestoreTranscriptStagingAdapter(db, {
      serverTimestampProvider:
        options?.serverTimestampProvider ?? (() => FieldValue.serverTimestamp()),
      nowProvider: options?.nowProvider,
    });

  // 4. Authoritative GCS Bucket & Audio Loader
  let audioLoader = options?.audioLoader;
  if (!audioLoader) {
    let bucket = options?.bucket;
    if (!bucket) {
      const authoritativeBucketName = getAuthoritativeRecordingBucketName();
      bucket = getRecordingAdminBucket(authoritativeBucketName) as unknown as GcsBucketLike;
    }
    const recordingResolver =
      options?.recordingResolver ?? createFirestoreRecordingResolver(db);
    audioLoader = createGcsAudioLoader({ bucket, recordingResolver });
  }

  // 5. Gemini Client
  const geminiClient = options?.geminiClient ?? getDefaultAiGen();

  // 6. Construct Underlying Ingestion Processor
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

  // 7. Wrapped Zero-Network Readiness Check
  const apiKeyProvider = options?.apiKeyProvider ?? (() => process.env.GEMINI_API_KEY);

  const isReady = (): boolean => {
    const rawKey = apiKeyProvider();
    if (!rawKey || typeof rawKey !== 'string' || rawKey.trim().length === 0) {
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
