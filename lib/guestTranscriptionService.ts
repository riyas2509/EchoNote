/**
 * lib/guestTranscriptionService.ts
 *
 * Isolated server-side guest transcription session & quota enforcement service.
 *
 * Quota Identity & Window Rollover Policy:
 * - Quota Identity: Server-derived `ipHash = HMAC-SHA256(secret, "guest-ip:" + clientIp)`.
 *   Never trusts client-supplied identity, plan, duration, or usage values.
 *   Shared-Network Trade-Off: Multiple individuals behind a shared NAT/proxy IP share
 *   the same 15-minute / 24-hour aggregate allowance (does not claim individual identity).
 * - Per-Window Generation Accounting & Rollover Policy:
 *   Every reservation records `windowGeneration` (the allowance window in which it was
 *   created) and preserves that ownership through lease renewal, recovery-required
 *   transitions, late settlement, and release.
 *   When `nowMs >= windowExpiresAt`, the allowance rolls over to `currentWindowGeneration + 1`
 *   with `usedMinutes = 0` and `reservedMinutes = 0`, while any prior window with
 *   outstanding `reservedMinutes > 0` is archived under `archivedWindows[windowGeneration]`.
 *   Old-window settlements and releases fail closed (`GuestQuotaIntegrityError`) if the
 *   allowance document or target archive bucket is missing, preserving the session reservation.
 * - Bounded Archive Retention Policy:
 *   Archived buckets with `reservedMinutes > 0` (active or `recovery_required`) are NEVER
 *   pruned. Fully resolved archived buckets (`reservedMinutes === 0`) are capped at the
 *   most recent `MAX_RETAINED_RESOLVED_ARCHIVE_BUCKETS` (3) generations by `windowGeneration`
 *   descending so `guest_ip_allowances` documents stay bounded across arbitrary rollovers.
 */

import crypto from 'crypto';
import { PLAN_FEATURES } from '../config/planConfig.js';
import { computeBillableMinutes } from './transcriptionQuotaCoordinator.js';

export const GUEST_SESSIONS_COLLECTION = 'guest_transcription_sessions';
export const GUEST_IP_ALLOWANCES_COLLECTION = 'guest_ip_allowances';
export const GUEST_TOTAL_MINUTES_LIMIT = PLAN_FEATURES.guest.totalMinutesLimit; // 15
export const GUEST_MINUTES_PER_FILE_LIMIT = PLAN_FEATURES.guest.minutesPerFileLimit; // 5
export const GUEST_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const GUEST_ALLOWANCE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_MAX_GUEST_SESSIONS_PER_IP_WINDOW = 3;
export const GUEST_IN_FLIGHT_LEASE_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_GUEST_RESERVATION_LIFETIME_MS = 30 * 60 * 1000; // 30 minutes
export const GUEST_HEARTBEAT_INTERVAL_MS = 60 * 1000; // 1 minute
export const MIN_GUEST_PRODUCTION_SECRET_LENGTH = 32;
export const MAX_RETAINED_RESOLVED_ARCHIVE_BUCKETS = 3;

export class GuestQuotaIntegrityError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'GUEST_ALLOWANCE_NOT_FOUND'
      | 'GUEST_ARCHIVE_BUCKET_MISSING'
  ) {
    super(`[${code}] ${message}`);
    this.name = 'GuestQuotaIntegrityError';
  }
}

const DEV_EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

export function getGuestSigningSecret(): string {
  const configured =
    process.env.GUEST_SESSION_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    '';

  if (process.env.NODE_ENV === 'production') {
    if (!configured) {
      throw new Error(
        'GUEST_SESSION_SECRET (or SESSION_SECRET) must be configured in production.'
      );
    }
    if (configured.length < MIN_GUEST_PRODUCTION_SECRET_LENGTH) {
      throw new Error(
        `GUEST_SESSION_SECRET must be at least ${MIN_GUEST_PRODUCTION_SECRET_LENGTH} characters in production.`
      );
    }
    return configured;
  }

  return configured || DEV_EPHEMERAL_FALLBACK_SECRET;
}

export function validateGuestSigningSecretConfig(): void {
  void getGuestSigningSecret();
}

export function deriveGuestIpHash(clientIp: string): string {
  const normalized = (clientIp || 'unknown').trim().toLowerCase();
  return crypto
    .createHmac('sha256', getGuestSigningSecret())
    .update(`guest-ip:${normalized}`)
    .digest('hex')
    .slice(0, 32);
}

export interface GuestTokenPayload {
  sid: string;
  iat: number;
  exp: number;
}

export interface GuestInFlightEntry {
  operationId: string;
  reservedMinutes: number;
  windowGeneration: number;
  startedAt: number;
  expiresAt: number;
}

export interface GuestRecoveryEntry {
  recoveryOperationId: string;
  originalOperationId: string;
  reservedMinutes: number;
  windowGeneration: number;
  recoveryRequiredAt: number;
}

export interface GuestSessionRecord {
  guestSessionId: string;
  ipHash: string;
  usedMinutes: number;
  reservedMinutes: number;
  totalLimitMinutes: number;
  perFileLimitMinutes: number;
  inFlightHashes: Record<string, GuestInFlightEntry>;
  recoveryRequiredHashes?: Record<string, GuestRecoveryEntry>;
  completedHashes: Record<string, { billableMinutes: number; settledAt: string }>;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
}

export interface GuestWindowBucket {
  windowGeneration: number;
  windowStartMs: number;
  windowExpiresAt: number;
  usedMinutes: number;
  reservedMinutes: number;
}

export interface GuestIpAllowanceRecord {
  ipHash: string;
  currentWindowGeneration: number;
  sessionsIssued: number;
  usedMinutes: number;
  reservedMinutes: number;
  totalLimitMinutes: number;
  windowStartMs: number;
  windowExpiresAt: number;
  archivedWindows?: Record<string, GuestWindowBucket>;
  updatedAt: string;
}

export interface GuestUsageSnapshot {
  guestSessionId: string;
  usedMinutes: number;
  totalMinutes: number;
  remainingMinutes: number;
  minutesPerFileLimit: number;
}

export type CreateGuestSessionResult =
  | {
      ok: true;
      guestToken: string;
      usage: GuestUsageSnapshot;
    }
  | {
      ok: false;
      status: 429;
      code: 'GUEST_SESSION_RATE_LIMITED';
      message: string;
    };

export type GuestReserveResult =
  | {
      ok: true;
      operationId: string;
      billableMinutes: number;
      windowGeneration: number;
      guestSessionId: string;
    }
  | {
      ok: false;
      status: number;
      code:
        | 'INVALID_AUDIO_DURATION'
        | 'GUEST_SESSION_NOT_FOUND'
        | 'GUEST_SESSION_EXPIRED'
        | 'GUEST_FILE_LIMIT_EXCEEDED'
        | 'GUEST_DUPLICATE_IN_PROGRESS'
        | 'GUEST_RESERVATION_IN_RECOVERY'
        | 'GUEST_ALREADY_TRANSCRIBED'
        | 'GUEST_QUOTA_EXCEEDED'
        | 'GUEST_ALLOWANCE_NOT_FOUND';
      message: string;
      usedMinutes?: number;
      totalMinutes?: number;
      remainingMinutes?: number;
      minutesPerFileLimit?: number;
    };

export function signGuestSessionToken(
  guestSessionId: string,
  nowMs: number = Date.now(),
  ttlMs: number = GUEST_SESSION_TTL_MS
): string {
  const payload: GuestTokenPayload = {
    sid: guestSessionId,
    iat: nowMs,
    exp: nowMs + ttlMs,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getGuestSigningSecret())
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${sig}`;
}

export function verifyGuestSessionToken(
  token: string,
  nowMs: number = Date.now()
): GuestTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getGuestSigningSecret())
    .update(encodedPayload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as GuestTokenPayload;
    if (
      !parsed ||
      typeof parsed.sid !== 'string' ||
      !parsed.sid.startsWith('guest_') ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowMs
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function pruneArchivedWindows(
  archived: Record<string, GuestWindowBucket>,
  maxResolvedToKeep: number = MAX_RETAINED_RESOLVED_ARCHIVE_BUCKETS
): Record<string, GuestWindowBucket> {
  const result: Record<string, GuestWindowBucket> = {};
  const resolved: GuestWindowBucket[] = [];

  for (const [key, bucket] of Object.entries(archived || {})) {
    if (!bucket) continue;
    if (Number(bucket.reservedMinutes || 0) > 0) {
      // Never prune any bucket with outstanding in-flight or recovery-required reservations
      result[key] = bucket;
    } else {
      resolved.push({
        windowGeneration: bucket.windowGeneration,
        windowStartMs: bucket.windowStartMs,
        windowExpiresAt: bucket.windowExpiresAt,
        usedMinutes: Math.max(0, Number(bucket.usedMinutes || 0)),
        reservedMinutes: 0,
      });
    }
  }

  resolved.sort((a, b) => b.windowGeneration - a.windowGeneration);
  for (const bucket of resolved.slice(0, maxResolvedToKeep)) {
    result[String(bucket.windowGeneration)] = bucket;
  }

  return result;
}

function buildActiveOrRolledOverAllowance(
  existing: GuestIpAllowanceRecord | null,
  ipHash: string,
  nowMs: number,
  windowMs: number,
  nowIso: string
): GuestIpAllowanceRecord {
  if (!existing) {
    return {
      ipHash,
      currentWindowGeneration: 1,
      sessionsIssued: 0,
      usedMinutes: 0,
      reservedMinutes: 0,
      totalLimitMinutes: GUEST_TOTAL_MINUTES_LIMIT,
      windowStartMs: nowMs,
      windowExpiresAt: nowMs + windowMs,
      archivedWindows: {},
      updatedAt: nowIso,
    };
  }

  const isWindowActive =
    typeof existing.windowExpiresAt === 'number' && existing.windowExpiresAt > nowMs;
  if (isWindowActive) {
    return {
      ...existing,
      currentWindowGeneration: existing.currentWindowGeneration || 1,
      archivedWindows: { ...(existing.archivedWindows || {}) },
    };
  }

  // Roll over to a new window generation while preserving any prior window with outstanding reservations
  const prevGen = existing.currentWindowGeneration || 1;
  const archived = { ...(existing.archivedWindows || {}) };
  const prevReserved = Math.max(0, Number(existing.reservedMinutes || 0));
  if (prevReserved > 0) {
    archived[String(prevGen)] = {
      windowGeneration: prevGen,
      windowStartMs: existing.windowStartMs,
      windowExpiresAt: existing.windowExpiresAt,
      usedMinutes: Math.max(0, Number(existing.usedMinutes || 0)),
      reservedMinutes: prevReserved,
    };
  }

  return {
    ipHash,
    currentWindowGeneration: prevGen + 1,
    sessionsIssued: 0,
    usedMinutes: 0,
    reservedMinutes: 0,
    totalLimitMinutes: GUEST_TOTAL_MINUTES_LIMIT,
    windowStartMs: nowMs,
    windowExpiresAt: nowMs + windowMs,
    archivedWindows: pruneArchivedWindows(archived),
    updatedAt: nowIso,
  };
}

export class GuestTranscriptionService {
  constructor(private readonly db: any) {}

  async createSession(params: {
    clientIp?: string;
    maxSessionsPerIp?: number;
    windowMs?: number;
    nowMs?: number;
  } = {}): Promise<CreateGuestSessionResult> {
    const nowMs = params.nowMs ?? Date.now();
    const maxSessionsPerIp =
      params.maxSessionsPerIp ?? DEFAULT_MAX_GUEST_SESSIONS_PER_IP_WINDOW;
    const windowMs = params.windowMs ?? GUEST_ALLOWANCE_WINDOW_MS;
    const ipHash = deriveGuestIpHash(params.clientIp || 'unknown');
    const guestSessionId = `guest_${crypto.randomUUID().replace(/-/g, '')}`;
    const nowIso = new Date(nowMs).toISOString();

    const allowanceRef = this.db
      .collection(GUEST_IP_ALLOWANCES_COLLECTION)
      .doc(ipHash);
    const sessionRef = this.db
      .collection(GUEST_SESSIONS_COLLECTION)
      .doc(guestSessionId);

    return await this.db.runTransaction(
      async (tx: any): Promise<CreateGuestSessionResult> => {
        const allowanceSnap = await tx.get(allowanceRef);
        const existingAllowance = allowanceSnap.exists
          ? (allowanceSnap.data() as GuestIpAllowanceRecord)
          : null;

        const currentAllowance = buildActiveOrRolledOverAllowance(
          existingAllowance,
          ipHash,
          nowMs,
          windowMs,
          nowIso
        );

        if (currentAllowance.sessionsIssued >= maxSessionsPerIp) {
          return {
            ok: false,
            status: 429,
            code: 'GUEST_SESSION_RATE_LIMITED',
            message:
              'Guest session limit reached for this network. Please sign in to continue.',
          };
        }

        const nextAllowance: GuestIpAllowanceRecord = {
          ...currentAllowance,
          sessionsIssued: currentAllowance.sessionsIssued + 1,
          updatedAt: nowIso,
        };

        const sessionRecord: GuestSessionRecord = {
          guestSessionId,
          ipHash,
          usedMinutes: 0,
          reservedMinutes: 0,
          totalLimitMinutes: GUEST_TOTAL_MINUTES_LIMIT,
          perFileLimitMinutes: GUEST_MINUTES_PER_FILE_LIMIT,
          inFlightHashes: {},
          recoveryRequiredHashes: {},
          completedHashes: {},
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt: nowMs + GUEST_SESSION_TTL_MS,
        };

        tx.set(allowanceRef, nextAllowance);
        tx.set(sessionRef, sessionRecord);

        const guestToken = signGuestSessionToken(guestSessionId, nowMs);
        return {
          ok: true,
          guestToken,
          usage: {
            guestSessionId,
            usedMinutes: nextAllowance.usedMinutes,
            totalMinutes: GUEST_TOTAL_MINUTES_LIMIT,
            remainingMinutes: Math.max(
              0,
              GUEST_TOTAL_MINUTES_LIMIT - nextAllowance.usedMinutes
            ),
            minutesPerFileLimit: GUEST_MINUTES_PER_FILE_LIMIT,
          },
        };
      }
    );
  }

  async getSessionUsage(
    guestSessionId: string,
    nowMs: number = Date.now()
  ): Promise<GuestUsageSnapshot | null> {
    const snap = await this.db
      .collection(GUEST_SESSIONS_COLLECTION)
      .doc(guestSessionId)
      .get();
    if (!snap.exists) return null;
    const data = snap.data() as GuestSessionRecord;
    if (!data || (typeof data.expiresAt === 'number' && data.expiresAt <= nowMs)) {
      return null;
    }

    // Authoritative usage comes from the active allowance window (never fabricate 0/15 if missing)
    if (!data.ipHash) {
      throw new GuestQuotaIntegrityError(
        `Guest session '${guestSessionId}' is missing authoritative ipHash.`,
        'GUEST_ALLOWANCE_NOT_FOUND'
      );
    }

    const allowanceSnap = await this.db
      .collection(GUEST_IP_ALLOWANCES_COLLECTION)
      .doc(data.ipHash)
      .get();
    if (!allowanceSnap.exists) {
      throw new GuestQuotaIntegrityError(
        `Authoritative guest allowance document '${data.ipHash}' is missing.`,
        'GUEST_ALLOWANCE_NOT_FOUND'
      );
    }

    const allowance = allowanceSnap.data() as GuestIpAllowanceRecord;
    const isWindowActive =
      typeof allowance.windowExpiresAt === 'number' &&
      allowance.windowExpiresAt > nowMs;
    const used = isWindowActive ? Math.max(0, Number(allowance.usedMinutes || 0)) : 0;

    return {
      guestSessionId,
      usedMinutes: used,
      totalMinutes: GUEST_TOTAL_MINUTES_LIMIT,
      remainingMinutes: Math.max(0, GUEST_TOTAL_MINUTES_LIMIT - used),
      minutesPerFileLimit: GUEST_MINUTES_PER_FILE_LIMIT,
    };
  }

  async reserveGuestTranscription(params: {
    guestSessionId: string;
    contentHash: string;
    audioDurationSeconds: number;
    allowDuplicate?: boolean;
    leaseDurationMs?: number;
    windowMs?: number;
    nowMs?: number;
  }): Promise<GuestReserveResult> {
    const nowMs = params.nowMs ?? Date.now();
    const leaseMs = params.leaseDurationMs ?? GUEST_IN_FLIGHT_LEASE_MS;
    const windowMs = params.windowMs ?? GUEST_ALLOWANCE_WINDOW_MS;
    let billableMinutes: number;
    try {
      billableMinutes = computeBillableMinutes(params.audioDurationSeconds);
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_AUDIO_DURATION',
        message: 'Unable to determine valid audio duration.',
      };
    }

    if (billableMinutes > GUEST_MINUTES_PER_FILE_LIMIT) {
      return {
        ok: false,
        status: 403,
        code: 'GUEST_FILE_LIMIT_EXCEEDED',
        message: `Guest plan limit: ${GUEST_MINUTES_PER_FILE_LIMIT} minutes maximum per file.`,
        minutesPerFileLimit: GUEST_MINUTES_PER_FILE_LIMIT,
      };
    }

    const sessionRef = this.db
      .collection(GUEST_SESSIONS_COLLECTION)
      .doc(params.guestSessionId);
    const operationId = crypto.randomUUID();

    return await this.db.runTransaction(async (tx: any): Promise<GuestReserveResult> => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) {
        return {
          ok: false,
          status: 401,
          code: 'GUEST_SESSION_NOT_FOUND',
          message: 'Guest session is invalid or has expired.',
        };
      }

      const data = snap.data() as GuestSessionRecord;
      if (typeof data.expiresAt === 'number' && data.expiresAt <= nowMs) {
        return {
          ok: false,
          status: 401,
          code: 'GUEST_SESSION_EXPIRED',
          message: 'Guest session has expired.',
        };
      }

      const ipHash = data.ipHash;
      if (!ipHash) {
        return {
          ok: false,
          status: 500,
          code: 'GUEST_ALLOWANCE_NOT_FOUND',
          message: 'Guest session is missing authoritative allowance identity.',
        };
      }
      const allowanceRef = this.db
        .collection(GUEST_IP_ALLOWANCES_COLLECTION)
        .doc(ipHash);
      const allowanceSnap = await tx.get(allowanceRef);
      if (!allowanceSnap.exists) {
        return {
          ok: false,
          status: 500,
          code: 'GUEST_ALLOWANCE_NOT_FOUND',
          message: 'Authoritative guest allowance record is missing.',
        };
      }
      const existingAllowance = allowanceSnap.data() as GuestIpAllowanceRecord;

      const nowIso = new Date(nowMs).toISOString();
      const activeAllowance = buildActiveOrRolledOverAllowance(
        existingAllowance,
        ipHash,
        nowMs,
        windowMs,
        nowIso
      );

      const inFlight = { ...(data.inFlightHashes || {}) };
      const recoveryRequired = { ...(data.recoveryRequiredHashes || {}) };
      const completed = { ...(data.completedHashes || {}) };

      // Transition expired in-flight leases into recovery_required WITHOUT refunding reservedMinutes,
      // preserving the entry's original windowGeneration.
      let activeReserved = 0;
      for (const [hashKey, entry] of Object.entries(inFlight)) {
        if (!entry) {
          delete inFlight[hashKey];
          continue;
        }
        if (entry.expiresAt <= nowMs) {
          delete inFlight[hashKey];
          if (!recoveryRequired[hashKey]) {
            recoveryRequired[hashKey] = {
              recoveryOperationId: crypto.randomUUID(),
              originalOperationId: entry.operationId,
              reservedMinutes: Number(entry.reservedMinutes || 0),
              windowGeneration:
                typeof entry.windowGeneration === 'number'
                  ? entry.windowGeneration
                  : activeAllowance.currentWindowGeneration,
              recoveryRequiredAt: nowMs,
            };
          }
        } else {
          activeReserved += Number(entry.reservedMinutes || 0);
        }
      }

      let recoveryReserved = 0;
      for (const recEntry of Object.values(recoveryRequired)) {
        if (recEntry) {
          recoveryReserved += Number(recEntry.reservedMinutes || 0);
        }
      }
      const totalSessionHeldReserved = activeReserved + recoveryReserved;

      if (inFlight[params.contentHash]) {
        tx.update(sessionRef, {
          reservedMinutes: totalSessionHeldReserved,
          inFlightHashes: inFlight,
          recoveryRequiredHashes: recoveryRequired,
          updatedAt: nowIso,
        });
        return {
          ok: false,
          status: 409,
          code: 'GUEST_DUPLICATE_IN_PROGRESS',
          message: 'Transcription for this audio is already in progress.',
        };
      }

      if (recoveryRequired[params.contentHash]) {
        tx.update(sessionRef, {
          reservedMinutes: totalSessionHeldReserved,
          inFlightHashes: inFlight,
          recoveryRequiredHashes: recoveryRequired,
          updatedAt: nowIso,
        });
        return {
          ok: false,
          status: 409,
          code: 'GUEST_RESERVATION_IN_RECOVERY',
          message: 'Previous transcription attempt is awaiting recovery.',
        };
      }

      if (completed[params.contentHash] && !params.allowDuplicate) {
        return {
          ok: false,
          status: 409,
          code: 'GUEST_ALREADY_TRANSCRIBED',
          message: 'This audio has already been transcribed in the current guest session.',
        };
      }

      // Enforce authoritative 15-minute aggregate limit within the active window generation
      if (
        activeAllowance.usedMinutes + activeAllowance.reservedMinutes + billableMinutes >
        GUEST_TOTAL_MINUTES_LIMIT
      ) {
        return {
          ok: false,
          status: 402,
          code: 'GUEST_QUOTA_EXCEEDED',
          message: `Guest limit reached (${GUEST_TOTAL_MINUTES_LIMIT} minutes total). Sign in to continue.`,
          usedMinutes: activeAllowance.usedMinutes,
          totalMinutes: GUEST_TOTAL_MINUTES_LIMIT,
          remainingMinutes: Math.max(
            0,
            GUEST_TOTAL_MINUTES_LIMIT - activeAllowance.usedMinutes
          ),
        };
      }

      const assignedWindowGen = activeAllowance.currentWindowGeneration;
      inFlight[params.contentHash] = {
        operationId,
        reservedMinutes: billableMinutes,
        windowGeneration: assignedWindowGen,
        startedAt: nowMs,
        expiresAt: nowMs + leaseMs,
      };

      tx.set(allowanceRef, {
        ...activeAllowance,
        sessionsIssued: Math.max(1, activeAllowance.sessionsIssued),
        reservedMinutes: activeAllowance.reservedMinutes + billableMinutes,
        updatedAt: nowIso,
      });

      tx.update(sessionRef, {
        reservedMinutes: totalSessionHeldReserved + billableMinutes,
        inFlightHashes: inFlight,
        recoveryRequiredHashes: recoveryRequired,
        updatedAt: nowIso,
      });

      return {
        ok: true,
        operationId,
        billableMinutes,
        windowGeneration: assignedWindowGen,
        guestSessionId: params.guestSessionId,
      };
    });
  }

  async renewGuestTranscriptionLease(params: {
    guestSessionId: string;
    contentHash: string;
    operationId: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<{ renewed: boolean; expiresAt?: number; code?: string }> {
    const nowMs = params.nowMs ?? Date.now();
    const leaseMs = params.leaseDurationMs ?? GUEST_IN_FLIGHT_LEASE_MS;
    const sessionRef = this.db
      .collection(GUEST_SESSIONS_COLLECTION)
      .doc(params.guestSessionId);

    return await this.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) {
        return { renewed: false, code: 'GUEST_SESSION_NOT_FOUND' };
      }
      const data = snap.data() as GuestSessionRecord;
      const inFlight = { ...(data.inFlightHashes || {}) };
      const entry = inFlight[params.contentHash];

      if (!entry || entry.operationId !== params.operationId) {
        return { renewed: false, code: 'STALE_OPERATION' };
      }

      const startedAt = typeof entry.startedAt === 'number' ? entry.startedAt : nowMs;
      if (nowMs - startedAt >= MAX_GUEST_RESERVATION_LIFETIME_MS) {
        return { renewed: false, code: 'MAX_LIFETIME_EXCEEDED' };
      }

      const nextExpiresAt = Math.max(entry.expiresAt, nowMs + leaseMs);
      inFlight[params.contentHash] = {
        ...entry,
        expiresAt: nextExpiresAt,
      };

      tx.update(sessionRef, {
        inFlightHashes: inFlight,
        updatedAt: new Date(nowMs).toISOString(),
      });

      return { renewed: true, expiresAt: nextExpiresAt };
    });
  }

  async settleGuestTranscription(params: {
    guestSessionId: string;
    contentHash: string;
    operationId: string;
    nowMs?: number;
  }): Promise<GuestUsageSnapshot & { settled: boolean; settledWindowGeneration?: number; code?: string }> {
    const nowMs = params.nowMs ?? Date.now();
    const sessionRef = this.db
      .collection(GUEST_SESSIONS_COLLECTION)
      .doc(params.guestSessionId);

    return await this.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) {
        throw new Error('GUEST_SESSION_NOT_FOUND');
      }
      const data = snap.data() as GuestSessionRecord;
      const ipHash = data.ipHash || deriveGuestIpHash('unknown');
      const allowanceRef = this.db
        .collection(GUEST_IP_ALLOWANCES_COLLECTION)
        .doc(ipHash);
      const allowanceSnap = await tx.get(allowanceRef);
      const allowance = allowanceSnap.exists
        ? (allowanceSnap.data() as GuestIpAllowanceRecord)
        : null;

      const inFlight = { ...(data.inFlightHashes || {}) };
      const recoveryRequired = { ...(data.recoveryRequiredHashes || {}) };
      const completed = { ...(data.completedHashes || {}) };

      const entry = inFlight[params.contentHash];
      const recEntry = recoveryRequired[params.contentHash];

      let settledMinutes = 0;
      let targetWindowGen = allowance?.currentWindowGeneration || 1;

      if (entry && entry.operationId === params.operationId) {
        settledMinutes = Number(entry.reservedMinutes || 0);
        targetWindowGen =
          typeof entry.windowGeneration === 'number'
            ? entry.windowGeneration
            : targetWindowGen;
        delete inFlight[params.contentHash];
      } else if (recEntry && recEntry.originalOperationId === params.operationId) {
        settledMinutes = Number(recEntry.reservedMinutes || 0);
        targetWindowGen =
          typeof recEntry.windowGeneration === 'number'
            ? recEntry.windowGeneration
            : targetWindowGen;
        delete recoveryRequired[params.contentHash];
      } else {
        const activeUsed =
          allowance && allowance.windowExpiresAt > nowMs
            ? Math.max(0, Number(allowance.usedMinutes || 0))
            : 0;
        return {
          settled: false,
          code: 'STALE_OPERATION',
          guestSessionId: params.guestSessionId,
          usedMinutes: activeUsed,
          totalMinutes: GUEST_TOTAL_MINUTES_LIMIT,
          remainingMinutes: Math.max(0, GUEST_TOTAL_MINUTES_LIMIT - activeUsed),
          minutesPerFileLimit: GUEST_MINUTES_PER_FILE_LIMIT,
        };
      }

      let remainingSessionReserved = 0;
      for (const rem of Object.values(inFlight)) {
        if (rem) remainingSessionReserved += Number(rem.reservedMinutes || 0);
      }
      for (const rem of Object.values(recoveryRequired)) {
        if (rem) remainingSessionReserved += Number(rem.reservedMinutes || 0);
      }

      const nowIso = new Date(nowMs).toISOString();
      const newSessionUsed = Math.max(0, Number(data.usedMinutes || 0)) + settledMinutes;
      completed[params.contentHash] = {
        billableMinutes: settledMinutes,
        settledAt: nowIso,
      };

      let reportedUsedForActiveWindow = 0;

      if (!allowance) {
        throw new GuestQuotaIntegrityError(
          `Authoritative guest allowance document '${ipHash}' is missing during settlement.`,
          'GUEST_ALLOWANCE_NOT_FOUND'
        );
      }

      const archived = { ...(allowance.archivedWindows || {}) };
      const currentGen = allowance.currentWindowGeneration || 1;
      const isCurrentWindowStillActive =
        typeof allowance.windowExpiresAt === 'number' &&
        allowance.windowExpiresAt > nowMs;

      if (targetWindowGen === currentGen) {
        const nextUsed = Math.max(0, Number(allowance.usedMinutes || 0)) + settledMinutes;
        const nextReserved = Math.max(
          0,
          Number(allowance.reservedMinutes || 0) - settledMinutes
        );
        tx.update(allowanceRef, {
          usedMinutes: nextUsed,
          reservedMinutes: nextReserved,
          updatedAt: nowIso,
        });
        reportedUsedForActiveWindow = isCurrentWindowStillActive ? nextUsed : 0;
      } else {
        // Settle against the archived original window ONLY — fail closed if missing
        const origKey = String(targetWindowGen);
        const origBucket = archived[origKey];
        if (!origBucket) {
          throw new GuestQuotaIntegrityError(
            `Missing archived allowance bucket for window generation ${targetWindowGen}.`,
            'GUEST_ARCHIVE_BUCKET_MISSING'
          );
        }
        archived[origKey] = {
          ...origBucket,
          usedMinutes: Math.max(0, Number(origBucket.usedMinutes || 0)) + settledMinutes,
          reservedMinutes: Math.max(
            0,
            Number(origBucket.reservedMinutes || 0) - settledMinutes
          ),
        };
        tx.update(allowanceRef, {
          archivedWindows: pruneArchivedWindows(archived),
          updatedAt: nowIso,
        });
        reportedUsedForActiveWindow = isCurrentWindowStillActive
          ? Math.max(0, Number(allowance.usedMinutes || 0))
          : 0;
      }

      tx.update(sessionRef, {
        usedMinutes: newSessionUsed,
        reservedMinutes: remainingSessionReserved,
        inFlightHashes: inFlight,
        recoveryRequiredHashes: recoveryRequired,
        completedHashes: completed,
        updatedAt: nowIso,
      });

      return {
        settled: true,
        settledWindowGeneration: targetWindowGen,
        guestSessionId: params.guestSessionId,
        usedMinutes: reportedUsedForActiveWindow,
        totalMinutes: GUEST_TOTAL_MINUTES_LIMIT,
        remainingMinutes: Math.max(
          0,
          GUEST_TOTAL_MINUTES_LIMIT - reportedUsedForActiveWindow
        ),
        minutesPerFileLimit: GUEST_MINUTES_PER_FILE_LIMIT,
      };
    });
  }

  async releaseGuestTranscription(params: {
    guestSessionId: string;
    contentHash: string;
    operationId: string;
    nowMs?: number;
  }): Promise<void> {
    const nowMs = params.nowMs ?? Date.now();
    const sessionRef = this.db
      .collection(GUEST_SESSIONS_COLLECTION)
      .doc(params.guestSessionId);

    await this.db.runTransaction(async (tx: any): Promise<void> => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) return;
      const data = snap.data() as GuestSessionRecord;
      const ipHash = data.ipHash || deriveGuestIpHash('unknown');
      const allowanceRef = this.db
        .collection(GUEST_IP_ALLOWANCES_COLLECTION)
        .doc(ipHash);
      const allowanceSnap = await tx.get(allowanceRef);
      const allowance = allowanceSnap.exists
        ? (allowanceSnap.data() as GuestIpAllowanceRecord)
        : null;

      const inFlight = { ...(data.inFlightHashes || {}) };
      const recoveryRequired = { ...(data.recoveryRequiredHashes || {}) };
      const entry = inFlight[params.contentHash];

      if (!entry || entry.operationId !== params.operationId) return;

      const releasedMinutes = Number(entry.reservedMinutes || 0);
      const targetWindowGen =
        typeof entry.windowGeneration === 'number'
          ? entry.windowGeneration
          : allowance?.currentWindowGeneration || 1;

      delete inFlight[params.contentHash];
      let remainingSessionReserved = 0;
      for (const rem of Object.values(inFlight)) {
        if (rem) remainingSessionReserved += Number(rem.reservedMinutes || 0);
      }
      for (const rem of Object.values(recoveryRequired)) {
        if (rem) remainingSessionReserved += Number(rem.reservedMinutes || 0);
      }

      const nowIso = new Date(nowMs).toISOString();
      if (!allowance) {
        throw new GuestQuotaIntegrityError(
          `Authoritative guest allowance document '${ipHash}' is missing during release.`,
          'GUEST_ALLOWANCE_NOT_FOUND'
        );
      }

      const currentGen = allowance.currentWindowGeneration || 1;
      if (targetWindowGen === currentGen) {
        tx.update(allowanceRef, {
          reservedMinutes: Math.max(
            0,
            Number(allowance.reservedMinutes || 0) - releasedMinutes
          ),
          updatedAt: nowIso,
        });
      } else {
        // Release against the archived original window ONLY — fail closed if missing
        const archived = { ...(allowance.archivedWindows || {}) };
        const origKey = String(targetWindowGen);
        const origBucket = archived[origKey];
        if (!origBucket) {
          throw new GuestQuotaIntegrityError(
            `Missing archived allowance bucket for window generation ${targetWindowGen}.`,
            'GUEST_ARCHIVE_BUCKET_MISSING'
          );
        }
        archived[origKey] = {
          ...origBucket,
          reservedMinutes: Math.max(
            0,
            Number(origBucket.reservedMinutes || 0) - releasedMinutes
          ),
        };
        tx.update(allowanceRef, {
          archivedWindows: pruneArchivedWindows(archived),
          updatedAt: nowIso,
        });
      }

      tx.update(sessionRef, {
        reservedMinutes: remainingSessionReserved,
        inFlightHashes: inFlight,
        updatedAt: nowIso,
      });
    });
  }
}
