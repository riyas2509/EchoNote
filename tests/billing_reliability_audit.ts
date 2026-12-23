/**
 * ECHO NOTE — STEP 1F: BILLING RELIABILITY & IDEMPOTENCY AUDIT SUITE
 * 
 * Verifies:
 * 1. Top-up order fulfillment atomicity and entitlement granting
 * 2. Subscription fulfillment atomicity and tier limit updates
 * 3. Double-credit protection across verify-payment and webhook (Idempotency)
 * 4. Concurrent execution race condition prevention
 * 5. Cross-user tenant isolation (user ownership verification)
 * 6. Package tampering / amount mismatch rejection
 * 7. Missing order / invalid parameter handling
 */

process.env.ECHONOTE_SKIP_AUTO_START = "true";

import crypto from "node:crypto";
import {
  fulfillTopupOrder, 
  fulfillSubscriptionPayment, 
  SERVER_PLAN_LIMITS, 
  MINUTE_TOPUP_PACKAGES, 
  AI_REQUEST_TOPUP_PACKAGES,
  pendingSubscriptionsStore,
  pendingOrdersStore,
  processedPaymentsStore,
  isProductionEnvironment,
  extractAndValidateRazorpayEventId,
  claimWebhookEvent,
  completeWebhookEvent,
  failWebhookEvent,
  handleTerminalSubscriptionEvent,
  recordFailedSubscriptionPayment,
  cancelUserSubscription
} from "../middleware/billingFulfillment.ts";

const { createRazorpayWebhookHandler, createCancelSubscriptionHandler } = await import("../server.ts");
const { resolveAuthoritativeUserEntitlement, assertManualTranscriptionAllowed } = await import("../lib/aiRequestQuotaService.ts");

class MockInMemoryFirestore {
  public store: Map<string, any> = new Map();
  public errorToThrow: any = null;
  public onBeforeRunTransaction: ((txIndex: number) => Promise<void> | void) | null = null;
  private txCounter = 0;
  private txnLock: Promise<void> = Promise.resolve();

  private getKey(collection: string, docId: string): string {
    return `${collection}/${docId}`;
  }

  public collection(collectionName: string) {
    const self = this;
    return {
      doc(docId: string) {
        const key = self.getKey(collectionName, docId);
        return {
          id: docId,
          path: key,
          async get() {
            const has = self.store.has(key);
            const val = has ? JSON.parse(JSON.stringify(self.store.get(key))) : undefined;
            return {
              exists: has,
              id: docId,
              data: () => val
            };
          },
          async set(data: any, options?: { merge?: boolean }) {
            if (options?.merge && self.store.has(key)) {
              const current = self.store.get(key);
              const merged = { ...current };
              self.applyData(merged, data);
              self.store.set(key, merged);
            } else {
              const obj: any = {};
              self.applyData(obj, data);
              self.store.set(key, obj);
            }
          }
        };
      }
    };
  }

  public applyData(target: any, patch: any) {
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === "object") {
        if ("operand" in v) {
          target[k] = (target[k] || 0) + (v as any).operand;
          continue;
        }
        if (v.constructor?.name === "ServerTimestampTransform" || (v as any).__serverTimestamp) {
          target[k] = new Date().toISOString();
          continue;
        }
      }
      target[k] = v;
    }
  }

  public async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    const txIndex = ++this.txCounter;
    if (this.onBeforeRunTransaction) {
      await this.onBeforeRunTransaction(txIndex);
    }
    const prevLock = this.txnLock;
    let release: () => void;
    this.txnLock = new Promise((resolve) => { release = resolve; });

    await prevLock;
    try {
      if (this.errorToThrow) {
        throw this.errorToThrow;
      }
      const stagedWrites: Array<() => void> = [];
      const self = this;

      const mockTxn = {
        async get(docRef: any) {
          return await docRef.get();
        },
        set(docRef: any, data: any, options?: { merge?: boolean }) {
          stagedWrites.push(() => {
            const key = docRef.path;
            if (options?.merge && self.store.has(key)) {
              const current = self.store.get(key);
              const merged = { ...current };
              self.applyData(merged, data);
              self.store.set(key, merged);
            } else {
              const obj: any = {};
              self.applyData(obj, data);
              self.store.set(key, obj);
            }
          });
        }
      };

      const result = await updateFunction(mockTxn);
      for (const write of stagedWrites) {
        write();
      }
      return result;
    } finally {
      release!();
    }
  }
}

async function runTests() {
  console.log("===============================================================");
  console.log("🚀 STARTING ECHO NOTE BILLING RELIABILITY & IDEMPOTENCY TESTS");
  console.log("===============================================================");
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`• ${testName}... ✅ PASSED`);
      passed++;
    } else {
      console.error(`• ${testName}... ❌ FAILED ${detail ? `(${detail})` : ""}`);
      failed++;
    }
  }

  // TEST 1: Top-Up Minute Fulfillment creates all documents correctly
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-alice";
    const orderId = "order_min_001";
    const paymentId = "pay_min_001";

    // Seed User and Order
    await db.collection("users").doc(userId).set({
      plan: "free",
      extraMinutes: 0,
      minuteTopupBalance: 0
    });
    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 9900,
      amountInPaise: 9900,
      type: "minutes",
      minutes: 100,
      status: "created"
    });

    const res = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    const userDoc = await db.collection("users").doc(userId).get();
    const orderDoc = await db.collection("orders").doc(orderId).get();
    const txnDoc = await db.collection("transactions").doc(paymentId).get();

    assert(
      res.success === true &&
      res.alreadyProcessed === false &&
      res.minutes === 100 &&
      userDoc.data().extraMinutes === 100 &&
      userDoc.data().minuteTopupBalance === 100 &&
      orderDoc.data().status === "paid" &&
      orderDoc.data().paymentId === paymentId &&
      txnDoc.data().status === "success" &&
      txnDoc.data().minutes === 100,
      "Top-up order fulfills minutes and writes ledger transaction atomically"
    );
  }

  // TEST 2: Double-Credit Protection (Webhook + verify-payment idempotency)
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-bob";
    const orderId = "order_min_002";
    const paymentId = "pay_min_002";

    await db.collection("users").doc(userId).set({
      plan: "free",
      extraMinutes: 50,
      minuteTopupBalance: 50
    });
    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 29900,
      amountInPaise: 29900,
      type: "minutes",
      minutes: 350,
      status: "created"
    });

    // Step 1: verify-payment finishes first
    const res1 = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    // Step 2: Webhook arrives later for the same paymentId
    const res2 = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      source: "webhook"
    });

    const userDoc = await db.collection("users").doc(userId).get();

    assert(
      res1.success === true &&
      res1.alreadyProcessed === false &&
      res2.success === true &&
      res2.alreadyProcessed === true &&
      userDoc.data().extraMinutes === 400 && // 50 initial + 350 once = exactly 400, not 750!
      userDoc.data().minuteTopupBalance === 400,
      "Idempotency: Webhook arriving after verify-payment does NOT double-credit minutes"
    );
  }

  // TEST 3: Concurrent calls simulate both arriving in flight
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-charlie";
    const orderId = "order_ai_001";
    const paymentId = "pay_ai_001";

    await db.collection("users").doc(userId).set({
      plan: "pro",
      thinkingTopupBalance: 20
    });
    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 39900,
      amountInPaise: 39900,
      type: "ai_requests",
      requests: 500,
      status: "created"
    });

    // Simulate parallel requests
    const [callA, callB] = await Promise.all([
      fulfillTopupOrder(db as any, {
        orderId,
        paymentId,
        callerUserId: userId,
        source: "verify-payment"
      }),
      fulfillTopupOrder(db as any, {
        orderId,
        paymentId,
        source: "webhook"
      })
    ]);

    const userDoc = await db.collection("users").doc(userId).get();

    const oneProcessed = (callA.alreadyProcessed && !callB.alreadyProcessed) || (!callA.alreadyProcessed && callB.alreadyProcessed);

    assert(
      callA.success && callB.success &&
      oneProcessed &&
      userDoc.data().thinkingTopupBalance === 520, // 20 + 500 = exactly 520, not 1020!
      "Concurrent top-up order calls result in exactly one fulfillment and one duplicate detection"
    );
  }

  // TEST 4: Subscription Fulfillment activates plan and updates limits
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-david";
    const subscriptionId = "sub_pro_001";
    const paymentId = "pay_sub_001";

    await db.collection("users").doc(userId).set({
      plan: "free",
      monthlyMinuteLimit: 60,
      monthlyThinkingLimit: 10
    });
    await db.collection("subscriptions").doc(subscriptionId).set({
      subscriptionId,
      userId,
      planId: "pro",
      billingCycle: "monthly",
      status: "created"
    });

    const res = await fulfillSubscriptionPayment(db as any, {
      subscriptionId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    const userDoc = await db.collection("users").doc(userId).get();
    const subDoc = await db.collection("subscriptions").doc(subscriptionId).get();
    const txnDoc = await db.collection("transactions").doc(paymentId).get();

    assert(
      res.success === true &&
      res.alreadyProcessed === false &&
      userDoc.data().plan === "pro" &&
      userDoc.data().monthlyMinuteLimit === SERVER_PLAN_LIMITS.pro.minutes &&
      userDoc.data().monthlyThinkingLimit === SERVER_PLAN_LIMITS.pro.thinking &&
      subDoc.data().status === "active" &&
      txnDoc.data().status === "success" &&
      txnDoc.data().planId === "pro",
      "Subscription fulfillment activates PRO plan and updates limits atomically"
    );
  }

  // TEST 5: Subscription Idempotency prevents duplicate activation charges
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-eve";
    const subscriptionId = "sub_team_001";
    const paymentId = "pay_team_001";

    await db.collection("users").doc(userId).set({ plan: "free" });
    await db.collection("subscriptions").doc(subscriptionId).set({
      subscriptionId,
      userId,
      planId: "team",
      billingCycle: "yearly",
      status: "created"
    });

    const res1 = await fulfillSubscriptionPayment(db as any, {
      subscriptionId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    const res2 = await fulfillSubscriptionPayment(db as any, {
      subscriptionId,
      paymentId,
      source: "webhook"
    });

    const userDoc = await db.collection("users").doc(userId).get();

    assert(
      res1.success === true &&
      res1.alreadyProcessed === false &&
      res2.success === true &&
      res2.alreadyProcessed === true &&
      userDoc.data().plan === "team" &&
      userDoc.data().monthlyMinuteLimit === SERVER_PLAN_LIMITS.team.minutes,
      "Subscription idempotency returns alreadyProcessed on duplicate webhook payment"
    );
  }

  // TEST 6: Tenant Isolation — Caller User ID mismatch is strictly rejected
  {
    const db = new MockInMemoryFirestore();
    const legitimateOwner = "user-alice";
    const attacker = "user-mallory";
    const orderId = "order_min_hack";
    const paymentId = "pay_min_hack";

    await db.collection("orders").doc(orderId).set({
      orderId,
      userId: legitimateOwner,
      amount: 9900,
      type: "minutes",
      minutes: 100,
      status: "created"
    });

    const res = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: attacker, // Attacker tries to claim Alice's order
      source: "verify-payment"
    });

    assert(
      res.success === false &&
      res.statusCode === 403 &&
      res.errorCode === "FORBIDDEN",
      "Tenant Isolation: Order claim with mismatched caller UID is rejected with 403 Forbidden"
    );
  }

  // TEST 7: Tampering Protection — Amount mismatch with package definition is rejected
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-frank";
    const orderId = "order_tampered";
    const paymentId = "pay_tampered";

    // Tampered order claiming 1000 minutes for only 9900 paise
    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 9900,
      type: "minutes",
      minutes: 1000, // Tampered!
      status: "created"
    });

    const res = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    // Our server-authoritative logic forces validated minutes to 100 based on verified 9900 amount
    assert(
      res.success === true &&
      res.minutes === 100, // Validated against verified amount, not caller's 1000!
      "Server-authoritative entitlement resolves package strictly from verified amount"
    );
  }

  // TEST 8: Missing Order Record yields 404
  {
    const db = new MockInMemoryFirestore();
    const res = await fulfillTopupOrder(db as any, {
      orderId: "order_non_existent",
      paymentId: "pay_unknown",
      source: "verify-payment"
    });

    assert(
      res.success === false &&
      res.statusCode === 404 &&
      res.errorCode === "ORDER_NOT_FOUND",
      "Missing order document returns 404 ORDER_NOT_FOUND"
    );
  }

  // TEST 9: Plan Limits Consistency
  {
    assert(
      SERVER_PLAN_LIMITS.free.minutes === 60 &&
      SERVER_PLAN_LIMITS.pro.minutes === 1200 &&
      SERVER_PLAN_LIMITS.team.minutes === 5000 &&
      SERVER_PLAN_LIMITS.enterprise.minutes === 25000,
      "SERVER_PLAN_LIMITS are exactly consistent with documented tier quotas"
    );
  }

  // =========================================================================
  // STEP 1K PRODUCTION-SAFE BILLING FALLBACK BOUNDARY TESTS
  // =========================================================================

  // TEST 10: Production Firestore PERMISSION_DENIED on topup fulfillment fails closed
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const orderId = "order_prod_perm_fail";
    const paymentId = "pay_prod_perm_fail";

    // Set permission denied error
    db.errorToThrow = {
      message: "7 PERMISSION_DENIED: Missing or insufficient permissions.",
      code: 7
    };

    const res = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: "user-prod-fail",
      source: "verify-payment"
    });

    assert(
      res.success === false &&
      res.statusCode === 500 &&
      res.errorCode === "DATABASE_TRANSACTION_FAILED" &&
      !processedPaymentsStore.has(paymentId),
      "Production PERMISSION_DENIED fails closed: returns 500 DATABASE_TRANSACTION_FAILED, no memory fallback"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // TEST 11: Production Firestore PERMISSION_DENIED on subscription fulfillment fails closed
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const subscriptionId = "sub_prod_perm_fail";
    const paymentId = "pay_sub_prod_perm_fail";

    db.errorToThrow = {
      message: "7 PERMISSION_DENIED: Missing or insufficient permissions.",
      code: 7
    };

    const res = await fulfillSubscriptionPayment(db as any, {
      subscriptionId,
      paymentId,
      callerUserId: "user-sub-fail",
      source: "verify-payment",
      planIdHint: "pro",
      billingCycleHint: "monthly"
    });

    assert(
      res.success === false &&
      res.statusCode === 500 &&
      res.errorCode === "DATABASE_TRANSACTION_FAILED" &&
      !processedPaymentsStore.has(paymentId),
      "Production subscription PERMISSION_DENIED fails closed: returns 500 DATABASE_TRANSACTION_FAILED, no tier upgrade"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // TEST 12: Production Firestore UNAVAILABLE / transaction failure fails closed
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    db.errorToThrow = {
      message: "14 UNAVAILABLE: The service is currently unavailable.",
      code: 14
    };

    const topupRes = await fulfillTopupOrder(db as any, {
      orderId: "order_prod_unavail",
      paymentId: "pay_prod_unavail",
      source: "verify-payment"
    });

    const subRes = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_prod_unavail",
      paymentId: "pay_sub_prod_unavail",
      source: "verify-payment"
    });

    assert(
      topupRes.success === false &&
      topupRes.statusCode === 500 &&
      topupRes.errorCode === "DATABASE_TRANSACTION_FAILED" &&
      subRes.success === false &&
      subRes.statusCode === 500 &&
      subRes.errorCode === "DATABASE_TRANSACTION_FAILED",
      "Production Firestore UNAVAILABLE fails closed with 500 DATABASE_TRANSACTION_FAILED"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // TEST 13: Non-production Firestore permission failure triggers fallback safely
  {
    const originalEnv = process.env.NODE_ENV;
    const originalMode = process.env.RAZORPAY_MODE;
    process.env.NODE_ENV = "development";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const orderId = "order_dev_fallback_001";
    const paymentId = "pay_dev_fallback_001";
    const userId = "user-dev-fallback";

    // In non-prod dev, seed pending order in memory
    pendingOrdersStore.set(orderId, {
      orderId,
      userId,
      amount: 9900,
      currency: "INR",
      type: "minutes",
      minutes: 100,
      requests: 0,
      status: "created",
      createdAt: new Date()
    });

    // Simulate IAM permission denied
    db.errorToThrow = {
      message: "7 PERMISSION_DENIED: Missing or insufficient permissions.",
      code: 7
    };

    const res = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    assert(
      res.success === true &&
      res.minutes === 100 &&
      processedPaymentsStore.has(paymentId),
      "Non-production Firestore permission failure permits safe development in-memory fallback"
    );

    // Clean up memory store
    pendingOrdersStore.delete(orderId);
    processedPaymentsStore.delete(paymentId);
    process.env.NODE_ENV = originalEnv;
    if (originalMode) process.env.RAZORPAY_MODE = originalMode;
  }

  // TEST 14: Duplicate verification in production
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const userId = "user-dup-prod";
    const orderId = "order_dup_prod_001";
    const paymentId = "pay_dup_prod_001";

    await db.collection("users").doc(userId).set({
      plan: "free",
      extraMinutes: 0,
      minuteTopupBalance: 0
    });

    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 9900,
      type: "minutes",
      minutes: 100,
      status: "created"
    });

    // First verification
    const res1 = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    // Second (duplicate) verification
    const res2 = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    const userDoc = await db.collection("users").doc(userId).get();
    const userData = userDoc.data();

    assert(
      res1.success === true &&
      res1.alreadyProcessed === false &&
      res2.success === true &&
      res2.alreadyProcessed === true &&
      userData.extraMinutes === 100, // Exactly 100, not double credited!
      "Duplicate verification in production is idempotent and returns alreadyProcessed: true without double-credit"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // TEST 15: Concurrent verification in production
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const userId = "user-conc-prod";
    const orderId = "order_conc_prod_001";
    const paymentId = "pay_conc_prod_001";

    await db.collection("users").doc(userId).set({
      plan: "free",
      extraMinutes: 0,
      minuteTopupBalance: 0
    });

    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 9900,
      type: "minutes",
      minutes: 100,
      status: "created"
    });

    // Run 5 concurrent verify attempts
    const results = await Promise.all([
      fulfillTopupOrder(db as any, { orderId, paymentId, callerUserId: userId, source: "verify-payment" }),
      fulfillTopupOrder(db as any, { orderId, paymentId, callerUserId: userId, source: "verify-payment" }),
      fulfillTopupOrder(db as any, { orderId, paymentId, callerUserId: userId, source: "verify-payment" }),
      fulfillTopupOrder(db as any, { orderId, paymentId, callerUserId: userId, source: "verify-payment" }),
      fulfillTopupOrder(db as any, { orderId, paymentId, callerUserId: userId, source: "verify-payment" })
    ]);

    const initialFulfillments = results.filter(r => r.success && !r.alreadyProcessed);
    const idempotentFulfillments = results.filter(r => r.success && r.alreadyProcessed);

    const userDoc = await db.collection("users").doc(userId).get();
    const userData = userDoc.data();

    assert(
      initialFulfillments.length === 1 &&
      idempotentFulfillments.length === 4 &&
      userData.extraMinutes === 100,
      "Concurrent verification race in production resolves with exactly 1 credit and 4 idempotent results"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // TEST 16: Webhook + verify-payment race in production
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const userId = "user-race-prod";
    const subscriptionId = "sub_race_prod_001";
    const paymentId = "pay_race_prod_001";

    await db.collection("users").doc(userId).set({
      plan: "free",
      monthlyMinuteLimit: 60
    });

    await db.collection("subscriptions").doc(subscriptionId).set({
      subscriptionId,
      userId,
      planId: "pro",
      billingCycle: "monthly",
      status: "created"
    });

    // Simulate parallel race between client verify-payment call and Razorpay webhook
    const [clientRes, webhookRes] = await Promise.all([
      fulfillSubscriptionPayment(db as any, {
        subscriptionId,
        paymentId,
        callerUserId: userId,
        source: "verify-payment"
      }),
      fulfillSubscriptionPayment(db as any, {
        subscriptionId,
        paymentId,
        callerUserId: userId,
        source: "webhook"
      })
    ]);

    const userDoc = await db.collection("users").doc(userId).get();
    const userData = userDoc.data();

    const nonDupCount = [clientRes, webhookRes].filter(r => r.success && !r.alreadyProcessed).length;
    const dupCount = [clientRes, webhookRes].filter(r => r.success && r.alreadyProcessed).length;

    assert(
      clientRes.success &&
      webhookRes.success &&
      nonDupCount === 1 &&
      dupCount === 1 &&
      userData.plan === "pro" &&
      userData.monthlyMinuteLimit === 1200,
      "Webhook + verify-payment race in production resolves atomically to active Pro tier without conflict"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // TEST 17: Missing order / missing subscription in production fails closed (no memory fallback)
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const missingOrderId = "order_prod_missing_999";
    const missingSubId = "sub_prod_missing_999";

    // Even if memory stores happen to hold records, production must ignore them
    pendingOrdersStore.set(missingOrderId, {
      orderId: missingOrderId,
      userId: "user-attacker",
      amount: 9900,
      currency: "INR",
      type: "minutes",
      minutes: 100,
      status: "created",
      createdAt: new Date()
    });

    pendingSubscriptionsStore.set(missingSubId, {
      subscriptionId: missingSubId,
      userId: "user-attacker",
      planId: "team",
      billingCycle: "yearly",
      status: "created",
      createdAt: new Date()
    });

    const topupRes = await fulfillTopupOrder(db as any, {
      orderId: missingOrderId,
      paymentId: "pay_missing_order",
      source: "verify-payment"
    });

    const subRes = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: missingSubId,
      paymentId: "pay_missing_sub",
      source: "verify-payment"
    });

    assert(
      topupRes.success === false &&
      topupRes.statusCode === 404 &&
      topupRes.errorCode === "ORDER_NOT_FOUND" &&
      subRes.success === false &&
      subRes.statusCode === 404 &&
      subRes.errorCode === "SUBSCRIPTION_NOT_FOUND",
      "Missing records in production fail closed with 404; in-memory fallback stores are strictly ignored"
    );

    // Clean up test items from memory store
    pendingOrdersStore.delete(missingOrderId);
    pendingSubscriptionsStore.delete(missingSubId);
    process.env.NODE_ENV = originalEnv;
  }

  // TEST 18: Verification with tampered amount / package in production
  {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.RAZORPAY_MODE;

    const db = new MockInMemoryFirestore();
    const userId = "user-tamper-prod";
    const orderId = "order_tamper_prod_001";
    const paymentId = "pay_tamper_prod_001";

    // Order created with amount 29900 (350 minutes)
    await db.collection("orders").doc(orderId).set({
      orderId,
      userId,
      amount: 29900,
      type: "minutes",
      minutes: 99999, // Tampered client payload
      status: "created"
    });

    await db.collection("users").doc(userId).set({
      plan: "free",
      extraMinutes: 0
    });

    const res = await fulfillTopupOrder(db as any, {
      orderId,
      paymentId,
      callerUserId: userId,
      source: "verify-payment"
    });

    const userDoc = await db.collection("users").doc(userId).get();
    const userData = userDoc.data();

    assert(
      res.success === true &&
      res.minutes === 350 &&
      userData.extraMinutes === 350,
      "Verification in production strictly enforces server-authoritative package quotas over tampered amounts"
    );

    process.env.NODE_ENV = originalEnv;
  }

  // =========================================================================
  // BATCH 4B: WEBHOOK IDENTITY, RECOVERABLE IDEMPOTENCY, TERMINAL EVENTS,
  // FAILED PAYMENTS & SELF-SERVICE CANCELLATION
  // =========================================================================
  const WEBHOOK_TEST_SECRET = "rzp_whsec_test_batch4b_secret_123456";
  function makeSignedWebhookReq(bodyObj: any, headers: Record<string, string> = {}) {
    const rawStr = JSON.stringify(bodyObj);
    const rawBody = Buffer.from(rawStr, "utf8");
    const sig = crypto.createHmac("sha256", WEBHOOK_TEST_SECRET).update(rawBody).digest("hex");
    return {
      body: bodyObj,
      rawBody,
      headers: {
        "x-razorpay-signature": sig,
        ...headers
      }
    };
  }
  function makeMockRes() {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      status(code: number) {
        out.statusCode = code;
        return res;
      },
      json(data: any) {
        out.body = data;
        return res;
      }
    };
    return { res, out };
  }

  // TEST 19: Webhook event identity validation (header, payload fallback, missing, empty, malformed, oversized)
  {
    const hOk = extractAndValidateRazorpayEventId({ "x-razorpay-event-id": "evt_header_001" }, {});
    const pOk = extractAndValidateRazorpayEventId({}, { event_id: "evt_payload_001" });
    const missing = extractAndValidateRazorpayEventId({}, { event: "order.paid" });
    const empty = extractAndValidateRazorpayEventId({ "x-razorpay-event-id": "   " }, {});
    const badChars = extractAndValidateRazorpayEventId({ "x-razorpay-event-id": "evt/../../evil" }, {});
    const oversized = extractAndValidateRazorpayEventId({ "x-razorpay-event-id": "e".repeat(129) }, {});

    assert(
      hOk.valid === true && hOk.eventId === "evt_header_001" && hOk.source === "header" &&
      pOk.valid === true && pOk.eventId === "evt_payload_001" && pOk.source === "payload" &&
      missing.valid === false && missing.statusCode === 400 &&
      empty.valid === false && empty.statusCode === 400 &&
      badChars.valid === false && badChars.statusCode === 400 &&
      oversized.valid === false && oversized.statusCode === 400,
      "Webhook event ID extraction validates header/payload and rejects missing, empty, malformed, and >128 char IDs"
    );
  }

  // TEST 20: Duplicate completed event, concurrent deliveries, stale lease recovery, failure + retry, no double grant
  {
    const origSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_TEST_SECRET;
    const db = new MockInMemoryFirestore();
    let nowMs = 1_700_000_000_000;
    const handler = createRazorpayWebhookHandler({ db: db as any, leaseDurationMs: 5000, nowProvider: () => nowMs, logger: () => {} });

    await db.collection("users").doc("u_wh_1").set({ plan: "free", minuteTopupBalance: 0, extraMinutes: 0 });
    await db.collection("orders").doc("ord_wh_1").set({
      orderId: "ord_wh_1", userId: "u_wh_1", amount: 9900, type: "minutes", minutes: 100, status: "created"
    });

    const payload = {
      event: "order.paid",
      payload: { order: { entity: { id: "ord_wh_1", amount: 9900 } }, payment: { entity: { id: "pay_wh_1", order_id: "ord_wh_1" } } }
    };

    // Simulate active in-progress claim -> concurrent delivery gets 409
    const activeClaim = await claimWebhookEvent(db as any, { eventId: "evt_conc_1", event: "order.paid", leaseDurationMs: 5000, nowMs });
    const rConc = makeMockRes();
    await handler(makeSignedWebhookReq(payload, { "x-razorpay-event-id": "evt_conc_1" }), rConc.res);
    assert(activeClaim.outcome === "claimed" && rConc.out.statusCode === 409 && rConc.out.body?.code === "WEBHOOK_EVENT_IN_PROGRESS",
      "Concurrent webhook delivery while claim is active returns 409 without double-processing");

    // Advance past lease expiration -> stale processing claim is recovered and succeeds once
    nowMs += 6000;
    const rRecov = makeMockRes();
    await handler(makeSignedWebhookReq(payload, { "x-razorpay-event-id": "evt_conc_1" }), rRecov.res);
    // Duplicate completed event -> 200 already_processed, no double grant
    const rDup = makeMockRes();
    await handler(makeSignedWebhookReq(payload, { "x-razorpay-event-id": "evt_conc_1" }), rDup.res);

    const uAfter = (await db.collection("users").doc("u_wh_1").get()).data();
    assert(
      rRecov.out.statusCode === 200 &&
      rDup.out.statusCode === 200 && rDup.out.body?.status === "already_processed" &&
      uAfter.minuteTopupBalance === 100 && uAfter.extraMinutes === 100,
      "Stale claim recovers cleanly, duplicate completed event returns already_processed, and no double entitlement grant occurs"
    );

    // Failure before completion followed by retry succeeds
    const failClaim = await claimWebhookEvent(db as any, { eventId: "evt_retry_1", event: "payment.failed", leaseDurationMs: 5000, nowMs });
    if (failClaim.outcome === "claimed") {
      await failWebhookEvent(db as any, { eventId: "evt_retry_1", claimGeneration: failClaim.claimGeneration, errorMessage: "Transient DB error" });
    }
    const evFailed = (await db.collection("webhook_events").doc("evt_retry_1").get()).data();
    const retryClaim = await claimWebhookEvent(db as any, { eventId: "evt_retry_1", event: "payment.failed", leaseDurationMs: 5000, nowMs });
    if (retryClaim.outcome === "claimed") {
      await completeWebhookEvent(db as any, { eventId: "evt_retry_1", claimGeneration: retryClaim.claimGeneration, resultStatus: "ok", nowMs });
    }
    const evDone = (await db.collection("webhook_events").doc("evt_retry_1").get()).data();
    assert(
      evFailed.status === "failed" && evFailed.processed === false &&
      retryClaim.outcome === "claimed" && retryClaim.recovered === true &&
      evDone.status === "processed" && evDone.processed === true,
      "Failed webhook event is marked failed (not processed) and can be retried to completion"
    );

    process.env.RAZORPAY_WEBHOOK_SECRET = origSecret;
  }

  // TEST 21: Subscription terminal events (cancelled, completed, expired, halted, stale sub guard, missing, notes mismatch, paid-through)
  {
    const db = new MockInMemoryFirestore();
    const nowMs = 1_700_000_000_000;
    const pastSec = Math.floor((nowMs - 3600_000) / 1000);
    const futureSec = Math.floor((nowMs + 86_400_000) / 1000);

    // User has newer sub_new, while older sub_old emits cancelled
    await db.collection("users").doc("u_term_1").set({
      plan: "team", subscriptionId: "sub_new", monthlyMinuteLimit: 5000, monthlyThinkingLimit: 1500, displayName: "Alice"
    });
    await db.collection("subscriptions").doc("sub_old").set({ userId: "u_term_1", status: "active" });
    await db.collection("subscriptions").doc("sub_new").set({ userId: "u_term_1", status: "active" });

    const staleRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_old", event: "subscription.cancelled", notesUserId: "u_term_1", currentEndTimestamp: pastSec, eventTimestampSec: pastSec, nowMs
    });
    const uAfterStale = (await db.collection("users").doc("u_term_1").get()).data();
    assert(
      staleRes.success === true && staleRes.downgradedUser === false && staleRes.skippedUserDowngradeReason === "SUBSCRIPTION_ID_MISMATCH" &&
      uAfterStale.plan === "team" && uAfterStale.subscriptionId === "sub_new",
      "Older subscription terminal event cannot downgrade a newer active subscription"
    );

    // Paid-through future current_end on cancelled preserves access until cycle end
    const paidThruRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_new", event: "subscription.cancelled", notesUserId: "u_term_1", currentEndTimestamp: futureSec, eventTimestampSec: pastSec + 10, nowMs
    });
    const uPaidThru = (await db.collection("users").doc("u_term_1").get()).data();
    assert(
      paidThruRes.success === true && paidThruRes.preservedPaidThrough === true && uPaidThru.plan === "team",
      "Cancelled subscription with future current_end preserves paid-through access"
    );

    // subscription.completed downgrades current subscription and preserves unrelated profile fields
    const compRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_new", event: "subscription.completed", notesUserId: "u_term_1", currentEndTimestamp: pastSec, eventTimestampSec: pastSec + 20, nowMs
    });
    const uComp = (await db.collection("users").doc("u_term_1").get()).data();
    assert(
      compRes.success === true && compRes.downgradedUser === true &&
      uComp.plan === "free" && uComp.subscriptionId === null &&
      uComp.monthlyMinuteLimit === 60 && uComp.displayName === "Alice",
      "subscription.completed downgrades active subscription to free and preserves unrelated user fields"
    );

    // Expired & halted on active subscriptions
    await db.collection("users").doc("u_exp").set({ plan: "pro", subscriptionId: "sub_exp" });
    await db.collection("subscriptions").doc("sub_exp").set({ userId: "u_exp", status: "active" });
    const expRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_exp", event: "subscription.expired", currentEndTimestamp: pastSec, eventTimestampSec: pastSec, nowMs
    });
    await db.collection("users").doc("u_halt").set({ plan: "pro", subscriptionId: "sub_halt" });
    await db.collection("subscriptions").doc("sub_halt").set({ userId: "u_halt", status: "active" });
    const haltRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_halt", event: "subscription.halted", currentEndTimestamp: pastSec, eventTimestampSec: pastSec, nowMs
    });

    // Missing subscription & notes/userId mismatch quarantine safely
    const missingRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_missing", event: "subscription.cancelled", eventTimestampSec: pastSec, nowMs
    });
    const mismatchRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_exp", event: "subscription.cancelled", notesUserId: "u_attacker", eventTimestampSec: pastSec + 1, nowMs
    });
    assert(
      expRes.downgradedUser === true && haltRes.downgradedUser === true &&
      missingRes.quarantined === true && missingRes.errorCode === "SUBSCRIPTION_NOT_FOUND" &&
      mismatchRes.quarantined === true && mismatchRes.errorCode === "OWNERSHIP_MISMATCH",
      "Expired/halted downgrade current subscriptions; missing or mismatched ownership quarantines non-destructively"
    );
  }

  // TEST 22: Failed payment handling (resolved, unresolved, duplicate, stale after success, unchanged status/quota)
  {
    const db = new MockInMemoryFirestore();
    const nowMs = 1_700_000_000_000;
    await db.collection("users").doc("u_fp").set({ plan: "pro", subscriptionId: "sub_fp", monthlyMinuteLimit: 1200 });
    await db.collection("subscriptions").doc("sub_fp").set({
      userId: "u_fp", status: "active", lastPaymentSucceededAtMs: nowMs
    });

    const fp1 = await recordFailedSubscriptionPayment(db as any, {
      paymentId: "pay_fail_1", subscriptionIdHint: "sub_fp", errorCode: "BAD_REQUEST_ERROR", errorDescription: "Card declined", eventCreatedAtSec: Math.floor((nowMs + 5000) / 1000), nowMs: nowMs + 5000
    });
    const fpDup = await recordFailedSubscriptionPayment(db as any, {
      paymentId: "pay_fail_1", subscriptionIdHint: "sub_fp", errorCode: "BAD_REQUEST_ERROR", eventCreatedAtSec: Math.floor((nowMs + 5000) / 1000), nowMs: nowMs + 5000
    });
    const fpStale = await recordFailedSubscriptionPayment(db as any, {
      paymentId: "pay_fail_old", subscriptionIdHint: "sub_fp", errorCode: "OLD_ERR", eventCreatedAtSec: Math.floor((nowMs - 5000) / 1000), nowMs: nowMs + 5000
    });
    const fpUnresolved = await recordFailedSubscriptionPayment(db as any, {
      paymentId: "pay_fail_unknown", nowMs: nowMs + 5000
    });

    const subFp = (await db.collection("subscriptions").doc("sub_fp").get()).data();
    const userFp = (await db.collection("users").doc("u_fp").get()).data();
    assert(
      fp1.resolved === true && fpDup.alreadyRecorded === true && fpStale.skippedStaleFailure === true &&
      fpUnresolved.success === true && fpUnresolved.resolved === false &&
      subFp.status === "active" && subFp.lastFailedPaymentId === "pay_fail_1" &&
      userFp.plan === "pro" && userFp.monthlyMinuteLimit === 1200,
      "payment.failed records audit metadata idempotently, skips stale failures, leaves unresolved safe, and preserves status/plan/quota"
    );
  }

  // TEST 23: Self-service cancellation endpoint (auth, userId spoofing ignored, ownership, missing, terminal, idempotent, SDK boolean true, SDK failure, DB failure)
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_c1").set({ plan: "pro", subscriptionId: "sub_c1" });
    await db.collection("subscriptions").doc("sub_c1").set({ userId: "u_c1", status: "active" });

    await db.collection("users").doc("u_mismatch").set({ plan: "pro", subscriptionId: "sub_c1" });
    await db.collection("users").doc("u_nosub").set({ plan: "free", subscriptionId: null });
    await db.collection("users").doc("u_term").set({ plan: "free", subscriptionId: "sub_term_done" });
    await db.collection("subscriptions").doc("sub_term_done").set({ userId: "u_term", status: "cancelled" });

    const cancelCalls: Array<{ id: string; flag: any }> = [];
    let shouldFailSdk = false;
    const mockRzpClient = {
      subscriptions: {
        async cancel(id: string, flag?: boolean | number) {
          cancelCalls.push({ id, flag });
          if (shouldFailSdk) throw new Error("Razorpay API 503");
          return { id, status: "active" };
        }
      }
    };

    const cancelHandler = createCancelSubscriptionHandler({
      db: db as any,
      getRazorpayClient: () => mockRzpClient,
      logger: () => {}
    });

    // Unauthenticated
    const rUnauth = makeMockRes();
    await cancelHandler({ user: undefined, body: {} } as any, rUnauth.res);
    // Ownership mismatch
    const rMismatch = makeMockRes();
    await cancelHandler({ user: { uid: "u_mismatch" }, body: { userId: "u_c1" } } as any, rMismatch.res);
    // Missing subscription
    const rNoSub = makeMockRes();
    await cancelHandler({ user: { uid: "u_nosub" }, body: {} } as any, rNoSub.res);
    // Already terminal
    const rTerm = makeMockRes();
    await cancelHandler({ user: { uid: "u_term" }, body: {} } as any, rTerm.res);

    // SDK failure -> does not mark cancelled
    shouldFailSdk = true;
    const rSdkFail = makeMockRes();
    await cancelHandler({ user: { uid: "u_c1" }, body: { userId: "u_other" } } as any, rSdkFail.res);
    const subAfterFail = (await db.collection("subscriptions").doc("sub_c1").get()).data();
    assert(
      rUnauth.out.statusCode === 401 &&
      rMismatch.out.statusCode === 403 &&
      rNoSub.out.statusCode === 404 &&
      rTerm.out.statusCode === 200 && rTerm.out.body?.alreadyTerminal === true &&
      rSdkFail.out.statusCode === 502 && subAfterFail.cancelAtCycleEndRequested !== true,
      "Cancel endpoint enforces auth, ownership, missing/terminal checks, and aborts cleanly on SDK failure"
    );

    // SDK success with boolean true + idempotent repeat
    shouldFailSdk = false;
    cancelCalls.length = 0;
    const rSuccess = makeMockRes();
    await cancelHandler({ user: { uid: "u_c1" }, body: { userId: "u_spoofed" } } as any, rSuccess.res);
    const rRepeat = makeMockRes();
    await cancelHandler({ user: { uid: "u_c1" }, body: {} } as any, rRepeat.res);
    const userC1 = (await db.collection("users").doc("u_c1").get()).data();
    const subC1 = (await db.collection("subscriptions").doc("sub_c1").get()).data();

    assert(
      rSuccess.out.statusCode === 200 && rSuccess.out.body?.cancelAtCycleEnd === true &&
      cancelCalls.length === 1 && cancelCalls[0].id === "sub_c1" && cancelCalls[0].flag === true &&
      rRepeat.out.statusCode === 200 && rRepeat.out.body?.alreadyRequested === true &&
      subC1.cancelAtCycleEndRequested === true && userC1.plan === "pro",
      "Cancel endpoint calls razorpay.subscriptions.cancel(subId, true), persists flag without immediate downgrade, and is idempotent"
    );

    // Firestore persistence failure after SDK success returns 500
    const dbFail = new MockInMemoryFirestore();
    await dbFail.collection("users").doc("u_dbfail").set({ plan: "pro", subscriptionId: "sub_dbfail" });
    await dbFail.collection("subscriptions").doc("sub_dbfail").set({ userId: "u_dbfail", status: "active" });
    const origSet = dbFail.collection.bind(dbFail);
    (dbFail as any).collection = (name: string) => {
      const col = origSet(name);
      if (name !== "subscriptions") return col;
      const origDoc = col.doc.bind(col);
      return {
        doc: (id: string) => {
          const d = origDoc(id);
          return { ...d, set: async () => { throw new Error("Simulated Firestore write failure"); } };
        }
      };
    };
    const resDbFail = await cancelUserSubscription(dbFail as any, mockRzpClient, { userId: "u_dbfail", logger: () => {} });
    assert(
      resDbFail.success === false && resDbFail.statusCode === 500 && resDbFail.errorCode === "CANCELLATION_PERSISTENCE_FAILED",
      "Firestore persistence failure after SDK cancellation returns 500 CANCELLATION_PERSISTENCE_FAILED"
    );
  }

  // TEST 24: Stale-worker fencing (overlapping workers, Worker A expires -> Worker B takes over -> Worker A blocked, Worker B succeeds, no false 200)
  {
    const origSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_TEST_SECRET;
    const db = new MockInMemoryFirestore();
    let nowMs = 1_700_100_000_000;

    await db.collection("users").doc("u_fence").set({ plan: "free", minuteTopupBalance: 0, extraMinutes: 0 });
    await db.collection("orders").doc("ord_fence").set({
      orderId: "ord_fence", userId: "u_fence", amount: 9900, type: "minutes", minutes: 100, status: "created"
    });

    const claimA = await claimWebhookEvent(db as any, { eventId: "evt_fence_1", event: "order.paid", leaseDurationMs: 5000, nowMs });
    nowMs += 6000;
    const claimB = await claimWebhookEvent(db as any, { eventId: "evt_fence_1", event: "order.paid", leaseDurationMs: 5000, nowMs });

    assert(claimA.outcome === "claimed" && claimB.outcome === "claimed" && claimB.claimGeneration === 2,
      "Worker B acquires claimGeneration 2 after Worker A lease expires");

    const staleFulfill = await fulfillTopupOrder(db as any, {
      orderId: "ord_fence",
      paymentId: "pay_fence",
      source: "webhook",
      webhookClaim: { eventId: "evt_fence_1", claimGeneration: 1, nowProvider: () => nowMs }
    });
    const staleComplete = await completeWebhookEvent(db as any, {
      eventId: "evt_fence_1",
      claimGeneration: 1,
      nowMs
    });
    const uAfterStale = (await db.collection("users").doc("u_fence").get()).data();
    assert(
      staleFulfill.success === false && staleFulfill.errorCode === "STALE_WEBHOOK_CLAIM" &&
      staleComplete === false && uAfterStale.minuteTopupBalance === 0,
      "Stale Worker A is fenced at transaction boundary: cannot grant entitlements or complete event"
    );

    const bFulfill = await fulfillTopupOrder(db as any, {
      orderId: "ord_fence",
      paymentId: "pay_fence",
      source: "webhook",
      webhookClaim: { eventId: "evt_fence_1", claimGeneration: 2, nowProvider: () => nowMs }
    });
    const bComplete = await completeWebhookEvent(db as any, {
      eventId: "evt_fence_1",
      claimGeneration: 2,
      nowMs
    });
    const uAfterB = (await db.collection("users").doc("u_fence").get()).data();
    assert(
      bFulfill.success === true && bComplete === true && uAfterB.minuteTopupBalance === 100,
      "Active Worker B completes entitlement grant and event completion exactly once"
    );

    let handlerNow = 1_700_200_000_000;
    const handler = createRazorpayWebhookHandler({
      db: db as any,
      leaseDurationMs: 5000,
      nowProvider: () => {
        const current = handlerNow;
        handlerNow += 6000;
        return current;
      },
      logger: () => {}
    });
    await db.collection("orders").doc("ord_fence_2").set({
      orderId: "ord_fence_2", userId: "u_fence", amount: 9900, type: "minutes", minutes: 100, status: "created"
    });
    const rExpired = makeMockRes();
    await handler(
      makeSignedWebhookReq({
        event: "order.paid",
        payload: { order: { entity: { id: "ord_fence_2", amount: 9900 } }, payment: { entity: { id: "pay_fence_2", order_id: "ord_fence_2" } } }
      }, { "x-razorpay-event-id": "evt_fence_expired_2" }),
      rExpired.res
    );
    assert(
      rExpired.out.statusCode === 409 && rExpired.out.body?.code === "STALE_WEBHOOK_CLAIM",
      "Webhook handler returns 409 STALE_WEBHOOK_CLAIM (never false 200) when claim expires before completion"
    );

    process.env.RAZORPAY_WEBHOOK_SECRET = origSecret;
  }

  // TEST 25: Event ordering (older terminal cannot downgrade newer payment; delayed payment cannot reactivate newer terminal; invalid/missing timestamps fail safely)
  {
    const db = new MockInMemoryFirestore();
    const baseSec = 1_700_000_000;
    await db.collection("users").doc("u_ord").set({ plan: "free" });
    await db.collection("subscriptions").doc("sub_ord").set({ userId: "u_ord", status: "created" });

    const payNew = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_ord",
      paymentId: "pay_ord_new",
      source: "webhook",
      planIdHint: "pro",
      billingCycleHint: "monthly",
      currentEndTimestamp: baseSec + 86400,
      eventTimestampSec: baseSec + 100
    });
    assert(payNew.success === true, "Newer subscription payment succeeds");

    const oldTerm = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_ord",
      event: "subscription.cancelled",
      currentEndTimestamp: baseSec + 60,
      eventTimestampSec: baseSec + 50,
      nowMs: (baseSec + 200) * 1000
    });
    const uAfterOldTerm = (await db.collection("users").doc("u_ord").get()).data();
    assert(
      oldTerm.success === true && oldTerm.downgradedUser === false &&
      oldTerm.skippedUserDowngradeReason === "STALE_TERMINAL_BEFORE_PAYMENT" &&
      uAfterOldTerm.plan === "pro",
      "Older terminal event cannot downgrade newer successful subscription payment"
    );

    const missingTsTerm = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_ord",
      event: "subscription.cancelled",
      nowMs: (baseSec + 200) * 1000
    });
    const invalidTsTerm = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_ord",
      event: "subscription.cancelled",
      eventTimestampSec: -5,
      nowMs: (baseSec + 200) * 1000
    });
    assert(
      missingTsTerm.quarantined === true && missingTsTerm.errorCode === "MISSING_EVENT_TIMESTAMP" &&
      invalidTsTerm.quarantined === true && invalidTsTerm.errorCode === "INVALID_EVENT_TIMESTAMP",
      "Missing or invalid terminal event timestamps fail safely without downgrading"
    );

    const newTerm = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_ord",
      event: "subscription.expired",
      currentEndTimestamp: baseSec + 250,
      eventTimestampSec: baseSec + 300,
      nowMs: (baseSec + 300) * 1000
    });
    const uAfterNewTerm = (await db.collection("users").doc("u_ord").get()).data();
    assert(
      newTerm.success === true && newTerm.downgradedUser === true && uAfterNewTerm.plan === "free",
      "Genuinely newer terminal event downgrades subscription to free"
    );

    const delayedPay = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_ord",
      paymentId: "pay_ord_delayed",
      source: "webhook",
      planIdHint: "pro",
      billingCycleHint: "monthly",
      currentEndTimestamp: baseSec + 86400,
      eventTimestampSec: baseSec + 200
    });
    const uAfterDelayed = (await db.collection("users").doc("u_ord").get()).data();
    assert(
      delayedPay.success === false && delayedPay.errorCode === "STALE_PAYMENT_AFTER_TERMINAL" &&
      uAfterDelayed.plan === "free",
      "Delayed successful-payment event cannot reactivate subscription after newer terminal event"
    );
  }

  // TEST 26: Paid-through cancellation verified against actual resolveAuthoritativeUserEntitlement & assertManualTranscriptionAllowed
  {
    const db = new MockInMemoryFirestore();
    const nowMs = 1_700_000_000_000;
    const paidThroughSec = Math.floor((nowMs + 86_400_000) / 1000);
    const paidThroughMs = paidThroughSec * 1000;

    await db.collection("users").doc("u_pt").set({ plan: "pro", subscriptionId: "sub_pt" });
    await db.collection("subscriptions").doc("sub_pt").set({
      userId: "u_pt",
      status: "active",
      currentPeriodEnd: new Date(paidThroughMs).toISOString()
    });

    const cancelPt = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_pt",
      event: "subscription.cancelled",
      currentEndTimestamp: paidThroughSec,
      eventTimestampSec: Math.floor(nowMs / 1000),
      nowMs
    });
    assert(cancelPt.success === true && cancelPt.preservedPaidThrough === true,
      "End-of-cycle cancellation preserves paid-through state");

    const entBefore = await resolveAuthoritativeUserEntitlement(db as any, "u_pt", nowMs + 3600_000);
    const entAfter = await resolveAuthoritativeUserEntitlement(db as any, "u_pt", paidThroughMs + 1000);

    await db.collection("users").doc("u_imm").set({ plan: "pro", subscriptionId: "sub_imm" });
    await db.collection("subscriptions").doc("sub_imm").set({
      userId: "u_imm",
      status: "active",
      currentPeriodEnd: new Date(paidThroughMs).toISOString()
    });
    await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_imm",
      event: "subscription.halted",
      currentEndTimestamp: paidThroughSec,
      eventTimestampSec: Math.floor(nowMs / 1000),
      nowMs
    });
    const manualAfterHalt = await assertManualTranscriptionAllowed(db as any, "u_imm");

    assert(
      entBefore.ok === true && entBefore.entitlement.effectivePlan === "pro" && entBefore.entitlement.manualTranscriptionAllowed === true &&
      entAfter.ok === true && entAfter.entitlement.effectivePlan === "free" && entAfter.entitlement.manualTranscriptionAllowed === false &&
      manualAfterHalt.allowed === false && manualAfterHalt.code === "MANUAL_TRANSCRIPTION_NOT_ALLOWED",
      "Real quota authorization preserves paid access before paid-through boundary, expires at boundary, and blocks after immediate terminal event"
    );
  }

  // TEST 27: Paid-through cancellation lifecycle ordering & equal-timestamp fail-closed policy
  {
    const db = new MockInMemoryFirestore();
    const baseSec = 1_700_000_000;
    const paidThroughSec = baseSec + 86400;
    const nowMs = baseSec * 1000;

    await db.collection("users").doc("u_pt_ord").set({ plan: "pro", subscriptionId: "sub_pt_ord" });
    await db.collection("subscriptions").doc("sub_pt_ord").set({
      userId: "u_pt_ord",
      status: "active",
      currentPeriodEnd: new Date(paidThroughSec * 1000).toISOString(),
      lastPaymentEventTimestampMs: (baseSec - 100) * 1000
    });

    const cancelRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_pt_ord",
      event: "subscription.cancelled",
      currentEndTimestamp: paidThroughSec,
      eventTimestampSec: baseSec + 100,
      nowMs
    });
    const subAfterCancel = (await db.collection("subscriptions").doc("sub_pt_ord").get()).data();
    const entBefore = await resolveAuthoritativeUserEntitlement(db as any, "u_pt_ord", nowMs + 1000);
    assert(
      cancelRes.preservedPaidThrough === true &&
      subAfterCancel.status === "active" &&
      subAfterCancel.paidThroughCancellationEventTimestampMs === (baseSec + 100) * 1000 &&
      entBefore.ok === true && entBefore.entitlement.effectivePlan === "pro",
      "Paid-through cancellation persists paidThroughCancellationEventTimestampMs while preserving active paid access"
    );

    const olderPay = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_pt_ord",
      paymentId: "pay_pt_older",
      source: "webhook",
      planIdHint: "team",
      billingCycleHint: "yearly",
      currentEndTimestamp: paidThroughSec + 999999,
      eventTimestampSec: baseSec + 50
    });
    const subAfterOlder = (await db.collection("subscriptions").doc("sub_pt_ord").get()).data();
    const userAfterOlder = (await db.collection("users").doc("u_pt_ord").get()).data();
    assert(
      olderPay.success === false && olderPay.errorCode === "STALE_PAYMENT_AFTER_CANCELLATION" &&
      subAfterOlder.currentPeriodEnd === new Date(paidThroughSec * 1000).toISOString() &&
      userAfterOlder.plan === "pro",
      "Older payment arriving after paid-through cancellation is rejected without extending or mutating state"
    );

    const equalPay = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_pt_ord",
      paymentId: "pay_pt_equal",
      source: "webhook",
      planIdHint: "team",
      billingCycleHint: "monthly",
      currentEndTimestamp: paidThroughSec + 999999,
      eventTimestampSec: baseSec + 100
    });
    assert(
      equalPay.success === false && equalPay.errorCode === "STALE_PAYMENT_AFTER_CANCELLATION",
      "Equal-timestamp payment after paid-through cancellation fails closed (STALE_PAYMENT_AFTER_CANCELLATION)"
    );

    const newerExp = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_pt_ord",
      event: "subscription.expired",
      currentEndTimestamp: paidThroughSec,
      eventTimestampSec: baseSec + 200,
      nowMs: nowMs + 200_000
    });
    const userAfterExp = (await db.collection("users").doc("u_pt_ord").get()).data();
    assert(
      newerExp.success === true && newerExp.downgradedUser === true && userAfterExp.plan === "free",
      "Genuinely newer immediate terminal event revokes paid-through access cleanly"
    );
  }

  // TEST 28: Genuinely overlapping webhook handlers (Worker A paused before business tx -> Worker B takes over -> Worker A fenced with 409)
  {
    const origSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_TEST_SECRET;
    const db = new MockInMemoryFirestore();
    let nowMs = 1_700_300_000_000;

    await db.collection("users").doc("u_ov").set({ plan: "free", minuteTopupBalance: 0, extraMinutes: 0 });
    await db.collection("orders").doc("ord_ov").set({
      orderId: "ord_ov", userId: "u_ov", amount: 9900, type: "minutes", minutes: 100, status: "created"
    });

    const handler = createRazorpayWebhookHandler({
      db: db as any,
      leaseDurationMs: 5000,
      nowProvider: () => nowMs,
      logger: () => {}
    });

    let releaseWorkerA!: () => void;
    const workerABarrier = new Promise<void>((resolve) => {
      releaseWorkerA = resolve;
    });
    let workerAPausedSignal!: () => void;
    const workerAPaused = new Promise<void>((resolve) => {
      workerAPausedSignal = resolve;
    });

    db.onBeforeRunTransaction = async (txIndex) => {
      if (txIndex === 2) {
        workerAPausedSignal();
        await workerABarrier;
      }
    };

    const reqObj = makeSignedWebhookReq(
      {
        event: "order.paid",
        payload: {
          order: { entity: { id: "ord_ov", amount: 9900 } },
          payment: { entity: { id: "pay_ov", order_id: "ord_ov" } }
        }
      },
      { "x-razorpay-event-id": "evt_ov_1" }
    );

    const resA = makeMockRes();
    const promiseA = handler(reqObj, resA.res);

    await workerAPaused;
    const claimSnapA = (await db.collection("webhook_events").doc("evt_ov_1").get()).data();
    assert(claimSnapA.claimGeneration === 1 && claimSnapA.status === "processing",
      "Worker A claimed generation 1 and paused before business transaction");

    nowMs += 6000;
    const resB = makeMockRes();
    await handler(reqObj, resB.res);
    assert(resB.out.statusCode === 200 && resB.out.body?.status === "ok",
      "Overlapping Worker B takes over expired claim and completes with HTTP 200");

    releaseWorkerA();
    await promiseA;

    const uOv = (await db.collection("users").doc("u_ov").get()).data();
    const evOv = (await db.collection("webhook_events").doc("evt_ov_1").get()).data();
    assert(
      resA.out.statusCode === 409 && resA.out.body?.code === "STALE_WEBHOOK_CLAIM" &&
      uOv.minuteTopupBalance === 100 && uOv.extraMinutes === 100 &&
      evOv.status === "processed" && evOv.claimGeneration === 2,
      "Resumed Worker A is fenced with 409 STALE_WEBHOOK_CLAIM; Worker B's single grant and claimGeneration 2 remain intact"
    );

    db.onBeforeRunTransaction = null;
    await db.collection("orders").doc("ord_ov_rev").set({
      orderId: "ord_ov_rev", userId: "u_ov", amount: 9900, type: "minutes", minutes: 100, status: "created"
    });
    const reqRev = makeSignedWebhookReq(
      {
        event: "order.paid",
        payload: {
          order: { entity: { id: "ord_ov_rev", amount: 9900 } },
          payment: { entity: { id: "pay_ov_rev", order_id: "ord_ov_rev" } }
        }
      },
      { "x-razorpay-event-id": "evt_ov_rev" }
    );
    const rRev1 = makeMockRes();
    const rRev2 = makeMockRes();
    await Promise.all([handler(reqRev, rRev1.res), handler(reqRev, rRev2.res)]);
    const uOvRev = (await db.collection("users").doc("u_ov").get()).data();
    const statuses = [rRev1.out.statusCode, rRev2.out.statusCode].sort();
    assert(
      statuses[0] === 200 && (statuses[1] === 200 || statuses[1] === 409) &&
      uOvRev.minuteTopupBalance === 200 && uOvRev.extraMinutes === 200,
      "Concurrent handlers with valid claim serialize cleanly and grant entitlement exactly once"
    );

    process.env.RAZORPAY_WEBHOOK_SECRET = origSecret;
  }

  // TEST 29: Corrective Pass 3 — Monotonic Subscription Lifecycle Ordering
  {
    const db = new MockInMemoryFirestore();
    const baseSec = 1_700_400_000;
    const paidThroughSec = baseSec + 86400;
    const nowMs = baseSec * 1000;

    // 29.1 Newer paid-through cancellation (t=400) followed by older terminal event (t=200)
    await db.collection("users").doc("u_m1").set({ plan: "pro", subscriptionId: "sub_m1", monthlyMinuteLimit: 1200 });
    await db.collection("subscriptions").doc("sub_m1").set({
      userId: "u_m1",
      status: "active",
      currentPeriodEnd: new Date(paidThroughSec * 1000).toISOString(),
      paidThroughCancellationEventTimestampMs: (baseSec + 400) * 1000,
      cancelAtCycleEndRequested: true
    });
    const olderTerm = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_m1",
      event: "subscription.halted",
      currentEndTimestamp: paidThroughSec,
      eventTimestampSec: baseSec + 200,
      nowMs
    });
    const subM1 = (await db.collection("subscriptions").doc("sub_m1").get()).data();
    const userM1 = (await db.collection("users").doc("u_m1").get()).data();
    assert(
      olderTerm.success === true && olderTerm.downgradedUser === false &&
      olderTerm.skippedUserDowngradeReason === "STALE_TERMINAL_BEFORE_PAYMENT" &&
      subM1.status === "active" && subM1.cancelAtCycleEndRequested === true &&
      userM1.plan === "pro" && userM1.subscriptionId === "sub_m1",
      "29.1 Older terminal event cannot downgrade or mutate newer paid-through cancellation"
    );

    // 29.2 Newer terminal event (t=500) followed by older paid-through cancellation (t=300)
    await db.collection("users").doc("u_m2").set({ plan: "free", subscriptionId: null, monthlyMinuteLimit: 60 });
    await db.collection("subscriptions").doc("sub_m2").set({
      userId: "u_m2",
      status: "expired",
      terminalEventTimestampMs: (baseSec + 500) * 1000
    });
    const olderCancel = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_m2",
      event: "subscription.cancelled",
      currentEndTimestamp: paidThroughSec,
      eventTimestampSec: baseSec + 300,
      nowMs
    });
    const subM2 = (await db.collection("subscriptions").doc("sub_m2").get()).data();
    const userM2 = (await db.collection("users").doc("u_m2").get()).data();
    assert(
      olderCancel.success === true && olderCancel.downgradedUser === false &&
      olderCancel.skippedUserDowngradeReason === "STALE_TERMINAL_BEFORE_PAYMENT" &&
      subM2.status === "expired" && subM2.cancelAtCycleEndRequested !== true &&
      userM2.plan === "free",
      "29.2 Older paid-through cancellation cannot reactivate or restore an already-terminal subscription"
    );

    // 29.3 Missing timestamp with NO previous payment marker -> quarantined, zero mutation
    await db.collection("users").doc("u_m3").set({ plan: "pro", subscriptionId: "sub_m3", monthlyMinuteLimit: 1200 });
    await db.collection("subscriptions").doc("sub_m3").set({
      userId: "u_m3",
      status: "active",
      currentPeriodEnd: new Date(paidThroughSec * 1000).toISOString()
    });
    const noTsCancel = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_m3",
      event: "subscription.cancelled",
      currentEndTimestamp: paidThroughSec,
      nowMs
    });
    const subM3 = (await db.collection("subscriptions").doc("sub_m3").get()).data();
    const userM3 = (await db.collection("users").doc("u_m3").get()).data();
    assert(
      noTsCancel.success === false && noTsCancel.quarantined === true && noTsCancel.errorCode === "MISSING_EVENT_TIMESTAMP" &&
      subM3.status === "active" && subM3.cancelAtCycleEndRequested !== true &&
      userM3.plan === "pro" && userM3.subscriptionId === "sub_m3",
      "29.3 Lifecycle cancellation with missing timestamp and no prior marker is quarantined without mutating state"
    );

    // 29.4 Successful payment at t=300 followed by older payment at t=200
    await db.collection("users").doc("u_m4").set({ plan: "free" });
    await db.collection("subscriptions").doc("sub_m4").set({ userId: "u_m4", status: "created" });
    const pay300 = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_m4",
      paymentId: "pay_m4_300",
      source: "webhook",
      planIdHint: "pro",
      billingCycleHint: "monthly",
      currentEndTimestamp: baseSec + 86400,
      eventTimestampSec: baseSec + 300
    });
    const periodAfter300 = (await db.collection("subscriptions").doc("sub_m4").get()).data().currentPeriodEnd;
    const pay200 = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_m4",
      paymentId: "pay_m4_200",
      source: "webhook",
      planIdHint: "team",
      billingCycleHint: "yearly",
      currentEndTimestamp: baseSec + 999999,
      eventTimestampSec: baseSec + 200
    });
    const subM4 = (await db.collection("subscriptions").doc("sub_m4").get()).data();
    const userM4 = (await db.collection("users").doc("u_m4").get()).data();
    const txn200 = await db.collection("transactions").doc("pay_m4_200").get();
    assert(
      pay300.success === true && pay200.success === false && pay200.errorCode === "STALE_PAYMENT_ORDERING" &&
      subM4.currentPeriodEnd === periodAfter300 && subM4.lastPaymentEventTimestampMs === (baseSec + 300) * 1000 &&
      userM4.plan === "pro" && !txn200.exists,
      "29.4 Older payment (t=200) after newer payment (t=300) is rejected without overwriting period or markers"
    );

    // 29.5 Equal payment timestamp (t=300 with distinct paymentId) -> rejected without mutation
    const pay300Equal = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_m4",
      paymentId: "pay_m4_300_dup_ts",
      source: "webhook",
      planIdHint: "team",
      billingCycleHint: "yearly",
      currentEndTimestamp: baseSec + 999999,
      eventTimestampSec: baseSec + 300
    });
    const txnEqual = await db.collection("transactions").doc("pay_m4_300_dup_ts").get();
    assert(
      pay300Equal.success === false && pay300Equal.errorCode === "STALE_PAYMENT_ORDERING" &&
      (await db.collection("users").doc("u_m4").get()).data().plan === "pro" && !txnEqual.exists,
      "29.5 Equal-timestamp distinct payment is rejected without mutating subscription, user, or ledger"
    );

    // 29.6 Already-processed duplicate paymentId returns idempotent success even when timestamp would fail ordering
    const payDupIdempotent = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_m4",
      paymentId: "pay_m4_300",
      source: "webhook",
      planIdHint: "pro",
      billingCycleHint: "monthly",
      currentEndTimestamp: baseSec + 86400,
      eventTimestampSec: baseSec + 100
    });
    assert(
      payDupIdempotent.success === true && payDupIdempotent.alreadyProcessed === true &&
      payDupIdempotent.planId === "pro",
      "29.6 Already-processed duplicate paymentId preserves idempotent success regardless of ordering guard"
    );
  }

  console.log("===============================================================");
  console.log(`SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("===============================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
