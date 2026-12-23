/**
 * ECHO NOTE â€” STEP 1F: BILLING RELIABILITY & IDEMPOTENCY AUDIT SUITE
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
  cancelUserSubscription,
  downgradeUserPlanToFree
} from "../middleware/billingFulfillment.ts";

const { createRazorpayWebhookHandler, createCancelSubscriptionHandler, createDowngradePlanHandler, createVerifyPaymentHandler } = await import("../server.ts");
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
  console.log("ðŸš€ STARTING ECHO NOTE BILLING RELIABILITY & IDEMPOTENCY TESTS");
  console.log("===============================================================");
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`â€¢ ${testName}... âœ… PASSED`);
      passed++;
    } else {
      console.error(`â€¢ ${testName}... âŒ FAILED ${detail ? `(${detail})` : ""}`);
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
    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc(subscriptionId).set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc(subscriptionId).set({ billingOwnerType: "personal", organizationId: null,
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

  // TEST 6: Tenant Isolation â€” Caller User ID mismatch is strictly rejected
  {
    const db = new MockInMemoryFirestore();
    const legitimateOwner = "user-alice";
    const attacker = "user-mallory";
    const orderId = "order_min_hack";
    const paymentId = "pay_min_hack";

    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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

  // TEST 7: Tampering Protection â€” Amount mismatch with package definition is rejected
  {
    const db = new MockInMemoryFirestore();
    const userId = "user-frank";
    const orderId = "order_tampered";
    const paymentId = "pay_tampered";

    // Tampered order claiming 1000 minutes for only 9900 paise
    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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
      res.success === false &&
      res.errorCode === "DATABASE_TRANSACTION_FAILED" &&
      res.statusCode === 500 &&
      !processedPaymentsStore.has(paymentId) &&
      !(await db.collection("transactions").doc(paymentId).get()).exists,
      "Non-production Firestore permission failure fails closed without granting entitlements or writing processedPaymentsStore"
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

    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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

    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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

    await db.collection("subscriptions").doc(subscriptionId).set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc(orderId).set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc("ord_wh_1").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_old").set({ billingOwnerType: "personal", organizationId: null, userId: "u_term_1", status: "active" });
    await db.collection("subscriptions").doc("sub_new").set({ billingOwnerType: "personal", organizationId: null, userId: "u_term_1", status: "active" });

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
    await db.collection("subscriptions").doc("sub_exp").set({ billingOwnerType: "personal", organizationId: null, userId: "u_exp", status: "active" });
    const expRes = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_exp", event: "subscription.expired", currentEndTimestamp: pastSec, eventTimestampSec: pastSec, nowMs
    });
    await db.collection("users").doc("u_halt").set({ plan: "pro", subscriptionId: "sub_halt" });
    await db.collection("subscriptions").doc("sub_halt").set({ billingOwnerType: "personal", organizationId: null, userId: "u_halt", status: "active" });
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
      expRes.downgradedUser === true && haltRes.downgradedUser === false &&
      haltRes.skippedUserDowngradeReason === "PAYMENT_SUSPENDED" &&
      (await db.collection("subscriptions").doc("sub_halt").get()).data().status === "halted" &&
      (await db.collection("users").doc("u_halt").get()).data().plan === "pro" &&
      (await db.collection("users").doc("u_halt").get()).data().subscriptionId === "sub_halt" &&
      missingRes.quarantined === true && missingRes.errorCode === "SUBSCRIPTION_NOT_FOUND" &&
      mismatchRes.quarantined === true && mismatchRes.errorCode === "OWNERSHIP_MISMATCH",
      "Expired subscriptions downgrade; halted subscriptions preserve the paid profile while recording payment suspension; missing or mismatched ownership quarantines non-destructively"
    );
  }

  // TEST 22: Failed payment handling (resolved, unresolved, duplicate, stale after success, unchanged status/quota)
  {
    const db = new MockInMemoryFirestore();
    const nowMs = 1_700_000_000_000;
    await db.collection("users").doc("u_fp").set({ plan: "pro", subscriptionId: "sub_fp", monthlyMinuteLimit: 1200 });
    await db.collection("subscriptions").doc("sub_fp").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_c1").set({ billingOwnerType: "personal", organizationId: null, userId: "u_c1", status: "active" });

    await db.collection("users").doc("u_mismatch").set({ plan: "pro", subscriptionId: "sub_c1" });
    await db.collection("users").doc("u_nosub").set({ plan: "free", subscriptionId: null });
    await db.collection("users").doc("u_term").set({ plan: "free", subscriptionId: "sub_term_done" });
    await db.collection("subscriptions").doc("sub_term_done").set({ billingOwnerType: "personal", organizationId: null, userId: "u_term", status: "cancelled" });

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
    await dbFail.collection("subscriptions").doc("sub_dbfail").set({ billingOwnerType: "personal", organizationId: null, userId: "u_dbfail", status: "active" });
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
    await db.collection("orders").doc("ord_fence").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc("ord_fence_2").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_ord").set({ billingOwnerType: "personal", organizationId: null, userId: "u_ord", status: "created" });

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
    await db.collection("subscriptions").doc("sub_pt").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_imm").set({ billingOwnerType: "personal", organizationId: null,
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
    const userAfterHalt = (await db.collection("users").doc("u_imm").get()).data();
    const subAfterHalt = (await db.collection("subscriptions").doc("sub_imm").get()).data();

    assert(
      entBefore.ok === true && entBefore.entitlement.effectivePlan === "pro" && entBefore.entitlement.manualTranscriptionAllowed === true &&
      entAfter.ok === true && entAfter.entitlement.effectivePlan === "free" && entAfter.entitlement.manualTranscriptionAllowed === false &&
      manualAfterHalt.allowed === false && manualAfterHalt.code === "MANUAL_TRANSCRIPTION_NOT_ALLOWED" &&
      userAfterHalt.plan === "pro" && userAfterHalt.subscriptionId === "sub_imm" &&
      subAfterHalt.status === "halted",
      "Real quota authorization preserves paid access before paid-through boundary, expires at boundary, and suspends entitlements on halt without erasing paid-plan linkage"
    );
  }

  // TEST 27: Paid-through cancellation lifecycle ordering & equal-timestamp fail-closed policy
  {
    const db = new MockInMemoryFirestore();
    const baseSec = 1_700_000_000;
    const paidThroughSec = baseSec + 86400;
    const nowMs = baseSec * 1000;

    await db.collection("users").doc("u_pt_ord").set({ plan: "pro", subscriptionId: "sub_pt_ord" });
    await db.collection("subscriptions").doc("sub_pt_ord").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc("ord_ov").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("orders").doc("ord_ov_rev").set({ billingOwnerType: "personal", organizationId: null,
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

  // TEST 29: Corrective Pass 3 â€” Monotonic Subscription Lifecycle Ordering
  {
    const db = new MockInMemoryFirestore();
    const baseSec = 1_700_400_000;
    const paidThroughSec = baseSec + 86400;
    const nowMs = baseSec * 1000;

    // 29.1 Newer paid-through cancellation (t=400) followed by older terminal event (t=200)
    await db.collection("users").doc("u_m1").set({ plan: "pro", subscriptionId: "sub_m1", monthlyMinuteLimit: 1200 });
    await db.collection("subscriptions").doc("sub_m1").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_m2").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_m3").set({ billingOwnerType: "personal", organizationId: null,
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
    await db.collection("subscriptions").doc("sub_m4").set({ billingOwnerType: "personal", organizationId: null, userId: "u_m4", status: "created" });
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

    // 29.7 Halted subscriptions suspend entitlements but accept a strictly newer successful payment.
    await db.collection("users").doc("u_halt_recovery").set({ plan: "pro", subscriptionId: "sub_halt_recovery" });
    await db.collection("subscriptions").doc("sub_halt_recovery").set({
      billingOwnerType: "personal", organizationId: null, userId: "u_halt_recovery",
      planId: "pro", billingCycle: "monthly", status: "active",
      currentPeriodEnd: new Date((baseSec + 86400) * 1000).toISOString()
    });
    const haltEvent = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_halt_recovery", event: "subscription.halted",
      currentEndTimestamp: baseSec + 86400, eventTimestampSec: baseSec + 400, nowMs
    });
    const haltedEntitlement = await resolveAuthoritativeUserEntitlement(db as any, "u_halt_recovery", nowMs + 1000);
    const staleRecovery = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_halt_recovery", paymentId: "pay_halt_stale", source: "webhook",
      planIdHint: "pro", billingCycleHint: "monthly", currentEndTimestamp: baseSec + 86400,
      eventTimestampSec: baseSec + 400
    });
    const recoveredPayment = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_halt_recovery", paymentId: "pay_halt_recovered", source: "webhook",
      planIdHint: "pro", billingCycleHint: "monthly", currentEndTimestamp: baseSec + 86400,
      eventTimestampSec: baseSec + 401
    });
    const recoveredSub = (await db.collection("subscriptions").doc("sub_halt_recovery").get()).data();
    const recoveredUser = (await db.collection("users").doc("u_halt_recovery").get()).data();
    const recoveredEntitlement = await resolveAuthoritativeUserEntitlement(db as any, "u_halt_recovery", nowMs + 2000);
    assert(
      haltEvent.success === true && haltEvent.downgradedUser === false &&
      haltedEntitlement.ok === true && haltedEntitlement.entitlement.effectivePlan === "free" &&
      staleRecovery.success === false && staleRecovery.errorCode === "STALE_PAYMENT_ORDERING" &&
      recoveredPayment.success === true && recoveredSub.status === "active" &&
      recoveredUser.plan === "pro" && recoveredUser.subscriptionId === "sub_halt_recovery" &&
      recoveredEntitlement.ok === true && recoveredEntitlement.entitlement.effectivePlan === "pro",
      "29.7 Halt suspends paid entitlements without deleting paid linkage; stale payment is rejected and newer successful payment restores access"
    );
  }

  // =========================================================================
  // 30. WORKSTREAM 4B BATCH 3: RECOVERABLE PERSONAL PAID-TO-FREE DOWNGRADE
  // =========================================================================
  console.log("\n--- Section 30: Recoverable Personal Paid-to-Free Downgrade ---");

  // 30.1 Team -> Free successful immediate downgrade + 30.15/30.16 top-up & reservation preservation & Free limits
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_team").set({
      uid: "u_dg_team",
      plan: "team",
      subscriptionId: "sub_dg_team",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500,
      minuteTopupBalance: 250,
      extraMinutes: 250,
      thinkingTopupBalance: 120,
      monthlyMinutesUsed: 410,
      monthlyThinkingUsed: 33,
      aiRequestReservedCount: 2,
      aiTopupReservedCount: 1,
      transcriptionReservedMinutes: 15,
      displayName: "Team User"
    });
    await db.collection("subscriptions").doc("sub_dg_team").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_team",
      userId: "u_dg_team",
      planId: "team",
      status: "active"
    });

    const cancelCalls: Array<{ id: string; atCycleEnd: any }> = [];
    const mockRzp = {
      subscriptions: {
        cancel: async (id: string, atCycleEnd?: boolean | number) => {
          cancelCalls.push({ id, atCycleEnd });
          return { id, status: "cancelled" };
        },
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };

    const handler = createDowngradePlanHandler({ db, getRazorpayClient: () => mockRzp });
    const req: any = { user: { uid: "u_dg_team" }, body: { targetPlanId: "free" } };
    let resStatus = 200;
    let resBody: any;
    const res: any = {
      status(code: number) { resStatus = code; return this; },
      json(payload: any) { resBody = payload; return this; }
    };
    await handler(req, res);

    const userAfter = (await db.collection("users").doc("u_dg_team").get()).data();
    const subAfter = (await db.collection("subscriptions").doc("sub_dg_team").get()).data();

    assert(
      resStatus === 200 && resBody?.success === true && resBody?.plan === "free" &&
      cancelCalls.length === 1 && cancelCalls[0].id === "sub_dg_team" && cancelCalls[0].atCycleEnd === false &&
      userAfter.plan === "free" &&
      userAfter.monthlyMinuteLimit === SERVER_PLAN_LIMITS.free.minutes &&
      userAfter.monthlyThinkingLimit === SERVER_PLAN_LIMITS.free.thinking &&
      userAfter.subscriptionId === null &&
      userAfter.subscriptionStatus === "free" &&
      userAfter.downgradeInProgress === false &&
      subAfter.status === "cancelled" &&
      subAfter.downgradeInProgress === false &&
      typeof subAfter.terminalEventTimestampMs === "number",
      "30.1 & 30.16 Team -> Free immediate downgrade cancels Razorpay sub, marks sub cancelled, and sets Free limits"
    );

    assert(
      userAfter.minuteTopupBalance === 250 &&
      userAfter.extraMinutes === 250 &&
      userAfter.thinkingTopupBalance === 120 &&
      userAfter.monthlyMinutesUsed === 410 &&
      userAfter.monthlyThinkingUsed === 33 &&
      userAfter.aiRequestReservedCount === 2 &&
      userAfter.aiTopupReservedCount === 1 &&
      userAfter.transcriptionReservedMinutes === 15 &&
      userAfter.displayName === "Team User",
      "30.15 Immediate downgrade preserves top-up balances, usage counters, active reservations, and profile fields"
    );
  }

  // 30.2 Pro -> Free successful immediate downgrade
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_pro").set({
      uid: "u_dg_pro",
      plan: "pro",
      subscriptionId: "sub_dg_pro",
      monthlyMinuteLimit: 1200,
      monthlyThinkingLimit: 250
    });
    await db.collection("subscriptions").doc("sub_dg_pro").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_pro",
      userId: "u_dg_pro",
      planId: "pro",
      status: "active"
    });
    const mockRzp = {
      subscriptions: {
        cancel: async (id: string) => ({ id, status: "cancelled" }),
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };
    const r = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_pro", targetPlanId: "free" });
    const u = (await db.collection("users").doc("u_dg_pro").get()).data();
    assert(
      r.success === true && r.previousPlan === "pro" && r.plan === "free" &&
      u.plan === "free" && u.monthlyMinuteLimit === 60 && u.monthlyThinkingLimit === 10 && u.subscriptionId === null,
      "30.2 Pro -> Free immediate downgrade updates plan and limits to Free"
    );
  }

  // 30.3 Paid-to-paid downgrade rejection (Team -> Pro, Team -> Team, Pro -> Enterprise, unknown)
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_p2p").set({
      uid: "u_dg_p2p",
      plan: "team",
      subscriptionId: "sub_dg_p2p",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500
    });
    let cancelCalled = false;
    const mockRzp = {
      subscriptions: {
        cancel: async () => { cancelCalled = true; return { status: "cancelled" }; }
      }
    };
    for (const badTarget of ["pro", "team", "enterprise", "unknown_tier"]) {
      const r = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_p2p", targetPlanId: badTarget });
      assert(
        r.success === false && r.statusCode === 400 && r.errorCode === "INVALID_DOWNGRADE_TARGET" && !cancelCalled,
        `30.3 Paid-to-paid / invalid target '${badTarget}' is rejected without cancelling`
      );
    }
    const u = (await db.collection("users").doc("u_dg_p2p").get()).data();
    assert(u.plan === "team" && u.monthlyMinuteLimit === 5000, "30.3b Rejected paid-to-paid leaves user state unchanged");
  }

  // 30.4 No existing subscription -> downgrades cleanly without calling Razorpay
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_nosub").set({
      uid: "u_dg_nosub",
      plan: "pro",
      subscriptionId: null,
      monthlyMinuteLimit: 1200,
      monthlyThinkingLimit: 250
    });
    let rzpCalled = false;
    const r = await downgradeUserPlanToFree(
      db as any,
      () => { rzpCalled = true; return { subscriptions: { cancel: async () => ({}) } }; },
      { userId: "u_dg_nosub", targetPlanId: "free" }
    );
    const u = (await db.collection("users").doc("u_dg_nosub").get()).data();
    assert(
      r.success === true && !rzpCalled && u.plan === "free" && u.monthlyMinuteLimit === 60 && u.monthlyThinkingLimit === 10,
      "30.4 Downgrade with no existing subscription succeeds without calling Razorpay"
    );
  }

  // 30.5 Confirmed already-terminal Razorpay subscription (cancel throws 400, fetch confirms cancelled)
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_term").set({
      uid: "u_dg_term",
      plan: "pro",
      subscriptionId: "sub_dg_term",
      monthlyMinuteLimit: 1200,
      monthlyThinkingLimit: 250
    });
    await db.collection("subscriptions").doc("sub_dg_term").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_term",
      userId: "u_dg_term",
      planId: "pro",
      status: "active"
    });
    const mockRzp = {
      subscriptions: {
        cancel: async () => { throw { statusCode: 400, error: { description: "Subscription is already cancelled" } }; },
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };
    const r = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_term", targetPlanId: "free" });
    const u = (await db.collection("users").doc("u_dg_term").get()).data();
    const s = (await db.collection("subscriptions").doc("sub_dg_term").get()).data();
    assert(
      r.success === true && u.plan === "free" && u.subscriptionId === null && s.status === "cancelled" && s.downgradeInProgress === false,
      "30.5 Already-terminal subscription confirmed via Razorpay fetch finalizes downgrade cleanly"
    );
  }

  // 30.6 Razorpay cancellation failure (cancel throws 400/502, fetch still active -> fails closed, preserves intent)
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_fail").set({
      uid: "u_dg_fail",
      plan: "team",
      subscriptionId: "sub_dg_fail",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500
    });
    await db.collection("subscriptions").doc("sub_dg_fail").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_fail",
      userId: "u_dg_fail",
      planId: "team",
      status: "active"
    });
    const mockRzp = {
      subscriptions: {
        cancel: async () => { throw { statusCode: 502, error: { description: "Upstream timeout" } }; },
        fetch: async (id: string) => ({ id, status: "active" })
      }
    };
    const r = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_fail", targetPlanId: "free" });
    const u = (await db.collection("users").doc("u_dg_fail").get()).data();
    const s = (await db.collection("subscriptions").doc("sub_dg_fail").get()).data();
    assert(
      r.success === false && r.statusCode === 502 && r.errorCode === "RAZORPAY_CANCEL_FAILED" &&
      u.plan === "team" && u.monthlyMinuteLimit === 5000 && u.subscriptionId === "sub_dg_fail" &&
      s.downgradeInProgress === true && s.downgradeTargetPlan === "free",
      "30.6 Razorpay cancellation failure leaves user on paid plan and preserves downgradeInProgress fence"
    );
  }

  // 30.7 & 30.8 Firestore finalization failure after Razorpay cancel, followed by successful retry
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_retry").set({
      uid: "u_dg_retry",
      plan: "pro",
      subscriptionId: "sub_dg_retry",
      monthlyMinuteLimit: 1200,
      monthlyThinkingLimit: 250
    });
    await db.collection("subscriptions").doc("sub_dg_retry").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_retry",
      userId: "u_dg_retry",
      planId: "pro",
      status: "active"
    });

    let txCount = 0;
    db.onBeforeRunTransaction = async () => {
      txCount++;
      if (txCount === 2) {
        throw new Error("Simulated Phase 3 Firestore failure");
      }
    };
    let rzpState = "active";
    const mockRzp = {
      subscriptions: {
        cancel: async (id: string) => {
          if (rzpState === "cancelled") {
            throw { statusCode: 400, error: { description: "Already cancelled" } };
          }
          rzpState = "cancelled";
          return { id, status: "cancelled" };
        },
        fetch: async (id: string) => ({ id, status: rzpState })
      }
    };

    const failRes = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_retry", targetPlanId: "free" });
    const uMid = (await db.collection("users").doc("u_dg_retry").get()).data();
    const sMid = (await db.collection("subscriptions").doc("sub_dg_retry").get()).data();
    assert(
      failRes.success === false && failRes.statusCode === 500 && failRes.errorCode === "DATABASE_FINALIZATION_FAILED" &&
      rzpState === "cancelled" && uMid.plan === "pro" && sMid.downgradeInProgress === true,
      "30.7 Phase 3 Firestore failure returns 500 and preserves durable intent for recovery"
    );

    db.onBeforeRunTransaction = null;
    const retryRes = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_retry", targetPlanId: "free" });
    const uEnd = (await db.collection("users").doc("u_dg_retry").get()).data();
    const sEnd = (await db.collection("subscriptions").doc("sub_dg_retry").get()).data();
    assert(
      retryRes.success === true && uEnd.plan === "free" && uEnd.monthlyMinuteLimit === 60 &&
      uEnd.subscriptionId === null && sEnd.status === "cancelled" && sEnd.downgradeInProgress === false,
      "30.8 Retry after Phase 3 failure confirms Razorpay terminal state and finalizes Free downgrade"
    );
  }

  // 30.9 Duplicate downgrade request after completion
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_dup").set({
      uid: "u_dg_dup",
      plan: "pro",
      subscriptionId: "sub_dg_dup",
      monthlyMinuteLimit: 1200,
      monthlyThinkingLimit: 250
    });
    await db.collection("subscriptions").doc("sub_dg_dup").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_dup",
      userId: "u_dg_dup",
      planId: "pro",
      status: "active"
    });
    let cancelCalls = 0;
    const mockRzp = {
      subscriptions: {
        cancel: async (id: string) => { cancelCalls++; return { id, status: "cancelled" }; },
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };
    const first = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_dup", targetPlanId: "free" });
    const second = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_dup", targetPlanId: "free" });
    assert(
      first.success === true && second.success === false && second.errorCode === "ALREADY_FREE_PLAN" && cancelCalls === 1,
      "30.9 Duplicate downgrade request after completion is rejected without re-calling Razorpay"
    );
  }

  // 30.10 Concurrent downgrade requests
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_conc").set({
      uid: "u_dg_conc",
      plan: "team",
      subscriptionId: "sub_dg_conc",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500
    });
    await db.collection("subscriptions").doc("sub_dg_conc").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_conc",
      userId: "u_dg_conc",
      planId: "team",
      status: "active"
    });
    let rzpState = "active";
    const mockRzp = {
      subscriptions: {
        cancel: async (id: string) => {
          await new Promise((r) => setTimeout(r, 15));
          if (rzpState === "cancelled") {
            throw { statusCode: 400, error: { description: "Already cancelled" } };
          }
          rzpState = "cancelled";
          return { id, status: "cancelled" };
        },
        fetch: async (id: string) => ({ id, status: rzpState })
      }
    };
    const [c1, c2] = await Promise.all([
      downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_conc", targetPlanId: "free" }),
      downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_conc", targetPlanId: "free" })
    ]);
    const uConc = (await db.collection("users").doc("u_dg_conc").get()).data();
    assert(
      c1.success === true && c2.success === true &&
      (c1.alreadyDowngraded === true || c2.alreadyDowngraded === true) &&
      uConc.plan === "free" && uConc.monthlyMinuteLimit === 60 && uConc.subscriptionId === null,
      "30.10 Concurrent downgrade requests converge cleanly to Free with one idempotent completion"
    );
  }

  // 30.11 & 30.12 subscription.charged webhook and direct /api/verify-payment fulfillment fenced during downgradeInProgress
  {
    const db = new MockInMemoryFirestore();
    const webhookSecret = "wh_secret_dg_fence";
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

    await db.collection("users").doc("u_dg_fence").set({
      uid: "u_dg_fence",
      plan: "team",
      subscriptionId: "sub_dg_fence",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500,
      downgradeInProgress: true,
      downgradeTargetPlan: "free",
      downgradeOperationId: "op_fence_1"
    });
    await db.collection("subscriptions").doc("sub_dg_fence").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_fence",
      userId: "u_dg_fence",
      planId: "team",
      status: "active",
      downgradeInProgress: true,
      downgradeTargetPlan: "free",
      downgradeOperationId: "op_fence_1"
    });

    const whBody = {
      event: "subscription.charged",
      created_at: Math.floor(Date.now() / 1000) + 60,
      payload: {
        subscription: { entity: { id: "sub_dg_fence", notes: { userId: "u_dg_fence", planId: "team" } } },
        payment: { entity: { id: "pay_dg_fence_wh", amount: 249900 } }
      }
    };
    const raw = Buffer.from(JSON.stringify(whBody));
    const sig = crypto.createHmac("sha256", webhookSecret).update(raw).digest("hex");
    const whHandler = createRazorpayWebhookHandler({ db });
    let whStatus = 200;
    let whResBody: any;
    await whHandler(
      {
        headers: { "x-razorpay-signature": sig, "x-razorpay-event-id": "evt_dg_fence_1" },
        rawBody: raw,
        body: whBody
      },
      { status(c: number) { whStatus = c; return this; }, json(b: any) { whResBody = b; return this; } } as any
    );
    const evtDoc = (await db.collection("webhook_events").doc("evt_dg_fence_1").get()).data();
    const txnWh = await db.collection("transactions").doc("pay_dg_fence_wh").get();
    assert(
      whStatus === 409 && whResBody?.code === "DOWNGRADE_IN_PROGRESS" &&
      evtDoc.status === "failed" && evtDoc.processed === false && !txnWh.exists,
      "30.11 subscription.charged webhook during downgradeInProgress is fenced (409) and not marked processed"
    );

    const directPayRes = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_fence",
      paymentId: "pay_dg_fence_direct",
      callerUserId: "u_dg_fence",
      source: "verify-payment",
      planIdHint: "team"
    });
    const txnDirect = await db.collection("transactions").doc("pay_dg_fence_direct").get();
    assert(
      directPayRes.success === false && directPayRes.errorCode === "DOWNGRADE_IN_PROGRESS" && !txnDirect.exists,
      "30.12 Direct verify-payment fulfillment during downgradeInProgress is fenced (409)"
    );
  }

  // 30.13 Delayed subscription.charged after completed downgrade -> rejected, plan remains Free
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_after").set({
      uid: "u_dg_after",
      plan: "pro",
      subscriptionId: "sub_dg_after",
      monthlyMinuteLimit: 1200,
      monthlyThinkingLimit: 250
    });
    await db.collection("subscriptions").doc("sub_dg_after").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_after",
      userId: "u_dg_after",
      planId: "pro",
      status: "active"
    });
    const mockRzp = {
      subscriptions: {
        cancel: async (id: string) => ({ id, status: "cancelled" }),
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };
    await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_after", targetPlanId: "free" });

    const delayedRes = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_after",
      paymentId: "pay_dg_delayed",
      source: "webhook",
      planIdHint: "pro",
      eventTimestampSec: Math.floor(Date.now() / 1000) - 60
    });
    const uAfter = (await db.collection("users").doc("u_dg_after").get()).data();
    assert(
      delayedRes.success === false && delayedRes.errorCode === "SUBSCRIPTION_PERMANENTLY_DOWNGRADED" &&
      uAfter.plan === "free" && uAfter.monthlyMinuteLimit === 60 && uAfter.subscriptionId === null,
      "30.13 Delayed subscription.charged after completed downgrade cannot restore paid plan"
    );
  }

  // 30.14 Terminal webhook arriving during downgradeInProgress preserves intent & allows recovery
  {
    const db = new MockInMemoryFirestore();
    await db.collection("users").doc("u_dg_wh_term").set({
      uid: "u_dg_wh_term",
      plan: "team",
      subscriptionId: "sub_dg_wh_term",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500,
      downgradeInProgress: true,
      downgradeTargetPlan: "free",
      downgradeOperationId: "op_wh_term_1",
      downgradeRequestedAtMs: Date.now()
    });
    await db.collection("subscriptions").doc("sub_dg_wh_term").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_wh_term",
      userId: "u_dg_wh_term",
      planId: "team",
      status: "active",
      downgradeInProgress: true,
      downgradeTargetPlan: "free",
      downgradeOperationId: "op_wh_term_1",
      downgradeRequestedAtMs: Date.now()
    });

    const termWh = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_dg_wh_term",
      event: "subscription.cancelled",
      currentEndTimestamp: Math.floor(Date.now() / 1000) + 86400,
      eventTimestampSec: Math.floor(Date.now() / 1000) + 10
    });
    const sMid = (await db.collection("subscriptions").doc("sub_dg_wh_term").get()).data();
    const uMid = (await db.collection("users").doc("u_dg_wh_term").get()).data();
    assert(
      termWh.success === true && termWh.skippedUserDowngradeReason === "DOWNGRADE_IN_PROGRESS" &&
      sMid.downgradeInProgress === true && sMid.downgradeOperationId === "op_wh_term_1" &&
      sMid.providerTerminalConfirmed === true && uMid.plan === "team",
      "30.14 Terminal webhook during downgradeInProgress preserves durable intent without overriding it"
    );

    const mockRzp = {
      subscriptions: {
        cancel: async () => { throw { statusCode: 400, error: { description: "Already cancelled" } }; },
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };
    const recRes = await downgradeUserPlanToFree(db as any, () => mockRzp, { userId: "u_dg_wh_term", targetPlanId: "free" });
    const uEnd = (await db.collection("users").doc("u_dg_wh_term").get()).data();
    const sEnd = (await db.collection("subscriptions").doc("sub_dg_wh_term").get()).data();
    assert(
      recRes.success === true && uEnd.plan === "free" && uEnd.monthlyMinuteLimit === 60 &&
      uEnd.subscriptionId === null && sEnd.status === "cancelled" && sEnd.downgradeInProgress === false &&
      sEnd.permanentlyDowngraded === true,
      "30.14b Recovery after terminal webhook completes Free downgrade cleanly"
    );
  }

  // 30.17 Corrective Pass: Permanent terminal fence & Free billing-period preservation
  {
    const db = new MockInMemoryFirestore();
    const fixedNowMs = 1_760_000_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    const origStart = "2025-05-01T00:00:00.000Z";
    const origCycle = "yearly";
    const origRefresh = "2026-05-01T00:00:00.000Z";
    const origExpiry = "2026-05-01T00:00:00.000Z";

    await db.collection("users").doc("u_dg_perm").set({
      uid: "u_dg_perm",
      plan: "team",
      subscriptionId: "sub_dg_perm",
      monthlyMinuteLimit: 5000,
      monthlyThinkingLimit: 1500,
      subscriptionStartDate: origStart,
      billingCycle: origCycle,
      nextRefreshDate: origRefresh,
      planExpiresAt: origExpiry,
      minuteTopupBalance: 100,
      extraMinutes: 100,
      thinkingTopupBalance: 50,
      monthlyMinutesUsed: 200,
      monthlyThinkingUsed: 12,
      aiRequestReservedCount: 1,
      aiTopupReservedCount: 0,
      transcriptionReservedMinutes: 5
    });
    await db.collection("subscriptions").doc("sub_dg_perm").set({ billingOwnerType: "personal", organizationId: null,
      subscriptionId: "sub_dg_perm",
      userId: "u_dg_perm",
      planId: "team",
      status: "active"
    });

    // Pre-downgrade fulfilled payment (committed in transaction ledger)
    const prePay = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_pre_dg",
      callerUserId: "u_dg_perm",
      source: "webhook",
      planIdHint: "team",
      billingCycleHint: "yearly",
      eventTimestampSec: fixedNowSec - 1000
    });
    assert(prePay.success === true, "30.17a Pre-downgrade payment committed successfully");

    // Re-seed original billing dates & usage counters on user (since fulfillSubscriptionPayment updated them) to test preservation
    await db.collection("users").doc("u_dg_perm").set({
      subscriptionStartDate: origStart,
      billingCycle: origCycle,
      nextRefreshDate: origRefresh,
      planExpiresAt: origExpiry,
      monthlyMinutesUsed: 200,
      monthlyThinkingUsed: 12
    }, { merge: true });

    const mockRzp = {
      subscriptions: {
        cancel: async (id: string) => ({ id, status: "cancelled" }),
        fetch: async (id: string) => ({ id, status: "cancelled" })
      }
    };

    const dgRes = await downgradeUserPlanToFree(db as any, () => mockRzp, {
      userId: "u_dg_perm",
      targetPlanId: "free",
      nowProvider: () => fixedNowMs
    });
    const uAfterDg = (await db.collection("users").doc("u_dg_perm").get()).data();
    const sAfterDg = (await db.collection("subscriptions").doc("sub_dg_perm").get()).data();

    assert(
      dgRes.success === true &&
      sAfterDg.permanentlyDowngraded === true &&
      sAfterDg.downgradeInProgress === false &&
      sAfterDg.status === "cancelled" &&
      uAfterDg.plan === "free" &&
      uAfterDg.monthlyMinuteLimit === 60 &&
      uAfterDg.monthlyThinkingLimit === 10 &&
      uAfterDg.subscriptionId === null &&
      uAfterDg.subscriptionStatus === "free" &&
      uAfterDg.subscriptionStartDate === origStart &&
      uAfterDg.billingCycle === origCycle &&
      uAfterDg.nextRefreshDate === origRefresh &&
      uAfterDg.planExpiresAt === origExpiry &&
      uAfterDg.minuteTopupBalance === 100 &&
      uAfterDg.extraMinutes === 100 &&
      uAfterDg.thinkingTopupBalance === 50 &&
      uAfterDg.monthlyMinutesUsed === 200 &&
      uAfterDg.monthlyThinkingUsed === 12 &&
      uAfterDg.aiRequestReservedCount === 1 &&
      uAfterDg.transcriptionReservedMinutes === 5,
      "30.17b Free downgrade sets permanentlyDowngraded, preserves billing dates, top-ups, usage, and reservations"
    );

    // 1. Older timestamp
    const rOlder = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_older_than_dg",
      source: "webhook",
      planIdHint: "team",
      eventTimestampSec: fixedNowSec - 10
    });
    // 2. Equal timestamp
    const rEqual = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_equal_to_dg",
      source: "webhook",
      planIdHint: "team",
      eventTimestampSec: fixedNowSec
    });
    // 3. Newer timestamp
    const rNewer = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_newer_than_dg",
      source: "webhook",
      planIdHint: "team",
      eventTimestampSec: fixedNowSec + 86400
    });
    // 4. Direct verify-payment without event timestamp
    const rDirect = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_direct_after_dg",
      callerUserId: "u_dg_perm",
      source: "verify-payment",
      planIdHint: "team"
    });

    const uAfterAttempts = (await db.collection("users").doc("u_dg_perm").get()).data();
    const sAfterAttempts = (await db.collection("subscriptions").doc("sub_dg_perm").get()).data();
    assert(
      rOlder.success === false && rOlder.errorCode === "SUBSCRIPTION_PERMANENTLY_DOWNGRADED" &&
      rEqual.success === false && rEqual.errorCode === "SUBSCRIPTION_PERMANENTLY_DOWNGRADED" &&
      rNewer.success === false && rNewer.errorCode === "SUBSCRIPTION_PERMANENTLY_DOWNGRADED" &&
      rDirect.success === false && rDirect.errorCode === "SUBSCRIPTION_PERMANENTLY_DOWNGRADED" &&
      uAfterAttempts.plan === "free" && uAfterAttempts.subscriptionId === null &&
      sAfterAttempts.status === "cancelled" && sAfterAttempts.permanentlyDowngraded === true,
      "30.17c Older, equal, newer, and timestamp-less payments are all rejected after permanent downgrade"
    );

    // 5. Previously fulfilled payment remains idempotently successful without restoring paid plan
    const rIdemp = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_pre_dg",
      callerUserId: "u_dg_perm",
      source: "webhook",
      planIdHint: "team",
      eventTimestampSec: fixedNowSec - 1000
    });
    const uAfterIdemp = (await db.collection("users").doc("u_dg_perm").get()).data();
    const sAfterIdemp = (await db.collection("subscriptions").doc("sub_dg_perm").get()).data();
    assert(
      rIdemp.success === true && rIdemp.alreadyProcessed === true &&
      uAfterIdemp.plan === "free" && uAfterIdemp.subscriptionId === null &&
      sAfterIdemp.status === "cancelled" && sAfterIdemp.permanentlyDowngraded === true,
      "30.17d Pre-downgrade payment remains idempotently successful without altering Free user or terminal subscription"
    );

    // 6. Terminal webhook followed by a later payment event cannot restore paid access
    const termAfter = await handleTerminalSubscriptionEvent(db as any, {
      subscriptionId: "sub_dg_perm",
      event: "subscription.cancelled",
      eventTimestampSec: fixedNowSec + 100
    });
    const payAfterTermWh = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_dg_perm",
      paymentId: "pay_after_term_wh",
      source: "webhook",
      planIdHint: "team",
      eventTimestampSec: fixedNowSec + 500
    });
    const uFinal = (await db.collection("users").doc("u_dg_perm").get()).data();
    assert(
      termAfter.success === true &&
      payAfterTermWh.success === false && payAfterTermWh.errorCode === "SUBSCRIPTION_PERMANENTLY_DOWNGRADED" &&
      uFinal.plan === "free" && uFinal.monthlyMinuteLimit === 60 && uFinal.subscriptionId === null,
      "30.17e Terminal webhook followed by later payment cannot restore paid access"
    );
  }

  // =========================================================================
  // 31. WORKSTREAM 4B BATCH 4: AUTHORITATIVE /api/verify-payment HANDLER
  // =========================================================================
  console.log("\n--- Section 31: Authoritative /api/verify-payment Verification ---");
  {
    const origSecret = process.env.RAZORPAY_KEY_SECRET;
    const origProMo = process.env.RAZORPAY_PRO_MONTHLY_PLAN_ID;
    const origTeamMo = process.env.RAZORPAY_TEAM_MONTHLY_PLAN_ID;

    const testSecret = "rzp_test_secret_batch4";
    process.env.RAZORPAY_KEY_SECRET = testSecret;
    process.env.RAZORPAY_PRO_MONTHLY_PLAN_ID = "plan_pro_mo_b4";
    process.env.RAZORPAY_TEAM_MONTHLY_PLAN_ID = "plan_team_mo_b4";

    const signSub = (payId: string, subId: string) =>
      crypto.createHmac("sha256", testSecret).update(`${payId}|${subId}`).digest("hex");
    const signOrd = (ordId: string, payId: string) =>
      crypto.createHmac("sha256", testSecret).update(`${ordId}|${payId}`).digest("hex");

    const invokeVerify = async (handler: any, uid: string | undefined, body: any) => {
      let status = 200;
      let jsonBody: any = null;
      const req: any = { user: uid ? { uid } : undefined, body };
      const res: any = {
        status(c: number) { status = c; return this; },
        json(b: any) { jsonBody = b; return this; }
      };
      await handler(req, res);
      return { status, body: jsonBody };
    };

    try {
      // 31.1 Subscription success + 31.16 client planId/billingCycle tampering ignored + 31.33 duplicate idempotency
      {
        const db = new MockInMemoryFirestore();
        await db.collection("users").doc("u_vp_sub1").set({ uid: "u_vp_sub1", plan: "free", monthlyMinuteLimit: 60, monthlyThinkingLimit: 10 });
        await db.collection("subscriptions").doc("sub_vp_1").set({ billingOwnerType: "personal", organizationId: null,
          subscriptionId: "sub_vp_1",
          userId: "u_vp_sub1",
          planId: "pro",
          billingCycle: "monthly",
          razorpayPlanId: "plan_pro_mo_b4",
          status: "created"
        });
        const mockRzp = {
          subscriptions: {
            fetch: async (id: string) => ({ id, plan_id: "plan_pro_mo_b4", status: "active" })
          },
          payments: {
            fetch: async (id: string) => ({
              id, subscription_id: "sub_vp_1", status: "captured", captured: true, amount: 99900, currency: "INR"
            })
          },
          orders: { fetch: async () => ({}) }
        };
        const handler = createVerifyPaymentHandler({ db, getRazorpayClient: () => mockRzp });
        const r1 = await invokeVerify(handler, "u_vp_sub1", {
          razorpay_payment_id: "pay_vp_1",
          razorpay_subscription_id: "sub_vp_1",
          razorpay_signature: signSub("pay_vp_1", "sub_vp_1"),
          planId: "team",
          billingCycle: "yearly"
        });
        const u1 = (await db.collection("users").doc("u_vp_sub1").get()).data();
        const t1 = (await db.collection("transactions").doc("pay_vp_1").get()).data();
        assert(
          r1.status === 200 && r1.body?.success === true && r1.body?.planId === "pro" && r1.body?.billingCycle === "monthly" &&
          u1.plan === "pro" && u1.monthlyMinuteLimit === 1200 && u1.monthlyThinkingLimit === 250 &&
          t1.amount === 999 && t1.planId === "pro",
          "31.1 & 31.16 Valid captured subscription payment succeeds, stores rupees, and ignores client planId/billingCycle tampering"
        );

        // 31.33 Duplicate verification does not double-fulfill
        const r2 = await invokeVerify(handler, "u_vp_sub1", {
          razorpay_payment_id: "pay_vp_1",
          razorpay_subscription_id: "sub_vp_1",
          razorpay_signature: signSub("pay_vp_1", "sub_vp_1")
        });
        assert(
          r2.status === 200 && r2.body?.success === true && r2.body?.message === "Payment already verified" &&
          (await db.collection("users").doc("u_vp_sub1").get()).data().plan === "pro",
          "31.33 Duplicate subscription verification returns idempotent 200 without re-granting"
        );
      }

      // 31.2 - 31.15 Subscription rejection matrix (no Firestore mutation)
      {
        const cases: Array<{
          label: string;
          uid?: string;
          subDoc?: any;
          subIdReq?: string;
          payIdReq?: string;
          provSub?: any;
          provPay?: any;
          expectedStatus: number;
          expectedCode?: string;
        }> = [
          {
            label: "31.2 authorized-only payment rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "authorized", captured: false, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.3a created payment rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "created", captured: false, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.3b failed payment rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "failed", captured: false, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.3c refunded payment rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "refunded", captured: false, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.4 status captured with captured:false rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: false, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.5 status authorized with captured:true rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "authorized", captured: true, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.6 wrong payment.subscription_id rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_other", status: "captured", captured: true, amount: 99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_SUBSCRIPTION_MISMATCH"
          },
          {
            label: "31.7 wrong provider subscription id rejected",
            provSub: { id: "sub_other", plan_id: "plan_pro_mo_b4", status: "active" },
            expectedStatus: 400, expectedCode: "INVALID_PROVIDER_SUBSCRIPTION"
          },
          {
            label: "31.8 wrong provider plan_id rejected",
            provSub: { id: "sub_rej", plan_id: "plan_wrong", status: "active" },
            expectedStatus: 400, expectedCode: "PROVIDER_PLAN_MISMATCH"
          },
          {
            label: "31.9 wrong Firestore razorpayPlanId rejected",
            subDoc: { subscriptionId: "sub_rej", userId: "u_rej", planId: "pro", billingCycle: "monthly", razorpayPlanId: "plan_tampered", status: "created" },
            expectedStatus: 400, expectedCode: "PLAN_MAPPING_MISMATCH"
          },
          {
            label: "31.10 non-INR currency rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: 99900, currency: "USD" },
            expectedStatus: 400, expectedCode: "INVALID_PAYMENT_CURRENCY"
          },
          {
            label: "31.11a zero amount rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: 0, currency: "INR" },
            expectedStatus: 400, expectedCode: "INVALID_PAYMENT_AMOUNT"
          },
          {
            label: "31.11b negative amount rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: -99900, currency: "INR" },
            expectedStatus: 400, expectedCode: "INVALID_PAYMENT_AMOUNT"
          },
          {
            label: "31.11c fractional amount rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: 99900.5, currency: "INR" },
            expectedStatus: 400, expectedCode: "INVALID_PAYMENT_AMOUNT"
          },
          {
            label: "31.11d nonnumeric amount rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: "abc", currency: "INR" },
            expectedStatus: 400, expectedCode: "INVALID_PAYMENT_AMOUNT"
          },
          {
            label: "31.12 amount mismatch against SUBSCRIPTION_PRICING rejected",
            provPay: { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: 100, currency: "INR" },
            expectedStatus: 400, expectedCode: "SUBSCRIPTION_AMOUNT_MISMATCH"
          },
          {
            label: "31.13 missing Firestore subscription doc rejected",
            subDoc: null,
            expectedStatus: 404, expectedCode: "SUBSCRIPTION_NOT_FOUND"
          },
          {
            label: "31.14 subscription owned by another user rejected",
            subDoc: { subscriptionId: "sub_rej", userId: "u_other", planId: "pro", billingCycle: "monthly", razorpayPlanId: "plan_pro_mo_b4", status: "created" },
            expectedStatus: 403, expectedCode: "FORBIDDEN"
          },
          {
            label: "31.15 missing authoritative plan metadata rejected",
            subDoc: { subscriptionId: "sub_rej", userId: "u_rej", planId: "", billingCycle: "monthly", razorpayPlanId: "plan_pro_mo_b4", status: "created" },
            expectedStatus: 400, expectedCode: "INVALID_SUBSCRIPTION_METADATA"
          },
          {
            label: "31.17 permanently downgraded subscription rejected even with valid provider response",
            subDoc: { subscriptionId: "sub_rej", userId: "u_rej", planId: "pro", billingCycle: "monthly", razorpayPlanId: "plan_pro_mo_b4", status: "cancelled", permanentlyDowngraded: true },
            expectedStatus: 409, expectedCode: "SUBSCRIPTION_PERMANENTLY_DOWNGRADED"
          }
        ];

        for (const c of cases) {
          const db = new MockInMemoryFirestore();
          await db.collection("users").doc("u_rej").set({ uid: "u_rej", plan: "free", monthlyMinuteLimit: 60, monthlyThinkingLimit: 10 });
          if (c.subDoc !== null) {
            await db.collection("subscriptions").doc("sub_rej").set(
              c.subDoc ?? {
                subscriptionId: "sub_rej",
                userId: "u_rej",
                planId: "pro",
                billingCycle: "monthly",
                razorpayPlanId: "plan_pro_mo_b4",
                status: "created"
              }
            );
          }
          const mockRzp = {
            subscriptions: { fetch: async () => c.provSub ?? { id: "sub_rej", plan_id: "plan_pro_mo_b4", status: "active" } },
            payments: { fetch: async () => c.provPay ?? { id: "pay_rej", subscription_id: "sub_rej", status: "captured", captured: true, amount: 99900, currency: "INR" } },
            orders: { fetch: async () => ({}) }
          };
          const handler = createVerifyPaymentHandler({ db, getRazorpayClient: () => mockRzp });
          const subId = c.subIdReq ?? "sub_rej";
          const payId = c.payIdReq ?? "pay_rej";
          const r = await invokeVerify(handler, c.uid ?? "u_rej", {
            razorpay_payment_id: payId,
            razorpay_subscription_id: subId,
            razorpay_signature: signSub(payId, subId)
          });
          const uAfter = (await db.collection("users").doc("u_rej").get()).data();
          const txnAfter = await db.collection("transactions").doc(payId).get();
          assert(
            r.status === c.expectedStatus && (!c.expectedCode || r.body?.code === c.expectedCode) &&
            uAfter.plan === "free" && uAfter.monthlyMinuteLimit === 60 && !txnAfter.exists,
            `31.x ${c.label}`
          );
        }
      }

      // 31.18 - 31.27 Top-up verification success & rejection matrix
      {
        const db = new MockInMemoryFirestore();
        await db.collection("users").doc("u_top_1").set({ uid: "u_top_1", plan: "free", extraMinutes: 0, minuteTopupBalance: 0 });
        await db.collection("orders").doc("ord_vp_ok").set({ billingOwnerType: "personal", organizationId: null,
          orderId: "ord_vp_ok",
          userId: "u_top_1",
          amount: 9900,
          currency: "INR",
          type: "minutes",
          minutes: 100,
          status: "created"
        });
        const mockRzp = {
          orders: { fetch: async (id: string) => ({ id, status: "paid", amount: 9900, currency: "INR" }) },
          payments: { fetch: async (id: string) => ({ id, order_id: "ord_vp_ok", status: "captured", captured: true, amount: 9900, currency: "INR" }) },
          subscriptions: { fetch: async () => ({}) }
        };
        const handler = createVerifyPaymentHandler({ db, getRazorpayClient: () => mockRzp });
        const rOk = await invokeVerify(handler, "u_top_1", {
          razorpay_order_id: "ord_vp_ok",
          razorpay_payment_id: "pay_ord_ok",
          razorpay_signature: signOrd("ord_vp_ok", "pay_ord_ok"),
          minutes: 999999
        });
        const uOk = (await db.collection("users").doc("u_top_1").get()).data();
        const tOk = (await db.collection("transactions").doc("pay_ord_ok").get()).data();
        assert(
          rOk.status === 200 && rOk.body?.success === true && rOk.body?.minutes === 100 &&
          uOk.minuteTopupBalance === 100 && uOk.extraMinutes === 100 && tOk.amount === 9900,
          "31.18 Valid paid order + captured payment credits authoritative minutes and ignores client minutes tampering"
        );

        const topCases: Array<{
          label: string;
          provOrd?: any;
          provPay?: any;
          fsOrder?: any;
          expectedStatus: number;
          expectedCode?: string;
        }> = [
          {
            label: "31.19 unpaid/attempted order rejected",
            provOrd: { id: "ord_rej", status: "attempted", amount: 9900, currency: "INR" },
            expectedStatus: 400, expectedCode: "ORDER_NOT_PAID"
          },
          {
            label: "31.20 authorized-only payment rejected",
            provPay: { id: "pay_orej", order_id: "ord_rej", status: "authorized", captured: false, amount: 9900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.21 captured:false payment rejected",
            provPay: { id: "pay_orej", order_id: "ord_rej", status: "captured", captured: false, amount: 9900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_NOT_CAPTURED"
          },
          {
            label: "31.22 wrong payment.order_id rejected",
            provPay: { id: "pay_orej", order_id: "ord_other", status: "captured", captured: true, amount: 9900, currency: "INR" },
            expectedStatus: 400, expectedCode: "PAYMENT_ORDER_MISMATCH"
          },
          {
            label: "31.23 wrong provider order id rejected",
            provOrd: { id: "ord_other", status: "paid", amount: 9900, currency: "INR" },
            expectedStatus: 400, expectedCode: "INVALID_PROVIDER_ORDER"
          },
          {
            label: "31.24 order/payment amount mismatch rejected",
            provPay: { id: "pay_orej", order_id: "ord_rej", status: "captured", captured: true, amount: 29900, currency: "INR" },
            expectedStatus: 400, expectedCode: "ORDER_PAYMENT_AMOUNT_MISMATCH"
          },
          {
            label: "31.25 provider amount mismatch with Firestore order amount rejected",
            provOrd: { id: "ord_rej", status: "paid", amount: 29900, currency: "INR" },
            provPay: { id: "pay_orej", order_id: "ord_rej", status: "captured", captured: true, amount: 29900, currency: "INR" },
            expectedStatus: 400, expectedCode: "AMOUNT_MISMATCH"
          },
          {
            label: "31.26a non-INR order rejected",
            provOrd: { id: "ord_rej", status: "paid", amount: 9900, currency: "USD" },
            expectedStatus: 400, expectedCode: "INVALID_ORDER_CURRENCY"
          },
          {
            label: "31.26b non-INR payment rejected",
            provPay: { id: "pay_orej", order_id: "ord_rej", status: "captured", captured: true, amount: 9900, currency: "USD" },
            expectedStatus: 400, expectedCode: "INVALID_PAYMENT_CURRENCY"
          },
          {
            label: "31.27 invalid/missing order amount rejected",
            provOrd: { id: "ord_rej", status: "paid", amount: -100, currency: "INR" },
            expectedStatus: 400, expectedCode: "INVALID_ORDER_AMOUNT"
          }
        ];

        for (const tc of topCases) {
          const dbTc = new MockInMemoryFirestore();
          await dbTc.collection("users").doc("u_orej").set({ uid: "u_orej", plan: "free", extraMinutes: 0, minuteTopupBalance: 0 });
          await dbTc.collection("orders").doc("ord_rej").set(
            tc.fsOrder ?? { billingOwnerType: "personal", organizationId: null, orderId: "ord_rej", userId: "u_orej", amount: 9900, currency: "INR", type: "minutes", minutes: 100, status: "created" }
          );
          const rzpTc = {
            orders: { fetch: async () => tc.provOrd ?? { id: "ord_rej", status: "paid", amount: 9900, currency: "INR" } },
            payments: { fetch: async () => tc.provPay ?? { id: "pay_orej", order_id: "ord_rej", status: "captured", captured: true, amount: 9900, currency: "INR" } },
            subscriptions: { fetch: async () => ({}) }
          };
          const hTc = createVerifyPaymentHandler({ db: dbTc, getRazorpayClient: () => rzpTc });
          const r = await invokeVerify(hTc, "u_orej", {
            razorpay_order_id: "ord_rej",
            razorpay_payment_id: "pay_orej",
            razorpay_signature: signOrd("ord_rej", "pay_orej")
          });
          const uAfter = (await dbTc.collection("users").doc("u_orej").get()).data();
          const txnAfter = await dbTc.collection("transactions").doc("pay_orej").get();
          assert(
            r.status === tc.expectedStatus && (!tc.expectedCode || r.body?.code === tc.expectedCode) &&
            uAfter.minuteTopupBalance === 0 && uAfter.extraMinutes === 0 && !txnAfter.exists,
            `31.x ${tc.label}`
          );
        }
      }

      // 31.28 - 31.34 Fail-closed provider errors & duplicate retry during outage
      {
        const db = new MockInMemoryFirestore();
        await db.collection("users").doc("u_fc").set({ uid: "u_fc", plan: "free", extraMinutes: 0, minuteTopupBalance: 0 });
        await db.collection("orders").doc("ord_fc").set({ billingOwnerType: "personal", organizationId: null,
          orderId: "ord_fc", userId: "u_fc", amount: 9900, currency: "INR", type: "minutes", minutes: 100, status: "created"
        });

        // 31.28 Client construction failure
        const hCfgErr = createVerifyPaymentHandler({ db, getRazorpayClient: () => { throw new Error("Missing key"); } });
        const r28 = await invokeVerify(hCfgErr, "u_fc", {
          razorpay_order_id: "ord_fc", razorpay_payment_id: "pay_fc", razorpay_signature: signOrd("ord_fc", "pay_fc")
        });
        assert(r28.status === 503 && (await db.collection("users").doc("u_fc").get()).data().minuteTopupBalance === 0, "31.28 Client construction failure grants no entitlement");

        // 31.29 Missing fetch method
        const hMiss = createVerifyPaymentHandler({ db, getRazorpayClient: () => ({ orders: {}, payments: {}, subscriptions: {} } as any) });
        const r29 = await invokeVerify(hMiss, "u_fc", {
          razorpay_order_id: "ord_fc", razorpay_payment_id: "pay_fc", razorpay_signature: signOrd("ord_fc", "pay_fc")
        });
        assert(r29.status === 503 && (await db.collection("users").doc("u_fc").get()).data().minuteTopupBalance === 0, "31.29 Missing fetch method grants no entitlement");

        // 31.30 Provider fetch exception
        const hEx = createVerifyPaymentHandler({
          db,
          getRazorpayClient: () => ({
            orders: { fetch: async () => { throw new Error("Network timeout"); } },
            payments: { fetch: async () => ({}) },
            subscriptions: { fetch: async () => ({}) }
          })
        });
        const r30 = await invokeVerify(hEx, "u_fc", {
          razorpay_order_id: "ord_fc", razorpay_payment_id: "pay_fc", razorpay_signature: signOrd("ord_fc", "pay_fc")
        });
        assert(r30.status === 502 && (await db.collection("users").doc("u_fc").get()).data().minuteTopupBalance === 0, "31.30 Provider fetch exception grants no entitlement");

        // 31.31 Malformed provider response
        const hMal = createVerifyPaymentHandler({
          db,
          getRazorpayClient: () => ({
            orders: { fetch: async () => null },
            payments: { fetch: async () => null },
            subscriptions: { fetch: async () => null }
          })
        });
        const r31 = await invokeVerify(hMal, "u_fc", {
          razorpay_order_id: "ord_fc", razorpay_payment_id: "pay_fc", razorpay_signature: signOrd("ord_fc", "pay_fc")
        });
        assert(r31.status === 400 && (await db.collection("users").doc("u_fc").get()).data().minuteTopupBalance === 0 && !(await db.collection("transactions").doc("pay_fc").get()).exists, "31.31 Malformed provider response grants no entitlement");

        // 31.34 Provider unavailability during duplicate retry fails closed without double-crediting
        const hOk = createVerifyPaymentHandler({
          db,
          getRazorpayClient: () => ({
            orders: { fetch: async (id: string) => ({ id, status: "paid", amount: 9900, currency: "INR" }) },
            payments: { fetch: async (id: string) => ({ id, order_id: "ord_fc", status: "captured", captured: true, amount: 9900, currency: "INR" }) },
            subscriptions: { fetch: async () => ({}) }
          })
        });
        await invokeVerify(hOk, "u_fc", {
          razorpay_order_id: "ord_fc", razorpay_payment_id: "pay_fc", razorpay_signature: signOrd("ord_fc", "pay_fc")
        });
        const r34 = await invokeVerify(hEx, "u_fc", {
          razorpay_order_id: "ord_fc", razorpay_payment_id: "pay_fc", razorpay_signature: signOrd("ord_fc", "pay_fc")
        });
        assert(
          r34.status === 502 && (await db.collection("users").doc("u_fc").get()).data().minuteTopupBalance === 100,
          "31.34 Provider outage during duplicate retry fails closed (502) and does not double-credit"
        );
      }

      // 31.35 - 31.45 Top-up ownership boundary before idempotent replay & Razorpay fetch
      {
        // Cross-user replay on already-fulfilled order & order marked 'paid', plus owner retry
        const db = new MockInMemoryFirestore();
        await db.collection("users").doc("u_owner_a").set({ uid: "u_owner_a", plan: "free", extraMinutes: 0, minuteTopupBalance: 0 });
        await db.collection("users").doc("u_attacker_b").set({ uid: "u_attacker_b", plan: "free", extraMinutes: 0, minuteTopupBalance: 0 });
        await db.collection("orders").doc("ord_owner_a").set({ billingOwnerType: "personal", organizationId: null,
          orderId: "ord_owner_a",
          userId: "u_owner_a",
          amount: 9900,
          currency: "INR",
          type: "minutes",
          minutes: 100,
          status: "created"
        });

        let fetchCount = 0;
        let clientGetCount = 0;
        const handler = createVerifyPaymentHandler({
          db,
          getRazorpayClient: () => {
            clientGetCount++;
            return {
              orders: { fetch: async (id: string) => { fetchCount++; return { id, status: "paid", amount: 9900, currency: "INR" }; } },
              payments: { fetch: async (id: string) => { fetchCount++; return { id, order_id: "ord_owner_a", status: "captured", captured: true, amount: 9900, currency: "INR" }; } },
              subscriptions: { fetch: async () => ({}) }
            };
          }
        });

        // Owner A fulfills order
        const rOwnerFirst = await invokeVerify(handler, "u_owner_a", {
          razorpay_order_id: "ord_owner_a",
          razorpay_payment_id: "pay_owner_a",
          razorpay_signature: signOrd("ord_owner_a", "pay_owner_a")
        });
        assert(
          rOwnerFirst.status === 200 && rOwnerFirst.body?.minutes === 100 &&
          (await db.collection("users").doc("u_owner_a").get()).data().minuteTopupBalance === 100,
          "31.35a Owner A fulfills top-up order successfully"
        );

        // 1. User B attempts to replay User A's already-fulfilled order/payment
        const fetchBeforeB1 = fetchCount;
        const clientBeforeB1 = clientGetCount;
        const rB1 = await invokeVerify(handler, "u_attacker_b", {
          razorpay_order_id: "ord_owner_a",
          razorpay_payment_id: "pay_owner_a",
          razorpay_signature: signOrd("ord_owner_a", "pay_owner_a")
        });
        const serializedB1 = JSON.stringify(rB1.body || {});
        assert(
          rB1.status === 403 && rB1.body?.code === "FORBIDDEN" &&
          fetchCount === fetchBeforeB1 && clientGetCount === clientBeforeB1 &&
          !serializedB1.includes("u_owner_a") && !serializedB1.includes("100") &&
          (await db.collection("users").doc("u_attacker_b").get()).data().minuteTopupBalance === 0 &&
          (await db.collection("users").doc("u_owner_a").get()).data().minuteTopupBalance === 100,
          "31.35b User B replay of User A's fulfilled order is rejected (403) before Razorpay/fulfillment without disclosing details"
        );

        // 2. User B attempts to verify User A's order marked 'paid' with a fresh paymentId
        const fetchBeforeB2 = fetchCount;
        const clientBeforeB2 = clientGetCount;
        const rB2 = await invokeVerify(handler, "u_attacker_b", {
          razorpay_order_id: "ord_owner_a",
          razorpay_payment_id: "pay_attacker_new",
          razorpay_signature: signOrd("ord_owner_a", "pay_attacker_new")
        });
        assert(
          rB2.status === 403 && rB2.body?.code === "FORBIDDEN" &&
          fetchCount === fetchBeforeB2 && clientGetCount === clientBeforeB2 &&
          !(await db.collection("transactions").doc("pay_attacker_new").get()).exists &&
          (await db.collection("users").doc("u_attacker_b").get()).data().minuteTopupBalance === 0,
          "31.36 User B attempt on User A's paid order is rejected (403) before Razorpay/fulfillment"
        );

        // 3. Legitimate owner A retries already-fulfilled order -> idempotent 200 without double-credit
        const rOwnerRetry1 = await invokeVerify(handler, "u_owner_a", {
          razorpay_order_id: "ord_owner_a",
          razorpay_payment_id: "pay_owner_a",
          razorpay_signature: signOrd("ord_owner_a", "pay_owner_a")
        });
        assert(
          rOwnerRetry1.status === 200 && rOwnerRetry1.body?.success === true &&
          rOwnerRetry1.body?.message === "Order already processed" &&
          (await db.collection("users").doc("u_owner_a").get()).data().minuteTopupBalance === 100,
          "31.37 Owner A retry on already-fulfilled order returns idempotent 200 without double-crediting"
        );

        // 4. Legitimate owner A retries order already marked 'paid' with a new paymentId -> idempotent 200 without double-credit
        const rOwnerRetryPaid = await invokeVerify(handler, "u_owner_a", {
          razorpay_order_id: "ord_owner_a",
          razorpay_payment_id: "pay_owner_a_retry2",
          razorpay_signature: signOrd("ord_owner_a", "pay_owner_a_retry2")
        });
        assert(
          rOwnerRetryPaid.status === 200 && rOwnerRetryPaid.body?.success === true &&
          rOwnerRetryPaid.body?.message === "Order already processed" &&
          (await db.collection("users").doc("u_owner_a").get()).data().minuteTopupBalance === 100 &&
          !(await db.collection("transactions").doc("pay_owner_a_retry2").get()).exists,
          "31.38 Owner A retry on order already marked paid returns idempotent 200 without double-crediting"
        );

        // 5. Missing order, missing userId, empty/malformed userId all fail closed before Razorpay fetch
        const badOrderCases: Array<{ label: string; orderId: string; orderDoc: any | null; expectedStatus: number; expectedCode: string }> = [
          { label: "31.39 missing Firestore order fails closed (404)", orderId: "ord_missing_x", orderDoc: null, expectedStatus: 404, expectedCode: "ORDER_NOT_FOUND" },
          { label: "31.40 missing userId fails closed (400)", orderId: "ord_no_uid", orderDoc: { orderId: "ord_no_uid", amount: 9900, type: "minutes", minutes: 100, status: "created" }, expectedStatus: 400, expectedCode: "INVALID_ORDER_STATE" },
          { label: "31.41a empty userId fails closed (400)", orderId: "ord_empty_uid", orderDoc: { orderId: "ord_empty_uid", userId: "", amount: 9900, type: "minutes", minutes: 100, status: "created" }, expectedStatus: 400, expectedCode: "INVALID_ORDER_STATE" },
          { label: "31.41b malformed/whitespace userId fails closed (400)", orderId: "ord_bad_uid", orderDoc: { orderId: "ord_bad_uid", userId: "  u_owner_a  ", amount: 9900, type: "minutes", minutes: 100, status: "created" }, expectedStatus: 400, expectedCode: "INVALID_ORDER_STATE" }
        ];
        for (const bc of badOrderCases) {
          if (bc.orderDoc !== null) {
            await db.collection("orders").doc(bc.orderId).set(bc.orderDoc);
          }
          const fBefore = fetchCount;
          const cBefore = clientGetCount;
          const rBad = await invokeVerify(handler, "u_owner_a", {
            razorpay_order_id: bc.orderId,
            razorpay_payment_id: `pay_${bc.orderId}`,
            razorpay_signature: signOrd(bc.orderId, `pay_${bc.orderId}`)
          });
          assert(
            rBad.status === bc.expectedStatus && rBad.body?.code === bc.expectedCode &&
            fetchCount === fBefore && clientGetCount === cBefore &&
            !(await db.collection("transactions").doc(`pay_${bc.orderId}`).get()).exists &&
            (await db.collection("users").doc("u_owner_a").get()).data().minuteTopupBalance === 100,
            bc.label
          );
        }
      }
    } finally {
      if (origSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET; else process.env.RAZORPAY_KEY_SECRET = origSecret;
      if (origProMo === undefined) delete process.env.RAZORPAY_PRO_MONTHLY_PLAN_ID; else process.env.RAZORPAY_PRO_MONTHLY_PLAN_ID = origProMo;
      if (origTeamMo === undefined) delete process.env.RAZORPAY_TEAM_MONTHLY_PLAN_ID; else process.env.RAZORPAY_TEAM_MONTHLY_PLAN_ID = origTeamMo;
    }
  }

  // =========================================================================
  // 32. BATCH 6C.1: DURABLE BILLING OWNER RESOLUTION & PERSONAL ISOLATION
  // =========================================================================
  console.log("\n32. Batch 6C.1: Durable billing owner resolution & personal fulfillment fail-closed isolation");
  {
    const db = new MockInMemoryFirestore();
    const initialUser = {
      uid: "u_org_admin_6c1",
      email: "admin@org6c1.com",
      plan: "free",
      subscriptionId: null,
      monthlyMinuteLimit: 60,
      monthlyThinkingLimit: 10,
      minuteTopupBalance: 25,
      extraMinutes: 25,
      thinkingTopupBalance: 5,
    };
    await db.collection("users").doc("u_org_admin_6c1").set(structuredClone(initialUser));

    // A. Organization subscription (billingOwnerType: "organization" + organizationId)
    const orgSubDoc = {
      subscriptionId: "sub_org_6c1_a",
      userId: "u_org_admin_6c1",
      billingOwnerType: "organization",
      organizationId: "org_6c1_1",
      planId: "team",
      billingCycle: "monthly",
      status: "created",
    };
    await db.collection("subscriptions").doc("sub_org_6c1_a").set(structuredClone(orgSubDoc));
    const rSubOrg = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_org_6c1_a",
      paymentId: "pay_sub_org_6c1_a",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    assert(
      rSubOrg.success === false &&
      rSubOrg.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
      rSubOrg.statusCode === 403 &&
      JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(initialUser) &&
      JSON.stringify((await db.collection("subscriptions").doc("sub_org_6c1_a").get()).data()) === JSON.stringify(orgSubDoc) &&
      !(await db.collection("transactions").doc("pay_sub_org_6c1_a").get()).exists,
      "32.1 Organization subscription fails closed with ORGANIZATION_BILLING_REQUIRED and zero user/sub/txn mutations"
    );

    // B. Legacy organization subscription (billingOwnerType absent + non-empty organizationId)
    const legacyOrgSubDoc = {
      subscriptionId: "sub_org_6c1_b",
      userId: "u_org_admin_6c1",
      organizationId: "org_6c1_legacy",
      planId: "team",
      billingCycle: "monthly",
      status: "created",
    };
    await db.collection("subscriptions").doc("sub_org_6c1_b").set(structuredClone(legacyOrgSubDoc));
    const rSubLegacy = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_org_6c1_b",
      paymentId: "pay_sub_org_6c1_b",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    assert(
      rSubLegacy.success === false &&
      rSubLegacy.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
      JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(initialUser) &&
      JSON.stringify((await db.collection("subscriptions").doc("sub_org_6c1_b").get()).data()) === JSON.stringify(legacyOrgSubDoc) &&
      !(await db.collection("transactions").doc("pay_sub_org_6c1_b").get()).exists,
      "32.2 Legacy organization subscription (absent billingOwnerType) fails closed with zero mutations"
    );

    // B2. Conflicting billingOwnerType: "personal" with non-empty organizationId fails closed as organization
    await db.collection("subscriptions").doc("sub_org_6c1_conflict").set({
      subscriptionId: "sub_org_6c1_conflict",
      userId: "u_org_admin_6c1",
      billingOwnerType: "personal",
      organizationId: "org_6c1_conflict",
      planId: "pro",
      billingCycle: "monthly",
      status: "created",
    });
    const rSubConflict = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_org_6c1_conflict",
      paymentId: "pay_sub_org_6c1_conflict",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    assert(
      rSubConflict.success === false &&
      rSubConflict.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
      JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(initialUser),
      "32.3 Conflicting billingOwnerType='personal' with non-empty organizationId still fails closed"
    );

    // C. Organization top-up order (billingOwnerType: "organization" + organizationId)
    const orgOrdDoc = {
      orderId: "ord_org_6c1_c",
      userId: "u_org_admin_6c1",
      billingOwnerType: "organization",
      organizationId: "org_6c1_1",
      type: "minutes",
      minutes: 100,
      amount: 9900,
      status: "created",
    };
    await db.collection("orders").doc("ord_org_6c1_c").set(structuredClone(orgOrdDoc));
    const rOrdOrg = await fulfillTopupOrder(db as any, {
      orderId: "ord_org_6c1_c",
      paymentId: "pay_ord_org_6c1_c",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      expectedAmount: 9900,
    });
    assert(
      rOrdOrg.success === false &&
      rOrdOrg.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
      rOrdOrg.statusCode === 403 &&
      JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(initialUser) &&
      JSON.stringify((await db.collection("orders").doc("ord_org_6c1_c").get()).data()) === JSON.stringify(orgOrdDoc) &&
      !(await db.collection("transactions").doc("pay_ord_org_6c1_c").get()).exists,
      "32.4 Organization top-up order fails closed without mutating personal minute/AI balances, order, or txn"
    );

    // D. Legacy organization order (billingOwnerType absent + non-empty organizationId)
    const legacyOrgOrdDoc = {
      orderId: "ord_org_6c1_d",
      userId: "u_org_admin_6c1",
      organizationId: "org_6c1_legacy",
      type: "ai_requests",
      requests: 150,
      amount: 39900,
      status: "created",
    };
    await db.collection("orders").doc("ord_org_6c1_d").set(structuredClone(legacyOrgOrdDoc));
    const rOrdLegacy = await fulfillTopupOrder(db as any, {
      orderId: "ord_org_6c1_d",
      paymentId: "pay_ord_org_6c1_d",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      expectedAmount: 39900,
    });
    assert(
      rOrdLegacy.success === false &&
      rOrdLegacy.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
      JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(initialUser) &&
      JSON.stringify((await db.collection("orders").doc("ord_org_6c1_d").get()).data()) === JSON.stringify(legacyOrgOrdDoc) &&
      !(await db.collection("transactions").doc("pay_ord_org_6c1_d").get()).exists,
      "32.5 Legacy organization top-up order fails closed with zero mutations"
    );

    // E. Personal regression: valid personal subscription & top-up succeed and remain idempotent
    await db.collection("subscriptions").doc("sub_pers_6c1").set({
      subscriptionId: "sub_pers_6c1",
      userId: "u_org_admin_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      planId: "pro",
      billingCycle: "monthly",
      status: "created",
    });
    const rPersSub = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_pers_6c1",
      paymentId: "pay_pers_sub_6c1",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    const rPersSubDup = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_pers_6c1",
      paymentId: "pay_pers_sub_6c1",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    assert(
      rPersSub.success === true && rPersSub.alreadyProcessed === false &&
      rPersSubDup.success === true && rPersSubDup.alreadyProcessed === true &&
      (await db.collection("users").doc("u_org_admin_6c1").get()).data().plan === "pro",
      "32.6 Personal subscription fulfillment and duplicate idempotency still succeed"
    );

    await db.collection("orders").doc("ord_pers_6c1").set({
      orderId: "ord_pers_6c1",
      userId: "u_org_admin_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      type: "minutes",
      minutes: 100,
      amount: 9900,
      status: "created",
    });
    const rPersOrd = await fulfillTopupOrder(db as any, {
      orderId: "ord_pers_6c1",
      paymentId: "pay_pers_ord_6c1",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      expectedAmount: 9900,
    });
    const rPersOrdDup = await fulfillTopupOrder(db as any, {
      orderId: "ord_pers_6c1",
      paymentId: "pay_pers_ord_6c1",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      expectedAmount: 9900,
    });
    assert(
      rPersOrd.success === true && rPersOrd.alreadyProcessed === false &&
      rPersOrdDup.success === true && rPersOrdDup.alreadyProcessed === true &&
      (await db.collection("users").doc("u_org_admin_6c1").get()).data().minuteTopupBalance === 125,
      "32.7 Personal top-up fulfillment and duplicate idempotency still succeed"
    );

    // F. Missing, empty, null, and malformed ownership metadata fail closed for both top-up and subscription
    const userSnapBeforeBad = structuredClone((await db.collection("users").doc("u_org_admin_6c1").get()).data());
    const invalidOwnerVariants: Array<{ label: string; extra: Record<string, any> }> = [
      { label: "both_missing", extra: {} },
      { label: "missing_owner_null_org", extra: { organizationId: null } },
      { label: "missing_owner_empty_org", extra: { organizationId: "" } },
      { label: "missing_owner_ws_org", extra: { organizationId: "   " } },
      { label: "org_owner_missing_org_id", extra: { billingOwnerType: "organization" } },
      { label: "org_owner_empty_org_id", extra: { billingOwnerType: "organization", organizationId: "" } },
      { label: "unsupported_owner", extra: { billingOwnerType: "enterprise", organizationId: null } },
      { label: "malformed_owner_type", extra: { billingOwnerType: 123, organizationId: null } },
      { label: "malformed_org_id_type", extra: { billingOwnerType: "personal", organizationId: 999 } },
      { label: "personal_empty_org_id", extra: { billingOwnerType: "personal", organizationId: "" } },
    ];
    for (const v of invalidOwnerVariants) {
      const subId = `sub_inv_${v.label}`;
      const ordId = `ord_inv_${v.label}`;
      await db.collection("subscriptions").doc(subId).set({
        subscriptionId: subId,
        userId: "u_org_admin_6c1",
        planId: "team",
        billingCycle: "monthly",
        status: "created",
        ...v.extra,
      });
      await db.collection("orders").doc(ordId).set({
        orderId: ordId,
        userId: "u_org_admin_6c1",
        type: "minutes",
        minutes: 100,
        amount: 9900,
        status: "created",
        ...v.extra,
      });

      const rS = await fulfillSubscriptionPayment(db as any, {
        subscriptionId: subId,
        paymentId: `pay_${subId}`,
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        eventTimestampSec: Math.floor(Date.now() / 1000),
      });
      const rO = await fulfillTopupOrder(db as any, {
        orderId: ordId,
        paymentId: `pay_${ordId}`,
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        expectedAmount: 9900,
      });
      assert(
        rS.success === false && rS.errorCode === "INVALID_BILLING_OWNER_METADATA" &&
        rO.success === false && rO.errorCode === "INVALID_BILLING_OWNER_METADATA" &&
        !(await db.collection("transactions").doc(`pay_${subId}`).get()).exists &&
        !(await db.collection("transactions").doc(`pay_${ordId}`).get()).exists &&
        JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(userSnapBeforeBad),
        `32.8 Invalid ownership [${v.label}] fails closed for both subscription and top-up`
      );
    }

    // G. Duplicate transaction ledger cannot bypass organization or invalid ownership
    await db.collection("transactions").doc("pay_sub_org_6c1_a").set({
      userId: "u_org_admin_6c1",
      paymentId: "pay_sub_org_6c1_a",
      subscriptionId: "sub_org_6c1_a",
      status: "success",
    });
    const rSubOrgDupLedger = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_org_6c1_a",
      paymentId: "pay_sub_org_6c1_a",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    assert(
      rSubOrgDupLedger.success === false && rSubOrgDupLedger.errorCode === "ORGANIZATION_BILLING_REQUIRED",
      "32.9 Existing successful transaction ledger cannot bypass organization subscription ownership guard"
    );

    await db.collection("transactions").doc("pay_ord_org_6c1_c").set({
      userId: "u_org_admin_6c1",
      paymentId: "pay_ord_org_6c1_c",
      orderId: "ord_org_6c1_c",
      status: "success",
    });
    const rOrdOrgDupLedger = await fulfillTopupOrder(db as any, {
      orderId: "ord_org_6c1_c",
      paymentId: "pay_ord_org_6c1_c",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      expectedAmount: 9900,
    });
    assert(
      rOrdOrgDupLedger.success === false && rOrdOrgDupLedger.errorCode === "ORGANIZATION_BILLING_REQUIRED",
      "32.10 Existing successful transaction ledger cannot bypass organization top-up ownership guard"
    );

    await db.collection("transactions").doc("pay_sub_inv_both_missing").set({
      userId: "u_org_admin_6c1",
      paymentId: "pay_sub_inv_both_missing",
      subscriptionId: "sub_inv_both_missing",
      status: "success",
    });
    await db.collection("transactions").doc("pay_ord_inv_both_missing").set({
      userId: "u_org_admin_6c1",
      paymentId: "pay_ord_inv_both_missing",
      orderId: "ord_inv_both_missing",
      status: "success",
    });
    const rSubInvDupLedger = await fulfillSubscriptionPayment(db as any, {
      subscriptionId: "sub_inv_both_missing",
      paymentId: "pay_sub_inv_both_missing",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      eventTimestampSec: Math.floor(Date.now() / 1000),
    });
    const rOrdInvDupLedger = await fulfillTopupOrder(db as any, {
      orderId: "ord_inv_both_missing",
      paymentId: "pay_ord_inv_both_missing",
      callerUserId: "u_org_admin_6c1",
      source: "webhook",
      expectedAmount: 9900,
    });
    assert(
      rSubInvDupLedger.success === false && rSubInvDupLedger.errorCode === "INVALID_BILLING_OWNER_METADATA" &&
      rOrdInvDupLedger.success === false && rOrdInvDupLedger.errorCode === "INVALID_BILLING_OWNER_METADATA",
      "32.11 Existing successful transaction ledger cannot bypass missing/invalid ownership guard"
    );

    // H. Non-production processedPaymentsStore cache cannot bypass durable ownership classification
    processedPaymentsStore.set("pay_cache_org_sub", {
      subscriptionId: "sub_org_6c1_a",
      userId: "u_org_admin_6c1",
      planId: "team",
      billingCycle: "monthly",
    });
    processedPaymentsStore.set("pay_cache_org_ord", {
      orderId: "ord_org_6c1_c",
      userId: "u_org_admin_6c1",
      type: "minutes",
      minutes: 100,
      requests: 0,
      amount: 9900,
    });
    try {
      const rCacheSub = await fulfillSubscriptionPayment(db as any, {
        subscriptionId: "sub_org_6c1_a",
        paymentId: "pay_cache_org_sub",
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        eventTimestampSec: Math.floor(Date.now() / 1000),
      });
      const rCacheOrd = await fulfillTopupOrder(db as any, {
        orderId: "ord_org_6c1_c",
        paymentId: "pay_cache_org_ord",
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        expectedAmount: 9900,
      });
      assert(
        rCacheSub.success === false && rCacheSub.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
        rCacheOrd.success === false && rCacheOrd.errorCode === "ORGANIZATION_BILLING_REQUIRED" &&
        JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(userSnapBeforeBad),
        "32.12 Non-production processedPaymentsStore cache hit cannot bypass durable ownership classification"
      );
    } finally {
      processedPaymentsStore.delete("pay_cache_org_sub");
      processedPaymentsStore.delete("pay_cache_org_ord");
    }

    // I. Missing Firestore order/subscription with matching pendingOrdersStore / pendingSubscriptionsStore does NOT fulfill
    pendingOrdersStore.set("ord_mem_only_6c1", {
      orderId: "ord_mem_only_6c1",
      userId: "u_org_admin_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      type: "minutes",
      minutes: 100,
      amount: 9900,
      status: "created",
      createdAt: new Date(),
    } as any);
    pendingSubscriptionsStore.set("sub_mem_only_6c1", {
      subscriptionId: "sub_mem_only_6c1",
      userId: "u_org_admin_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      planId: "team",
      billingCycle: "monthly",
      razorpayPlanId: "plan_team_monthly_test",
      status: "created",
      createdAt: new Date(),
    } as any);
    try {
      const rMemOrd = await fulfillTopupOrder(db as any, {
        orderId: "ord_mem_only_6c1",
        paymentId: "pay_mem_only_ord",
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        expectedAmount: 9900,
      });
      const rMemSub = await fulfillSubscriptionPayment(db as any, {
        subscriptionId: "sub_mem_only_6c1",
        paymentId: "pay_mem_only_sub",
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        eventTimestampSec: Math.floor(Date.now() / 1000),
      });
      assert(
        rMemOrd.success === false && rMemOrd.errorCode === "ORDER_NOT_FOUND" &&
        rMemSub.success === false && rMemSub.errorCode === "SUBSCRIPTION_NOT_FOUND" &&
        !processedPaymentsStore.has("pay_mem_only_ord") &&
        !processedPaymentsStore.has("pay_mem_only_sub") &&
        JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(userSnapBeforeBad),
        "32.13 Missing Firestore order/subscription with matching pending stores fails closed (404)"
      );
    } finally {
      pendingOrdersStore.delete("ord_mem_only_6c1");
      pendingSubscriptionsStore.delete("sub_mem_only_6c1");
    }

    // J. Non-production Firestore permission failure on subscription fails closed without activating or caching
    const dbSubPerm = new MockInMemoryFirestore();
    dbSubPerm.errorToThrow = { message: "7 PERMISSION_DENIED: Missing or insufficient permissions.", code: 7 };
    pendingSubscriptionsStore.set("sub_perm_nonprod_6c1", {
      subscriptionId: "sub_perm_nonprod_6c1",
      userId: "u_org_admin_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      planId: "team",
      billingCycle: "monthly",
      razorpayPlanId: "plan_team_monthly_test",
      status: "created",
      createdAt: new Date(),
    } as any);
    try {
      const rSubPerm = await fulfillSubscriptionPayment(dbSubPerm as any, {
        subscriptionId: "sub_perm_nonprod_6c1",
        paymentId: "pay_sub_perm_nonprod_6c1",
        callerUserId: "u_org_admin_6c1",
        source: "verify-payment",
      });
      assert(
        rSubPerm.success === false &&
        rSubPerm.errorCode === "DATABASE_TRANSACTION_FAILED" &&
        rSubPerm.statusCode === 500 &&
        !processedPaymentsStore.has("pay_sub_perm_nonprod_6c1"),
        "32.14 Non-production Firestore permission failure on subscription fails closed without caching"
      );
    } finally {
      pendingSubscriptionsStore.delete("sub_perm_nonprod_6c1");
      processedPaymentsStore.delete("pay_sub_perm_nonprod_6c1");
    }

    // K. Pending in-memory record with organization ownership metadata cannot grant personal entitlements
    pendingOrdersStore.set("ord_mem_org_6c1", {
      orderId: "ord_mem_org_6c1",
      userId: "u_org_admin_6c1",
      billingOwnerType: "organization",
      organizationId: "org_6c1_mem",
      type: "minutes",
      minutes: 100,
      amount: 9900,
      status: "created",
      createdAt: new Date(),
    } as any);
    try {
      const rMemOrg = await fulfillTopupOrder(db as any, {
        orderId: "ord_mem_org_6c1",
        paymentId: "pay_mem_org_6c1",
        callerUserId: "u_org_admin_6c1",
        source: "webhook",
        expectedAmount: 9900,
      });
      assert(
        rMemOrg.success === false && rMemOrg.errorCode === "ORDER_NOT_FOUND" &&
        JSON.stringify((await db.collection("users").doc("u_org_admin_6c1").get()).data()) === JSON.stringify(userSnapBeforeBad),
        "32.15 Pending in-memory org record cannot grant personal entitlements"
      );
    } finally {
      pendingOrdersStore.delete("ord_mem_org_6c1");
    }

    // L. Strict processedPaymentsStore identity: missing durable userId or mismatched cached userId cannot return cache success
    await db.collection("subscriptions").doc("sub_cache_nouid").set({
      subscriptionId: "sub_cache_nouid",
      billingOwnerType: "personal",
      organizationId: null,
      planId: "pro",
      billingCycle: "monthly",
      status: "created",
    });
    processedPaymentsStore.set("pay_cache_nouid", {
      subscriptionId: "sub_cache_nouid",
      userId: "u_org_admin_6c1",
      planId: "pro",
      billingCycle: "monthly",
    });
    try {
      const rCacheNoUid = await fulfillSubscriptionPayment(db as any, {
        subscriptionId: "sub_cache_nouid",
        paymentId: "pay_cache_nouid",
        source: "webhook",
        eventTimestampSec: Math.floor(Date.now() / 1000),
      });
      assert(
        rCacheNoUid.success === false && rCacheNoUid.errorCode === "INVALID_SUBSCRIPTION_STATE",
        "32.16 Subscription cache entry with missing durable userId cannot return success"
      );
    } finally {
      processedPaymentsStore.delete("pay_cache_nouid");
    }

    await db.collection("subscriptions").doc("sub_cache_mismatch").set({
      subscriptionId: "sub_cache_mismatch",
      userId: "u_real_owner_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      planId: "pro",
      billingCycle: "monthly",
      status: "created",
    });
    processedPaymentsStore.set("pay_cache_sub_mismatch", {
      subscriptionId: "sub_cache_mismatch",
      userId: "u_other_user_6c1",
      planId: "pro",
      billingCycle: "monthly",
    });
    try {
      const rCacheSubMismatch = await fulfillSubscriptionPayment(db as any, {
        subscriptionId: "sub_cache_mismatch",
        paymentId: "pay_cache_sub_mismatch",
        callerUserId: "u_other_user_6c1",
        source: "webhook",
        eventTimestampSec: Math.floor(Date.now() / 1000),
      });
      assert(
        rCacheSubMismatch.success === false && rCacheSubMismatch.errorCode === "FORBIDDEN",
        "32.17 Subscription cache entry with mismatched userId cannot return success"
      );
    } finally {
      processedPaymentsStore.delete("pay_cache_sub_mismatch");
    }

    await db.collection("orders").doc("ord_cache_mismatch").set({
      orderId: "ord_cache_mismatch",
      userId: "u_real_owner_6c1",
      billingOwnerType: "personal",
      organizationId: null,
      type: "minutes",
      minutes: 100,
      amount: 9900,
      status: "created",
    });
    processedPaymentsStore.set("pay_cache_ord_mismatch", {
      orderId: "ord_cache_mismatch",
      userId: "u_other_user_6c1",
      type: "minutes",
      minutes: 100,
      requests: 0,
      amount: 9900,
    });
    try {
      const rCacheOrdMismatch = await fulfillTopupOrder(db as any, {
        orderId: "ord_cache_mismatch",
        paymentId: "pay_cache_ord_mismatch",
        callerUserId: "u_other_user_6c1",
        source: "webhook",
        expectedAmount: 9900,
      });
      assert(
        rCacheOrdMismatch.success === false && rCacheOrdMismatch.errorCode === "FORBIDDEN",
        "32.18 Top-up cache entry with mismatched userId cannot return success"
      );
    } finally {
      processedPaymentsStore.delete("pay_cache_ord_mismatch");
    }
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
