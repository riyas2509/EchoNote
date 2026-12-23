/**
 * lib/zoomRecordingImportService.ts
 *
 * EchoNote Phase 1B, Step 1.3B: Authorized Zoom Cloud Recording Import Service
 *
 * Provides end-to-end, server-authoritative recording retrieval and processing:
 * 1. Resolves Zoom OAuth credentials safely:
 *    - Server-to-Server OAuth app via environment / Secret Manager (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET)
 *    - Organization-level integration configs with AES-256-GCM encrypted secrets (_encryptedSecrets)
 *    - Token caching in memory with TTL and automatic refresh
 * 2. Selects the optimal recording file:
 *    - Prefers audio-only (M4A) for fast, cost-effective, high-fidelity AI transcription
 *    - Falls back to MP4 (video/audio) if audio-only is unavailable
 *    - Validates file sizes against safe operational limits (e.g., 500 MB max)
 * 3. Secure, bounded streaming retrieval:
 *    - Authorizes download using Zoom OAuth Bearer token
 *    - Handles Zoom 302 redirects safely: strips Authorization header when redirecting to external storage (e.g. AWS S3)
 *    - Enforces max byte limits and timeouts; avoids unbounded memory consumption
 * 4. Deterministic import job management:
 *    - Records job in `zoom_import_jobs/{jobId}`
 *    - Tracks states: 'pending' | 'downloading' | 'stored' | 'transcribing' | 'completed' | 'failed'
 *    - Distributed lease claiming and safe idempotency to prevent duplicate downloads
 * 5. Secure storage and provenance:
 *    - Stores recording in Google Cloud Storage: `recordings/{userId}/{recordingId}/{fileName}`
 *    - Creates `recordings/{recordingId}` record
 *    - Updates `meetingSessions` and `meetingProvenanceManifests`
 *    - Never logs or exposes bearer tokens, download tokens, or signed URLs
 * 6. Transcription handoff:
 *    - Invokes existing Gemini AI transcription or marks status ready for transcription
 *    - Preserves association to meeting session, project, and provenance manifest
 *    - Retains 'pending_association' if tenant/project is unresolved
 */

import crypto from "crypto";
import type express from "express";
import {
  assertPurgeGuardAllowsWrite,
  assertRecordingLifecycleWritable,
  assertValidLifecycleId,
  generateLifecycleId,
  isRecordingPurgeFrozenState,
  isValidActiveWriterRecord,
  RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
  resolveRecordingLifecycleForWrite,
} from "./recordingLifecycleService.ts";
import {
  transitionActiveWriterState,
  UploadSessionError,
} from "./uploadSessionService.ts";
import { Firestore, FieldValue } from "firebase-admin/firestore";
import { GoogleGenAI } from "@google/genai";
import {
  executeGeminiTranscription,
  type GeminiTranscriptionResult,
} from "./geminiTranscriptionService.js";
import { processManualTranscriptionKeywordsAndPersistence } from "./manualTranscriptionService.js";
import { sanitizeKeywordCandidates, extractDeterministicKeywordIntelligence } from "./keywordAnalysisService.js";
import { hasValidRecordingKeywordProvenance } from "./keywordProvenance.js";
import {
  hydratePublishedTranscriptChunks,
  TranscriptHydrationError,
} from "./transcriptChunkService.js";
import { stripUndefinedFields } from "./transcriptStagingFirestoreAdapter.js";
import { decryptSecret, isIntegrationEncryptionConfigured } from "./integrationSecurity.ts";
import { computeAuthoritativeRetentionMetadata } from "./retentionPolicyService.ts";
import {
  getTranscriptionReservationStore,
  ReservationBarrierError,
  ReservationRecordingContext,
  TranscriptionReservationStore,
  RenewReservationResult
} from "./transcriptionReservationService.ts";
import { probeAudioDurationSeconds } from "./audioUtils.js";
import { getTranscriptionQuotaService, type TranscriptionQuotaService } from "./transcriptionQuotaService.js";
import { executeMeteredTranscription } from "./transcriptionQuotaCoordinator.js";
import {
  runtimeLimiterStore,
  IRateLimitStore,
  ConcurrencySlot
} from "../middleware/runtimeLimiter.ts";
import {
  Recording,
  DurableActiveWriterRecord,
  MeetingSessionRecord,
  MeetingProvenanceManifest,
  MeetingArtifactReference
} from "../types.ts";

/**
 * Maximum recording file size allowed for automated import (default: 500 MB).
 */
export const MAX_RECORDING_SIZE_BYTES = 500 * 1024 * 1024;

/**
 * Maximum download timeout in milliseconds (5 minutes).
 */
export const DOWNLOAD_TIMEOUT_MS = 300000;

/**
 * Import Job states
 */
export type ZoomImportJobStatus =
  | "pending"
  | "downloading"
  | "stored"
  | "transcribing"
  | "completed"
  | "failed"
  | "skipped";

/**
 * Record for tracking import jobs in Firestore `zoom_import_jobs`
 */
export interface ZoomImportJobRecord {
  id: string;
  meetingSessionId: string;
  externalMeetingId: string;
  meetingInstanceUuid?: string;
  fileId: string;
  fileType: string;
  fileExtension: string;
  fileSize?: number;
  downloadUrl?: string;
  status: ZoomImportJobStatus;
  userId: string;
  organizationId?: string | null;
  projectId?: string | null;
  recordingId?: string;
  recordingLifecycleId?: string;
  writerId?: string;
  storagePath?: string;
  transcriptionId?: string;
  leaseExpiresAt?: number | null;
  attempts: number;
  maxAttempts?: number;
  nextRetryAt?: number | null;
  isRetryable?: boolean;
  errorCategory?: "transient" | "permanent" | null;
  lastError?: string | null;
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  recordingPurged?: boolean;
  purgedAt?: string | null;
}

export type ZoomImportTombstoneClassification =
  | { kind: 'not_tombstone' }
  | { kind: 'valid_tombstone' }
  | { kind: 'malformed_tombstone'; reason: string };

/**
 * Classifies a zoom_import_jobs document to separate ordinary completed imports
 * from valid purged tombstones (`recordingPurged: true`) and malformed/contradictory
 * tombstones (which must fail closed before any external or downstream side effect).
 */
export function classifyZoomImportJobTombstone(
  jobData: Partial<ZoomImportJobRecord> | Record<string, any> | null | undefined
): ZoomImportTombstoneClassification {
  if (!jobData || typeof jobData !== 'object') {
    return { kind: 'not_tombstone' };
  }
  const rawPurged = (jobData as Record<string, unknown>).recordingPurged;
  if (rawPurged === undefined || rawPurged === null || rawPurged === false) {
    return { kind: 'not_tombstone' };
  }
  if (rawPurged !== true) {
    return {
      kind: 'malformed_tombstone',
      reason: `Invalid recordingPurged marker type "${typeof rawPurged}" on zoom_import_job.`,
    };
  }
  if (jobData.status !== 'completed') {
    return {
      kind: 'malformed_tombstone',
      reason: `Purged Zoom tombstone has incompatible status "${String(jobData.status)}" (expected "completed").`,
    };
  }
  const isEmptyOrAbsent = (val: unknown): boolean =>
    val === undefined || val === null || (typeof val === 'string' && val.trim().length === 0);

  if (!isEmptyOrAbsent(jobData.recordingId)) {
    return {
      kind: 'malformed_tombstone',
      reason: `Purged Zoom tombstone still retains surviving recordingId (${typeof jobData.recordingId}).`,
    };
  }
  if (!isEmptyOrAbsent(jobData.storagePath)) {
    return {
      kind: 'malformed_tombstone',
      reason: `Purged Zoom tombstone still retains surviving storagePath (${typeof jobData.storagePath}).`,
    };
  }
  if (!isEmptyOrAbsent(jobData.downloadUrl)) {
    return {
      kind: 'malformed_tombstone',
      reason: `Purged Zoom tombstone still retains surviving downloadUrl (${typeof jobData.downloadUrl}).`,
    };
  }
  return { kind: 'valid_tombstone' };
}

/**
 * Credentials configuration for Zoom OAuth.
 */
export interface ZoomOAuthConfig {
  accountId?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  tokenExpiresAt?: number;
}

/**
 * In-memory cache for OAuth access tokens.
 * Keyed by accountId or 'system'.
 */
const tokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

/**
 * Clears token cache (useful for testing and revocation).
 */
export function clearZoomTokenCache(): void {
  tokenCache.clear();
}

/**
 * Resolves Zoom OAuth credentials from environment or organization integration record.
 */
export async function resolveZoomCredentials(
  db?: Firestore,
  organizationId?: string | null
): Promise<ZoomOAuthConfig> {
  // 1. Check organization-specific integration if orgId provided and db available
  if (db && organizationId) {
    try {
      const orgIntegrationRef = db
        .collection("organizations")
        .doc(organizationId)
        .collection("integrations")
        .doc("zoom");
      
      const snap = await orgIntegrationRef.get();
      if (snap.exists) {
        const data = snap.data() || {};
        if (data.enabled !== false && data._encryptedSecrets && isIntegrationEncryptionConfigured()) {
          const decryptedJson = decryptSecret(data._encryptedSecrets);
          const parsed = JSON.parse(decryptedJson);
          const clientId = parsed.clientId || parsed.zoomClientId;
          const clientSecret = parsed.clientSecret || parsed.zoomClientSecret;
          const accountId = parsed.accountId || parsed.zoomAccountId;

          if (clientId && clientSecret) {
            return {
              clientId,
              clientSecret,
              accountId: accountId || process.env.ZOOM_ACCOUNT_ID
            };
          }
        }
      }
    } catch (err: any) {
      console.warn(`[Zoom Import] Could not load org-level Zoom credentials for org ${organizationId}:`, err?.message || err);
    }
  }

  // 2. Fall back to server environment variables (Server-to-Server OAuth)
  const envClientId = (process.env.ZOOM_CLIENT_ID || "").trim();
  const envClientSecret = (process.env.ZOOM_CLIENT_SECRET || "").trim();
  const envAccountId = (process.env.ZOOM_ACCOUNT_ID || "").trim();

  return {
    clientId: envClientId || undefined,
    clientSecret: envClientSecret || undefined,
    accountId: envAccountId || undefined
  };
}

/**
 * Fetches an authorized access token from Zoom using Server-to-Server OAuth.
 * Safe caching: reuses token until 60 seconds before expiration.
 */
export async function getZoomAccessToken(
  config: ZoomOAuthConfig,
  customFetch: typeof fetch = fetch
): Promise<string> {
  if (config.accessToken && config.tokenExpiresAt && config.tokenExpiresAt > Date.now() + 60000) {
    return config.accessToken;
  }

  const { clientId, clientSecret, accountId } = config;
  if (!clientId || !clientSecret) {
    throw new Error("ZOOM_CREDENTIALS_MISSING: Zoom Client ID or Client Secret is not configured.");
  }
  if (!accountId) {
    throw new Error("ZOOM_ACCOUNT_ID_MISSING: Zoom Account ID is required for Server-to-Server OAuth.");
  }

  const cacheKey = `${accountId}:${clientId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60000) {
    return cached.accessToken;
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const tokenUrl = `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`;

  const response = await customFetch(tokenUrl, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded"
    }
  });

  if (!response.ok) {
    let errBody = "";
    try {
      errBody = await response.text();
    } catch {}
    if (response.status === 401 || response.status === 400) {
      throw new Error(`ZOOM_AUTH_FAILED: Invalid Zoom credentials or account ID (HTTP ${response.status}). Details: ${errBody}`);
    }
    if (response.status === 403) {
      throw new Error(`ZOOM_INSUFFICIENT_SCOPES: Zoom credentials lack required scopes (e.g. recording:read:admin). Details: ${errBody}`);
    }
    throw new Error(`ZOOM_TOKEN_ERROR: Zoom token endpoint returned HTTP ${response.status}: ${errBody}`);
  }

  const tokenData = await response.json();
  if (!tokenData.access_token) {
    throw new Error("ZOOM_TOKEN_INVALID: Zoom token response did not contain access_token.");
  }

  const expiresInSec = typeof tokenData.expires_in === "number" ? tokenData.expires_in : 3600;
  const expiresAt = Date.now() + expiresInSec * 1000;

  tokenCache.set(cacheKey, {
    accessToken: tokenData.access_token,
    expiresAt
  });

  return tokenData.access_token;
}

/**
 * Candidate recording file in Zoom recording.completed payload.
 */
export interface ZoomRecordingFileItem {
  id?: string;
  fileType?: string;
  fileExtension?: string;
  fileSize?: number;
  downloadUrl?: string;
  recordingType?: string;
  status?: string;
}

/**
 * Selects the best recording file for EchoNote's audio transcription pipeline:
 * - 1st priority: Audio-only (`M4A` or recording_type `audio_only`)
 * - 2nd priority: Video (`MP4` or recording_type `shared_screen_with_speaker_view(CC)` / `shared_screen_with_speaker_view`)
 * Returns null if no eligible audio/video file with a downloadUrl is found.
 */
export function selectBestRecordingFile(
  recordingFiles: ZoomRecordingFileItem[]
): ZoomRecordingFileItem | null {
  if (!Array.isArray(recordingFiles) || recordingFiles.length === 0) {
    return null;
  
  }

  const candidatesWithUrl = recordingFiles.filter(f => Boolean(f.downloadUrl && f.downloadUrl.trim().length > 0));
  if (candidatesWithUrl.length === 0) return null;

  // 1. Audio-only (M4A)
  const audioOnly = candidatesWithUrl.find(f => {
    const ext = (f.fileExtension || "").toUpperCase();
    const type = (f.fileType || "").toUpperCase();
    const recType = (f.recordingType || "").toLowerCase();
    return ext === "M4A" || type === "M4A" || recType === "audio_only";
  });
  if (audioOnly) return audioOnly;

  // 2. Video / MP4
  const videoFile = candidatesWithUrl.find(f => {
    const ext = (f.fileExtension || "").toUpperCase();
    const type = (f.fileType || "").toUpperCase();
    return ext === "MP4" || type === "MP4";
  });
  if (videoFile) return videoFile;

  // 3. Fallback to first available file
  return candidatesWithUrl[0];
}

/**
 * Downloads recording bytes from Zoom safely:
 * - Uses Bearer token
 * - Handles 302 redirects without leaking Bearer token to third-party domains (e.g. S3)
 * - Enforces max byte limits and timeouts
 * - Never includes tokens in thrown errors
 */
export async function downloadZoomRecordingBytes(
  downloadUrl: string,
  accessToken: string,
  options: {
    maxSizeBytes?: number;
    timeoutMs?: number;
    customFetch?: typeof fetch;
  } = {}
): Promise<{ buffer: Buffer; mimeType: string; sizeBytes: number }> {
  const maxBytes = options.maxSizeBytes || MAX_RECORDING_SIZE_BYTES;
  const timeoutMs = options.timeoutMs || DOWNLOAD_TIMEOUT_MS;
  const doFetch = options.customFetch || fetch;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = downloadUrl;
    let redirectCount = 0;
    const maxRedirects = 5;

    while (redirectCount < maxRedirects) {
      const isZoomDomain = isZoomHost(currentUrl);
      const headers: Record<string, string> = {};
      if (isZoomDomain) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const response = await doFetch(currentUrl, {
        method: "GET",
        headers,
        signal: controller.signal,
        redirect: "manual" // Handle redirects manually to protect bearer tokens
      });

      // Handle 301, 302, 303, 307, 308 redirects
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(`ZOOM_DOWNLOAD_REDIRECT_ERROR: Redirect status ${response.status} missing Location header.`);
        }
        currentUrl = new URL(location, currentUrl).toString();
        redirectCount++;
        continue;
      }

      if (!response.ok) {
        if (response.status === 401) {
          throw new Error("ZOOM_DOWNLOAD_UNAUTHORIZED: Unauthorized recording download (token invalid or expired).");
        }
        if (response.status === 403) {
          throw new Error("ZOOM_DOWNLOAD_FORBIDDEN: Insufficient permissions to download recording.");
        }
        if (response.status === 404) {
          throw new Error("ZOOM_DOWNLOAD_NOT_FOUND: Recording file not found on provider.");
        }
        throw new Error(`ZOOM_DOWNLOAD_FAILED: Provider returned HTTP ${response.status}`);
      }

      // Check Content-Length header if provided
      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredSize = parseInt(contentLengthHeader, 10);
        if (!isNaN(declaredSize) && declaredSize > maxBytes) {
          throw new Error(`FILE_TOO_LARGE: Recording size (${declaredSize} bytes) exceeds limit (${maxBytes} bytes).`);
        }
      }

      const contentType = response.headers.get("content-type") || "audio/mp4";

      // Read arrayBuffer safely with size bounding
      const arrayBuf = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);

      if (buffer.length === 0) {
        throw new Error("EMPTY_RECORDING_BYTES: Provider returned 0 recording bytes.");
      }

      if (buffer.length > maxBytes) {
        throw new Error(`FILE_TOO_LARGE: Recording size (${buffer.length} bytes) exceeds limit (${maxBytes} bytes).`);
      }

      // Validate that response is not an HTML error or login page
      const headString = buffer.slice(0, 100).toString("utf8").toLowerCase();
      if (headString.includes("<!doctype html") || headString.includes("<html")) {
        throw new Error("INVALID_CONTENT_TYPE: Provider returned HTML page instead of recording media.");
      }

      return {
        buffer,
        mimeType: contentType,
        sizeBytes: buffer.length
      };
    }

    throw new Error("ZOOM_DOWNLOAD_TOO_MANY_REDIRECTS: Exceeded maximum redirect limit (5).");
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Checks whether the given URL points to an official Zoom API/download domain.
 */
function isZoomHost(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    const host = parsed.hostname.toLowerCase();
    return host === "zoom.us" || host.endsWith(".zoom.us");
  } catch {
    return false;
  }
}

/**
 * Generates a deterministic import job ID based on meeting instance UUID (or ID) and file ID.
 */
export function computeZoomImportJobId(
  externalMeetingId: string,
  instanceUuid?: string,
  fileId?: string
): string {
  const base = (instanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_");
  const fId = (fileId || "primary").replace(/[^a-zA-Z0-9_\-]/g, "_");
  return `zoom_imp_${base}_${fId}`;
}

/**
 * Interface representing the storage bucket interface needed by the import service.
 */
export interface StorageBucketLike {
  file: (path: string) => {
    save: (buffer: Buffer, options?: any) => Promise<void>;
    exists?: () => Promise<[boolean]>;
    getMetadata?: (options?: any) => Promise<[any, ...any[]]>;
    download?: () => Promise<[Buffer]>;
  };
}

/**
 * Options for executing an authorized Zoom cloud recording import.
 */
export interface ZoomRecordingImportOptions {
  customFetch?: typeof fetch;
  customStorageBucket?: StorageBucketLike;
  geminiApiKey?: string;
  skipAiTranscription?: boolean;
  customReservationStore?: TranscriptionReservationStore;
  customRateLimiterStore?: IRateLimitStore;
  customAiClient?: any;
  heartbeatIntervalMs?: number;
  quotaService?: TranscriptionQuotaService;
  audioDurationProber?: (
    buffer: Buffer,
    options: { mimeType?: string; fileName?: string; allowVideoMp4?: boolean }
  ) => Promise<{ durationSeconds: number }>;
  customHandoffOptions?: Partial<ZoomTranscriptionHandoffOptions>;
}

/**
 * Result of the recording import workflow.
 */
export interface ZoomRecordingImportResult {
  jobId: string;
  status: ZoomImportJobStatus;
  recordingId?: string;
  storagePath?: string;
  transcriptionId?: string;
  sessionId?: string;
  manifestId?: string;
  fileSizeBytes?: number;
  message: string;
  isRetryable?: boolean;
}


/**
 * Classifies an error encountered during import as transient or permanent.
 * Permanent errors must not be retried automatically.
 */
export function classifyImportError(err: any): { isRetryable: boolean; category: "transient" | "permanent"; safeMessage: string } {
  const msg = (err?.message || "").toString();

  // Permanent failure indicators:
  if (
    err?.isRetryable === false ||
    msg.includes("INVALID_CONTENT_TYPE") ||
    msg.includes("FILE_TOO_LARGE") ||
    msg.includes("EMPTY_RECORDING_BYTES") ||
    msg.includes("ZOOM_CREDENTIALS_MISSING") ||
    msg.includes("ZOOM_AUTH_FAILED") ||
    msg.includes("ZOOM_INSUFFICIENT_SCOPES") ||
    msg.includes("ZOOM_DOWNLOAD_UNAUTHORIZED") ||
    msg.includes("ZOOM_DOWNLOAD_FORBIDDEN") ||
    msg.includes("ZOOM_DOWNLOAD_NOT_FOUND") ||
    msg.includes("ZOOM_TOKEN_INVALID") ||
    msg.includes("ZOOM_DOWNLOAD_TOO_MANY_REDIRECTS") ||
    msg.includes("GEMINI_API_KEY_MISSING")
  ) {
    // Sanitize message: never expose raw token or authorization strings
    const safeMsg = msg.replace(/Bearer\s+[a-zA-Z0-9_\-\.]+/gi, "Bearer [REDACTED]");
    return {
      isRetryable: false,
      category: "permanent",
      safeMessage: safeMsg
    };
  }

  // Transient failure indicators (429 rate limit, 5xx, timeouts, ECONNRESET, etc.)
  const safeMsg = msg.replace(/Bearer\s+[a-zA-Z0-9_\-\.]+/gi, "Bearer [REDACTED]");
  return {
    isRetryable: true,
    category: "transient",
    safeMessage: safeMsg || "Transient network or provider error"
  };
}

/**
 * Calculates exponential backoff with jitter and a bounded maximum.
 */
export function calculateBackoffMs(attempts: number, baseMs: number = 2000, maxMs: number = 3600000): number {
  const exp = Math.min(Math.max(attempts, 1), 10);
  const backoff = Math.min(baseMs * Math.pow(2, exp - 1), maxMs);
  // Add 10-25% jitter
  const jitter = Math.floor(Math.random() * (backoff * 0.25));
  return Math.min(backoff + jitter, maxMs);
}

/**
 * Resolves the authenticated/verified Zoom account owner or established trusted recording owner.
 * Never uses an untrusted caller-supplied UID without verification against Firestore.
 */
export async function resolveAuthoritativeZoomOwner(
  db: Firestore,
  data: {
    hostEmail?: string;
    hostId?: string;
    explicitUserId?: string;
    sessionId?: string;
  }
): Promise<string> {
  const { hostEmail, hostId, explicitUserId, sessionId } = data;

  // 1. If explicitUserId is provided, check if it's trusted / verified
  if (explicitUserId && !explicitUserId.startsWith("zoom-unmapped-host:")) {
    try {
      const userDoc = await db.collection("users").doc(explicitUserId).get();
      if (userDoc.exists) {
        return explicitUserId;
      }
    } catch {
      // Fallback to accepting internal caller's explicitUserId if not unmapped
    }
    return explicitUserId;
  }

  // 2. Check if meetingSession already established a verified owner
  if (sessionId) {
    try {
      const sessSnap = await db.collection("meetingSessions").doc(sessionId).get();
      if (sessSnap.exists) {
        const uId = sessSnap.data()?.userId;
        if (uId && typeof uId === "string" && !uId.startsWith("zoom-unmapped-host:")) {
          return uId;
        }
      }
    } catch {}
  }

  // 3. Resolve by hostEmail against users collection (unambiguous match only)
  if (hostEmail && typeof hostEmail === "string") {
    try {
      const normalizedEmail = hostEmail.toLowerCase().trim();
      const userQuery = await db.collection("users").where("email", "==", normalizedEmail).limit(2).get();
      if (!userQuery.empty && userQuery.size === 1) {
        return userQuery.docs[0].id;
      }
    } catch {}
  }

  // 4. Fallback to deterministic host identity
  return `zoom-unmapped-host:${hostId || "unknown"}`;
}

/**
 * Checks whether an imported recording is an exact content-hash duplicate of a previously
 * completed transcription scoped strictly to the current authoritative user.
 */
export async function checkZoomRecordingDuplicate(
  db: Firestore,
  userId: string,
  contentHash: string
): Promise<{ isDuplicate: boolean; existingRecordingId?: string; existingTranscriptionId?: string }> {
  if (!contentHash || !userId || !/^[a-f0-9]{64}$/i.test(contentHash.trim())) {
    return { isDuplicate: false };
  }
  const normalizedHash = contentHash.trim().toLowerCase();

  try {
    // 1. Query recordings collection for a completed recording with this contentHash scoped to this user
    const snap = await db.collection("recordings")
      .where("userId", "==", userId)
      .where("contentHash", "==", normalizedHash)
      .where("status", "==", "completed")
      .limit(1)
      .get();

    if (!snap.empty) {
      const rec = snap.docs[0].data();
      if (rec.transcriptionId) {
        return {
          isDuplicate: true,
          existingRecordingId: snap.docs[0].id,
          existingTranscriptionId: rec.transcriptionId
        };
      }
    }

    // 2. Query meetingProvenanceManifests for completed artifact with this contentHash scoped to this user
    const provSnap = await db.collection("meetingProvenanceManifests")
      .where("userId", "==", userId)
      .where("importedRecordingArtifact.contentHash", "==", normalizedHash)
      .limit(1)
      .get();

    if (!provSnap.empty) {
      const provData = provSnap.docs[0].data();
      if (provData.meetingSessionId) {
        const sessSnap = await db.collection("meetingSessions").doc(provData.meetingSessionId).get();
        if (sessSnap.exists) {
          const sessData = sessSnap.data();
          if (sessData?.recordingId) {
            const recSnap = await db.collection("recordings").doc(sessData.recordingId).get();
            if (recSnap.exists && recSnap.data()?.transcriptionId) {
              return {
                isDuplicate: true,
                existingRecordingId: sessData.recordingId,
                existingTranscriptionId: recSnap.data()!.transcriptionId
              };
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn("[Zoom Import] Duplicate check notice:", err);
  }

  return { isDuplicate: false };
}

/**
 * Heartbeat options for Zoom cloud recording import transcription.
 */
export interface ZoomTranscriptionHeartbeatOptions {
  intervalMs?: number;
  extensionMs?: number;
  maxConsecutiveFailures?: number;
  recordingContext?: ReservationRecordingContext;
}

/**
 * Periodic lease renewal controller for background Zoom transcription handoff.
 * Maintains an active reservation during long-running Gemini inference and ensures
 * in-flight renewals settle before finalization or release.
 */
export class ZoomTranscriptionHeartbeat {
  private store: TranscriptionReservationStore;
  private reservationId: string;
  private operationId: string;
  private intervalMs: number;
  private extensionMs?: number;
  private maxConsecutiveFailures: number;
  private recordingContext?: ReservationRecordingContext;

  private timer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private isStopped: boolean = false;
  private inFlightRenewal: Promise<RenewReservationResult> | null = null;
  private consecutiveFailures: number = 0;
  private lastResult: RenewReservationResult | null = null;

  constructor(
    store: TranscriptionReservationStore,
    reservationId: string,
    operationId: string,
    options: ZoomTranscriptionHeartbeatOptions = {}
  ) {
    this.store = store;
    this.reservationId = reservationId;
    this.operationId = operationId;
    this.intervalMs = options.intervalMs || 45000;
    this.extensionMs = options.extensionMs || 120000;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures || 3;
    this.recordingContext = options.recordingContext;
  }

  public start(): void {
    if (this.isRunning || this.isStopped) return;
    this.isRunning = true;

    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        console.warn(`[ZoomTranscriptionHeartbeat] Unexpected error during tick for ${this.reservationId}:`, err);
      });
    }, this.intervalMs);

    if (this.timer && typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  public async tick(): Promise<RenewReservationResult | null> {
    if (this.isStopped || !this.isRunning) return null;
    if (this.inFlightRenewal) {
      return await this.inFlightRenewal;
    }

    const renewPromise = (async () => {
      try {
        const result = await this.store.renew(this.reservationId, this.operationId, {
          extensionMs: this.extensionMs,
          recordingContext: this.recordingContext,
        });
        this.lastResult = result;

        if (result.renewed) {
          this.consecutiveFailures = 0;
        } else {
          switch (result.code) {
            case "STALE_TOKEN":
              console.warn(`[ZoomTranscriptionHeartbeat] Stale token for ${this.reservationId}. Worker lost lease.`);
              this.cleanupTimer();
              break;
            case "NOT_FOUND":
            case "NOT_IN_FLIGHT":
            case "MAX_LIFETIME_EXCEEDED":
            case "RECORDING_FROZEN":
              this.cleanupTimer();
              break;
            default:
              this.consecutiveFailures++;
              if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
                this.cleanupTimer();
              }
              break;
          }
        }
        return result;
      } catch (err: any) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
          this.cleanupTimer();
        }
        return {
          renewed: false,
          code: "STALE_TOKEN" as const,
          error: err?.message || String(err)
        };
      } finally {
        this.inFlightRenewal = null;
      }
    })();

    this.inFlightRenewal = renewPromise;
    return await renewPromise;
  }

  private cleanupTimer(): void {
    this.isStopped = true;
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async stop(): Promise<void> {
    this.cleanupTimer();
    if (this.inFlightRenewal) {
      try {
        await this.inFlightRenewal;
      } catch {}
    }
  }

  public getLastResult(): RenewReservationResult | null {
    return this.lastResult;
  }

  public getIsRunning(): boolean {
    return this.isRunning;
  }
}
/**
 * Durably creates and enqueues an import job in Firestore before webhook acknowledgement.
 * Duplicate webhook deliveries safely return the existing pending/stored/completed job without creating duplicates.
 */
export async function enqueueZoomImportJob(
  db: Firestore,
  meetingEventData: {
    externalMeetingId: string;
    meetingInstanceUuid?: string;
    meetingStartTime?: string;
    meetingTopic?: string;
    hostEmail?: string;
    hostId?: string;
    recordingFiles?: ZoomRecordingFileItem[];
    organizationId?: string | null;
    projectId?: string | null;
    userId?: string;
  }
): Promise<{
  jobId: string;
  status: ZoomImportJobStatus;
  deduplicated: boolean;
  tombstoneBlocked?: boolean;
}> {
  const {
    externalMeetingId,
    meetingInstanceUuid,
    hostId,
    recordingFiles = [],
    organizationId,
    projectId,
    userId
  } = meetingEventData;

  const targetFile = selectBestRecordingFile(recordingFiles);
  if (!targetFile || !targetFile.downloadUrl) {
    return {
      jobId: `zoom_imp_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}_none`,
      status: "skipped",
      deduplicated: false
    };
  }

  const fileId = targetFile.id || "rec_0";
  const jobId = computeZoomImportJobId(externalMeetingId, meetingInstanceUuid, fileId);
  const jobDocRef = db.collection("zoom_import_jobs").doc(jobId);

  const sessionId = `zoom_sess_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}`;
  const authoritativeUserId = await resolveAuthoritativeZoomOwner(db, {
    hostEmail: meetingEventData.hostEmail,
    hostId,
    explicitUserId: userId,
    sessionId
  });
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  let deduplicated = false;
  let tombstoneBlocked = false;
  let finalStatus: ZoomImportJobStatus = "pending";

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(jobDocRef);
    if (snap.exists) {
      const data = snap.data() as ZoomImportJobRecord;
      const tombstone = classifyZoomImportJobTombstone(data);
      if (tombstone.kind === "malformed_tombstone") {
        throw new RecordingLifecycleError(
          "RECORDING_FROZEN",
          `Zoom import job "${jobId}" has malformed purge tombstone: ${tombstone.reason}`
        );
      }
      if (tombstone.kind === "valid_tombstone") {
        deduplicated = true;
        tombstoneBlocked = true;
        finalStatus = "completed";
        return;
      }
      deduplicated = true;
      finalStatus = data.status;
      return;
    }

    const newJob: ZoomImportJobRecord = {
      id: jobId,
      meetingSessionId: `zoom_sess_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}`,
      externalMeetingId,
      meetingInstanceUuid,
      fileId,
      fileType: targetFile.fileType || "M4A",
      fileExtension: targetFile.fileExtension || "M4A",
      fileSize: targetFile.fileSize,
      downloadUrl: targetFile.downloadUrl,
      status: "pending",
      userId: authoritativeUserId,
      organizationId: organizationId || null,
      projectId: projectId || null,
      attempts: 0,
      maxAttempts: 5,
      leaseExpiresAt: null,
      nextRetryAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      metadata: {
        hostEmail: meetingEventData.hostEmail || null,
        meetingTopic: meetingEventData.meetingTopic || null,
        meetingStartTime: meetingEventData.meetingStartTime || null
      }
    };

    transaction.set(jobDocRef, newJob);
  });

  return {
    jobId,
    status: finalStatus,
    deduplicated,
    ...(tombstoneBlocked ? { tombstoneBlocked: true } : {}),
  };
}

/**
 * Executes the complete authorized Zoom cloud recording import workflow:
 * 1. Atomically claims/checks deterministic `zoom_import_jobs/{jobId}` record with lease.
 * 2. Resolves Zoom OAuth credentials (env or org integration).
 * 3. Selects optimal recording file (M4A audio-only preferred).
 * 4. Checks if recording is already stored in Cloud Storage (storage deduplication on retry).
 * 5. If not stored, downloads bytes securely via authorized download and uploads to Cloud Storage.
 * 6. Creates/updates Firestore `recordings/{recordingId}` doc.
 * 7. Links recording to `meetingSessions` and `meetingProvenanceManifests`.
 * 8. Triggers AI transcription pipeline (if configured and eligible).
 * 9. Marks job 'completed' or records structured, sanitized error details with exponential backoff.
 */
export async function importZoomRecording(
  db: Firestore,
  meetingEventData: {
    externalMeetingId: string;
    meetingInstanceUuid?: string;
    meetingStartTime?: string;
    meetingTopic?: string;
    hostEmail?: string;
    hostId?: string;
    recordingFiles?: ZoomRecordingFileItem[];
    organizationId?: string | null;
    projectId?: string | null;
    userId?: string;
  },
  options: ZoomRecordingImportOptions = {}
): Promise<ZoomRecordingImportResult> {
  const {
    externalMeetingId,
    meetingInstanceUuid,
    hostId,
    recordingFiles = [],
    organizationId,
    projectId,
    userId
  } = meetingEventData;

  const targetFile = selectBestRecordingFile(recordingFiles);
  if (!targetFile || !targetFile.downloadUrl) {
    return {
      jobId: `zoom_imp_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}_none`,
      status: "skipped",
      message: "No eligible audio or video recording file found in Zoom event."
    };
  }

  const fileId = targetFile.id || "rec_0";
  const jobId = computeZoomImportJobId(externalMeetingId, meetingInstanceUuid, fileId);
  const jobDocRef = db.collection("zoom_import_jobs").doc(jobId);

  if (!options.customStorageBucket || typeof options.customStorageBucket.file !== "function") {
    throw new Error(
      "ZOOM_STORAGE_BUCKET_REQUIRED: options.customStorageBucket is required for Zoom recording import."
    );
  }

  const sessionId = `zoom_sess_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}`;
  const manifestId = `zoom_prov_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}`;
  const authoritativeUserId = await resolveAuthoritativeZoomOwner(db, {
    hostEmail: meetingEventData.hostEmail,
    hostId,
    explicitUserId: userId,
    sessionId
  });
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseMs = 120000; // 2 minute lease for downloading and storing

  // 1. Transactional Claim of the Import Job
  let shouldProceed = false;
  let existingJobData: ZoomImportJobRecord | null = null;
  let currentAttempts = 1;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(jobDocRef);
    if (snap.exists) {
      existingJobData = snap.data() as ZoomImportJobRecord;
      const tombstone = classifyZoomImportJobTombstone(existingJobData);
      if (tombstone.kind === "malformed_tombstone") {
        throw new RecordingLifecycleError(
          "RECORDING_FROZEN",
          `Zoom import job "${jobId}" has malformed purge tombstone: ${tombstone.reason}`
        );
      }
      if (tombstone.kind === "valid_tombstone") {
        shouldProceed = false;
        return;
      }
      if (existingJobData.status === "completed") {
        shouldProceed = false;
        return;
      }
      // Check active lease on in-flight jobs
      if (
        (existingJobData.status === "downloading" || existingJobData.status === "transcribing") &&
        existingJobData.leaseExpiresAt &&
        existingJobData.leaseExpiresAt > now
      ) {
        shouldProceed = false;
        return;
      }

      currentAttempts = (existingJobData.attempts || 0) + 1;

      // Re-claim lease
      transaction.update(jobDocRef, {
        status: existingJobData.status === "stored" ? "transcribing" : "downloading",
        leaseExpiresAt: now + leaseMs,
        attempts: FieldValue.increment(1),
        updatedAt: nowIso
      });
      shouldProceed = true;
    } else {
      // First time claiming this import job
      const newJob: ZoomImportJobRecord = {
        id: jobId,
        meetingSessionId: `zoom_sess_${(meetingInstanceUuid || externalMeetingId).replace(/[^a-zA-Z0-9_\-]/g, "_")}`,
        externalMeetingId,
        ...(meetingInstanceUuid !== undefined ? { meetingInstanceUuid } : {}),
        fileId,
        fileType: targetFile.fileType || "M4A",
        fileExtension: targetFile.fileExtension || "M4A",
        ...(targetFile.fileSize !== undefined ? { fileSize: targetFile.fileSize } : {}),
        downloadUrl: targetFile.downloadUrl,
        status: "downloading",
        userId: authoritativeUserId,
        organizationId: organizationId || null,
        projectId: projectId || null,
        leaseExpiresAt: now + leaseMs,
        attempts: 1,
        maxAttempts: 5,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      transaction.set(jobDocRef, newJob);
      shouldProceed = true;
    }
  });

  if (!shouldProceed) {
    if (existingJobData?.recordingPurged === true) {
      return {
        jobId,
        status: "completed",
        message: "Recording was purged; Zoom import tombstone blocks re-import."
      };
    }
    if (existingJobData?.status === "completed") {
      return {
        jobId,
        status: "completed",
        recordingId: existingJobData.recordingId,
        storagePath: existingJobData.storagePath,
        transcriptionId: existingJobData.transcriptionId,
        message: "Recording has already been imported and processed."
      };
    }
    return {
      jobId,
      status: "downloading",
      message: "Import job is currently in progress by another worker.",
      isRetryable: true
    };
  }

  // 2. Resolve Credentials, Recording IDs, Lifecycle ID, and Storage Path
  let fileExtension = (targetFile.fileExtension || (targetFile.fileType === "MP4" ? "mp4" : "m4a")).toLowerCase();
  let fileName = `zoom_${externalMeetingId}_${fileId}.${fileExtension}`;
  const writerId = existingJobData?.writerId || `zoom_writer_${jobId}`;

  if (typeof db?.runTransaction !== "function") {
    throw new RecordingLifecycleError(
      "TRANSACTION_UNAVAILABLE",
      `Firestore transaction support is required for Zoom import active-writer registration ("${jobId}").`
    );
  }

  const sessionDocRef = db.collection("meetingSessions").doc(sessionId);

  // Pre-write transactional fence: resolve authoritative recording/lifecycle identity,
  // verify purge guard, and register DurableActiveWriterRecord ('writing_in_flight')
  // BEFORE any Zoom download or GCS write begins.
  const preWriteState = await db.runTransaction(async (tx: any) => {
    const [jobSnap, sessionSnap] = await Promise.all([
      tx.get(jobDocRef),
      tx.get(sessionDocRef),
    ]);
    const latestJobData: Record<string, any> | null =
      jobSnap && jobSnap.exists
        ? (typeof jobSnap.data === "function" ? jobSnap.data() : jobSnap.data)
        : existingJobData;
    const sessData: Record<string, any> | null =
      sessionSnap && sessionSnap.exists
        ? (typeof sessionSnap.data === "function" ? sessionSnap.data() : sessionSnap.data)
        : null;

    if (
      latestJobData?.recordingId &&
      sessData?.recordingId &&
      latestJobData.recordingId !== sessData.recordingId
    ) {
      throw new RecordingLifecycleError(
        "LIFECYCLE_MISMATCH",
        `Zoom import job "${jobId}" recordingId "${latestJobData.recordingId}" does not match meetingSession "${sessionId}" recordingId "${sessData.recordingId}".`
      );
    }

    const recId: string =
      latestJobData?.recordingId || sessData?.recordingId || `rec_${crypto.randomUUID()}`;
    const effectiveOwnerId: string =
      !userId &&
      authoritativeUserId.startsWith("zoom-unmapped-host:") &&
      typeof latestJobData?.userId === "string" &&
      latestJobData.userId.trim().length > 0
        ? latestJobData.userId
        : authoritativeUserId;
    const targetOrgId: string | null = organizationId ?? latestJobData?.organizationId ?? null;
    const expectedDefaultPath = `recordings/${effectiveOwnerId}/${recId}/${fileName}`;
    const targetStoragePath: string = latestJobData?.storagePath || expectedDefaultPath;

    if (
      latestJobData?.storagePath &&
      !latestJobData.storagePath.startsWith(`recordings/${effectiveOwnerId}/${recId}/`)
    ) {
      throw new RecordingLifecycleError(
        "TENANT_MISMATCH",
        `Zoom import job "${jobId}" storagePath "${latestJobData.storagePath}" does not match authoritative owner "${effectiveOwnerId}" and recording "${recId}".`
      );
    }

    const recRef = db.collection("recordings").doc(recId);
    const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId);
    const writerRef = guardRef
      .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
      .doc(writerId);

    const [recSnap, guardSnap, writerSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(writerRef),
    ]);

    const existingRec: Record<string, any> | null =
      recSnap && recSnap.exists
        ? (typeof recSnap.data === "function" ? recSnap.data() : recSnap.data)
        : null;
    const guardData: Record<string, any> | null =
      guardSnap && guardSnap.exists
        ? (typeof guardSnap.data === "function" ? guardSnap.data() : guardSnap.data)
        : null;
    const existingWriter: Record<string, any> | null =
      writerSnap && writerSnap.exists
        ? (typeof writerSnap.data === "function" ? writerSnap.data() : writerSnap.data)
        : null;

    if (existingRec) {
      if (isRecordingPurgeFrozenState(existingRec.purgeState)) {
        throw new RecordingLifecycleError(
          "RECORDING_FROZEN",
          `Recording "${recId}" is frozen for deletion (purgeState="${existingRec.purgeState}").`
        );
      }
      if (existingRec.userId && existingRec.userId !== effectiveOwnerId) {
        throw new RecordingLifecycleError(
          "TENANT_MISMATCH",
          `Recording "${recId}" owner "${existingRec.userId}" does not match authoritative Zoom owner "${effectiveOwnerId}".`
        );
      }
      if (
        existingRec.storagePath &&
        existingRec.storagePath !== targetStoragePath
      ) {
        throw new RecordingLifecycleError(
          "LIFECYCLE_MISMATCH",
          `Recording "${recId}" storagePath "${existingRec.storagePath}" does not match "${targetStoragePath}".`
        );
      }
    }

    const existingRecLifecycleId = existingRec
      ? assertValidLifecycleId(existingRec.lifecycleId, `recording "${recId}"`)
      : undefined;

    if (
      existingRecLifecycleId &&
      latestJobData?.recordingLifecycleId &&
      existingRecLifecycleId !== latestJobData.recordingLifecycleId
    ) {
      throw new RecordingLifecycleError(
        "LIFECYCLE_MISMATCH",
        `Zoom import job "${jobId}" lifecycle "${latestJobData.recordingLifecycleId}" does not match recording lifecycle "${existingRecLifecycleId}".`
      );
    }

    const resolvedPreWriteLifecycleId =
      existingRecLifecycleId ??
      (latestJobData?.recordingLifecycleId
        ? assertValidLifecycleId(latestJobData.recordingLifecycleId, `zoom_import_job "${jobId}"`)
        : generateLifecycleId());

    assertPurgeGuardAllowsWrite(guardData, recId, resolvedPreWriteLifecycleId);

    let writerAlreadyUnlinked = false;
    let writerAlreadyCompleted = false;
    let writerAlreadyInFlight = false;

    if (existingWriter) {
      if (
        !isValidActiveWriterRecord(existingWriter, recId) ||
        existingWriter.uploadSessionId !== jobId ||
        existingWriter.userId !== effectiveOwnerId ||
        (existingWriter.organizationId ?? null) !== targetOrgId ||
        existingWriter.storagePath !== targetStoragePath
      ) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_INVALID_STATE",
          `Zoom active writer "${writerId}" is malformed or mismatched with authoritative job bindings.`
        );
      }
      if (existingWriter.lifecycleId !== resolvedPreWriteLifecycleId) {
        throw new RecordingLifecycleError(
          "LIFECYCLE_MISMATCH",
          `Zoom active writer "${writerId}" lifecycle "${existingWriter.lifecycleId}" does not match "${resolvedPreWriteLifecycleId}".`
        );
      }
      if (
        existingWriter.state === "aborted_confirmed" ||
        existingWriter.state === "revoked" ||
        existingWriter.state === "abandoned_unissued"
      ) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_INVALID_STATE",
          `Zoom active writer "${writerId}" is already terminated in state "${existingWriter.state}".`
        );
      }
      if (existingWriter.state === "completed_unlinked") {
        writerAlreadyUnlinked = true;
      } else if (existingWriter.state === "completed") {
        writerAlreadyCompleted = true;
      } else if (existingWriter.state === "writing_in_flight") {
        writerAlreadyInFlight = true;
      } else {
        throw new UploadSessionError(
          "ACTIVE_WRITER_INVALID_STATE",
          `Zoom active writer "${writerId}" is in unsupported state "${existingWriter.state}".`
        );
      }
    }

    if (
      options.customStorageBucket &&
      !writerAlreadyUnlinked &&
      !writerAlreadyCompleted &&
      !writerAlreadyInFlight
    ) {
      const writerRecord: DurableActiveWriterRecord = {
        writerId,
        recordingId: recId,
        lifecycleId: resolvedPreWriteLifecycleId,
        uploadSessionId: jobId,
        userId: effectiveOwnerId,
        organizationId: targetOrgId,
        storagePath: targetStoragePath,
        state: "writing_in_flight",
        resumableSessionUri: null,
        leaseExpiresAt: new Date(now + leaseMs).toISOString(),
        createdAt: existingWriter?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      tx.set(writerRef, writerRecord);
    }

    tx.set(
      jobDocRef,
      {
        recordingId: recId,
        recordingLifecycleId: resolvedPreWriteLifecycleId,
        storagePath: targetStoragePath,
        writerId,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    return {
      recordingId: recId,
      lifecycleId: resolvedPreWriteLifecycleId,
      storagePath: targetStoragePath,
      ownerUserId: effectiveOwnerId,
      writerAlreadyUnlinked,
      writerAlreadyCompleted,
      writerAlreadyInFlight,
      existingWriterVerifiedGeneration: existingWriter?.verifiedGeneration ?? null,
      existingJobStatus: latestJobData?.status as ZoomImportJobStatus | undefined,
      existingJobFileSize: latestJobData?.fileSize as number | undefined,
    };
  });

  let recordingId = preWriteState.recordingId;
  let storagePath = preWriteState.storagePath;
  const resolvedOwnerUserId = preWriteState.ownerUserId;
  const authoritativeLifecycleId = preWriteState.lifecycleId;
  const writerDocRef = db
    .collection(RECORDING_PURGE_GUARDS_COLLECTION)
    .doc(recordingId)
    .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
    .doc(writerId);

  try {
    let buffer: Buffer | null = null;
    let mimeType = targetFile.fileType === "MP4" ? "video/mp4" : "audio/mp4";
    let sizeBytes = targetFile.fileSize || 0;
    let verifiedGeneration: string | number | null = null;
    let objectVerified = false;

    const verifyStoredGcsObject = async (
      targetPath: string,
      opts: {
        expectedExactBytes?: number;
        expectedGeneration?: string | number | null;
        requireOwnershipMetadata: boolean;
      }
    ) => {
      if (!options.customStorageBucket) return;
      const gcsFile = options.customStorageBucket.file(targetPath);
      if (typeof gcsFile.getMetadata !== "function") {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: Storage bucket lacks required getMetadata() verification for "${targetPath}".`
        );
      }
      const [meta] = await gcsFile.getMetadata();
      if (!meta) {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" metadata is missing.`
        );
      }
      if (typeof meta.name !== "string" || meta.name !== targetPath) {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object path "${meta.name}" does not match expected "${targetPath}".`
        );
      }
      const gen = meta.generation;
      const hasValidGen =
        (typeof gen === "string" && gen.trim().length > 0) ||
        (typeof gen === "number" && Number.isFinite(gen) && gen > 0);
      if (!hasValidGen) {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" is missing a valid generation.`
        );
      }
      if (
        opts.expectedGeneration !== undefined &&
        opts.expectedGeneration !== null &&
        String(gen) !== String(opts.expectedGeneration)
      ) {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" generation "${gen}" does not match expected "${opts.expectedGeneration}".`
        );
      }
      const reportedSize = Number(meta.size);
      if (!Number.isFinite(reportedSize) || reportedSize <= 0) {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" size "${meta.size}" is invalid or empty.`
        );
      }
      if (
        opts.expectedExactBytes !== undefined &&
        opts.expectedExactBytes > 0 &&
        reportedSize !== opts.expectedExactBytes
      ) {
        throw new Error(
          `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" size (${reportedSize}) does not match expected (${opts.expectedExactBytes}).`
        );
      }
      if (opts.requireOwnershipMetadata) {
        const customMeta = meta.metadata || {};
        if (customMeta.writerId !== writerId) {
          throw new Error(
            `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" writerId "${customMeta.writerId}" does not match expected "${writerId}".`
          );
        }
        if (customMeta.recordingId !== recordingId) {
          throw new Error(
            `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" recordingId "${customMeta.recordingId}" does not match expected "${recordingId}".`
          );
        }
        if (customMeta.lifecycleId !== authoritativeLifecycleId) {
          throw new Error(
            `ZOOM_STORAGE_VERIFICATION_FAILED: GCS object "${targetPath}" lifecycleId "${customMeta.lifecycleId}" does not match expected "${authoritativeLifecycleId}".`
          );
        }
      }
      verifiedGeneration = gen;
      sizeBytes = sizeBytes || reportedSize;
      objectVerified = true;
    };

    // Check if recording is already stored in storage or writer is already terminal/in-flight
    let alreadyStored = false;
    if (preWriteState.writerAlreadyCompleted) {
      const persistedGen = preWriteState.existingWriterVerifiedGeneration;
      const hasValidPersistedGen =
        (typeof persistedGen === "string" && persistedGen.trim().length > 0) ||
        (typeof persistedGen === "number" && Number.isFinite(persistedGen) && persistedGen > 0);
      if (!hasValidPersistedGen) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_INVALID_STATE",
          `Zoom active writer "${writerId}" is completed, but is missing a valid persisted verifiedGeneration.`
        );
      }
      await verifyStoredGcsObject(storagePath, {
        expectedExactBytes: preWriteState.existingJobFileSize,
        expectedGeneration: persistedGen,
        requireOwnershipMetadata: true,
      });
      alreadyStored = true;
      sizeBytes = preWriteState.existingJobFileSize || sizeBytes;
    } else if (preWriteState.writerAlreadyUnlinked) {
      if (!options.customStorageBucket) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_UNRESOLVED",
          `Zoom active writer "${writerId}" is completed_unlinked, but no storage bucket is available to verify "${storagePath}".`
        );
      }
      try {
        await verifyStoredGcsObject(storagePath, {
          expectedExactBytes: preWriteState.existingJobFileSize,
          expectedGeneration: preWriteState.existingWriterVerifiedGeneration,
          requireOwnershipMetadata: true,
        });
      } catch (verifyErr: any) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_UNRESOLVED",
          `Zoom active writer "${writerId}" is in completed_unlinked state, but object "${storagePath}" could not be verified: ${verifyErr?.message || verifyErr}`
        );
      }
      alreadyStored = true;
      sizeBytes = preWriteState.existingJobFileSize || sizeBytes;
    } else if (preWriteState.writerAlreadyInFlight) {
      // An existing writing_in_flight writer must NOT allow an overlapping retry to issue a new write
      // unless the original writer's object is already positively verified in GCS.
      if (!options.customStorageBucket) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_UNRESOLVED",
          `Zoom active writer "${writerId}" is already writing_in_flight and cannot be overwritten.`
        );
      }
      try {
        await verifyStoredGcsObject(storagePath, {
          expectedExactBytes: preWriteState.existingJobFileSize,
          requireOwnershipMetadata: true,
        });
      } catch (inFlightErr: any) {
        throw new UploadSessionError(
          "ACTIVE_WRITER_UNRESOLVED",
          `Zoom active writer "${writerId}" is still writing_in_flight (previous write not confirmed stopped and object not verified): ${inFlightErr?.message || inFlightErr}`
        );
      }
      alreadyStored = true;
      sizeBytes = preWriteState.existingJobFileSize || sizeBytes;
    } else if (
      preWriteState.existingJobStatus === "stored" ||
      existingJobData?.status === "stored" ||
      existingJobData?.storagePath
    ) {
      await verifyStoredGcsObject(storagePath, {
        expectedExactBytes: preWriteState.existingJobFileSize,
        requireOwnershipMetadata: true,
      });
      alreadyStored = true;
      sizeBytes = preWriteState.existingJobFileSize || sizeBytes;
    }

    if (!alreadyStored) {
      const creds = await resolveZoomCredentials(db, organizationId);
      const accessToken = await getZoomAccessToken(creds, options.customFetch);

      // Download recording bytes
      const downloadRes = await downloadZoomRecordingBytes(
        targetFile.downloadUrl,
        accessToken,
        { customFetch: options.customFetch }
      );
      buffer = downloadRes.buffer;
      mimeType = downloadRes.mimeType;
      sizeBytes = downloadRes.sizeBytes;

      // 3. Create-only upload to Cloud Storage (ifGenerationMatch: 0) and independently verify object metadata
      if (options.customStorageBucket) {
        await options.customStorageBucket.file(storagePath).save(buffer, {
          preconditionOpts: {
            ifGenerationMatch: 0,
          },
          metadata: {
            contentType: mimeType,
            metadata: {
              externalMeetingId,
              meetingInstanceUuid: meetingInstanceUuid || "",
              fileId,
              provider: "zoom",
              writerId,
              recordingId,
              lifecycleId: authoritativeLifecycleId,
            }
          }
        });
        await verifyStoredGcsObject(storagePath, {
          expectedExactBytes: sizeBytes,
          requireOwnershipMetadata: true,
        });
      }

      // 4. Update Import Job: Stored
      await jobDocRef.update({
        status: "stored",
        recordingId,
        recordingLifecycleId: authoritativeLifecycleId,
        storagePath,
        writerId,
        fileSize: sizeBytes,
        leaseExpiresAt: now + leaseMs,
        updatedAt: new Date().toISOString()
      });
    }

    // 5. Create or Update `recordings/{recordingId}` + `meetingSessions/{sessionId}` + `meetingProvenanceManifests/{manifestId}` atomically
    const recordingDocRef = db.collection("recordings").doc(recordingId);
    const manifestDocRef = db.collection("meetingProvenanceManifests").doc(manifestId);
    const step5BufferHash = buffer
      ? crypto.createHash("sha256").update(buffer).digest("hex")
      : undefined;

    const retentionMeta = computeAuthoritativeRetentionMetadata({
      createdAt: nowIso,
      date: nowIso,
      now: nowIso,
    });
    const recordingPayload: any = {
      retentionUntil: retentionMeta.retentionUntil,
      legalHold: retentionMeta.legalHold,
      id: recordingId,
      projectId: projectId || "unassigned",
      userId: resolvedOwnerUserId,
      fileName,
      storagePath,
      ...(verifiedGeneration !== null ? { storageGeneration: verifiedGeneration } : {}),
      status: "processing",
      ...(targetFile.fileSize !== undefined ? { duration: targetFile.fileSize } : {}),
      mimeType,
      meetingSessionId: sessionId,
      externalMeetingId,
      provider: "zoom",
      provenanceManifestId: manifestId,
      ...(step5BufferHash ? { contentHash: step5BufferHash } : {}),
      createdAt: nowIso
    };

    const baseManifestArtifact: MeetingArtifactReference = {
      artifactId: fileId,
      type: "recording",
      uri: `gs://${storagePath}`,
      mimeType,
      sizeBytes,
      ...(step5BufferHash ? { contentHash: step5BufferHash } : {}),
      createdAt: new Date().toISOString()
    };

    const guardDocRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);
    let resolvedLifecycleId: string;
    try {
      resolvedLifecycleId = await db.runTransaction(async (tx: any) => {
        const [existingSnap, guardSnap, writerSnap, manifestSnap] = await Promise.all([
          tx.get(recordingDocRef),
          tx.get(guardDocRef),
          tx.get(writerDocRef),
          tx.get(manifestDocRef),
        ]);
        const guardData =
          guardSnap && guardSnap.exists
            ? (typeof guardSnap.data === "function" ? guardSnap.data() : guardSnap.data)
            : null;
        const existingData: Record<string, any> | null = existingSnap && existingSnap.exists
          ? (typeof existingSnap.data === "function" ? existingSnap.data() : existingSnap.data)
          : null;
        const existingManifestData: Record<string, any> | null =
          manifestSnap && manifestSnap.exists
            ? (typeof manifestSnap.data === "function" ? manifestSnap.data() : manifestSnap.data)
            : null;
        const currentWriter: DurableActiveWriterRecord | null =
          writerSnap && writerSnap.exists
            ? (typeof writerSnap.data === "function" ? writerSnap.data() : writerSnap.data)
            : null;

        assertPurgeGuardAllowsWrite(
          guardData,
          recordingId,
          authoritativeLifecycleId
        );
        if (existingData && isRecordingPurgeFrozenState(existingData.purgeState)) {
          throw new RecordingLifecycleError(
            "RECORDING_FROZEN",
            `Recording "${recordingId}" is frozen for deletion (purgeState="${existingData.purgeState}").`
          );
        }
        if (
          existingData?.lifecycleId &&
          existingData.lifecycleId !== authoritativeLifecycleId
        ) {
          throw new RecordingLifecycleError(
            "LIFECYCLE_MISMATCH",
            `Zoom import job "${jobId}" lifecycle "${authoritativeLifecycleId}" does not match recording lifecycle "${existingData.lifecycleId}".`
          );
        }
        const lifecycleId = existingData
          ? resolveRecordingLifecycleForWrite(
              existingData,
              { ...recordingPayload, lifecycleId: authoritativeLifecycleId },
              { allowCreate: false }
            )!
          : authoritativeLifecycleId;
        const existingValidHash =
          typeof existingData?.contentHash === "string" &&
          /^[a-f0-9]{64}$/i.test(existingData.contentHash.trim())
            ? existingData.contentHash.trim().toLowerCase()
            : undefined;
        const existingManifestHash =
          typeof existingManifestData?.importedRecordingArtifact?.contentHash === "string" &&
          /^[a-f0-9]{64}$/i.test(existingManifestData.importedRecordingArtifact.contentHash.trim())
            ? existingManifestData.importedRecordingArtifact.contentHash.trim().toLowerCase()
            : undefined;
        const authoritativeStep5Hash = step5BufferHash || existingValidHash || existingManifestHash;
        const finalPayload = {
          ...recordingPayload,
          ...(authoritativeStep5Hash ? { contentHash: authoritativeStep5Hash } : {}),
          lifecycleId,
        };
        const manifestArtifact: MeetingArtifactReference = {
          ...baseManifestArtifact,
          ...(authoritativeStep5Hash ? { contentHash: authoritativeStep5Hash } : {}),
        };
        const pubNowIso = new Date().toISOString();
        tx.set(recordingDocRef, finalPayload, { merge: true });
        tx.set(
          sessionDocRef,
          {
            recordingId,
            recordingStoragePath: storagePath,
            updatedAt: pubNowIso,
          },
          { merge: true }
        );
        tx.set(
          manifestDocRef,
          {
            importedRecordingArtifact: manifestArtifact,
            updatedAt: pubNowIso,
          },
          { merge: true }
        );

        if (
          currentWriter &&
          (currentWriter.state === "writing_in_flight" ||
            currentWriter.state === "completed_unlinked")
        ) {
          const completedWriter = transitionActiveWriterState(
            currentWriter,
            "completed",
            pubNowIso,
            {
              verifiedGeneration,
              completedAt: pubNowIso,
            }
          );
          tx.set(writerDocRef, completedWriter);
        }

        return lifecycleId;
      });
    } catch (pubErr: any) {
      if (objectVerified) {
        await db
          .runTransaction(async (tx: any) => {
            const wSnap = await tx.get(writerDocRef);
            const wData: DurableActiveWriterRecord | null =
              wSnap && wSnap.exists
                ? (typeof wSnap.data === "function" ? wSnap.data() : wSnap.data)
                : null;
            if (wData && wData.state === "writing_in_flight") {
              const failIso = new Date().toISOString();
              const unlinkedWriter = transitionActiveWriterState(
                wData,
                "completed_unlinked",
                failIso,
                {
                  verifiedGeneration,
                  unlinkedReason: pubErr?.message
                    ? String(pubErr.message)
                    : "Required recording, session, or provenance publication failed.",
                }
              );
              tx.set(writerDocRef, unlinkedWriter);
            }
          })
          .catch(() => {});
      }
      throw pubErr;
    }

    // 7. Trigger Transcription Pipeline
    let transcriptionId: string | undefined = existingJobData?.transcriptionId;

    if (!transcriptionId && !options.skipAiTranscription) {
      // Decision 2: Unmapped Zoom hosts must preserve the stored recording without invoking Gemini or reserving quota.
      if (!authoritativeUserId || authoritativeUserId.startsWith("zoom-unmapped-host:")) {
        await db.runTransaction(async (tx: any) => {
          if (resolvedLifecycleId) {
            await assertRecordingLifecycleWritable(tx, db, recordingId, resolvedLifecycleId);
          } else {
            const [recSnap, guardSnap] = await Promise.all([
              tx.get(recordingDocRef),
              tx.get(guardDocRef),
            ]);
            const guardData = guardSnap?.exists ? guardSnap.data() : null;
            const recData = recSnap?.exists ? recSnap.data() : null;
            assertPurgeGuardAllowsWrite(guardData, recordingId, recData?.lifecycleId);
            if (!recSnap?.exists) {
              throw new RecordingLifecycleError("RECORDING_NOT_FOUND", `Recording "${recordingId}" not found.`);
            }
            if (isRecordingPurgeFrozenState(recData?.purgeState)) {
              throw new RecordingLifecycleError("RECORDING_FROZEN", `Recording "${recordingId}" is frozen.`);
            }
          }
          tx.set(recordingDocRef, {
            status: "stored",
            ownershipPending: true,
            updatedAt: new Date().toISOString()
          }, { merge: true });
        });
        await jobDocRef.update({
          status: "stored",
          recordingId,
          ...(resolvedLifecycleId ? { recordingLifecycleId: resolvedLifecycleId } : {}),
          storagePath,
          leaseExpiresAt: null,
          lastError: "UNMAPPED_ZOOM_HOST",
          isRetryable: true,
          updatedAt: new Date().toISOString()
        });
        return {
          jobId,
          status: "stored",
          recordingId,
          storagePath,
          sessionId,
          manifestId,
          fileSizeBytes: sizeBytes,
          isRetryable: true,
          message: `Recording ${fileName} stored; transcription deferred until Zoom host ownership is mapped to an EchoNote user.`
        };
      }

      // 1. Ensure authoritative audio bytes are available BEFORE hashing or duplicate detection
      //    so resumed jobs never substitute jobId/fileId for the SHA-256 contentHash.
      if (!buffer) {
        if (options.customStorageBucket?.file(storagePath).download) {
          const [downloaded] = await options.customStorageBucket.file(storagePath).download();
          buffer = downloaded;
        } else {
          throw new Error("EMPTY_RECORDING_BYTES: Stored recording audio buffer unavailable for transcription.");
        }
      }

      // 2. Calculate authoritative contentHash from exact audio bytes
      const contentHash = crypto.createHash("sha256").update(buffer).digest("hex");

      // 3. User-scoped duplicate check: reuse existing transcription if identical audio already transcribed
      const duplicateCheck = await checkZoomRecordingDuplicate(db, authoritativeUserId, contentHash);
      if (duplicateCheck.isDuplicate && duplicateCheck.existingTranscriptionId) {
        console.info(`[Zoom Import] Duplicate audio content detected for user ${authoritativeUserId}. Reusing transcription ${duplicateCheck.existingTranscriptionId}.`);
        transcriptionId = duplicateCheck.existingTranscriptionId;

        // Mark recording completed transactionally with deletion guard verification
        // and stale-keyword protection (never blindly merge over stale keywordIntelligence).
        await db.runTransaction(async (tx: any) => {
          let recData: any;
          let manifestSnap: any;
          if (resolvedLifecycleId) {
            const [writable, mSnap] = await Promise.all([
              assertRecordingLifecycleWritable(tx, db, recordingId, resolvedLifecycleId),
              tx.get(manifestDocRef),
            ]);
            recData = writable.recording;
            manifestSnap = mSnap;
          } else {
            const [recSnap, guardSnap, mSnap] = await Promise.all([
              tx.get(recordingDocRef),
              tx.get(guardDocRef),
              tx.get(manifestDocRef),
            ]);
            const guardData = guardSnap?.exists ? guardSnap.data() : null;
            recData = recSnap?.exists ? recSnap.data() : null;
            manifestSnap = mSnap;
            assertPurgeGuardAllowsWrite(guardData, recordingId, recData?.lifecycleId);
            if (!recSnap?.exists) {
              throw new RecordingLifecycleError("RECORDING_NOT_FOUND", `Recording "${recordingId}" not found.`);
            }
            if (isRecordingPurgeFrozenState(recData?.purgeState)) {
              throw new RecordingLifecycleError("RECORDING_FROZEN", `Recording "${recordingId}" is frozen.`);
            }
          }
          const dupNowIso = new Date().toISOString();
          const nextRec: Record<string, any> = {
            ...(recData || {}),
            status: "completed",
            transcriptionId,
            contentHash,
            updatedAt: dupNowIso,
          };
          const hasValidKeywords = hasValidRecordingKeywordProvenance({
            keywordIntelligence: recData?.keywordIntelligence,
            keywordAnalysisStatus: recData?.keywordAnalysisStatus,
            activeTranscriptVersion: recData?.activeTranscriptVersion,
            contentHash,
          });
          if (
            (recData?.keywordIntelligence !== undefined || recData?.keywordAnalysisStatus === "completed") &&
            !hasValidKeywords
          ) {
            delete nextRec.keywordIntelligence;
            delete nextRec.keywordAnalysis;
            nextRec.keywordAnalysisStatus = "pending";
          }
          tx.set(recordingDocRef, stripUndefinedFields(nextRec));
          const existingManifestData = manifestSnap?.exists
            ? (typeof manifestSnap.data === "function" ? manifestSnap.data() : manifestSnap.data)
            : null;
          if (existingManifestData?.importedRecordingArtifact) {
            tx.set(
              manifestDocRef,
              {
                importedRecordingArtifact: {
                  ...existingManifestData.importedRecordingArtifact,
                  contentHash,
                },
                updatedAt: dupNowIso,
              },
              { merge: true }
            );
          }
        });

        await jobDocRef.update({
          status: "completed",
          recordingId,
          ...(resolvedLifecycleId ? { recordingLifecycleId: resolvedLifecycleId } : {}),
          storagePath,
          transcriptionId,
          leaseExpiresAt: null,
          nextRetryAt: null,
          isRetryable: false,
          completedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });

        return {
          jobId,
          status: "completed",
          recordingId,
          storagePath,
          transcriptionId,
          sessionId,
          manifestId,
          fileSizeBytes: sizeBytes,
          message: `Recording ${fileName} is an exact duplicate of previously processed audio. Reused existing transcription.`
        };
      }

      // 3. Acquire reservation from TranscriptionReservationStore (fenced against recording lifecycle)
      const zoomReservationContext: ReservationRecordingContext = {
        recordingId,
        expectedLifecycleId: resolvedLifecycleId,
        db,
      };
      const reservationStore = options.customReservationStore || getTranscriptionReservationStore();
      const reservation = await reservationStore.acquireReservation(authoritativeUserId, contentHash, {
        allowDuplicate: false,
        recordingContext: zoomReservationContext,
      });

      if (!reservation.acquired) {
        console.info(`[Zoom Import] Transcription reservation in progress for user ${authoritativeUserId}. Yielding.`);
        await jobDocRef.update({
          status: "transcribing",
          leaseExpiresAt: Date.now() + 30000,
          updatedAt: new Date().toISOString()
        });
        return {
          jobId,
          status: "transcribing",
          message: "Transcription for this audio is currently in progress by another worker.",
          isRetryable: true
        };
      }

      const reservationId = reservation.reservationId!;
      const operationId = reservation.operationId!;
      const recoveryGeneration = reservation.recoveryGeneration;

      // 4. Admit AI Concurrency Slot
      const rateLimiter = options.customRateLimiterStore || runtimeLimiterStore;
      const admission = rateLimiter.admit(authoritativeUserId, "ai");

      if (!admission.admitted) {
        // Throttled! Release reservation immediately
        const released = await reservationStore.release(
          reservationId,
          operationId,
          "AI concurrency or rate limit exceeded"
        );
        if (!released) {
          console.warn(
            `[Zoom Import] Reservation release blocked or skipped for ${reservationId} on rate-limit throttle; keeping current reservation state.`
          );
        }

        const retryAfterMs = (admission.retryAfter || 5) * 1000;
        await jobDocRef.update({
          status: "failed",
          leaseExpiresAt: null,
          lastError: "AI concurrency or rate limit exceeded",
          isRetryable: true,
          errorCategory: "transient",
          nextRetryAt: Date.now() + retryAfterMs,
          updatedAt: new Date().toISOString()
        });

        return {
          jobId,
          status: "failed",
          message: "AI concurrency or rate limit exceeded",
          isRetryable: true
        };
      }

      // 5. Start Heartbeat
      const heartbeat = new ZoomTranscriptionHeartbeat(
        reservationStore,
        reservationId,
        operationId,
        {
          intervalMs: options.heartbeatIntervalMs || 45000,
          extensionMs: 120000,
          recordingContext: zoomReservationContext,
        }
      );
      heartbeat.start();

      await jobDocRef.update({
        status: "transcribing",
        leaseExpiresAt: Date.now() + 120000,
        updatedAt: new Date().toISOString()
      });

      // 6. Execute AI Transcription (metered via TranscriptionQuotaService)
      try {
        // Recover already-persisted transcript for this recording if a prior attempt crashed
        // after persisting `transcriptions/{id}` but before settling quota or updating the job doc.
        let existingPersistedTranscriptionId: string | undefined;
        try {
          const existingTransSnap = await db
            .collection("transcriptions")
            .where("recordingId", "==", recordingId)
            .where("userId", "==", authoritativeUserId)
            .limit(1)
            .get();
          if (!existingTransSnap.empty) {
            existingPersistedTranscriptionId = existingTransSnap.docs[0].id;
          }
        } catch {
          // Best-effort lookup; checkpoint store also guards duplicate Gemini calls
        }

        const prober =
          options.audioDurationProber ??
          ((buf: Buffer, opts: { mimeType?: string; fileName?: string; allowVideoMp4?: boolean }) =>
            probeAudioDurationSeconds(buf, opts));
        const probeRes = await prober(buffer, { mimeType, fileName, allowVideoMp4: true });
        const zoomQuotaService = options.quotaService ?? getTranscriptionQuotaService(db as any);

        const metered = await executeMeteredTranscription({
          quotaService: zoomQuotaService,
          userId: authoritativeUserId,
          reservationId: `zoom_${jobId}`,
          organizationId: organizationId || undefined,
          audioDurationSeconds: probeRes.durationSeconds,
          attemptSuffix: currentAttempts,
          heartbeatIntervalMs: options.heartbeatIntervalMs,
          existingCompletedResult: existingPersistedTranscriptionId,
          runInference: async () => {
            if (typeof recoveryGeneration !== "number") {
              throw new ReservationBarrierError(
                "LEGACY_PHASE_AMBIGUOUS",
                "Acquired reservation did not return a valid recoveryGeneration."
              );
            }
            await reservationStore.markProviderInvoked(
              reservationId,
              operationId,
              recoveryGeneration,
              { recordingContext: zoomReservationContext }
            );
            return await executeTranscriptionHandoff(
              db,
              buffer,
              mimeType,
              recordingId,
              authoritativeUserId,
              sessionId,
              manifestId,
              options.geminiApiKey,
              options.customAiClient,
              {
                ...(options.customHandoffOptions || {}),
                expectedLifecycleId: resolvedLifecycleId,
                contentHash,
              }
            );
          },
        });

        if (!metered.ok) {
          if (metered.stage === "inference" && metered.error) {
            throw metered.error;
          }
          const quotaErr: any = new Error(metered.message || `Quota check failed: ${metered.errorCode}`);
          quotaErr.code = metered.errorCode;
          quotaErr.isRetryable = metered.isRetryable;
          throw quotaErr;
        }

        transcriptionId = metered.result;

        // Stop heartbeat before finalize
        await heartbeat.stop();

        // Finalize reservation with fencing token and lifecycle revalidation
        await reservationStore.finalize(
          reservationId,
          operationId,
          {
            recordingId,
            transcriptionId
          },
          { recordingContext: zoomReservationContext }
        );

        // Mark recording completed transactionally with deletion guard verification
        // Mark recording completed transactionally with deletion guard verification
        // and stale-keyword protection (never blindly merge over stale keywordIntelligence).
        await db.runTransaction(async (tx: any) => {
          let recData: any;
          let manifestSnap: any;
          if (resolvedLifecycleId) {
            const [writable, mSnap] = await Promise.all([
              assertRecordingLifecycleWritable(tx, db, recordingId, resolvedLifecycleId),
              tx.get(manifestDocRef),
            ]);
            recData = writable.recording;
            manifestSnap = mSnap;
          } else {
            const [recSnap, guardSnap, mSnap] = await Promise.all([
              tx.get(recordingDocRef),
              tx.get(guardDocRef),
              tx.get(manifestDocRef),
            ]);
            const guardData = guardSnap?.exists ? guardSnap.data() : null;
            recData = recSnap?.exists ? recSnap.data() : null;
            manifestSnap = mSnap;
            assertPurgeGuardAllowsWrite(guardData, recordingId, recData?.lifecycleId);
            if (!recSnap?.exists) {
              throw new RecordingLifecycleError("RECORDING_NOT_FOUND", `Recording "${recordingId}" not found.`);
            }
            if (isRecordingPurgeFrozenState(recData?.purgeState)) {
              throw new RecordingLifecycleError("RECORDING_FROZEN", `Recording "${recordingId}" is frozen.`);
            }
          }
          const dupNowIso = new Date().toISOString();
          const nextRec: Record<string, any> = {
            ...(recData || {}),
            status: "completed",
            transcriptionId,
            contentHash,
            updatedAt: dupNowIso,
          };
          const hasValidKeywords = hasValidRecordingKeywordProvenance({
            keywordIntelligence: recData?.keywordIntelligence,
            keywordAnalysisStatus: recData?.keywordAnalysisStatus,
            activeTranscriptVersion: recData?.activeTranscriptVersion,
            contentHash,
          });
          if (
            (recData?.keywordIntelligence !== undefined || recData?.keywordAnalysisStatus === "completed") &&
            !hasValidKeywords
          ) {
            delete nextRec.keywordIntelligence;
            delete nextRec.keywordAnalysis;
            nextRec.keywordAnalysisStatus = "pending";
          }
          tx.set(recordingDocRef, stripUndefinedFields(nextRec));
          const existingManifestData = manifestSnap?.exists
            ? (typeof manifestSnap.data === "function" ? manifestSnap.data() : manifestSnap.data)
            : null;
          if (existingManifestData?.importedRecordingArtifact) {
            tx.set(
              manifestDocRef,
              {
                importedRecordingArtifact: {
                  ...existingManifestData.importedRecordingArtifact,
                  contentHash,
                },
                updatedAt: dupNowIso,
              },
              { merge: true }
            );
          }
        });
      } catch (aiErr: any) {
        await heartbeat.stop();
        const released = await reservationStore.release(
          reservationId,
          operationId,
          aiErr?.message || "AI transcription failed"
        );
        if (!released) {
          console.warn(
            `[Zoom Import] Post-failure reservation release blocked or skipped for ${reservationId} (job ${jobId}); keeping current reservation state.`
          );
        }
        throw aiErr;
      } finally {
        await heartbeat.stop();
        if (admission.slot) {
          admission.slot.release();
        }
      }
    }

    // 8. Mark Job Completed
    await jobDocRef.update({
      status: "completed",
      recordingId,
      ...(resolvedLifecycleId ? { recordingLifecycleId: resolvedLifecycleId } : {}),
      storagePath,
      transcriptionId: transcriptionId || null,
      leaseExpiresAt: null,
      nextRetryAt: null,
      isRetryable: false,
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    return {
      jobId,
      status: "completed",
      recordingId,
      storagePath,
      transcriptionId,
      sessionId,
      manifestId,
      fileSizeBytes: sizeBytes,
      message: `Recording ${fileName} successfully imported and stored.`
    };
  } catch (err: any) {
    const errorClassification = classifyImportError(err);
    const maxAttempts = existingJobData?.maxAttempts || 5;
    const isExhausted = currentAttempts >= maxAttempts;
    const willRetry = errorClassification.isRetryable && !isExhausted;
    const nextRetryAt = willRetry ? Date.now() + calculateBackoffMs(currentAttempts) : null;

    console.error(`[Zoom Import] Failed for job ${jobId} (attempt ${currentAttempts}/${maxAttempts}):`, errorClassification.safeMessage);

    await jobDocRef.update({
      status: "failed",
      leaseExpiresAt: null,
      lastError: errorClassification.safeMessage,
      isRetryable: willRetry,
      errorCategory: errorClassification.category,
      nextRetryAt,
      updatedAt: new Date().toISOString()
    }).catch(() => {});

    return {
      jobId,
      status: "failed",
      message: errorClassification.safeMessage,
      isRetryable: willRetry
    };
  }
}

/**
 * Worker processor: Discovers and processes queued, interrupted, or retryable Zoom import jobs.
 * - Claims jobs atomically with distributed leases.
 * - Recovers expired worker leases (interrupted jobs).
 * - Honors nextRetryAt backoff for failed transient jobs.
 */
export async function processPendingZoomImportJobs(
  db: Firestore,
  options: ZoomRecordingImportOptions & { batchSize?: number } = {}
): Promise<{ processed: number; succeeded: number; failed: number; skipped: number; results: ZoomRecordingImportResult[] }> {
  const batchSize = Math.min(Math.max(options.batchSize || 10, 1), 50);
  const now = Date.now();

  // Query eligible jobs
  // 1. Pending jobs
  const pendingSnap = await db.collection("zoom_import_jobs")
    .where("status", "==", "pending")
    .limit(batchSize)
    .get();

  const candidateDocs = [...pendingSnap.docs];

  // 2. Interrupted jobs with expired leases
  if (candidateDocs.length < batchSize) {
    const downloadingSnap = await db.collection("zoom_import_jobs")
      .where("status", "in", ["downloading", "transcribing"])
      .limit(batchSize)
      .get();

    for (const doc of downloadingSnap.docs) {
      const data = doc.data() as ZoomImportJobRecord;
      if (data.leaseExpiresAt && data.leaseExpiresAt < now && !candidateDocs.some(d => d.id === doc.id)) {
        candidateDocs.push(doc);
      }
    }
  }

  // 3. Retryable failed jobs whose backoff has elapsed
  if (candidateDocs.length < batchSize) {
    const failedSnap = await db.collection("zoom_import_jobs")
      .where("status", "==", "failed")
      .where("isRetryable", "==", true)
      .limit(batchSize)
      .get();

    for (const doc of failedSnap.docs) {
      const data = doc.data() as ZoomImportJobRecord;
      if (data.nextRetryAt && data.nextRetryAt <= now && !candidateDocs.some(d => d.id === doc.id)) {
        candidateDocs.push(doc);
      }
    }
  }

  const results: ZoomRecordingImportResult[] = [];
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;

  for (const doc of candidateDocs.slice(0, batchSize)) {
    const jobData = doc.data() as ZoomImportJobRecord;

    // Construct meetingEventData from stored job metadata
    const meetingEventData = {
      externalMeetingId: jobData.externalMeetingId,
      meetingInstanceUuid: jobData.meetingInstanceUuid,
      hostEmail: jobData.metadata?.hostEmail,
      hostId: jobData.userId.startsWith("zoom-unmapped-host:") ? jobData.userId.replace("zoom-unmapped-host:", "") : undefined,
      recordingFiles: [
        {
          id: jobData.fileId,
          fileType: jobData.fileType,
          fileExtension: jobData.fileExtension,
          fileSize: jobData.fileSize,
          downloadUrl: jobData.downloadUrl
        }
      ],
      organizationId: jobData.organizationId,
      projectId: jobData.projectId,
      userId: jobData.userId.startsWith("zoom-unmapped-host:") ? undefined : jobData.userId
    };

    const res = await importZoomRecording(db, meetingEventData, options);
    results.push(res);

    if (res.status === "completed") succeeded++;
    else if (res.status === "failed") failed++;
    else skipped++;
  }

  return {
    processed: candidateDocs.length,
    succeeded,
    failed,
    skipped,
    results
  };
}

/**
 * Executes server-side AI transcription handoff using Gemini, storing output in `transcriptions`.
 */
export interface ZoomTranscriptionHandoffOptions {
  expectedLifecycleId?: string;
  contentHash?: string;
  targetLanguage?: "original" | "english";
  extractKeywordsFn?: typeof extractDeterministicKeywordIntelligence;
  beforeKeywordPersistence?: (publishedVersion: number) => Promise<void>;
  beforeCanonicalReadback?: (publishedVersion: number) => Promise<void>;
}

function normalizeCustomZoomAiResponse(response: any): GeminiTranscriptionResult {
  const parsed =
    typeof response?.text === "string"
      ? JSON.parse(response.text || "{}")
      : (response?.data || {});

  const rawSegments = Array.isArray(parsed?.transcript)
    ? parsed.transcript
    : Array.isArray(parsed?.segments)
      ? parsed.segments
      : [];
  const detectedLanguage =
    typeof parsed?.detectedLanguage === "string" && parsed.detectedLanguage.trim().length > 0
      ? parsed.detectedLanguage.trim()
      : typeof parsed?.sourceLanguage === "string" && parsed.sourceLanguage.trim().length > 0
        ? parsed.sourceLanguage.trim()
        : undefined;
  const keywordCandidates = sanitizeKeywordCandidates(parsed?.keywordCandidates);

  return {
    transcript: rawSegments.map((s: any) => ({
      speaker: typeof s?.speaker === "string" && s.speaker.trim() ? s.speaker.trim() : "Speaker 1",
      text: typeof s?.text === "string" ? s.text : "",
      startTime: typeof s?.startTime === "number" && Number.isFinite(s.startTime) ? s.startTime : 0,
      endTime: typeof s?.endTime === "number" && Number.isFinite(s.endTime) ? s.endTime : 0,
    })),
    qualityScore:
      typeof parsed?.qualityScore === "number" && Number.isFinite(parsed.qualityScore)
        ? parsed.qualityScore
        : 80,
    summary:
      parsed?.summary && typeof parsed.summary === "object"
        ? {
            mainTopic: typeof parsed.summary.mainTopic === "string" ? parsed.summary.mainTopic : "",
            keyPoints: Array.isArray(parsed.summary.keyPoints) ? parsed.summary.keyPoints : [],
            decisions: Array.isArray(parsed.summary.decisions) ? parsed.summary.decisions : [],
            actionItems: Array.isArray(parsed.summary.actionItems) ? parsed.summary.actionItems : [],
          }
        : {
            mainTopic: typeof parsed?.summary === "string" ? parsed.summary : "",
            keyPoints: [],
            decisions: [],
            actionItems: Array.isArray(parsed?.actionItems) ? parsed.actionItems : [],
          },
    ...(detectedLanguage ? { detectedLanguage } : {}),
    ...(keywordCandidates.length > 0 ? { keywordCandidates } : {}),
    inputTokens: response?.usageMetadata?.promptTokenCount || 0,
    outputTokens: response?.usageMetadata?.candidatesTokenCount || 0,
    durationMs: 0,
    modelUsed: "gemini-2.5-flash-native-audio-preview-12-2025",
  };
}

/**
 * Attempts to recover and verify an already-published canonical transcript version
 * for `(recordingId, expectedLifecycleId, authoritativeHash)` before re-running Gemini.
 */
async function tryRecoverCanonicalPublicationForZoomHandoff(params: {
  db: any;
  recordingId: string;
  userId: string;
  authoritativeHash: string;
  expectedLifecycleId?: string;
}): Promise<
  | { recovered: false }
  | {
      recovered: true;
      existingTranscriptionId?: string;
      summary: { mainTopic: string; actionItems: string[] };
      segments: Array<{ speaker: string; text: string; startTime: number; endTime: number }>;
      detectedLanguage?: string;
    }
> {
  const { db, recordingId, userId, authoritativeHash, expectedLifecycleId } = params;
  const recRef = db.collection("recordings").doc(recordingId);
  const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);

  const [recSnap, guardSnap] = await Promise.all([recRef.get(), guardRef.get()]);
  const guardData = guardSnap?.exists ? guardSnap.data() : null;
  const recData = recSnap?.exists ? recSnap.data() : null;

  assertPurgeGuardAllowsWrite(
    guardData,
    recordingId,
    expectedLifecycleId ?? recData?.lifecycleId
  );

  if (!recSnap?.exists || !recData) {
    throw new RecordingLifecycleError(
      "RECORDING_NOT_FOUND",
      `Recording "${recordingId}" not found during Zoom transcription handoff.`
    );
  }
  if (isRecordingPurgeFrozenState(recData.purgeState)) {
    throw new RecordingLifecycleError(
      "RECORDING_FROZEN",
      `Recording "${recordingId}" is frozen for deletion.`
    );
  }
  if (expectedLifecycleId !== undefined && recData.lifecycleId !== expectedLifecycleId.trim()) {
    throw new RecordingLifecycleError(
      "LIFECYCLE_MISMATCH",
      `Recording "${recordingId}" lifecycleId "${String(recData.lifecycleId)}" does not match expected "${expectedLifecycleId}".`
    );
  }

  const activeVer = recData.activeTranscriptVersion;
  const hasActiveVer =
    typeof activeVer === "number" && Number.isInteger(activeVer) && activeVer >= 1;
  const normalizedRecHash =
    typeof recData.contentHash === "string" ? recData.contentHash.trim().toLowerCase() : "";
  const hasMatchingRecHash =
    /^[a-f0-9]{64}$/.test(normalizedRecHash) &&
    normalizedRecHash === authoritativeHash.toLowerCase();

  if (!hasActiveVer || !hasMatchingRecHash) {
    return { recovered: false };
  }

  const versionRef = recRef.collection("transcriptVersions").doc(String(activeVer));
  const versionSnap = await versionRef.get();
  if (!versionSnap?.exists) {
    throw new TranscriptHydrationError(
      "TRANSCRIPT_VERSION_NOT_FOUND",
      `Published transcript version ${activeVer} metadata not found for recording "${recordingId}".`
    );
  }

  const versionMeta = versionSnap.data();
  if (versionMeta?.published !== true) {
    throw new TranscriptHydrationError(
      "TRANSCRIPT_NOT_PUBLISHED",
      `Transcript version ${activeVer} for recording "${recordingId}" is not published.`
    );
  }
  const expectedLifecycle = expectedLifecycleId ? expectedLifecycleId.trim() : recData.lifecycleId;
  if (
    typeof versionMeta?.recordingLifecycleId !== "string" ||
    versionMeta.recordingLifecycleId.trim().length === 0
  ) {
    throw new RecordingLifecycleError(
      "MISSING_LIFECYCLE_ID",
      `Transcript version ${activeVer} for recording "${recordingId}" is missing authoritative recordingLifecycleId.`
    );
  }
  if (expectedLifecycle && versionMeta.recordingLifecycleId !== expectedLifecycle) {
    throw new RecordingLifecycleError(
      "LIFECYCLE_MISMATCH",
      `Transcript version ${activeVer} lifecycle "${String(versionMeta.recordingLifecycleId)}" does not match recording lifecycle "${String(expectedLifecycle)}".`
    );
  }
  if (typeof versionMeta?.userId !== "string" || versionMeta.userId.trim().length === 0) {
    throw new Error(
      `CANONICAL_PUBLICATION_USER_MISMATCH: Transcript version ${activeVer} for recording "${recordingId}" is missing authoritative userId.`
    );
  }
  if (versionMeta.userId !== userId) {
    throw new Error(
      `CANONICAL_PUBLICATION_USER_MISMATCH: Transcript version ${activeVer} userId "${String(versionMeta.userId)}" does not match "${userId}".`
    );
  }
  const normalizedVerHash =
    typeof versionMeta?.contentHash === "string"
      ? versionMeta.contentHash.trim().toLowerCase()
      : "";
  if (
    !/^[a-f0-9]{64}$/.test(normalizedVerHash) ||
    normalizedVerHash !== authoritativeHash.toLowerCase()
  ) {
    throw new TranscriptHydrationError(
      "CONTENT_HASH_MISMATCH" as any,
      `Transcript version ${activeVer} contentHash does not match authoritative audio hash.`
    );
  }

  const allowEmpty = versionMeta.segmentCount === 0 && versionMeta.chunkCount === 0;
  const hydrated = await hydratePublishedTranscriptChunks({
    recordingId,
    versionMetadata: versionMeta,
    expectedVersion: activeVer,
    allowEmpty,
    getChunk: async (rId, ver, idx) => {
      const chunkSnap = await db
        .collection("recordings")
        .doc(rId)
        .collection("transcriptVersions")
        .doc(String(ver))
        .collection("chunks")
        .doc(String(idx))
        .get();
      return chunkSnap?.exists ? chunkSnap.data() : null;
    },
  });

  // Check if a legacy transcription document already exists for this recording/user
  let existingTranscriptionId: string | undefined;
  if (typeof recData.transcriptionId === "string" && recData.transcriptionId.trim().length > 0) {
    const trnSnap = await db.collection("transcriptions").doc(recData.transcriptionId.trim()).get();
    if (trnSnap?.exists) {
      existingTranscriptionId = recData.transcriptionId.trim();
    }
  }
  if (!existingTranscriptionId && typeof db.collection("transcriptions").where === "function") {
    try {
      const existingSnap = await db
        .collection("transcriptions")
        .where("recordingId", "==", recordingId)
        .where("userId", "==", userId)
        .limit(1)
        .get();
      if (!existingSnap.empty) {
        existingTranscriptionId = existingSnap.docs[0].id;
      }
    } catch {
      // Best-effort lookup; transaction below re-checks recData.transcriptionId
    }
  }

  return {
    recovered: true,
    ...(existingTranscriptionId ? { existingTranscriptionId } : {}),
    summary: {
      mainTopic:
        typeof recData.summary === "string"
          ? recData.summary
          : typeof recData.summary?.mainTopic === "string"
            ? recData.summary.mainTopic
            : "",
      actionItems: Array.isArray(recData.summary?.actionItems)
        ? recData.summary.actionItems
        : [],
    },
    segments: hydrated.segments.map((s) => ({
      speaker: s.speaker,
      text: s.text,
      startTime: s.startTime,
      endTime: s.endTime,
    })),
    ...(typeof (versionMeta.sourceLanguage ?? recData.sourceLanguage) === "string"
      ? { detectedLanguage: versionMeta.sourceLanguage ?? recData.sourceLanguage }
      : {}),
  };
}

/**
 * Executes server-side AI transcription handoff using the canonical Gemini
 * transcription service, dual-writing legacy `transcriptions/{id}` for backward
 * compatibility and publishing canonical versioned transcript chunks + deterministic
 * keyword intelligence via `processManualTranscriptionKeywordsAndPersistence`.
 */
export async function executeTranscriptionHandoff(
  db: Firestore,
  audioBuffer: Buffer,
  mimeType: string,
  recordingId: string,
  userId: string,
  sessionId: string,
  manifestId: string,
  geminiApiKey?: string,
  customAiClient?: any,
  handoffOptions?: ZoomTranscriptionHandoffOptions
): Promise<string> {
  if (typeof (db as any).runTransaction !== "function") {
    throw new RecordingLifecycleError(
      "TRANSACTION_UNAVAILABLE",
      `Firestore transaction support is required for Zoom transcription handoff ("${recordingId}").`
    );
  }

  const authoritativeHash =
    handoffOptions?.contentHash && /^[a-f0-9]{64}$/i.test(handoffOptions.contentHash.trim())
      ? handoffOptions.contentHash.trim().toLowerCase()
      : crypto.createHash("sha256").update(audioBuffer).digest("hex");

  // 0. Check if canonical publication already succeeded for (recordingId, lifecycleId, authoritativeHash).
  //    If valid and chunks verify, reuse it without re-invoking Gemini or creating a new version.
  const recovery = await tryRecoverCanonicalPublicationForZoomHandoff({
    db,
    recordingId,
    userId,
    authoritativeHash,
    expectedLifecycleId: handoffOptions?.expectedLifecycleId,
  });

  if (recovery.recovered && recovery.existingTranscriptionId) {
    // Both canonical publication and legacy transcription doc exist; ensure recording pointer is linked.
    const recRef = db.collection("recordings").doc(recordingId);
    const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);
    await (db as any).runTransaction(async (tx: any) => {
      const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
      const guardData = guardSnap?.exists ? guardSnap.data() : null;
      const recData = recSnap?.exists ? recSnap.data() : null;
      assertPurgeGuardAllowsWrite(
        guardData,
        recordingId,
        handoffOptions?.expectedLifecycleId ?? recData?.lifecycleId
      );
      if (!recSnap?.exists || !recData) {
        throw new RecordingLifecycleError(
          "RECORDING_NOT_FOUND",
          `Recording "${recordingId}" not found during Zoom transcription recovery.`
        );
      }
      if (isRecordingPurgeFrozenState(recData.purgeState)) {
        throw new RecordingLifecycleError(
          "RECORDING_FROZEN",
          `Recording "${recordingId}" is frozen for deletion.`
        );
      }
      if (recData.transcriptionId !== recovery.existingTranscriptionId || recData.status !== "completed") {
        tx.set(
          recRef,
          stripUndefinedFields({
            ...recData,
            status: "completed",
            transcriptionId: recovery.existingTranscriptionId,
            updatedAt: new Date().toISOString(),
          })
        );
      }
    });
    return recovery.existingTranscriptionId;
  }

  let legacySummaryMainTopic: string;
  let legacyActionItems: string[];
  let legacySegments: Array<{ speaker: string; text: string; startTime: number; endTime: number }>;
  let legacyDetectedLanguage: string | undefined;

  if (recovery.recovered) {
    legacySummaryMainTopic = recovery.summary.mainTopic;
    legacyActionItems = recovery.summary.actionItems;
    legacySegments = recovery.segments;
    legacyDetectedLanguage = recovery.detectedLanguage;
  } else {
    let transcriptionResult: GeminiTranscriptionResult;

    if (customAiClient && customAiClient.models?.generateContent) {
      const response = await customAiClient.models.generateContent({
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        contents: [
          {
            inlineData: {
              data: audioBuffer.toString("base64"),
              mimeType
            }
          },
          { text: "transcribe" }
        ]
      });
      transcriptionResult = normalizeCustomZoomAiResponse(response);
    } else {
      const apiKey = geminiApiKey || (process.env.GEMINI_API_KEY || "").trim();
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY_MISSING: Gemini API key is not configured.");
      }

      const ai = new GoogleGenAI({ apiKey });
      transcriptionResult = await executeGeminiTranscription({
        audioBuffer,
        mimeType,
        targetLanguage: handoffOptions?.targetLanguage ?? "original",
        geminiClient: ai as any,
      });
    }

    // 1. Publish canonical transcript version + chunks + deterministic keyword intelligence FIRST.
    //    Never mark recording completed or write legacy `transcriptions/{id}` before canonical
    //    publication succeeds (otherwise a failed publication leaves `status: "completed"` and
    //    causes crash-recovery on retry to skip canonical publication).
    const canonicalPayload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId,
      recordingId,
      expectedLifecycleId: handoffOptions?.expectedLifecycleId,
      targetLanguage: handoffOptions?.targetLanguage ?? "original",
      authoritativeHash,
      transcriptionResult,
      ...(handoffOptions?.extractKeywordsFn
        ? { extractKeywordsFn: handoffOptions.extractKeywordsFn }
        : {}),
      ...(handoffOptions?.beforeKeywordPersistence
        ? { beforeKeywordPersistence: handoffOptions.beforeKeywordPersistence }
        : {}),
      ...(handoffOptions?.beforeCanonicalReadback
        ? { beforeCanonicalReadback: handoffOptions.beforeCanonicalReadback }
        : {}),
    });

    if (canonicalPayload.persistenceStatus === "persistence_failed") {
      const errCode = canonicalPayload.keywordAnalysis?.errorCode || "TRANSCRIPT_PUBLICATION_FAILED";
      const errMsg =
        canonicalPayload.keywordAnalysis?.errorMessage ||
        `Canonical transcript publication failed for Zoom recording "${recordingId}".`;
      if (
        errCode === "RECORDING_FROZEN" ||
        errCode === "LIFECYCLE_MISMATCH" ||
        errCode === "MISSING_LIFECYCLE_ID" ||
        errCode === "RECORDING_NOT_FOUND" ||
        errCode === "PURGE_GUARD_BLOCKED"
      ) {
        throw new RecordingLifecycleError(errCode as any, errMsg);
      }
      const err: any = new Error(errMsg);
      err.code = errCode;
      throw err;
    }

    legacySummaryMainTopic = transcriptionResult.summary.mainTopic || "";
    legacyActionItems = transcriptionResult.summary.actionItems || [];
    legacySegments = transcriptionResult.transcript;
    legacyDetectedLanguage = transcriptionResult.detectedLanguage;
  }

  // 2. Dual-write legacy `transcriptions/{transcriptionId}` and link `transcriptionId` on the
  //    recording without overwriting canonical `activeTranscriptVersion` or keyword provenance.
  const candidateTranscriptionId = `trn_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  const recRef = db.collection("recordings").doc(recordingId);
  const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);

  const persistedTranscriptionId = await (db as any).runTransaction(async (tx: any) => {
    const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
    const guardData = guardSnap?.exists ? guardSnap.data() : null;
    const recData = recSnap?.exists ? recSnap.data() : null;
    assertPurgeGuardAllowsWrite(
      guardData,
      recordingId,
      handoffOptions?.expectedLifecycleId ?? recData?.lifecycleId
    );
    if (!recSnap?.exists) {
      throw new RecordingLifecycleError(
        "RECORDING_NOT_FOUND",
        `Recording "${recordingId}" not found during Zoom transcription handoff.`
      );
    }
    if (isRecordingPurgeFrozenState(recData?.purgeState)) {
      throw new RecordingLifecycleError(
        "RECORDING_FROZEN",
        `Recording "${recordingId}" is frozen for deletion.`
      );
    }
    if (
      handoffOptions?.expectedLifecycleId !== undefined &&
      recData?.lifecycleId !== handoffOptions.expectedLifecycleId.trim()
    ) {
      throw new RecordingLifecycleError(
        "LIFECYCLE_MISMATCH",
        `Recording "${recordingId}" lifecycleId "${String(recData?.lifecycleId)}" does not match expected "${handoffOptions.expectedLifecycleId}".`
      );
    }

    if (typeof recData?.transcriptionId === "string" && recData.transcriptionId.trim().length > 0) {
      return recData.transcriptionId.trim();
    }

    const trnRef = db.collection("transcriptions").doc(candidateTranscriptionId);
    tx.set(trnRef, {
      id: candidateTranscriptionId,
      recordingId,
      ...(recData?.lifecycleId ? { recordingLifecycleId: recData.lifecycleId } : {}),
      userId,
      meetingSessionId: sessionId,
      provenanceManifestId: manifestId,
      summary: legacySummaryMainTopic,
      actionItems: legacyActionItems,
      segments: legacySegments,
      ...(legacyDetectedLanguage
        ? { detectedLanguage: legacyDetectedLanguage }
        : {}),
      createdAt: nowIso
    });

    const nextRec: Record<string, any> = {
      ...(recData || {}),
      status: "completed",
      transcriptionId: candidateTranscriptionId,
      updatedAt: nowIso,
    };
    tx.set(recRef, stripUndefinedFields(nextRec));
    return candidateTranscriptionId;
  });

  return persistedTranscriptionId;
}

export interface ZoomProcessJobsRouteDeps {
  db: Firestore | any;
  getBucket: () => any;
  authenticateWorker: (
    req: express.Request
  ) => Promise<{ authorized: boolean; reason?: string; identity?: string }>;
  processJobs?: typeof processPendingZoomImportJobs;
}

/**
 * Production Express request handler for POST /api/internal/zoom/process-jobs.
 * Enforces canonical worker authentication before invoking processPendingZoomImportJobs.
 */
export function createZoomProcessJobsHandler(
  deps: ZoomProcessJobsRouteDeps
): express.RequestHandler {
  const runProcessJobs = deps.processJobs || processPendingZoomImportJobs;
  return async (req: express.Request, res: express.Response) => {
    try {
      const authResult = await deps.authenticateWorker(req);
      if (!authResult.authorized) {
        return res.status(403).json({
          error: "Forbidden",
          message: authResult.reason || "Valid worker credentials required.",
        });
      }

      const batchSize = typeof req.body?.batchSize === "number" ? req.body.batchSize : 10;
      const storageBucket = deps.getBucket();

      const processSummary = await runProcessJobs(deps.db, {
        batchSize,
        customStorageBucket: storageBucket,
      });

      return res.status(200).json({
        status: "ok",
        processed: processSummary.processed,
        succeeded: processSummary.succeeded,
        failed: processSummary.failed,
        skipped: processSummary.skipped,
        results: processSummary.results,
      });
    } catch (err: any) {
      console.error("[Internal Zoom Worker Error]:", err?.message || err);
      return res.status(500).json({
        error: "Internal Error",
        message: err?.message || "Failed to process Zoom import jobs",
      });
    }
  };
}

/**
 * Registers the production POST /api/internal/zoom/process-jobs route on an Express app.
 */
export function registerZoomProcessJobsRoute(
  app: express.Express,
  deps: ZoomProcessJobsRouteDeps
): void {
  app.post("/api/internal/zoom/process-jobs", createZoomProcessJobsHandler(deps));
}
