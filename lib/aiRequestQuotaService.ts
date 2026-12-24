/**
 * lib/aiRequestQuotaService.ts
 *
 * Server-authoritative AI Request Quota (`thinkingLimit` / `aiRequestLimit`) and
 * Manual audio entitlement enforcement (`Free` = manual uploads only, `Paid` = manual uploads + automated integrations).
 *
 * Security & Accounting Invariants:
 * 1. Never trusts client-supplied plan names, usage totals, limits, or entitlement flags.
 * 2. Subscription Entitlement Policy (grounded in `middleware/billingFulfillment.ts` and
 *    `server.ts` Razorpay webhooks):
 *    - Paid plans (`pro`, `team`, `enterprise`) require a valid `subscriptionId` referencing
 *      an existing `subscriptions/{subscriptionId}` document with `status === 'active'` and
 *      a valid non-expired period end (`currentEndTimestamp` / `currentPeriodEnd`).
 *    - Known inactive statuses (`cancelled`, `canceled`, `expired`, `halted`, `unpaid`,
 *      `past_due`, `suspended`, `paused`, `inactive`) and expired periods resolve to `free`.
 *    - Missing `subscriptionId`, missing `subscriptions/{id}` document, missing/unknown
 *      status, or malformed expiry timestamps fail closed with a structured error (never fail-open).
 * 3. Atomic Monthly & Top-Up Reservations:
 *    - Monthly quota uses `aiRequestReservedCount` against `PLAN_FEATURES[effectivePlan].thinkingLimit`.
 *    - Top-up quota uses `aiTopupReservedCount` against `thinkingTopupBalance`.
 *    - Both counters are validated as finite, non-negative integers; malformed/negative
 *      counters fail closed (`AiQuotaIntegrityError` / `AI_QUOTA_STATE_INCONSISTENT`).
 * 4. Fail-Closed Settlement & Release:
 *    - `settleAiRequest` and `releaseAiRequest` require both user and reservation documents,
 *      enforce `operationId` fencing (with idempotent handling for matching retries), and
 *      never silently clamp or mask corrupt counters.
 */

import crypto from 'crypto';
import { PLAN_FEATURES } from '../config/planConfig.js';
import type { SubscriptionTier } from '../types.js';

export const USERS_COLLECTION = 'users';
export const SUBSCRIPTIONS_COLLECTION = 'subscriptions';
export const AI_REQUEST_RESERVATIONS_COLLECTION = 'ai_request_reservations';
export const AI_RESERVATION_LEASE_MS = 5 * 60 * 1000;

const PAID_PLANS = new Set<SubscriptionTier>(['pro', 'team', 'enterprise']);
const INVALID_SUBSCRIPTION_STATUSES = new Set([
  'cancelled',
  'canceled',
  'expired',
  'halted',
  'unpaid',
  'past_due',
  'suspended',
  'paused',
  'inactive',
]);

const DEFINITIVE_AI_NON_EXECUTION_CODES = new Set([
  'MISSING_INPUT_DATA',
  'INVALID_AI_INPUT',
  'INVALID_TRANSCRIPT',
  'INVALID_REQUEST_PAYLOAD',
]);

export function isConfirmedAiNonExecutionError(err: any): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err.definitiveNonExecution === true) return true;
  return typeof err.code === 'string' && DEFINITIVE_AI_NON_EXECUTION_CODES.has(err.code);
}

export class AiQuotaIntegrityError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'AI_USER_NOT_FOUND'
      | 'AI_RESERVATION_NOT_FOUND'
      | 'AI_RESERVATION_USER_MISMATCH'
      | 'AI_RESERVATION_STATE_INVALID'
      | 'AI_QUOTA_STATE_INCONSISTENT'
  ) {
    super(`[${code}] ${message}`);
    this.name = 'AiQuotaIntegrityError';
  }
}

export interface AuthoritativeEntitlement {
  userId: string;
  rawPlan: string;
  effectivePlan: SubscriptionTier;
  manualTranscriptionAllowed: boolean;
  automatedIngestionAllowed: boolean;
  thinkingLimit: number | 'unlimited';
  subscriptionStatus?: string;
  downgradedDueToSubscription?: boolean;
}

export type ResolveEntitlementResult =
  | { ok: true; entitlement: AuthoritativeEntitlement }
  | { ok: false; status: number; code: string; message: string };

export type ManualEntitlementCheckResult =
  | { allowed: true; entitlement: AuthoritativeEntitlement }
  | { allowed: false; status: number; code: string; message: string };

export type ReserveAiRequestResult =
  | {
      ok: true;
      reservationId: string;
      operationId: string;
      alreadySettled: boolean;
      source?: 'monthly' | 'topup';
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      used?: number;
      limit?: number | 'unlimited';
      topupBalance?: number;
    };

function isNonNegativeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && Number.isInteger(val) && val >= 0;
}

function parseOptionalTimestampMs(raw: unknown): {
  present: boolean;
  valid: boolean;
  ms: number | null;
} {
  if (raw === undefined || raw === null || raw === '') {
    return { present: false, valid: true, ms: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return { present: true, valid: false, ms: null };
    }
    return { present: true, valid: true, ms: raw < 1e12 ? raw * 1000 : raw };
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      return { present: true, valid: false, ms: null };
    }
    return { present: true, valid: true, ms };
  }
  if (typeof (raw as any).toMillis === 'function') {
    const ms = (raw as any).toMillis();
    if (!Number.isFinite(ms)) {
      return { present: true, valid: false, ms: null };
    }
    return { present: true, valid: true, ms };
  }
  return { present: true, valid: false, ms: null };
}

function evaluateEffectivePlanFromUserData(
  userData: Record<string, any>,
  subData: Record<string, any> | null,
  hasSubscriptionId: boolean,
  nowMs: number = Date.now()
): {
  ok: true;
  rawPlan: string;
  effectivePlan: SubscriptionTier;
  subscriptionStatus?: string;
  downgradedDueToSubscription: boolean;
} | {
  ok: false;
  status: number;
  code: string;
  message: string;
} {
  if (
    userData.disabled === true ||
    userData.accountStatus === 'closed' ||
    userData.accountStatus === 'suspended'
  ) {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_SUSPENDED',
      message: 'Your account is suspended or closed.',
    };
  }

  const rawPlan = String(userData.plan || 'free').trim().toLowerCase();
  if (!PAID_PLANS.has(rawPlan as SubscriptionTier)) {
    return {
      ok: true,
      rawPlan,
      effectivePlan: 'free',
      downgradedDueToSubscription: false,
    };
  }

  // Paid plan requires an authoritative subscription document with valid status and period-end
  if (!hasSubscriptionId) {
    return {
      ok: false,
      status: 403,
      code: 'SUBSCRIPTION_ENTITLEMENT_INVALID',
      message: 'Paid plan requires a valid active subscription.',
    };
  }

  if (!subData) {
    return {
      ok: false,
      status: 403,
      code: 'SUBSCRIPTION_NOT_FOUND',
      message: 'Referenced subscription record could not be verified.',
    };
  }

  const subStatusRaw = subData.status;
  const subStatus =
    typeof subStatusRaw === 'string' ? subStatusRaw.trim().toLowerCase() : '';

  if (!subStatus) {
    return {
      ok: false,
      status: 403,
      code: 'SUBSCRIPTION_STATUS_INVALID',
      message: 'Subscription status is missing.',
    };
  }

  if (INVALID_SUBSCRIPTION_STATUSES.has(subStatus)) {
    return {
      ok: true,
      rawPlan,
      effectivePlan: 'free',
      subscriptionStatus: subStatus,
      downgradedDueToSubscription: true,
    };
  }

  if (subStatus !== 'active') {
    return {
      ok: false,
      status: 403,
      code: 'SUBSCRIPTION_STATUS_INVALID',
      message: `Unrecognized subscription status: ${subStatus}.`,
    };
  }

  // Prefer authoritative subscription document period-end fields; never silently fall back
  // to stale profile dates or treat missing/null expiry as unlimited validity.
  const rawExpiry =
    subData.currentEndTimestamp ??
    subData.current_end ??
    subData.currentPeriodEnd;

  const parsedExpiry = parseOptionalTimestampMs(rawExpiry);
  if (!parsedExpiry.present || !parsedExpiry.valid || parsedExpiry.ms === null) {
    return {
      ok: false,
      status: 403,
      code: 'SUBSCRIPTION_EXPIRY_INVALID',
      message: !parsedExpiry.present
        ? 'Active subscription is missing an authoritative period-end timestamp.'
        : 'Subscription expiration timestamp is malformed.',
    };
  }

  if (parsedExpiry.ms <= nowMs) {
    return {
      ok: true,
      rawPlan,
      effectivePlan: 'free',
      subscriptionStatus: 'expired',
      downgradedDueToSubscription: true,
    };
  }

  return {
    ok: true,
    rawPlan,
    effectivePlan: rawPlan as SubscriptionTier,
    subscriptionStatus: subStatus,
    downgradedDueToSubscription: false,
  };
}

export async function resolveAuthoritativeUserEntitlement(
  db: any,
  userId: string,
  nowMs: number = Date.now()
): Promise<ResolveEntitlementResult> {
  if (!userId || typeof userId !== 'string') {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHENTICATED',
      message: 'Authentication required.',
    };
  }

  const userSnap = await db.collection(USERS_COLLECTION).doc(userId).get();
  if (!userSnap.exists) {
    return {
      ok: false,
      status: 403,
      code: 'USER_PROFILE_NOT_FOUND',
      message: 'User profile not found.',
    };
  }

  const userData = (userSnap.data() || {}) as Record<string, any>;
  const subId =
    typeof userData.subscriptionId === 'string' ? userData.subscriptionId.trim() : '';
  const hasSubscriptionId = subId.length > 0;

  let subData: Record<string, any> | null = null;
  if (hasSubscriptionId) {
    const subSnap = await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subId).get();
    if (subSnap.exists) {
      subData = (subSnap.data() || {}) as Record<string, any>;
    }
  }

  const evalRes = evaluateEffectivePlanFromUserData(
    userData,
    subData,
    hasSubscriptionId,
    nowMs
  );
  if (evalRes.ok === false) {
    const errRes = evalRes as Extract<typeof evalRes, { ok: false }>;
    return {
      ok: false,
      status: errRes.status,
      code: errRes.code,
      message: errRes.message,
    };
  }

  const effectivePlan = evalRes.effectivePlan;
  // Free accounts may upload audio manually. Automated provider ingestion is paid-only.
  // Unknown/guest raw plan labels do not inherit the Free manual-upload entitlement.
  const manualTranscriptionAllowed = evalRes.rawPlan === 'free' || PAID_PLANS.has(effectivePlan);
  const automatedIngestionAllowed = PAID_PLANS.has(effectivePlan);
  const thinkingLimit = PLAN_FEATURES[effectivePlan].thinkingLimit;

  return {
    ok: true,
    entitlement: {
      userId,
      rawPlan: evalRes.rawPlan,
      effectivePlan,
      manualTranscriptionAllowed,
      automatedIngestionAllowed,
      thinkingLimit,
      subscriptionStatus: evalRes.subscriptionStatus,
      downgradedDueToSubscription: evalRes.downgradedDueToSubscription,
    },
  };
}


export async function assertAutomatedIngestionAllowed(
  db: any,
  userId: string
): Promise<ManualEntitlementCheckResult> {
  const entRes = await resolveAuthoritativeUserEntitlement(db, userId);
  if (entRes.ok === false) {
    const failure = entRes as Extract<typeof entRes, { ok: false }>;
    return {
      allowed: false,
      status: failure.status,
      code: failure.code,
      message: failure.message,
    };
  }

  if (!entRes.entitlement.automatedIngestionAllowed) {
    return {
      allowed: false,
      status: 403,
      code: 'PAID_INTEGRATION_REQUIRED',
      message: 'Google Drive and Zoom automated ingestion require an active paid plan (Pro, Team, or Enterprise). Free plan supports manual audio-file uploads.',
    };
  }

  return {
    allowed: true,
    entitlement: entRes.entitlement,
  };
}

export async function assertManualTranscriptionAllowed(
  db: any,
  userId: string
): Promise<ManualEntitlementCheckResult> {
  const entRes = await resolveAuthoritativeUserEntitlement(db, userId);
  if (entRes.ok === false) {
    const failure = entRes as Extract<typeof entRes, { ok: false }>;
    return {
      allowed: false,
      status: failure.status,
      code: failure.code,
      message: failure.message,
    };
  }

  if (!entRes.entitlement.manualTranscriptionAllowed) {
    return {
      allowed: false,
      status: 403,
      code: 'MANUAL_TRANSCRIPTION_NOT_ALLOWED',
      message:
        'Manual audio uploads are available on the Free, Pro, Team, and Enterprise plans. Guest sessions do not include persistent manual uploads.',
    };
  }

  return {
    allowed: true,
    entitlement: entRes.entitlement,
  };
}

export function buildLegacyAiReservationId(userId: string, idempotencyKey: string): string {
  const cleanIdem = idempotencyKey
    .trim()
    .replace(/[^a-zA-Z0-9_.-]/g, '_')
    .slice(0, 96);
  return `ai_${userId}_${cleanIdem}`;
}

export function buildScopedAiReservationId(
  userId: string,
  featureName: string,
  idempotencyKey: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([userId, featureName.trim(), idempotencyKey.trim()]))
    .digest('hex');
  return `ai_v2_${digest}`;
}

export class AiRequestQuotaService {
  constructor(private readonly db: any) {}

  async reserveAiRequest(params: {
    userId: string;
    featureName: string;
    idempotencyKey?: string;
    nowMs?: number;
  }): Promise<ReserveAiRequestResult> {
    const nowMs = params.nowMs ?? Date.now();
    const rawIdem =
      typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim()
        ? params.idempotencyKey.trim()
        : null;
    const normalizedFeature =
      typeof params.featureName === 'string' ? params.featureName.trim() : '';
    const reservationId = rawIdem
      ? buildScopedAiReservationId(params.userId, normalizedFeature, rawIdem)
      : `ai_${params.userId}_${crypto.randomUUID()}`;
    const legacyReservationId = rawIdem
      ? buildLegacyAiReservationId(params.userId, rawIdem)
      : null;
    const operationId = crypto.randomUUID();

    const userRef = this.db.collection(USERS_COLLECTION).doc(params.userId);
    const resRef = this.db
      .collection(AI_REQUEST_RESERVATIONS_COLLECTION)
      .doc(reservationId);
    const legacyResRef =
      legacyReservationId && legacyReservationId !== reservationId
        ? this.db
            .collection(AI_REQUEST_RESERVATIONS_COLLECTION)
            .doc(legacyReservationId)
        : null;

    return await this.db.runTransaction(
      async (tx: any): Promise<ReserveAiRequestResult> => {
        const userSnap = await tx.get(userRef);
        const resSnap = await tx.get(resRef);
        const legacyResSnap = legacyResRef ? await tx.get(legacyResRef) : null;

        if (!userSnap.exists) {
          return {
            ok: false,
            status: 403,
            code: 'USER_PROFILE_NOT_FOUND',
            message: 'User profile not found.',
          };
        }

        const userData = (userSnap.data() || {}) as Record<string, any>;
        const subId =
          typeof userData.subscriptionId === 'string' ? userData.subscriptionId.trim() : '';
        const hasSubscriptionId = subId.length > 0;
        let subData: Record<string, any> | null = null;
        if (hasSubscriptionId) {
          const subRef = this.db.collection(SUBSCRIPTIONS_COLLECTION).doc(subId);
          const subSnap = await tx.get(subRef);
          if (subSnap.exists) {
            subData = (subSnap.data() || {}) as Record<string, any>;
          }
        }

        const evaluateExistingReservation = (
          existingRes: Record<string, any>,
          existingId: string
        ): ReserveAiRequestResult | null => {
          if (existingRes.userId !== params.userId) {
            return {
              ok: false,
              status: 403,
              code: 'FORBIDDEN_RESERVATION',
              message: 'Reservation belongs to another user.',
            };
          }
          if (existingRes.status === 'settled') {
            return {
              ok: true,
              reservationId: existingId,
              operationId: existingRes.operationId || operationId,
              alreadySettled: true,
              source: existingRes.source,
            };
          }
          if (existingRes.status === 'recovery_required') {
            return {
              ok: false,
              status: 409,
              code: 'AI_RESERVATION_RECOVERY_REQUIRED',
              message: 'Previous AI request had an uncertain outcome and is awaiting reconciliation.',
            };
          }
          if (existingRes.status === 'reserved') {
            if (typeof existingRes.expiresAt === 'number' && existingRes.expiresAt > nowMs) {
              return {
                ok: false,
                status: 409,
                code: 'AI_REQUEST_IN_PROGRESS',
                message: 'This AI request is already in progress.',
              };
            }
            // Expired lease: preserve uncertain execution and counter contribution; never overwrite or auto-refund
            return {
              ok: false,
              status: 409,
              code: 'AI_RESERVATION_EXPIRED_UNCERTAIN',
              message: 'Previous AI request lease expired with uncertain outcome; reservation preserved.',
            };
          }
          return null;
        };

        if (resSnap.exists) {
          const existingOutcome = evaluateExistingReservation(resSnap.data() || {}, reservationId);
          if (existingOutcome) {
            return existingOutcome;
          }
        } else if (legacyResSnap && legacyResSnap.exists && legacyReservationId) {
          const legacyData = legacyResSnap.data() || {};
          const legacyFeature =
            typeof legacyData.featureName === 'string' ? legacyData.featureName.trim() : '';
          if (!legacyFeature || legacyFeature === normalizedFeature) {
            const legacyOutcome = evaluateExistingReservation(legacyData, legacyReservationId);
            if (legacyOutcome) {
              return legacyOutcome;
            }
          }
        }

        const evalRes = evaluateEffectivePlanFromUserData(
          userData,
          subData,
          hasSubscriptionId,
          nowMs
        );
        if (evalRes.ok === false) {
          const errRes = evalRes as Extract<typeof evalRes, { ok: false }>;
          return {
            ok: false,
            status: errRes.status,
            code: errRes.code,
            message: errRes.message,
          };
        }

        const effectivePlan = evalRes.effectivePlan;
        const limit = PLAN_FEATURES[effectivePlan].thinkingLimit;

        const rawMonthlyUsed =
          userData.monthlyThinkingUsed !== undefined
            ? userData.monthlyThinkingUsed
            : userData.thinkingUsed !== undefined
              ? userData.thinkingUsed
              : 0;
        const rawTopup =
          userData.thinkingTopupBalance !== undefined ? userData.thinkingTopupBalance : 0;
        const rawMonthlyReserved =
          userData.aiRequestReservedCount !== undefined ? userData.aiRequestReservedCount : 0;
        const rawTopupReserved =
          userData.aiTopupReservedCount !== undefined ? userData.aiTopupReservedCount : 0;

        if (
          !isNonNegativeInt(rawMonthlyUsed) ||
          !isNonNegativeInt(rawTopup) ||
          !isNonNegativeInt(rawMonthlyReserved) ||
          !isNonNegativeInt(rawTopupReserved)
        ) {
          return {
            ok: false,
            status: 409,
            code: 'AI_QUOTA_STATE_INCONSISTENT',
            message: 'AI usage counters are in an inconsistent state.',
          };
        }

        let source: 'monthly' | 'topup' = 'monthly';
        if (limit !== 'unlimited') {
          const effectiveMonthlyUsed = rawMonthlyUsed + rawMonthlyReserved;
          const availableTopup = rawTopup - rawTopupReserved;
          if (effectiveMonthlyUsed < limit) {
            source = 'monthly';
          } else if (availableTopup >= 1) {
            source = 'topup';
          } else {
            return {
              ok: false,
              status: 402,
              code: 'AI_REQUEST_LIMIT_EXCEEDED',
              message: `AI request limit reached (${rawMonthlyUsed}/${limit}). Please upgrade your plan or top up AI requests.`,
              used: rawMonthlyUsed,
              limit,
              topupBalance: Math.max(0, availableTopup),
            };
          }
        }

        const nowIso = new Date(nowMs).toISOString();
        tx.set(resRef, {
          reservationId,
          userId: params.userId,
          featureName: params.featureName,
          operationId,
          source,
          status: 'reserved',
          expiresAt: nowMs + AI_RESERVATION_LEASE_MS,
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        if (source === 'topup') {
          tx.update(userRef, {
            aiTopupReservedCount: rawTopupReserved + 1,
          });
        } else {
          tx.update(userRef, {
            aiRequestReservedCount: rawMonthlyReserved + 1,
          });
        }

        return {
          ok: true,
          reservationId,
          operationId,
          alreadySettled: false,
          source,
        };
      }
    );
  }

  async settleAiRequest(params: {
    userId: string;
    reservationId: string;
    operationId: string;
    nowMs?: number;
  }): Promise<{ settled: true; alreadySettled: boolean }> {
    const nowMs = params.nowMs ?? Date.now();
    const userRef = this.db.collection(USERS_COLLECTION).doc(params.userId);
    const resRef = this.db
      .collection(AI_REQUEST_RESERVATIONS_COLLECTION)
      .doc(params.reservationId);

    return await this.db.runTransaction(async (tx: any) => {
      const userSnap = await tx.get(userRef);
      const resSnap = await tx.get(resRef);

      if (!userSnap.exists) {
        throw new AiQuotaIntegrityError(
          `User document '${params.userId}' not found during AI settlement.`,
          'AI_USER_NOT_FOUND'
        );
      }
      if (!resSnap.exists) {
        throw new AiQuotaIntegrityError(
          `AI reservation '${params.reservationId}' not found during settlement.`,
          'AI_RESERVATION_NOT_FOUND'
        );
      }

      const resData = resSnap.data() || {};
      if (resData.userId !== params.userId) {
        throw new AiQuotaIntegrityError(
          `AI reservation '${params.reservationId}' belongs to another user.`,
          'AI_RESERVATION_USER_MISMATCH'
        );
      }

      if (resData.status === 'settled' && resData.operationId === params.operationId) {
        return { settled: true, alreadySettled: true };
      }

      if (resData.status !== 'reserved' || resData.operationId !== params.operationId) {
        throw new AiQuotaIntegrityError(
          `AI reservation '${params.reservationId}' cannot be settled (status=${resData.status}).`,
          'AI_RESERVATION_STATE_INVALID'
        );
      }

      const userData = userSnap.data() || {};
      const nowIso = new Date(nowMs).toISOString();

      if (resData.source === 'topup') {
        const rawTopupReserved = userData.aiTopupReservedCount;
        const rawTopup = userData.thinkingTopupBalance;
        if (
          !isNonNegativeInt(rawTopupReserved) ||
          rawTopupReserved < 1 ||
          !isNonNegativeInt(rawTopup) ||
          rawTopup < 1
        ) {
          throw new AiQuotaIntegrityError(
            'Top-up reservation or balance counter is invalid during settlement.',
            'AI_QUOTA_STATE_INCONSISTENT'
          );
        }
        tx.update(userRef, {
          aiTopupReservedCount: rawTopupReserved - 1,
          thinkingTopupBalance: rawTopup - 1,
        });
      } else {
        const rawMonthlyReserved = userData.aiRequestReservedCount;
        const rawMonthlyUsed =
          userData.monthlyThinkingUsed !== undefined
            ? userData.monthlyThinkingUsed
            : userData.thinkingUsed !== undefined
              ? userData.thinkingUsed
              : 0;
        const rawTotalUsed =
          userData.thinkingUsed !== undefined ? userData.thinkingUsed : rawMonthlyUsed;

        if (
          !isNonNegativeInt(rawMonthlyReserved) ||
          rawMonthlyReserved < 1 ||
          !isNonNegativeInt(rawMonthlyUsed) ||
          !isNonNegativeInt(rawTotalUsed)
        ) {
          throw new AiQuotaIntegrityError(
            'Monthly AI reservation or usage counter is invalid during settlement.',
            'AI_QUOTA_STATE_INCONSISTENT'
          );
        }
        tx.update(userRef, {
          aiRequestReservedCount: rawMonthlyReserved - 1,
          monthlyThinkingUsed: rawMonthlyUsed + 1,
          thinkingUsed: rawTotalUsed + 1,
        });
      }

      tx.update(resRef, {
        status: 'settled',
        settledAt: nowIso,
        updatedAt: nowIso,
      });

      return { settled: true, alreadySettled: false };
    });
  }

  async releaseAiRequest(params: {
    userId: string;
    reservationId: string;
    operationId: string;
    reason?: string;
    nowMs?: number;
  }): Promise<{ released: true; alreadyReleased: boolean }> {
    const nowMs = params.nowMs ?? Date.now();
    const userRef = this.db.collection(USERS_COLLECTION).doc(params.userId);
    const resRef = this.db
      .collection(AI_REQUEST_RESERVATIONS_COLLECTION)
      .doc(params.reservationId);

    return await this.db.runTransaction(async (tx: any) => {
      const userSnap = await tx.get(userRef);
      const resSnap = await tx.get(resRef);

      if (!userSnap.exists) {
        throw new AiQuotaIntegrityError(
          `User document '${params.userId}' not found during AI release.`,
          'AI_USER_NOT_FOUND'
        );
      }
      if (!resSnap.exists) {
        throw new AiQuotaIntegrityError(
          `AI reservation '${params.reservationId}' not found during release.`,
          'AI_RESERVATION_NOT_FOUND'
        );
      }

      const resData = resSnap.data() || {};
      if (resData.userId !== params.userId) {
        throw new AiQuotaIntegrityError(
          `AI reservation '${params.reservationId}' belongs to another user.`,
          'AI_RESERVATION_USER_MISMATCH'
        );
      }

      if (resData.status === 'released' && resData.operationId === params.operationId) {
        return { released: true, alreadyReleased: true };
      }

      if (resData.status !== 'reserved' || resData.operationId !== params.operationId) {
        throw new AiQuotaIntegrityError(
          `AI reservation '${params.reservationId}' cannot be released (status=${resData.status}).`,
          'AI_RESERVATION_STATE_INVALID'
        );
      }

      const userData = userSnap.data() || {};
      const nowIso = new Date(nowMs).toISOString();

      if (resData.source === 'topup') {
        const rawTopupReserved = userData.aiTopupReservedCount;
        if (!isNonNegativeInt(rawTopupReserved) || rawTopupReserved < 1) {
          throw new AiQuotaIntegrityError(
            'Top-up reservation counter is invalid during release.',
            'AI_QUOTA_STATE_INCONSISTENT'
          );
        }
        tx.update(userRef, {
          aiTopupReservedCount: rawTopupReserved - 1,
        });
      } else {
        const rawMonthlyReserved = userData.aiRequestReservedCount;
        if (!isNonNegativeInt(rawMonthlyReserved) || rawMonthlyReserved < 1) {
          throw new AiQuotaIntegrityError(
            'Monthly AI reservation counter is invalid during release.',
            'AI_QUOTA_STATE_INCONSISTENT'
          );
        }
        tx.update(userRef, {
          aiRequestReservedCount: rawMonthlyReserved - 1,
        });
      }

      tx.update(resRef, {
        status: 'released',
        releaseReason: params.reason || 'released',
        releasedAt: nowIso,
        updatedAt: nowIso,
      });

      return { released: true, alreadyReleased: false };
    });
  }

  async markAiReservationRecoveryRequired(params: {
    userId: string;
    reservationId: string;
    operationId: string;
    reason?: string;
    nowMs?: number;
  }): Promise<void> {
    const nowMs = params.nowMs ?? Date.now();
    const resRef = this.db
      .collection(AI_REQUEST_RESERVATIONS_COLLECTION)
      .doc(params.reservationId);

    await this.db.runTransaction(async (tx: any) => {
      const resSnap = await tx.get(resRef);
      if (!resSnap.exists) return;
      const resData = resSnap.data() || {};
      if (
        resData.userId !== params.userId ||
        resData.status !== 'reserved' ||
        resData.operationId !== params.operationId
      ) {
        return;
      }
      const nowIso = new Date(nowMs).toISOString();
      // Preserve reserved counter on userRef; only record reconciliation metadata on reservation doc
      tx.update(resRef, {
        status: 'recovery_required',
        recoveryReason: params.reason || 'ambiguous_provider_failure',
        recoveryRequiredAt: nowIso,
        updatedAt: nowIso,
      });
    });
  }
}

export function getAiRequestQuotaService(db: any): AiRequestQuotaService {
  return new AiRequestQuotaService(db);
}

export function createExecuteMeteredAiEndpoint(aiRequestQuotaService: AiRequestQuotaService) {
  return async function executeMeteredAiEndpoint<T>(
    req: any,
    res: any,
    userId: string,
    featureName: string,
    fn: () => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false; handled: true }> {
    const reserveRes = await aiRequestQuotaService.reserveAiRequest({
      userId,
      featureName,
      idempotencyKey: typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined,
    });
    if (reserveRes.ok === false) {
      const failure = reserveRes as Extract<typeof reserveRes, { ok: false }>;
      res.status(failure.status).json({
        error: failure.code,
        code: failure.code,
        message: failure.message,
        used: failure.used,
        limit: failure.limit,
        topupBalance: failure.topupBalance,
      });
      return { ok: false, handled: true };
    }
    if (reserveRes.alreadySettled) {
      res.status(409).json({
        error: 'AI_REQUEST_ALREADY_SETTLED',
        code: 'AI_REQUEST_ALREADY_SETTLED',
        message: 'This idempotent AI request has already been completed and settled.',
      });
      return { ok: false, handled: true };
    }
    // 1. Execute AI provider; release ONLY on confirmed non-execution failure.
    // Ambiguous failures (timeouts, connection resets, lost responses, unknown errors)
    // preserve the reservation and its reserved counter for reconciliation.
    let value: T;
    try {
      value = await fn();
    } catch (providerErr: any) {
      if (isConfirmedAiNonExecutionError(providerErr)) {
        await aiRequestQuotaService
          .releaseAiRequest({
            userId,
            reservationId: reserveRes.reservationId,
            operationId: reserveRes.operationId,
            reason: providerErr?.code || providerErr?.message,
          })
          .catch(() => {});
      } else {
        await aiRequestQuotaService
          .markAiReservationRecoveryRequired({
            userId,
            reservationId: reserveRes.reservationId,
            operationId: reserveRes.operationId,
            reason: providerErr?.code || 'ambiguous_provider_error',
          })
          .catch(() => {});
        console.error(
          '[AiRequestQuota] Ambiguous provider failure; reservation preserved for reconciliation:',
          {
            reservationId: reserveRes.reservationId,
            operationId: reserveRes.operationId,
            userId,
            code: providerErr?.code || 'AMBIGUOUS_PROVIDER_ERROR',
          }
        );
      }
      throw providerErr;
    }

    // 2. Settle quota outside the provider-failure catch block; never release after successful inference
    try {
      await aiRequestQuotaService.settleAiRequest({
        userId,
        reservationId: reserveRes.reservationId,
        operationId: reserveRes.operationId,
      });
    } catch (settleErr: any) {
      const failureCode =
        settleErr instanceof AiQuotaIntegrityError
          ? settleErr.code
          : settleErr?.code || 'AI_SETTLEMENT_FAILED';
      console.error(
        '[AiRequestQuota] Settlement failed after successful inference; reservation preserved:',
        {
          reservationId: reserveRes.reservationId,
          operationId: reserveRes.operationId,
          userId,
          code: failureCode,
        }
      );
      res.status(500).json({
        error: 'AI_QUOTA_SETTLEMENT_FAILED',
        code: failureCode,
        message: 'AI request could not be finalized due to a quota accounting error.',
        reservationId: reserveRes.reservationId,
      });
      return { ok: false, handled: true };
    }

    return { ok: true, value };
  };
}
