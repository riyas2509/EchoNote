import assert from "node:assert/strict";
import { cancelUserSubscription } from "../middleware/billingFulfillment.ts";

type Doc = Record<string, any>;

class BillingMockFirestore {
  private data = new Map<string, Doc>();

  collection(name: string) {
    return {
      doc: (id: string) => {
        const key = `${name}/${id}`;
        return {
          get: async () => {
            const value = this.data.get(key);
            return { exists: Boolean(value), data: () => value ? { ...value } : undefined };
          },
          set: async (value: Doc, options?: { merge?: boolean }) => {
            const current = this.data.get(key) || {};
            this.data.set(key, options?.merge ? { ...current, ...value } : { ...value });
          }
        };
      }
    };
  }

  seed(collection: string, id: string, value: Doc) {
    this.data.set(`${collection}/${id}`, { ...value });
  }
}

async function main() {
  const db = new BillingMockFirestore();
  db.seed("users", "user_cycle_end", {
    plan: "team",
    subscriptionId: "sub_cycle_end",
    monthlyMinuteLimit: 5000,
    monthlyThinkingLimit: 1500
  });
  db.seed("subscriptions", "sub_cycle_end", {
    billingOwnerType: "personal",
    organizationId: null,
    userId: "user_cycle_end",
    status: "active",
    currentPeriodEnd: "2027-01-15T00:00:00.000Z"
  });

  const calls: Array<{ subscriptionId: string; atCycleEnd: boolean | number | undefined }> = [];
  const razorpay = {
    subscriptions: {
      cancel: async (subscriptionId: string, atCycleEnd?: boolean | number) => {
        calls.push({ subscriptionId, atCycleEnd });
        return { id: subscriptionId, status: "active" };
      }
    }
  };

  const result = await cancelUserSubscription(db as any, razorpay, { userId: "user_cycle_end" });
  const user = (await db.collection("users").doc("user_cycle_end").get()).data();
  const subscription = (await db.collection("subscriptions").doc("sub_cycle_end").get()).data();

  assert.equal(result.success, true);
  assert.equal(result.cancelAtCycleEnd, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].subscriptionId, "sub_cycle_end");
  assert.equal(calls[0].atCycleEnd, true);
  assert.equal(user?.plan, "team");
  assert.equal(user?.monthlyMinuteLimit, 5000);
  assert.equal(user?.monthlyThinkingLimit, 1500);
  assert.equal(user?.subscriptionId, "sub_cycle_end");
  assert.equal(subscription?.status, "active");
  assert.equal(subscription?.cancelAtCycleEndRequested, true);
  assert.equal(subscription?.cancelRequestedBy, "user_cycle_end");

  const repeated = await cancelUserSubscription(db as any, razorpay, { userId: "user_cycle_end" });
  assert.equal(repeated.success, true);
  assert.equal(repeated.alreadyRequested, true);
  assert.equal(calls.length, 1);

  console.log("PASS: personal downgrade schedules cycle-end cancellation, preserves paid entitlements, and is idempotent");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
