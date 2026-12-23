/**
 * ECHO NOTE — SEC-05: Authoritative Backend Telemetry Ingestion Service
 *
 * Implements strict server-side validation, metadata sanitization,
 * organization/team attribution verification, process-local rate limiting,
 * identity binding, and atomic idempotent Firestore persistence.
 */

import admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { LRUCache } from "lru-cache";
import { getAdminFirestore } from "./firebaseAdmin.ts";

// ============================================================================
// 1. CONSTANTS, ALLOWLISTS & TYPES
// ============================================================================

export const ALLOWED_EVENT_NAMES = [
  'SIGNUP_COMPLETED',
  'FIRST_APP_ENTRY',
  'ONBOARDING_VIEWED',
  'CAPTURE_STARTED',
  'AUDIO_UPLOADED',
  'RECORDING_STARTED',
  'TRANSCRIPTION_STARTED',
  'TRANSCRIPTION_COMPLETED',
  'INTELLIGENCE_ANALYSIS_STARTED',
  'INTELLIGENCE_ANALYSIS_COMPLETED',
  'DECISION_VIEWED',
  'DECISION_SAVED',
  'HISTORY_VIEWED',
  'DECISION_SEARCHED',
  'DECISION_RETRIEVED',
  'EXECUTION_ITEM_CREATED',
  'EXECUTION_ITEM_COMPLETED',
  'RETURN_SESSION',
  'UPGRADE_STARTED',
  'SUBSCRIPTION_STARTED',
  'FIRST_VALUE_REACHED'
] as const;

export type TelemetryEventName = typeof ALLOWED_EVENT_NAMES[number];

export const ALLOWED_EVENT_NAMES_SET = new Set<string>(ALLOWED_EVENT_NAMES);

export const ALLOWED_METADATA_KEYS = [
  'searchQueryLength',
  'searchQuery',
  'decisionCount',
  'actionCount',
  'taskCount',
  'fileName',
  'fileSize',
  'fileType',
  'timeToFirstValueSec',
  'segmentCount',
  'qualityScore',
  'sessionIndex',
  'daysSinceFirstSeen',
  'retrievalMatchCount',
  'durationMs',
  'step',
  'fileFormat',
  'source'
] as const;

export type AllowedMetadataKey = typeof ALLOWED_METADATA_KEYS[number];

export const ALLOWED_METADATA_KEYS_SET = new Set<string>(ALLOWED_METADATA_KEYS);

export const ALLOWED_ENTITY_TYPES = [
  'decision',
  'task',
  'recording',
  'search',
  'session',
  'subscription',
  'onboarding',
  'history'
] as const;

export type TelemetryEntityType = typeof ALLOWED_ENTITY_TYPES[number];

export const ALLOWED_ENTITY_TYPES_SET = new Set<string>(ALLOWED_ENTITY_TYPES);

export const MAX_METADATA_KEYS = 15;
export const MAX_METADATA_STRING_LENGTH = 64;
export const MAX_ID_LENGTH = 128;
export const CLIENT_EVENT_ID_REGEX = /^[a-zA-Z0-9_\-]{8,64}$/;
export const SESSION_ID_REGEX = /^[a-zA-Z0-9_\-:]+$/;
export const SAFE_ID_REGEX = /^[a-zA-Z0-9_\-]+$/;

export interface TrustedContext {
  uid: string;
  email?: string;
  plan?: string;
}

export interface RawTelemetryPayload {
  eventName?: any;
  clientEventId?: any;
  organizationId?: any;
  teamId?: any;
  plan?: any;
  source?: any;
  entityType?: any;
  entityId?: any;
  isHistorical?: any;
  sessionId?: any;
  metadata?: any;
  [key: string]: any;
}

export interface SanitizedMetadataResult {
  metadata: Record<string, string | number | boolean>;
  droppedKeyCount: number;
  invalidValueCount: number;
}

export interface ValidatedPayloadIntermediate {
  eventName: TelemetryEventName;
  clientEventId: string;
  rawOrgId: string | null;
  rawTeamId: string | null;
  plan: string;
  source: string | null;
  entityType: TelemetryEntityType | null;
  entityId: string | null;
  isHistorical: boolean;
  sessionId: string | null;
  metadata: Record<string, string | number | boolean>;
  droppedKeyCount: number;
  invalidValueCount: number;
}

export interface ValidatedTelemetryEvent {
  eventName: TelemetryEventName;
  userId: string;
  clientEventId: string;
  organizationId: string | null;
  teamId: string | null;
  plan: string;
  source: string | null;
  entityType: TelemetryEntityType | null;
  entityId: string | null;
  isHistorical: boolean;
  sessionId: string | null;
  metadata: Record<string, string | number | boolean>;
}

export type IngestionResult =
  | { status: 'SUCCESS'; eventId: string; timestampISO: string }
  | { status: 'IDEMPOTENT_DUPLICATE'; eventId: string }
  | { status: 'RATE_LIMIT_EXCEEDED'; retryAfterSeconds: number; message: string }
  | { status: 'INVALID_PAYLOAD'; message: string; details?: string }
  | { status: 'INTERNAL_ERROR'; message: string };

// ============================================================================
// 2. RATE LIMITING IMPLEMENTATION (Process-Local Sliding-Window LRU)
// ============================================================================

interface UserRateWindow {
  minuteTimestamps: number[];
  hourTimestamps: number[];
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  code?: 'RATE_LIMIT_EXCEEDED';
}

export class TelemetryRateLimiter {
  private cache: LRUCache<string, UserRateWindow>;
  public readonly maxPerMinute: number;
  public readonly maxPerHour: number;

  constructor(options?: {
    maxPerMinute?: number;
    maxPerHour?: number;
    maxUsers?: number;
    ttlMs?: number;
  }) {
    this.maxPerMinute = options?.maxPerMinute ?? 60;
    this.maxPerHour = options?.maxPerHour ?? 300;
    const maxUsers = options?.maxUsers ?? 10000;
    const ttlMs = options?.ttlMs ?? 3600 * 1000; // 1-hour entry TTL

    this.cache = new LRUCache<string, UserRateWindow>({
      max: maxUsers,
      ttl: ttlMs,
    });
  }

  public admit(uid: string, now: number = Date.now()): RateLimitResult {
    if (!uid) {
      return { allowed: false, retryAfterSeconds: 60, code: 'RATE_LIMIT_EXCEEDED' };
    }

    let windowData = this.cache.get(uid);
    if (!windowData) {
      windowData = {
        minuteTimestamps: [],
        hourTimestamps: [],
      };
      this.cache.set(uid, windowData);
    }

    // Purge timestamps older than 60 seconds
    const minuteThreshold = now - 60 * 1000;
    windowData.minuteTimestamps = windowData.minuteTimestamps.filter(t => t > minuteThreshold);

    // Purge timestamps older than 3600 seconds
    const hourThreshold = now - 3600 * 1000;
    windowData.hourTimestamps = windowData.hourTimestamps.filter(t => t > hourThreshold);

    // 1. Minute check
    if (windowData.minuteTimestamps.length >= this.maxPerMinute) {
      const oldestMinute = windowData.minuteTimestamps[0] || now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestMinute + 60000 - now) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        code: 'RATE_LIMIT_EXCEEDED',
      };
    }

    // 2. Hour check
    if (windowData.hourTimestamps.length >= this.maxPerHour) {
      const oldestHour = windowData.hourTimestamps[0] || now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestHour + 3600000 - now) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        code: 'RATE_LIMIT_EXCEEDED',
      };
    }

    // Admitted: record event timestamp
    windowData.minuteTimestamps.push(now);
    windowData.hourTimestamps.push(now);

    return { allowed: true, retryAfterSeconds: 0 };
  }

  public reset(): void {
    this.cache.clear();
  }

  public getUserCounts(uid: string, now: number = Date.now()): { minuteCount: number; hourCount: number } {
    const data = this.cache.get(uid);
    if (!data) return { minuteCount: 0, hourCount: 0 };
    const minuteThreshold = now - 60 * 1000;
    const hourThreshold = now - 3600 * 1000;
    return {
      minuteCount: data.minuteTimestamps.filter(t => t > minuteThreshold).length,
      hourCount: data.hourTimestamps.filter(t => t > hourThreshold).length,
    };
  }
}

// Canonical singleton rate limiter instance
export const telemetryRateLimiter = new TelemetryRateLimiter();

// ============================================================================
// 3. VALIDATION & SANITIZATION LOGIC
// ============================================================================

export function validateTrustedContext(context?: TrustedContext): { valid: boolean; reason?: string } {
  if (!context || typeof context !== 'object') {
    return { valid: false, reason: 'Missing or invalid authenticated user identity context' };
  }
  if (typeof context.uid !== 'string' || context.uid.trim().length === 0 || context.uid.length > MAX_ID_LENGTH) {
    return { valid: false, reason: 'Missing or invalid authenticated user identity: UID must be 1-128 chars' };
  }
  return { valid: true };
}

interface MetadataFieldDef {
  type: 'string' | 'number';
  maxLength?: number;
  min?: number;
  max?: number;
  integer?: boolean;
}

const METADATA_KEY_DEFINITIONS: Record<string, MetadataFieldDef> = {
  searchQueryLength: { type: 'number', min: 0, integer: true },
  searchQuery: { type: 'string', maxLength: 64 },
  decisionCount: { type: 'number', min: 0, integer: true },
  actionCount: { type: 'number', min: 0, integer: true },
  taskCount: { type: 'number', min: 0, integer: true },
  fileName: { type: 'string', maxLength: 64 },
  fileSize: { type: 'number', min: 0 },
  fileType: { type: 'string', maxLength: 64 },
  timeToFirstValueSec: { type: 'number', min: 0 },
  segmentCount: { type: 'number', min: 0, integer: true },
  qualityScore: { type: 'number', min: 0, max: 100 },
  sessionIndex: { type: 'number', min: 0, integer: true },
  daysSinceFirstSeen: { type: 'number', min: 0, integer: true },
  retrievalMatchCount: { type: 'number', min: 0, integer: true },
  durationMs: { type: 'number', min: 0 },
  step: { type: 'string', maxLength: 64 },
  fileFormat: { type: 'string', maxLength: 64 },
  source: { type: 'string', maxLength: 64 },
};

/**
 * Sanitizes metadata against the strict finite 18-key allowlist and typed definitions.
 * Drops unknown keys, nested objects, non-primitive values, oversized strings, and non-finite numbers.
 * Applies field-specific type, range, and length validation.
 */
export function sanitizeMetadata(
  rawMetadata: any,
  eventName: TelemetryEventName
): SanitizedMetadataResult {
  const result: Record<string, string | number | boolean> = {};
  let droppedKeyCount = 0;
  let invalidValueCount = 0;

  if (!rawMetadata || typeof rawMetadata !== 'object' || Array.isArray(rawMetadata)) {
    return { metadata: result, droppedKeyCount, invalidValueCount };
  }

  const entries = Object.entries(rawMetadata);
  let acceptedKeys = 0;

  for (const [key, val] of entries) {
    if (acceptedKeys >= MAX_METADATA_KEYS) {
      droppedKeyCount++;
      continue;
    }

    // Strict allowlist check: NO dynamic keys or regex patterns
    const def = METADATA_KEY_DEFINITIONS[key];
    if (!def) {
      droppedKeyCount++;
      continue;
    }

    // Reject null / undefined / object / array / function / symbol
    if (val === null || val === undefined || typeof val === 'object' || typeof val === 'function' || typeof val === 'symbol') {
      invalidValueCount++;
      continue;
    }

    // Type validation: string
    if (def.type === 'string') {
      if (typeof val !== 'string') {
        invalidValueCount++;
        continue;
      }
      const maxLen = def.maxLength ?? MAX_METADATA_STRING_LENGTH;
      if (val.length > maxLen) {
        invalidValueCount++;
        continue;
      }
      result[key] = val;
      acceptedKeys++;
      continue;
    }

    // Type validation: number
    if (def.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val) || Number.isNaN(val)) {
        invalidValueCount++;
        continue;
      }
      if (def.integer && !Number.isInteger(val)) {
        invalidValueCount++;
        continue;
      }
      if (def.min !== undefined && val < def.min) {
        invalidValueCount++;
        continue;
      }
      if (def.max !== undefined && val > def.max) {
        invalidValueCount++;
        continue;
      }
      result[key] = val;
      acceptedKeys++;
      continue;
    }

    // Fallback reject
    invalidValueCount++;
  }

  return { metadata: result, droppedKeyCount, invalidValueCount };
}

/**
 * Validates top-level telemetry payload fields against strict schema constraints.
 * Enforces allowlisted event names, clientEventId regex, bounded strings, and metadata sanitization.
 */
export function validateTelemetryPayload(
  raw: RawTelemetryPayload,
  trustedContext: TrustedContext
): { valid: boolean; error?: string; validated?: ValidatedPayloadIntermediate } {
  // 1. Event Name
  if (!raw.eventName || typeof raw.eventName !== 'string' || !ALLOWED_EVENT_NAMES_SET.has(raw.eventName)) {
    return { valid: false, error: `Invalid or unsupported eventName: '${String(raw?.eventName)}'` };
  }
  const eventName = raw.eventName as TelemetryEventName;

  // 2. Client Event ID for idempotency (required)
  if (!raw.clientEventId || typeof raw.clientEventId !== 'string' || !CLIENT_EVENT_ID_REGEX.test(raw.clientEventId)) {
    return { valid: false, error: "Missing or invalid 'clientEventId'. Expected alphanumeric string (8-64 chars)." };
  }
  const clientEventId = raw.clientEventId;

  // 3. Organization ID (raw string validation; authoritative verification follows)
  let rawOrgId: string | null = null;
  if (raw.organizationId !== undefined && raw.organizationId !== null) {
    if (typeof raw.organizationId === 'string' && raw.organizationId.trim().length > 0) {
      const trimmed = raw.organizationId.trim();
      if (trimmed.length <= MAX_ID_LENGTH && SAFE_ID_REGEX.test(trimmed)) {
        rawOrgId = trimmed;
      }
    }
  }

  // 4. Team ID (raw string validation; authoritative verification follows)
  let rawTeamId: string | null = null;
  if (raw.teamId !== undefined && raw.teamId !== null) {
    if (typeof raw.teamId === 'string' && raw.teamId.trim().length > 0) {
      const trimmed = raw.teamId.trim();
      if (trimmed.length <= MAX_ID_LENGTH && SAFE_ID_REGEX.test(trimmed)) {
        rawTeamId = trimmed;
      }
    }
  }

  // 5. Plan (authoritative from trustedContext, with safe fallback 'free'; never trust client plan)
  let plan = 'free';
  if (trustedContext.plan && typeof trustedContext.plan === 'string' && trustedContext.plan.trim().length > 0 && trustedContext.plan.length <= 32) {
    plan = trustedContext.plan.trim().toLowerCase();
  }

  // 6. Source
  let source: string | null = null;
  if (raw.source && typeof raw.source === 'string' && raw.source.length <= 64) {
    source = raw.source;
  }

  // 7. Entity Type
  let entityType: TelemetryEntityType | null = null;
  if (raw.entityType && typeof raw.entityType === 'string' && ALLOWED_ENTITY_TYPES_SET.has(raw.entityType)) {
    entityType = raw.entityType as TelemetryEntityType;
  }

  // 8. Entity ID
  let entityId: string | null = null;
  if (raw.entityId && typeof raw.entityId === 'string' && raw.entityId.length <= MAX_ID_LENGTH && SAFE_ID_REGEX.test(raw.entityId)) {
    entityId = raw.entityId;
  }

  // 9. Historical flag
  const isHistorical = Boolean(raw.isHistorical);

  // 10. Session ID
  let sessionId: string | null = null;
  if (raw.sessionId && typeof raw.sessionId === 'string' && raw.sessionId.length <= MAX_ID_LENGTH && SESSION_ID_REGEX.test(raw.sessionId)) {
    sessionId = raw.sessionId;
  }

  // 11. Metadata sanitization
  const { metadata, droppedKeyCount, invalidValueCount } = sanitizeMetadata(raw.metadata, eventName);

  return {
    valid: true,
    validated: {
      eventName,
      clientEventId,
      rawOrgId,
      rawTeamId,
      plan,
      source,
      entityType,
      entityId,
      isHistorical,
      sessionId,
      metadata,
      droppedKeyCount,
      invalidValueCount,
    },
  };
}

// ============================================================================
// 4. ORGANIZATION & TEAM ATTRIBUTION VERIFICATION
// ============================================================================

// Lightweight in-memory membership cache with 60s TTL to prevent read amplification
interface CachedOrgMembership {
  isValidMember: boolean;
  isSupervisor: boolean;
  memberTeamId?: string | null;
  cachedAt: number;
}

const orgMembershipCache = new LRUCache<string, CachedOrgMembership>({
  max: 5000,
  ttl: 60 * 1000, // 60 seconds
});

export function clearOrgMembershipCache(): void {
  orgMembershipCache.clear();
}

/**
 * Authoritatively verifies organization and team attribution against Firestore.
 * - Never trusts client-supplied organizationId or teamId.
 * - If organization membership is invalid or revoked, resets organizationId to null.
 * - If team is not in org or user not on team (and not supervisor), resets teamId to null.
 * - A teamId cannot survive if organizationId is null.
 */
export async function validateOrgAndTeamAttribution(
  firestoreDb: admin.firestore.Firestore,
  uid: string,
  rawOrgId: string | null,
  rawTeamId: string | null
): Promise<{ organizationId: string | null; teamId: string | null }> {
  if (!rawOrgId) {
    return { organizationId: null, teamId: null };
  }

  const cacheKey = `${uid}_${rawOrgId}`;
  let cached = orgMembershipCache.get(cacheKey);

  if (!cached) {
    try {
      const orgDoc = await firestoreDb.collection('organizations').doc(rawOrgId).get();
      if (!orgDoc.exists) {
        orgMembershipCache.set(cacheKey, { isValidMember: false, isSupervisor: false, cachedAt: Date.now() });
        return { organizationId: null, teamId: null };
      }

      const orgData = orgDoc.data() || {};
      const isOwner = orgData.ownerId === uid;

      if (isOwner) {
        cached = { isValidMember: true, isSupervisor: true, cachedAt: Date.now() };
        orgMembershipCache.set(cacheKey, cached);
      } else {
        let memberData: any = null;
        try {
          const directDoc1 = await firestoreDb.collection('orgMembers').doc(`${rawOrgId}_${uid}`).get();
          if (directDoc1.exists) {
            memberData = directDoc1.data();
          } else {
            const directDoc2 = await firestoreDb.collection('orgMembers').doc(`${uid}_${rawOrgId}`).get();
            if (directDoc2.exists) {
              memberData = directDoc2.data();
            }
          }
        } catch {
          // Direct doc lookup not available, fallback to query
        }

        if (!memberData) {
          const memberSnap = await firestoreDb
            .collection('orgMembers')
            .where('orgId', '==', rawOrgId)
            .where('userId', '==', uid)
            .where('status', '==', 'active')
            .limit(1)
            .get();

          if (!memberSnap.empty) {
            memberData = memberSnap.docs[0].data();
          }
        }

        if (!memberData || memberData.status !== 'active') {
          cached = { isValidMember: false, isSupervisor: false, cachedAt: Date.now() };
          orgMembershipCache.set(cacheKey, cached);
        } else {
          const role = String(memberData.role || '').toLowerCase();
          const isSupervisor =
            role === 'owner' ||
            role === 'org_admin' ||
            role === 'admin' ||
            role === 'super_admin';
          cached = {
            isValidMember: true,
            isSupervisor,
            memberTeamId: memberData.teamId || null,
            cachedAt: Date.now(),
          };
          orgMembershipCache.set(cacheKey, cached);
        }
      }
    } catch {
      // On Firestore error, fail safe to null attribution rather than corrupting tenant data
      return { organizationId: null, teamId: null };
    }
  }

  if (!cached || !cached.isValidMember) {
    return { organizationId: null, teamId: null };
  }

  const validatedOrgId = rawOrgId;

  // Validate Team Attribution if requested
  if (!rawTeamId) {
    return { organizationId: validatedOrgId, teamId: null };
  }

  try {
    const teamDoc = await firestoreDb.collection('teams').doc(rawTeamId).get();
    if (!teamDoc.exists) {
      return { organizationId: validatedOrgId, teamId: null };
    }

    const teamData = teamDoc.data() || {};
    // Team must strictly belong to the verified organization
    if (teamData.orgId !== validatedOrgId) {
      return { organizationId: validatedOrgId, teamId: null };
    }

    // User must be authorized for this team (verified supervisor OR verified member of this team)
    const isTeamMember =
      cached.memberTeamId === rawTeamId ||
      (Array.isArray(teamData.memberIds) && teamData.memberIds.includes(uid)) ||
      (Array.isArray(teamData.members) && teamData.members.includes(uid));

    const isAuthorizedForTeam = cached.isSupervisor || isTeamMember;
    if (!isAuthorizedForTeam) {
      return { organizationId: validatedOrgId, teamId: null };
    }

    return { organizationId: validatedOrgId, teamId: rawTeamId };
  } catch {
    return { organizationId: validatedOrgId, teamId: null };
  }
}

// ============================================================================
// 5. ATOMIC IDEMPOTENT PERSISTENCE
// ============================================================================

export function buildTelemetryDocId(uid: string, clientEventId: string): string {
  return `pe_${uid}_${clientEventId}`;
}

/**
 * Persists validated telemetry event using Admin SDK atomic create().
 * Fails gracefully with IDEMPOTENT_DUPLICATE if the document already exists.
 */
export async function persistTelemetryEvent(
  firestoreDb: admin.firestore.Firestore,
  event: ValidatedTelemetryEvent,
  nowIso: string = new Date().toISOString()
): Promise<IngestionResult> {
  const docId = buildTelemetryDocId(event.userId, event.clientEventId);
  const docRef = firestoreDb.collection('productEvents').doc(docId);

  const documentData = {
    eventName: event.eventName,
    userId: event.userId, // Overwritten by trusted context
    organizationId: event.organizationId,
    teamId: event.teamId,
    plan: event.plan,
    source: event.source,
    entityType: event.entityType,
    entityId: event.entityId,
    isHistorical: event.isHistorical,
    sessionId: event.sessionId,
    metadata: event.metadata,
    clientEventId: event.clientEventId,
    createdAt: FieldValue.serverTimestamp(),
    timestampISO: nowIso,
  };

  try {
    await docRef.create(documentData);
    return {
      status: 'SUCCESS',
      eventId: docId,
      timestampISO: nowIso,
    };
  } catch (err: any) {
    // Robust detection of ALREADY_EXISTS (gRPC code 6 / 'already-exists')
    const isAlreadyExists =
      err?.code === 6 ||
      err?.code === 'already-exists' ||
      String(err?.message || '').includes('ALREADY_EXISTS') ||
      String(err?.details || '').includes('already exists');

    if (isAlreadyExists) {
      return {
        status: 'IDEMPOTENT_DUPLICATE',
        eventId: docId,
      };
    }

    return {
      status: 'INTERNAL_ERROR',
      message: 'Failed to persist telemetry event to database',
    };
  }
}

// ============================================================================
// 6. MAIN SERVICE ORCHESTRATOR
// ============================================================================

/**
 * Public service entry point to validate, rate-limit, sanitize, and persist a telemetry event.
 */
export async function ingestTelemetryEvent(
  rawPayload: RawTelemetryPayload,
  trustedContext: TrustedContext,
  customDb?: admin.firestore.Firestore
): Promise<IngestionResult> {
  // 1. Verify trusted identity
  const contextCheck = validateTrustedContext(trustedContext);
  if (!contextCheck.valid) {
    return {
      status: 'INVALID_PAYLOAD',
      message: contextCheck.reason || 'Missing or invalid authenticated user identity',
    };
  }

  const authenticatedUid = trustedContext.uid;

  // 2. Check rate limit
  const rateCheck = telemetryRateLimiter.admit(authenticatedUid);
  if (!rateCheck.allowed) {
    return {
      status: 'RATE_LIMIT_EXCEEDED',
      retryAfterSeconds: rateCheck.retryAfterSeconds,
      message: 'Telemetry ingestion rate limit exceeded. Please retry later.',
    };
  }

  // 3. Validate schema and metadata
  const payloadCheck = validateTelemetryPayload(rawPayload, trustedContext);
  if (!payloadCheck.valid || !payloadCheck.validated) {
    return {
      status: 'INVALID_PAYLOAD',
      message: payloadCheck.error || 'Invalid telemetry payload',
    };
  }

  const validated = payloadCheck.validated;
  const firestoreDb = customDb || getAdminFirestore();

  // 4. Verify organization and team attribution
  const { organizationId, teamId } = await validateOrgAndTeamAttribution(
    firestoreDb,
    authenticatedUid,
    validated.rawOrgId,
    validated.rawTeamId
  );

  // 5. Construct authoritative event
  const authoritativeEvent: ValidatedTelemetryEvent = {
    eventName: validated.eventName,
    userId: authenticatedUid, // Overwrite client userId
    clientEventId: validated.clientEventId,
    organizationId,
    teamId,
    plan: validated.plan,
    source: validated.source,
    entityType: validated.entityType,
    entityId: validated.entityId,
    isHistorical: validated.isHistorical,
    sessionId: validated.sessionId,
    metadata: validated.metadata,
  };

  // 6. Persist with atomic create
  return await persistTelemetryEvent(firestoreDb, authoritativeEvent);
}
