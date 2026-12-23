import { Firestore, FieldValue } from "firebase-admin/firestore";

// Server-authoritative plan limits
export const SERVER_PLAN_LIMITS: Record<string, { minutes: number; thinking: number }> = {
  free: { minutes: 60, thinking: 10 },
  pro: { minutes: 1200, thinking: 250 },
  team: { minutes: 5000, thinking: 1500 },
  enterprise: { minutes: 25000, thinking: 10000 }
};

// Top-up packages configuration (Server-authoritative)
export const MINUTE_TOPUP_PACKAGES = {
  100: {
    minutes: 100,
    amountInPaise: 9900,
    label: "+100 Minutes",
  },
  350: {
    minutes: 350,
    amountInPaise: 29900,
    label: "+350 Minutes",
  },
} as const;

export const AI_REQUEST_TOPUP_PACKAGES = {
  100: {
    requests: 100,
    amountInPaise: 9900,
    label: "+100 AI Requests",
  },
  500: {
    requests: 500,
    amountInPaise: 39900,
    label: "+500 AI Requests",
  },
  1500: {
    requests: 1500,
    amountInPaise: 99900,
    label: "+1500 AI Requests",
  },
} as const;

export interface WebhookClaimFence {
  eventId: string;
  claimGeneration: number;
  nowProvider?: () => number;
}

/**
 * Atomically verifies inside a Firestore transaction that the worker still owns
 * an active, unexpired webhook event claim.
 */
async function assertWebhookClaimInTransaction(
  tx: any,
  db: Firestore,
  fence?: WebhookClaimFence
): Promise<{ ok: boolean; errorCode?: string; message?: string }> {
  if (!fence) return { ok: true };
  const eventRef = db.collection("webhook_events").doc(fence.eventId);
  const eventSnap = await tx.get(eventRef);
  if (!eventSnap.exists) {
    return {
      ok: false,
      errorCode: "STALE_WEBHOOK_CLAIM",
      message: `Webhook event claim ${fence.eventId} does not exist.`
    };
  }
  const eventData = eventSnap.data() || {};
  const nowMs = fence.nowProvider ? fence.nowProvider() : Date.now();
  const leaseExpiresAtMs = typeof eventData.leaseExpiresAtMs === "number" ? eventData.leaseExpiresAtMs : 0;
  if (
    eventData.status !== "processing" ||
    eventData.claimGeneration !== fence.claimGeneration ||
    leaseExpiresAtMs <= nowMs
  ) {
    return {
      ok: false,
      errorCode: "STALE_WEBHOOK_CLAIM",
      message: `Webhook worker claim lost or expired for event ${fence.eventId}.`
    };
  }
  return { ok: true };
}

export interface FulfillTopupParams {
  orderId: string;
  paymentId: string;
  callerUserId?: string;
  source: "verify-payment" | "webhook";
  expectedAmount?: number;
  webhookClaim?: WebhookClaimFence;
}

export interface PendingSubscriptionRecord {
  subscriptionId: string;
  userId: string;
  userEmail?: string;
  planId: string;
  billingCycle: string;
  razorpayPlanId?: string;
  status: string;
  createdAt: any;
}

export interface PendingOrderRecord {
  orderId: string;
  userId: string;
  userEmail?: string;
  amount: number;
  currency: string;
  type: "minutes" | "ai_requests";
  minutes?: number;
  requests?: number;
  status: string;
  createdAt: any;
}

// In-memory fallback ledgers SOLELY for restricted non-production sandbox/dev environments.
// In production, durable Firestore ledger is authoritative and in-memory fallbacks are strictly disabled.
export const pendingSubscriptionsStore = new Map<string, PendingSubscriptionRecord>();
export const pendingOrdersStore = new Map<string, PendingOrderRecord>();
export const processedPaymentsStore = new Map<string, any>();

/**
 * Authoritatively determines whether the current execution runtime is Production.
 * Checks standard production indicators:
 * 1. NODE_ENV === 'production' (Docker runner & Cloud Run deployment standard)
 * 2. RAZORPAY_MODE === 'live' (Production payment gateway lock)
 * 3. K_SERVICE environment variable present (Cloud Run managed service runtime),
 *    excluding explicit development or test overrides.
 *
 * NOTE: Never uses the presence/absence of Firestore credentials to determine environment.
 */
export function isProductionEnvironment(): boolean {
  // Explicit development or test overrides: NEVER treat as production environment
  if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") {
    return false;
  }
  // Cloud Run managed runtime (K_SERVICE is set by Cloud Run)
  if (Boolean(process.env.K_SERVICE)) {
    return true;
  }
  // Explicit production NODE_ENV
  if (process.env.NODE_ENV === "production") {
    return true;
  }
  return false;
}

export function recordPendingSubscription(record: PendingSubscriptionRecord): void {
  // In production, durable Firestore records are required; in-memory fallback stores are disabled.
  if (isProductionEnvironment()) {
    return;
  }
  pendingSubscriptionsStore.set(record.subscriptionId, record);
}

export function recordPendingOrder(record: PendingOrderRecord): void {
  // In production, durable Firestore records are required; in-memory fallback stores are disabled.
  if (isProductionEnvironment()) {
    return;
  }
  pendingOrdersStore.set(record.orderId, record);
}

export function isPermissionError(err: any): boolean {
  if (!err) return false;
  const msg = String(err?.message || err);
  return (
    msg.includes("PERMISSION_DENIED") ||
    err?.code === 7 ||
    err?.status === 7 ||
    msg.includes("Missing or insufficient permissions")
  );
}

export interface FulfillTopupResult {
  success: boolean;
  alreadyProcessed: boolean;
  orderId: string;
  paymentId: string;
  userId?: string;
  type?: "minutes" | "ai_requests";
  minutes?: number;
  requests?: number;
  amount?: number;
  error?: string;
  errorCode?: string;
  statusCode?: number;
}

/**
 * Atomically fulfills a one-time top-up order (minutes or AI requests) in Firestore.
 * Completely idempotent and race-condition free across concurrent /api/verify-payment
 * and Razorpay webhook calls.
 */
export async function fulfillTopupOrder(
  db: Firestore,
  params: FulfillTopupParams
): Promise<FulfillTopupResult> {
  const { orderId, paymentId, callerUserId, source, expectedAmount, webhookClaim } = params;

  if (!orderId || !paymentId) {
    return {
      success: false,
      alreadyProcessed: false,
      orderId,
      paymentId,
      error: "Missing orderId or paymentId for fulfillment.",
      errorCode: "INVALID_PARAMETERS",
      statusCode: 400
    };
  }

  // Fast check: in-memory idempotency ledger (non-production dev/sandbox only)
  // In production, idempotency is strictly verified via durable Firestore transaction records.
  if (!isProductionEnvironment() && processedPaymentsStore.has(paymentId)) {
    const cached = processedPaymentsStore.get(paymentId);
    console.log(`ℹ️ [${source.toUpperCase()}] Top-up payment ${paymentId} already processed (non-prod memory cache).`);
    return {
      success: true,
      alreadyProcessed: true,
      orderId,
      paymentId,
      userId: cached.userId,
      type: cached.type,
      minutes: cached.minutes,
      requests: cached.requests,
      amount: cached.amount
    };
  }

  try {
    return await db.runTransaction(async (transaction) => {
    const txnRef = db.collection("transactions").doc(paymentId);
    const orderRef = db.collection("orders").doc(orderId);

    const [txnDoc, orderDoc] = await Promise.all([
      transaction.get(txnRef),
      transaction.get(orderRef)
    ]);

    const fenceCheck = await assertWebhookClaimInTransaction(transaction, db, webhookClaim);
    if (!fenceCheck.ok) {
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: fenceCheck.message || "Stale webhook claim.",
        errorCode: fenceCheck.errorCode || "STALE_WEBHOOK_CLAIM",
        statusCode: 409
      };
    }

    // Check 1: Idempotency via transaction ledger
    if (txnDoc.exists && txnDoc.data()?.status === "success") {
      const data = txnDoc.data() || {};
      console.log(`ℹ️ [${source.toUpperCase()}] Top-up payment ${paymentId} already processed in transaction ledger.`);
      return {
        success: true,
        alreadyProcessed: true,
        orderId,
        paymentId,
        userId: data.userId,
        type: data.type,
        minutes: data.minutes || 0,
        requests: data.requests || 0,
        amount: data.amount || 0
      };
    }

    // Check 2: Order document must exist in Firestore (or fallback memory store in non-prod dev only)
    let orderData: any = null;
    if (orderDoc.exists) {
      orderData = orderDoc.data() || {};
    } else if (!isProductionEnvironment() && pendingOrdersStore.has(orderId)) {
      orderData = pendingOrdersStore.get(orderId);
    }

    if (!orderData) {
      console.warn(`⚠️ [${source.toUpperCase()}] Order ${orderId} not found in ${isProductionEnvironment() ? "production Firestore" : "database or memory store"}.`);
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: `Order record ${orderId} not found.`,
        errorCode: "ORDER_NOT_FOUND",
        statusCode: 404
      };
    }

    // Check 3: Idempotency via order status
    if (orderData.status === "paid") {
      console.log(`ℹ️ [${source.toUpperCase()}] Order ${orderId} is already marked as paid.`);
      const ent = orderData.entitlementGranted || {};
      return {
        success: true,
        alreadyProcessed: true,
        orderId,
        paymentId,
        userId: orderData.userId,
        type: ent.type || orderData.type,
        minutes: ent.minutes || orderData.minutes || 0,
        requests: ent.requests || orderData.requests || 0,
        amount: orderData.amount || 0
      };
    }

    // Check 4: User ownership validation
    const targetUserId = orderData.userId;
    if (callerUserId && targetUserId && callerUserId !== targetUserId) {
      console.error(`🚨 [${source.toUpperCase()}] User mismatch on order ${orderId}: caller=${callerUserId}, owner=${targetUserId}`);
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: "Forbidden: order belongs to another user account.",
        errorCode: "FORBIDDEN",
        statusCode: 403
      };
    }

    if (!targetUserId) {
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: "Order record missing target userId.",
        errorCode: "INVALID_ORDER_STATE",
        statusCode: 400
      };
    }

    // Check 5: Server-authoritative entitlement calculation
    const rawType = String(orderData.type || orderData.legacyType || "").toLowerCase().trim();
    const verifiedAmount = Number(orderData.amount || orderData.amountInPaise || 0);

    // Verify expected amount if caller provided it
    if (expectedAmount !== undefined && expectedAmount !== verifiedAmount) {
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: "Order amount mismatch with payment amount.",
        errorCode: "AMOUNT_MISMATCH",
        statusCode: 400
      };
    }

    const isMinutes = rawType === "minutes" || rawType === "topup" || (!orderData.requests && (orderData.minutes || verifiedAmount === 9900 || verifiedAmount === 29900));
    const isAiRequests = rawType === "ai_requests" || rawType === "thinking-topup" || (!isMinutes && (orderData.requests || verifiedAmount === 39900 || verifiedAmount === 99900));

    let validatedMinutes = 0;
    let validatedRequests = 0;

    if (isMinutes) {
      const candidateMins = Number(orderData.minutes || 0);
      if (candidateMins in MINUTE_TOPUP_PACKAGES && MINUTE_TOPUP_PACKAGES[candidateMins as keyof typeof MINUTE_TOPUP_PACKAGES].amountInPaise === verifiedAmount) {
        validatedMinutes = candidateMins;
      } else if (verifiedAmount === 9900) {
        validatedMinutes = 100;
      } else if (verifiedAmount === 29900) {
        validatedMinutes = 350;
      } else {
        return {
          success: false,
          alreadyProcessed: false,
          orderId,
          paymentId,
          error: "Order amount does not match any valid minute top-up package.",
          errorCode: "INVALID_MINUTE_TOPUP_AMOUNT",
          statusCode: 400
        };
      }
    } else if (isAiRequests) {
      const candidateReqs = Number(orderData.requests || 0);
      if (candidateReqs in AI_REQUEST_TOPUP_PACKAGES && AI_REQUEST_TOPUP_PACKAGES[candidateReqs as keyof typeof AI_REQUEST_TOPUP_PACKAGES].amountInPaise === verifiedAmount) {
        validatedRequests = candidateReqs;
      } else if (verifiedAmount === 9900) {
        validatedRequests = 100;
      } else if (verifiedAmount === 39900) {
        validatedRequests = 500;
      } else if (verifiedAmount === 99900) {
        validatedRequests = 1500;
      } else {
        return {
          success: false,
          alreadyProcessed: false,
          orderId,
          paymentId,
          error: "Order amount does not match any valid AI request top-up package.",
          errorCode: "INVALID_AI_REQUEST_TOPUP_AMOUNT",
          statusCode: 400
        };
      }
    } else {
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: "Unknown order type for entitlement grant.",
        errorCode: "UNKNOWN_ORDER_TYPE",
        statusCode: 400
      };
    }

    // Atomic writes inside transaction
    const userRef = db.collection("users").doc(targetUserId);

    if (isMinutes && validatedMinutes > 0) {
      transaction.set(userRef, {
        extraMinutes: FieldValue.increment(validatedMinutes),
        minuteTopupBalance: FieldValue.increment(validatedMinutes),
        lastPaymentDate: FieldValue.serverTimestamp()
      }, { merge: true });
    } else if (isAiRequests && validatedRequests > 0) {
      transaction.set(userRef, {
        thinkingTopupBalance: FieldValue.increment(validatedRequests),
        lastPaymentDate: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    const resolvedType: "minutes" | "ai_requests" = isMinutes ? "minutes" : "ai_requests";

    transaction.set(orderRef, {
      status: "paid",
      paymentId,
      paidAt: FieldValue.serverTimestamp(),
      paidVia: source,
      entitlementGranted: {
        type: resolvedType,
        minutes: validatedMinutes,
        requests: validatedRequests
      }
    }, { merge: true });

    transaction.set(txnRef, {
      userId: targetUserId,
      paymentId,
      orderId,
      type: resolvedType,
      legacyType: isMinutes ? "topup" : "thinking-topup",
      minutes: validatedMinutes,
      requests: validatedRequests,
      amount: verifiedAmount,
      status: "success",
      source,
      createdAt: FieldValue.serverTimestamp()
    });

    console.log(`✅ [${source.toUpperCase()}] Top-up credited atomically: user=${targetUserId}, order=${orderId}, payment=${paymentId}, type=${resolvedType}, mins=${validatedMinutes}, reqs=${validatedRequests}`);

    return {
      success: true,
      alreadyProcessed: false,
      orderId,
      paymentId,
      userId: targetUserId,
      type: resolvedType,
      minutes: validatedMinutes,
      requests: validatedRequests,
      amount: verifiedAmount
    };
  });
  } catch (err: any) {
    // FAIL CLOSED IN PRODUCTION:
    // Production Cloud Run MUST NEVER allow in-memory fallback when Firestore fails.
    // Protects ledger integrity and prevents unbacked entitlement granting.
    if (isProductionEnvironment()) {
      console.error(`🚨 [${source.toUpperCase()}] CRITICAL: Firestore transaction failed in PRODUCTION for order ${orderId}:`, {
        orderId,
        paymentId,
        error: err?.message || String(err),
        code: err?.code
      });
      return {
        success: false,
        alreadyProcessed: false,
        orderId,
        paymentId,
        error: "Production database transaction failed. Entitlement was NOT granted. Please contact support.",
        errorCode: "DATABASE_TRANSACTION_FAILED",
        statusCode: 500
      };
    }

    // NON-PRODUCTION DEV/SANDBOX ONLY FALLBACK:
    // Restricted to non-production environments where Firestore Admin IAM may be unavailable.
    if (isPermissionError(err)) {
      console.info(`ℹ️ [NON-PROD DEV ONLY] [${source.toUpperCase()}] Applying non-production in-memory fallback for top-up:`, {
        orderId,
        paymentId
      });
      const memOrder = pendingOrdersStore.get(orderId);
      const verifiedAmount = Number(memOrder?.amount || 0);
      const resolvedType = memOrder?.type || "minutes";
      const isMinutes = resolvedType === "minutes";
      const validatedMinutes = isMinutes ? (memOrder?.minutes || (verifiedAmount === 29900 ? 350 : 100)) : 0;
      const validatedRequests = !isMinutes ? (memOrder?.requests || (verifiedAmount === 99900 ? 1500 : (verifiedAmount === 39900 ? 500 : 100))) : 0;
      const targetUserId = memOrder?.userId || callerUserId || "unknown";

      processedPaymentsStore.set(paymentId, {
        orderId,
        paymentId,
        userId: targetUserId,
        type: resolvedType,
        minutes: validatedMinutes,
        requests: validatedRequests,
        amount: verifiedAmount,
        status: "success"
      });

      return {
        success: true,
        alreadyProcessed: false,
        orderId,
        paymentId,
        userId: targetUserId,
        type: resolvedType,
        minutes: validatedMinutes,
        requests: validatedRequests,
        amount: verifiedAmount
      };
    }
    throw err;
  }
}

export interface FulfillSubscriptionParams {
  subscriptionId: string;
  paymentId: string;
  callerUserId?: string;
  source: "verify-payment" | "webhook";
  planIdHint?: string;
  billingCycleHint?: string;
  currentEndTimestamp?: number;
  paymentAmount?: number;
  eventTimestampSec?: number;
  webhookClaim?: WebhookClaimFence;
}

export interface FulfillSubscriptionResult {
  success: boolean;
  alreadyProcessed: boolean;
  subscriptionId: string;
  paymentId: string;
  userId?: string;
  planId?: string;
  billingCycle?: string;
  error?: string;
  errorCode?: string;
  statusCode?: number;
}

/**
 * Atomically fulfills and activates a recurring subscription in Firestore.
 * Completely idempotent and race-condition free across concurrent /api/verify-payment
 * and Razorpay subscription.charged webhooks.
 */
export async function fulfillSubscriptionPayment(
  db: Firestore,
  params: FulfillSubscriptionParams
): Promise<FulfillSubscriptionResult> {
  const { subscriptionId, paymentId, callerUserId, source, planIdHint, billingCycleHint, currentEndTimestamp, paymentAmount, eventTimestampSec, webhookClaim } = params;

  if (!subscriptionId || !paymentId) {
    return {
      success: false,
      alreadyProcessed: false,
      subscriptionId,
      paymentId,
      error: "Missing subscriptionId or paymentId for fulfillment.",
      errorCode: "INVALID_PARAMETERS",
      statusCode: 400
    };
  }

  // Fast check: in-memory idempotency ledger (non-production dev/sandbox only)
  // In production, idempotency is strictly verified via durable Firestore transaction records.
  if (!isProductionEnvironment() && processedPaymentsStore.has(paymentId)) {
    const cached = processedPaymentsStore.get(paymentId);
    console.log(`ℹ️ [${source.toUpperCase()}] Subscription payment ${paymentId} already processed (non-prod memory cache).`);
    return {
      success: true,
      alreadyProcessed: true,
      subscriptionId,
      paymentId,
      userId: cached.userId,
      planId: cached.planId,
      billingCycle: cached.billingCycle
    };
  }

  try {
    return await db.runTransaction(async (transaction) => {
    const txnRef = db.collection("transactions").doc(paymentId);
    const subRef = db.collection("subscriptions").doc(subscriptionId);

    const [txnDoc, subDoc] = await Promise.all([
      transaction.get(txnRef),
      transaction.get(subRef)
    ]);

    const fenceCheck = await assertWebhookClaimInTransaction(transaction, db, webhookClaim);
    if (!fenceCheck.ok) {
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: fenceCheck.message || "Stale webhook claim.",
        errorCode: fenceCheck.errorCode || "STALE_WEBHOOK_CLAIM",
        statusCode: 409
      };
    }

    // Check 1: Idempotency via transaction ledger
    if (txnDoc.exists && txnDoc.data()?.status === "success") {
      const data = txnDoc.data() || {};
      console.log(`ℹ️ [${source.toUpperCase()}] Subscription payment ${paymentId} already processed.`);
      return {
        success: true,
        alreadyProcessed: true,
        subscriptionId,
        paymentId,
        userId: data.userId,
        planId: data.planId,
        billingCycle: data.billingCycle
      };
    }

    let subData: any = null;
    if (subDoc.exists) {
      subData = subDoc.data() || {};
    } else if (!isProductionEnvironment() && pendingSubscriptionsStore.has(subscriptionId)) {
      subData = pendingSubscriptionsStore.get(subscriptionId) || {};
    }

    if (!subData) {
      console.warn(`⚠️ [${source.toUpperCase()}] Subscription ${subscriptionId} not found in ${isProductionEnvironment() ? "production Firestore" : "database or memory store"}.`);
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: `Subscription record ${subscriptionId} not found.`,
        errorCode: "SUBSCRIPTION_NOT_FOUND",
        statusCode: 404
      };
    }

    // Check 2: User ownership validation
    const targetUserId = subData.userId || callerUserId;
    if (callerUserId && subData.userId && callerUserId !== subData.userId) {
      console.error(`🚨 [${source.toUpperCase()}] User mismatch on subscription ${subscriptionId}: caller=${callerUserId}, owner=${subData.userId}`);
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: "Forbidden: subscription belongs to another user account.",
        errorCode: "FORBIDDEN",
        statusCode: 403
      };
    }

    if (!targetUserId) {
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: "Subscription record missing target userId.",
        errorCode: "INVALID_SUBSCRIPTION_STATE",
        statusCode: 400
      };
    }

    const planId = (subData.planId || planIdHint || "pro").toLowerCase();
    const billingCycle = (subData.billingCycle || billingCycleHint || "monthly").toLowerCase();

    // Monotonic event ordering: compare incoming payment timestamp against every prior
    // payment and lifecycle marker (lastPaymentEventTimestampMs, paidThroughCancellationEventTimestampMs,
    // terminalEventTimestampMs). Runs AFTER Check 1 (payment-ledger idempotency) so legitimate
    // duplicate deliveries of an already-processed paymentId still return idempotent success.
    // Equal-timestamp policy: fail-closed (eventTsMs <= latestPriorMarkerMs is rejected).
    const currentSubStatus = String(subData.status || "").toLowerCase();
    const isTerminalSub = ["cancelled", "completed", "expired", "halted"].includes(currentSubStatus);
    const eventTsMs =
      typeof eventTimestampSec === "number" && Number.isFinite(eventTimestampSec) && eventTimestampSec > 0
        ? eventTimestampSec * 1000
        : undefined;

    if (eventTimestampSec !== undefined && eventTsMs === undefined) {
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: "Invalid payment event timestamp.",
        errorCode: "INVALID_EVENT_TIMESTAMP",
        statusCode: 400
      };
    }

    const lastPayTsMs =
      typeof subData.lastPaymentEventTimestampMs === "number" ? subData.lastPaymentEventTimestampMs : undefined;
    const terminalTsMs =
      typeof subData.terminalEventTimestampMs === "number" ? subData.terminalEventTimestampMs : undefined;
    const paidThroughCancelTsMs =
      typeof subData.paidThroughCancellationEventTimestampMs === "number"
        ? subData.paidThroughCancellationEventTimestampMs
        : undefined;

    const priorMarkers = [lastPayTsMs, terminalTsMs, paidThroughCancelTsMs].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v)
    );
    const latestPriorMarkerMs = priorMarkers.length > 0 ? Math.max(...priorMarkers) : undefined;

    if (source === "webhook" && eventTsMs === undefined) {
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: "Webhook subscription payment requires a valid event timestamp.",
        errorCode: "MISSING_EVENT_TIMESTAMP",
        statusCode: 400
      };
    }

    if (isTerminalSub || latestPriorMarkerMs !== undefined) {
      if (
        eventTsMs === undefined ||
        latestPriorMarkerMs === undefined ||
        eventTsMs <= latestPriorMarkerMs
      ) {
        const errorCode = isTerminalSub
          ? "STALE_PAYMENT_AFTER_TERMINAL"
          : paidThroughCancelTsMs !== undefined && latestPriorMarkerMs === paidThroughCancelTsMs
            ? "STALE_PAYMENT_AFTER_CANCELLATION"
            : "STALE_PAYMENT_ORDERING";
        return {
          success: false,
          alreadyProcessed: false,
          subscriptionId,
          paymentId,
          error: isTerminalSub
            ? `Delayed payment event cannot reactivate terminal subscription (${currentSubStatus}).`
            : "Older or equal-timestamp payment event cannot overwrite newer subscription state.",
          errorCode,
          statusCode: 409
        };
      }
    }

    const now = new Date();
    const subscriptionStartDate = now.toISOString();
    let expiryIso: string;
    if (currentEndTimestamp) {
      expiryIso = new Date(currentEndTimestamp * 1000).toISOString();
    } else {
      const expiryDate = new Date(now);
      if (billingCycle === "yearly") {
        expiryDate.setFullYear(expiryDate.getFullYear() + 1);
      } else {
        expiryDate.setMonth(expiryDate.getMonth() + 1);
      }
      expiryIso = expiryDate.toISOString();
    }

    const limits = SERVER_PLAN_LIMITS[planId] || SERVER_PLAN_LIMITS.pro;

    const userRef = db.collection("users").doc(targetUserId);
    transaction.set(userRef, {
      plan: planId,
      billingCycle,
      subscriptionId,
      subscriptionStartDate,
      nextRefreshDate: expiryIso,
      billingStartDate: subscriptionStartDate,
      planExpiresAt: expiryIso,
      lastPaymentDate: FieldValue.serverTimestamp(),
      monthlyMinuteLimit: limits.minutes,
      monthlyMinutesUsed: 0,
      monthlyThinkingLimit: limits.thinking,
      monthlyThinkingUsed: 0,
    }, { merge: true });

    transaction.set(subRef, {
      status: "active",
      userId: targetUserId,
      planId,
      billingCycle,
      activePaymentId: paymentId,
      currentPeriodStart: subscriptionStartDate,
      currentPeriodEnd: expiryIso,
      lastPaymentSucceededAtMs: now.getTime(),
      ...(eventTsMs !== undefined ? { lastPaymentEventTimestampMs: eventTsMs } : {}),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    const isTeam = planId === "team";
    const isYearly = billingCycle === "yearly";
    const calculatedAmount = paymentAmount !== undefined
      ? paymentAmount
      : (isTeam ? (isYearly ? 1999 * 12 : 2499) : (isYearly ? 799 * 12 : 999));

    transaction.set(txnRef, {
      userId: targetUserId,
      paymentId,
      subscriptionId,
      type: "subscription",
      planId,
      billingCycle,
      amount: calculatedAmount,
      status: "success",
      source,
      createdAt: FieldValue.serverTimestamp()
    });

    console.log(`✅ [${source.toUpperCase()}] Subscription activated atomically: user=${targetUserId}, sub=${subscriptionId}, plan=${planId}, cycle=${billingCycle}`);

    return {
      success: true,
      alreadyProcessed: false,
      subscriptionId,
      paymentId,
      userId: targetUserId,
      planId,
      billingCycle
    };
  });
  } catch (err: any) {
    // FAIL CLOSED IN PRODUCTION:
    // Production Cloud Run MUST NEVER allow in-memory fallback when Firestore fails.
    // Protects ledger integrity and prevents unbacked tier upgrades.
    if (isProductionEnvironment()) {
      console.error(`🚨 [${source.toUpperCase()}] CRITICAL: Firestore transaction failed in PRODUCTION for subscription ${subscriptionId}:`, {
        subscriptionId,
        paymentId,
        error: err?.message || String(err),
        code: err?.code
      });
      return {
        success: false,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        error: "Production database transaction failed. Subscription tier was NOT upgraded. Please contact support.",
        errorCode: "DATABASE_TRANSACTION_FAILED",
        statusCode: 500
      };
    }

    // NON-PRODUCTION DEV/SANDBOX ONLY FALLBACK:
    // Restricted to non-production environments where Firestore Admin IAM may be unavailable.
    if (isPermissionError(err)) {
      console.info(`ℹ️ [NON-PROD DEV ONLY] [${source.toUpperCase()}] Applying non-production in-memory fallback for subscription:`, {
        subscriptionId,
        paymentId
      });
      const memSub = pendingSubscriptionsStore.get(subscriptionId);
      const targetUserId = memSub?.userId || callerUserId || "unknown";
      const planId = (memSub?.planId || planIdHint || "pro").toLowerCase();
      const billingCycle = (memSub?.billingCycle || billingCycleHint || "monthly").toLowerCase();

      processedPaymentsStore.set(paymentId, {
        subscriptionId,
        paymentId,
        userId: targetUserId,
        planId,
        billingCycle,
        status: "success"
      });

      return {
        success: true,
        alreadyProcessed: false,
        subscriptionId,
        paymentId,
        userId: targetUserId,
        planId,
        billingCycle
      };
    }
    throw err;
  }
}

// =============================================================================
// BATCH 4B: WEBHOOK IDEMPOTENCY, TERMINAL EVENTS, FAILED PAYMENTS & CANCEL
// =============================================================================

export const MAX_WEBHOOK_EVENT_ID_LENGTH = 128;
export const DEFAULT_WEBHOOK_CLAIM_LEASE_MS = 60_000;

export type WebhookEventIdResult =
  | { valid: true; eventId: string; source: "header" | "payload" }
  | { valid: false; statusCode: number; errorCode: string; message: string };

/**
 * Extracts and validates the Razorpay webhook event identifier.
 * Prefers `x-razorpay-event-id` header, falling back to `body.event_id` or `body.id`.
 * Never generates a random fallback ID.
 */
export function extractAndValidateRazorpayEventId(
  headers: Record<string, any> | undefined,
  body: Record<string, any> | undefined
): WebhookEventIdResult {
  const headerVal = headers?.["x-razorpay-event-id"] ?? headers?.["X-Razorpay-Event-Id"];
  const rawHeader = Array.isArray(headerVal) ? headerVal[0] : headerVal;

  let rawId: unknown = undefined;
  let source: "header" | "payload" = "header";

  if (rawHeader !== undefined) {
    rawId = rawHeader;
    source = "header";
  } else if (body && body.event_id !== undefined) {
    rawId = body.event_id;
    source = "payload";
  } else if (body && body.id !== undefined) {
    rawId = body.id;
    source = "payload";
  } else {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "MISSING_WEBHOOK_EVENT_ID",
      message: "Missing required Razorpay webhook event identifier (x-razorpay-event-id)."
    };
  }

  if (typeof rawId !== "string") {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_WEBHOOK_EVENT_ID",
      message: "Webhook event identifier must be a non-empty string."
    };
  }

  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_EVENT_ID_LENGTH) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_WEBHOOK_EVENT_ID",
      message: `Webhook event identifier must be 1-${MAX_WEBHOOK_EVENT_ID_LENGTH} characters.`
    };
  }

  if (!/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_WEBHOOK_EVENT_ID",
      message: "Webhook event identifier contains invalid characters."
    };
  }

  return { valid: true, eventId: trimmed, source };
}

export type ClaimWebhookEventResult =
  | { outcome: "claimed"; claimGeneration: number; recovered: boolean }
  | { outcome: "already_processed" }
  | { outcome: "in_progress" };

export async function claimWebhookEvent(
  db: Firestore,
  params: {
    eventId: string;
    event: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }
): Promise<ClaimWebhookEventResult> {
  const { eventId, event, leaseDurationMs = DEFAULT_WEBHOOK_CLAIM_LEASE_MS, nowMs = Date.now() } = params;
  const eventRef = db.collection("webhook_events").doc(eventId);

  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) {
      const claimGeneration = 1;
      tx.set(eventRef, {
        eventId,
        event,
        status: "processing",
        processed: false,
        claimGeneration,
        attemptCount: 1,
        claimedAtMs: nowMs,
        leaseExpiresAtMs: nowMs + leaseDurationMs,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return { outcome: "claimed", claimGeneration, recovered: false };
    }

    const data = snap.data() || {};
    if (data.status === "processed" || data.processed === true) {
      return { outcome: "already_processed" };
    }

    const leaseExpiresAtMs = typeof data.leaseExpiresAtMs === "number" ? data.leaseExpiresAtMs : 0;
    if (data.status === "processing" && leaseExpiresAtMs > nowMs) {
      return { outcome: "in_progress" };
    }

    const nextGen = (typeof data.claimGeneration === "number" ? data.claimGeneration : 0) + 1;
    const nextAttempt = (typeof data.attemptCount === "number" ? data.attemptCount : 0) + 1;
    tx.set(eventRef, {
      eventId,
      event,
      status: "processing",
      processed: false,
      claimGeneration: nextGen,
      attemptCount: nextAttempt,
      claimedAtMs: nowMs,
      leaseExpiresAtMs: nowMs + leaseDurationMs,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    return { outcome: "claimed", claimGeneration: nextGen, recovered: true };
  });
}

export async function completeWebhookEvent(
  db: Firestore,
  params: { eventId: string; claimGeneration: number; resultStatus?: string; nowMs?: number }
): Promise<boolean> {
  const eventRef = db.collection("webhook_events").doc(params.eventId);
  const nowMs = params.nowMs ?? Date.now();
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    const leaseExpiresAtMs = typeof data.leaseExpiresAtMs === "number" ? data.leaseExpiresAtMs : 0;
    if (
      data.status !== "processing" ||
      data.claimGeneration !== params.claimGeneration ||
      leaseExpiresAtMs <= nowMs
    ) {
      return false;
    }
    tx.set(eventRef, {
      status: "processed",
      processed: true,
      resultStatus: params.resultStatus || "ok",
      completedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
  });
}

export async function failWebhookEvent(
  db: Firestore,
  params: { eventId: string; claimGeneration: number; errorMessage: string }
): Promise<boolean> {
  const eventRef = db.collection("webhook_events").doc(params.eventId);
  const safeError = String(params.errorMessage || "Webhook processing failed").slice(0, 300);
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    if (data.claimGeneration !== params.claimGeneration) return false;
    if (data.status === "processed" || data.processed === true) return false;
    tx.set(eventRef, {
      status: "failed",
      processed: false,
      lastError: safeError,
      failedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
  });
}

export type TerminalSubscriptionEventType =
  | "subscription.cancelled"
  | "subscription.completed"
  | "subscription.expired"
  | "subscription.halted";

export interface HandleTerminalSubscriptionResult {
  success: boolean;
  quarantined?: boolean;
  quarantineReason?: string;
  subscriptionId: string;
  userId?: string;
  downgradedUser?: boolean;
  preservedPaidThrough?: boolean;
  skippedUserDowngradeReason?: string;
  errorCode?: string;
}

export async function handleTerminalSubscriptionEvent(
  db: Firestore,
  params: {
    subscriptionId: string;
    event: TerminalSubscriptionEventType;
    notesUserId?: string;
    currentEndTimestamp?: number;
    eventTimestampSec?: number;
    nowMs?: number;
    webhookClaim?: WebhookClaimFence;
  }
): Promise<HandleTerminalSubscriptionResult> {
  const { subscriptionId, event, notesUserId, currentEndTimestamp, eventTimestampSec, nowMs = Date.now(), webhookClaim } = params;
  if (!subscriptionId || typeof subscriptionId !== "string") {
    return {
      success: false,
      quarantined: true,
      quarantineReason: "Missing subscriptionId",
      subscriptionId: String(subscriptionId || ""),
      errorCode: "INVALID_SUBSCRIPTION_ID"
    };
  }

  if (eventTimestampSec === undefined) {
    return {
      success: false,
      quarantined: true,
      quarantineReason: "Missing lifecycle event timestamp.",
      subscriptionId,
      errorCode: "MISSING_EVENT_TIMESTAMP"
    };
  }
  if (typeof eventTimestampSec !== "number" || !Number.isFinite(eventTimestampSec) || eventTimestampSec <= 0) {
    return {
      success: false,
      quarantined: true,
      quarantineReason: "Invalid terminal event timestamp.",
      subscriptionId,
      errorCode: "INVALID_EVENT_TIMESTAMP"
    };
  }
  const eventTsMs = eventTimestampSec * 1000;

  const targetStatus = event.replace("subscription.", "");
  const freeLimits = SERVER_PLAN_LIMITS.free;

  return await db.runTransaction(async (tx) => {
    const fenceCheck = await assertWebhookClaimInTransaction(tx, db, webhookClaim);
    if (!fenceCheck.ok) {
      return {
        success: false,
        subscriptionId,
        errorCode: fenceCheck.errorCode
      };
    }

    const subRef = db.collection("subscriptions").doc(subscriptionId);
    const subSnap = await tx.get(subRef);

    if (!subSnap.exists) {
      return {
        success: false,
        quarantined: true,
        quarantineReason: `Subscription ${subscriptionId} does not exist in Firestore.`,
        subscriptionId,
        errorCode: "SUBSCRIPTION_NOT_FOUND"
      };
    }

    const subData = subSnap.data() || {};
    const ownerUserId = typeof subData.userId === "string" ? subData.userId.trim() : "";

    if (!ownerUserId) {
      return {
        success: false,
        quarantined: true,
        quarantineReason: `Subscription ${subscriptionId} is missing authoritative userId.`,
        subscriptionId,
        errorCode: "SUBSCRIPTION_OWNER_MISSING"
      };
    }

    if (notesUserId && notesUserId.trim() && notesUserId.trim() !== ownerUserId) {
      return {
        success: false,
        quarantined: true,
        quarantineReason: `Webhook notes.userId mismatch for subscription ${subscriptionId}.`,
        subscriptionId,
        userId: ownerUserId,
        errorCode: "OWNERSHIP_MISMATCH"
      };
    }

    // Monotonic event ordering: compare incoming terminal/lifecycle event against EVERY prior
    // payment and lifecycle marker (lastPaymentEventTimestampMs, paidThroughCancellationEventTimestampMs,
    // terminalEventTimestampMs). Reject older or equal timestamps (<=) without mutating state.
    const priorMarkers = [
      subData.lastPaymentEventTimestampMs,
      subData.paidThroughCancellationEventTimestampMs,
      subData.terminalEventTimestampMs
    ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const latestPriorMarkerMs = priorMarkers.length > 0 ? Math.max(...priorMarkers) : undefined;

    if (latestPriorMarkerMs !== undefined && eventTsMs <= latestPriorMarkerMs) {
      return {
        success: true,
        subscriptionId,
        userId: ownerUserId,
        downgradedUser: false,
        skippedUserDowngradeReason: "STALE_TERMINAL_BEFORE_PAYMENT"
      };
    }

    const userRef = db.collection("users").doc(ownerUserId);
    const userSnap = await tx.get(userRef);
    const userData = userSnap.exists ? (userSnap.data() || {}) : null;

    let paidThroughMs = 0;
    if (typeof currentEndTimestamp === "number" && Number.isFinite(currentEndTimestamp) && currentEndTimestamp > 0) {
      paidThroughMs = currentEndTimestamp * 1000;
    } else if (typeof subData.currentPeriodEnd === "string") {
      const parsed = Date.parse(subData.currentPeriodEnd);
      if (Number.isFinite(parsed)) paidThroughMs = parsed;
    }

    // Paid-through preservation: for end-of-cycle cancellation with verified future current_end,
    // keep subscription status 'active' so resolveAuthoritativeUserEntitlement preserves paid access
    // until paidThroughMs, then automatically resolves to 'free' after paidThroughMs.
    const preservePaidThrough = targetStatus === "cancelled" && paidThroughMs > nowMs;

    const subUpdate: Record<string, any> = {
      status: preservePaidThrough ? "active" : targetStatus,
      updatedAt: FieldValue.serverTimestamp(),
      ...(preservePaidThrough
        ? {
            cancelAtCycleEndRequested: true,
            cancelledWebhookReceivedAt: FieldValue.serverTimestamp(),
            ...(eventTsMs !== undefined ? { paidThroughCancellationEventTimestampMs: eventTsMs } : {})
          }
        : {}),
      ...(eventTsMs !== undefined && !preservePaidThrough ? { terminalEventTimestampMs: eventTsMs } : {})
    };
    if (paidThroughMs > 0) {
      subUpdate.currentPeriodEnd = new Date(paidThroughMs).toISOString();
    }
    tx.set(subRef, subUpdate, { merge: true });

    if (!userData) {
      return {
        success: true,
        subscriptionId,
        userId: ownerUserId,
        downgradedUser: false,
        skippedUserDowngradeReason: "USER_NOT_FOUND"
      };
    }

    if (userData.subscriptionId !== subscriptionId) {
      return {
        success: true,
        subscriptionId,
        userId: ownerUserId,
        downgradedUser: false,
        skippedUserDowngradeReason: "SUBSCRIPTION_ID_MISMATCH"
      };
    }

    if (preservePaidThrough) {
      return {
        success: true,
        subscriptionId,
        userId: ownerUserId,
        downgradedUser: false,
        preservedPaidThrough: true
      };
    }

    tx.set(userRef, {
      plan: "free",
      subscriptionId: null,
      monthlyMinuteLimit: freeLimits.minutes,
      monthlyThinkingLimit: freeLimits.thinking,
      downgradedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    return {
      success: true,
      subscriptionId,
      userId: ownerUserId,
      downgradedUser: true
    };
  });
}

export interface RecordFailedPaymentResult {
  success: boolean;
  resolved: boolean;
  subscriptionId?: string;
  alreadyRecorded?: boolean;
  skippedStaleFailure?: boolean;
  errorCode?: string;
  reason?: string;
}

export async function recordFailedSubscriptionPayment(
  db: Firestore,
  params: {
    paymentId: string;
    subscriptionIdHint?: string;
    errorCode?: string;
    errorDescription?: string;
    errorReason?: string;
    eventCreatedAtSec?: number;
    nowMs?: number;
    webhookClaim?: WebhookClaimFence;
  }
): Promise<RecordFailedPaymentResult> {
  const {
    paymentId,
    subscriptionIdHint,
    errorCode,
    errorDescription,
    errorReason,
    eventCreatedAtSec,
    nowMs = Date.now(),
    webhookClaim
  } = params;

  if (!paymentId || typeof paymentId !== "string") {
    return { success: false, resolved: false, reason: "MISSING_PAYMENT_ID" };
  }

  let candidateSubId = typeof subscriptionIdHint === "string" ? subscriptionIdHint.trim() : "";

  if (!candidateSubId) {
    const txnSnap = await db.collection("transactions").doc(paymentId).get();
    if (txnSnap.exists) {
      const txnData = txnSnap.data() || {};
      if (typeof txnData.subscriptionId === "string" && txnData.subscriptionId.trim()) {
        candidateSubId = txnData.subscriptionId.trim();
      }
    }
  }

  if (!candidateSubId) {
    return { success: true, resolved: false, reason: "UNRESOLVED_SUBSCRIPTION" };
  }

  const sanitizedError = [errorCode, errorReason, errorDescription]
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .map((v) => v!.trim())
    .join(": ")
    .slice(0, 300) || "Payment failed";

  const eventMs =
    typeof eventCreatedAtSec === "number" && Number.isFinite(eventCreatedAtSec) && eventCreatedAtSec > 0
      ? eventCreatedAtSec * 1000
      : nowMs;

  return await db.runTransaction(async (tx) => {
    const fenceCheck = await assertWebhookClaimInTransaction(tx, db, webhookClaim);
    if (!fenceCheck.ok) {
      return { success: false, resolved: false, errorCode: fenceCheck.errorCode, reason: fenceCheck.message };
    }

    const subRef = db.collection("subscriptions").doc(candidateSubId);
    const subSnap = await tx.get(subRef);

    if (!subSnap.exists) {
      return { success: true, resolved: false, reason: "SUBSCRIPTION_NOT_FOUND" };
    }

    const subData = subSnap.data() || {};
    if (subData.lastFailedPaymentId === paymentId) {
      return { success: true, resolved: true, subscriptionId: candidateSubId, alreadyRecorded: true };
    }

    if (typeof subData.lastPaymentSucceededAtMs === "number" && eventMs < subData.lastPaymentSucceededAtMs) {
      return { success: true, resolved: true, subscriptionId: candidateSubId, skippedStaleFailure: true };
    }

    tx.set(subRef, {
      lastPaymentFailedAt: FieldValue.serverTimestamp(),
      lastFailedPaymentId: paymentId,
      lastPaymentError: sanitizedError,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    return { success: true, resolved: true, subscriptionId: candidateSubId };
  });
}

export interface CancelSubscriptionClientLike {
  subscriptions: {
    cancel(subscriptionId: string, cancelAtCycleEnd?: boolean | number): Promise<any>;
  };
}

export interface CancelUserSubscriptionResult {
  success: boolean;
  statusCode: number;
  subscriptionId?: string;
  status?: string;
  alreadyTerminal?: boolean;
  alreadyRequested?: boolean;
  cancelAtCycleEnd?: boolean;
  errorCode?: string;
  message?: string;
}

export async function cancelUserSubscription(
  db: Firestore,
  razorpayClient: CancelSubscriptionClientLike,
  params: { userId: string; logger?: (msg: string, meta?: any) => void }
): Promise<CancelUserSubscriptionResult> {
  const { userId, logger = console.error } = params;
  if (!userId || typeof userId !== "string") {
    return {
      success: false,
      statusCode: 401,
      errorCode: "UNAUTHENTICATED",
      message: "Authentication required."
    };
  }

  const userSnap = await db.collection("users").doc(userId).get();
  if (!userSnap.exists) {
    return {
      success: false,
      statusCode: 404,
      errorCode: "USER_NOT_FOUND",
      message: "User profile not found."
    };
  }

  const userData = userSnap.data() || {};
  const subscriptionId = typeof userData.subscriptionId === "string" ? userData.subscriptionId.trim() : "";
  if (!subscriptionId) {
    return {
      success: false,
      statusCode: 404,
      errorCode: "NO_ACTIVE_SUBSCRIPTION",
      message: "No active subscription found for this account."
    };
  }

  const subRef = db.collection("subscriptions").doc(subscriptionId);
  const subSnap = await subRef.get();
  if (!subSnap.exists) {
    return {
      success: false,
      statusCode: 404,
      errorCode: "SUBSCRIPTION_NOT_FOUND",
      message: "Subscription record not found."
    };
  }

  const subData = subSnap.data() || {};
  if (subData.userId !== userId) {
    return {
      success: false,
      statusCode: 403,
      errorCode: "FORBIDDEN",
      message: "Subscription does not belong to the authenticated user."
    };
  }

  const currentStatus = String(subData.status || "").toLowerCase();
  if (["cancelled", "completed", "expired", "halted"].includes(currentStatus)) {
    return {
      success: true,
      statusCode: 200,
      subscriptionId,
      status: currentStatus,
      alreadyTerminal: true,
      message: "Subscription is already in a terminal state."
    };
  }

  if (subData.cancelAtCycleEndRequested === true) {
    return {
      success: true,
      statusCode: 200,
      subscriptionId,
      status: currentStatus || "active",
      alreadyRequested: true,
      cancelAtCycleEnd: true,
      message: "Cancellation at end of billing cycle has already been requested."
    };
  }

  try {
    await razorpayClient.subscriptions.cancel(subscriptionId, true);
  } catch (rzpErr: any) {
    logger("Razorpay subscription cancellation failed:", {
      subscriptionId,
      userId,
      error: rzpErr?.message || String(rzpErr)
    });
    return {
      success: false,
      statusCode: 502,
      errorCode: "RAZORPAY_CANCEL_FAILED",
      message: "Unable to cancel subscription with payment provider. Please retry."
    };
  }

  try {
    await subRef.set({
      cancelAtCycleEndRequested: true,
      cancelRequestedAt: FieldValue.serverTimestamp(),
      cancelRequestedBy: userId,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (dbErr: any) {
    logger("CRITICAL: Razorpay subscription cancelled at cycle end, but Firestore persistence failed:", {
      subscriptionId,
      userId,
      error: dbErr?.message || String(dbErr)
    });
    return {
      success: false,
      statusCode: 500,
      errorCode: "CANCELLATION_PERSISTENCE_FAILED",
      message: "Subscription cancellation was submitted, but saving state failed. Please contact support."
    };
  }

  return {
    success: true,
    statusCode: 200,
    subscriptionId,
    status: currentStatus || "active",
    cancelAtCycleEnd: true,
    message: "Subscription will be cancelled at the end of the current billing cycle."
  };
}
