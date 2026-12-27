/**
 * lib/organizationSecurityRoutes.ts
 *
 * Server-authoritative routes for Organization Billing, Audit Logging,
 * Project-Organization Linking, and API Key Management.
 */

import type express from "express";
import type admin from "firebase-admin";
import crypto from "crypto";
import {
  requireAuth,
  requireOrgRole,
  resolveProjectAccess,
  recordOrgAuditEvent,
  AuthenticatedRequest
} from "../middleware/auth.ts";
import { MINUTE_TOPUP_PACKAGES } from "../config/planConfig.ts";

export interface OrgPlanConfig {
  name: string;
  priceMonthly: number;
  priceYearly: number;
  minutes: number;
  thinking: number;
  seats: number;
  rank: number;
}

export const ORG_PLAN_LIMITS: Record<string, OrgPlanConfig> = {
  free: { name: "Free Starter", priceMonthly: 0, priceYearly: 0, minutes: 60, thinking: 10, seats: 5, rank: 0 },
  pro: { name: "Pro Executive", priceMonthly: 999, priceYearly: 799, minutes: 1200, thinking: 250, seats: 10, rank: 1 },
  team: { name: "Corporate Team", priceMonthly: 2499, priceYearly: 1999, minutes: 5000, thinking: 1500, seats: 25, rank: 2 },
  enterprise: { name: "Enterprise Ultimate", priceMonthly: 9999, priceYearly: 7999, minutes: 25000, thinking: 10000, seats: 100, rank: 3 }
};

const FORBIDDEN_CLIENT_AUDIT_ACTIONS = new Set([
  "PRIVILEGE_ESCALATION_BLOCKED",
  "AUTH_PERMITTED",
  "AUTH_DENIED_TENANT_ISOLATION",
  "AUTH_DENIED_INSUFFICIENT_ROLE",
  "AUTH_DENIED_UNAUTHENTICATED",
  "AUTH_DENIED_RESOURCE_MISMATCH",
  "AUTH_DENIED_SOFT_DELETED",
  "AUTH_DENIED_NOT_FOUND",
  "SSO_CLAIMS_SANITIZED",
  "JIT_PROVISIONING_CAPPED",
  "Subscription Changed",
  "SUBSCRIPTION_CHANGED",
  "Payment Completed",
  "PAYMENT_COMPLETED",
  "API Key Generated",
  "API_KEY_GENERATED",
  "Generate API Key",
  "API Key Revoked",
  "API_KEY_REVOKED",
  "Revoke API Key",
  "Organization Created",
  "ORGANIZATION_CREATED",
  "OWNERSHIP_TRANSFERRED",
  "Update Billing Contact",
  "UPDATE_BILLING_CONTACT"
]);

const ADMIN_ONLY_AUDIT_ACTIONS = new Set([
  "Role Changed",
  "Organization Settings Updated",
  "Integration Enabled",
  "Integration Disabled",
  "Integration Configured",
  "Webhook Added",
  "Webhook Deleted",
  "OAuth Client Created",
  "OAuth Client Revoked"
]);

// Client-originated audit events are deliberately allowlisted. Server-owned billing,
// identity, API-key, and security events must be emitted by their authoritative handlers.
export const CLIENT_ALLOWED_AUDIT_ACTIONS = new Set([
  "Transcript Generated",
  "Project Created",
  "Decision Intelligence Generated",
  ...ADMIN_ONLY_AUDIT_ACTIONS
]);

const ALLOWED_API_KEY_ROLES = new Set(["Admin", "Contributor", "Viewer"]);

export interface OrgSecurityRouteDeps {
  getRazorpayClient?: () => any;
}

function timingSafeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function projectSafeApiKeyMetadata(raw: any): {
  id: string;
  label: string;
  role: string;
  status: "active" | "revoked";
  last4: string;
  keyPreview: string;
  createdAt: string;
} {
  const last4 = typeof raw.last4 === "string" && raw.last4.length > 0
    ? raw.last4.slice(-4)
    : (typeof raw.key === "string" && raw.key.length >= 4 ? raw.key.slice(-4) : "****");
  return {
    id: String(raw.id || ""),
    label: String(raw.label || "API Key"),
    role: String(raw.role || "Viewer"),
    status: raw.status === "revoked" ? "revoked" : "active",
    last4,
    keyPreview: raw.status === "revoked" ? "REVOKED" : `••••••••••••••••••••${last4}`,
    createdAt: String(raw.createdAt || new Date().toISOString())
  };
}

export function registerOrganizationSecurityRoutes(
  app: express.Express,
  db: admin.firestore.Firestore,
  deps: OrgSecurityRouteDeps = {}
): void {
  // =========================================================================
  // A. ORGANIZATION BILLING
  // =========================================================================

  app.post(
    "/api/organizations/:organizationId/billing/initialize",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) {
          return res.status(404).json({ error: "Not Found", message: "Organization not found." });
        }
        const orgData = orgSnap.data() || {};
        const currentPlanId = String(orgData.plan || "free").toLowerCase();
        const planCfg = ORG_PLAN_LIMITS[currentPlanId] || ORG_PLAN_LIMITS.free;

        const existingBs = orgData.billingSettings || {};
        const bsPayload = {
          renewalDate: existingBs.renewalDate || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          seats: existingBs.seats ?? planCfg.seats,
          minutesIncluded: existingBs.minutesIncluded ?? planCfg.minutes,
          thinkingRequestsIncluded: existingBs.thinkingRequestsIncluded ?? planCfg.thinking,
          topUpBalance: existingBs.topUpBalance ?? 0,
          billingContactName:
            existingBs.billingContactName ||
            (orgData.ownerEmail ? String(orgData.ownerEmail).split("@")[0] : "Finance Administrator"),
          billingContactEmail: existingBs.billingContactEmail || orgData.ownerEmail || "",
          billingContactPhone: existingBs.billingContactPhone || "+91 99999 99999"
        };

        await orgRef.update({ billingSettings: bsPayload });
        return res.json({ success: true, billingSettings: bsPayload });
      } catch (err: any) {
        console.error("❌ Organization billing initialize failed:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to initialize billing settings." });
      }
    }
  );

  app.patch(
    "/api/organizations/:organizationId/billing/contact",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const { billingContactName, billingContactEmail, billingContactPhone } = req.body || {};

      if (typeof billingContactName !== "string" || !billingContactName.trim() || billingContactName.trim().length > 120) {
        return res.status(400).json({ error: "Bad Request", message: "Valid billingContactName is required." });
      }
      if (typeof billingContactEmail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billingContactEmail.trim())) {
        return res.status(400).json({ error: "Bad Request", message: "Valid billingContactEmail is required." });
      }
      if (typeof billingContactPhone !== "string" || billingContactPhone.trim().length > 40) {
        return res.status(400).json({ error: "Bad Request", message: "Valid billingContactPhone is required." });
      }

      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) {
          return res.status(404).json({ error: "Not Found", message: "Organization not found." });
        }

        const cleanName = billingContactName.trim();
        const cleanEmail = billingContactEmail.trim();
        const cleanPhone = billingContactPhone.trim();

        await orgRef.update({
          "billingSettings.billingContactName": cleanName,
          "billingSettings.billingContactEmail": cleanEmail,
          "billingSettings.billingContactPhone": cleanPhone
        });

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "UPDATE_BILLING_CONTACT",
          timestamp: new Date().toISOString(),
          source: "api",
          details: `Changed billing administrator to ${cleanName} (${cleanEmail}).`
        });

        return res.json({
          success: true,
          billingSettings: {
            ...(orgSnap.data()?.billingSettings || {}),
            billingContactName: cleanName,
            billingContactEmail: cleanEmail,
            billingContactPhone: cleanPhone
          }
        });
      } catch (err: any) {
        console.error("❌ Update billing contact failed:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to update billing contact." });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/billing/verify-payment",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const {
        razorpay_payment_id,
        razorpay_subscription_id,
        razorpay_order_id,
        razorpay_signature
      } = req.body || {};

      if (!razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ error: "Bad Request", message: "Missing required payment id or signature." });
      }
      if (!razorpay_subscription_id && !razorpay_order_id) {
        return res.status(400).json({ error: "Bad Request", message: "Missing razorpay_subscription_id or razorpay_order_id." });
      }
      if (razorpay_subscription_id && razorpay_order_id) {
        return res.status(400).json({ error: "Bad Request", message: "Provide either razorpay_subscription_id or razorpay_order_id, not both." });
      }

      const parsePositivePaise = (raw: unknown): number | null => {
        if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
        if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
          const n = Number(raw.trim());
          return Number.isSafeInteger(n) && n > 0 ? n : null;
        }
        return null;
      };
      const isInr = (cur: unknown): boolean => typeof cur === "string" && cur.trim().toUpperCase() === "INR";

      const secret = (process.env.RAZORPAY_KEY_SECRET || "").replace(/['"]/g, "").trim();
      if (!secret) {
        return res.status(500).json({ error: "Configuration Error", message: "RAZORPAY_KEY_SECRET is not configured on server." });
      }

      const payloadToSign = razorpay_subscription_id
        ? `${razorpay_payment_id}|${razorpay_subscription_id}`
        : `${razorpay_order_id}|${razorpay_payment_id}`;
      const expectedSignature = crypto.createHmac("sha256", secret).update(payloadToSign).digest("hex");

      if (!timingSafeCompare(expectedSignature, String(razorpay_signature))) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid payment signature." });
      }

      try {
        const orgRef = db.collection("organizations").doc(organizationId);

        if (razorpay_subscription_id) {
          // 1. Durable Firestore subscription ownership preflight BEFORE calling Razorpay
          const subRef = db.collection("subscriptions").doc(String(razorpay_subscription_id));
          const subRecordSnap = await subRef.get();
          if (!subRecordSnap.exists) {
            return res.status(404).json({
              error: "Not Found",
              code: "SUBSCRIPTION_NOT_FOUND",
              message: "Subscription record not found."
            });
          }
          const subRecord = subRecordSnap.data() || {};
          if (
            typeof subRecord.subscriptionId !== "string" ||
            subRecord.subscriptionId.trim() === "" ||
            subRecord.subscriptionId !== razorpay_subscription_id
          ) {
            return res.status(400).json({
              error: "Bad Request",
              code: "INVALID_SUBSCRIPTION_STATE",
              message: "Subscription metadata ID is missing or mismatched."
            });
          }
          if (
            subRecord.billingOwnerType !== "organization" ||
            typeof subRecord.organizationId !== "string" ||
            subRecord.organizationId.trim() === "" ||
            subRecord.organizationId !== organizationId
          ) {
            return res.status(403).json({
              error: "Forbidden",
              code: "FORBIDDEN",
              message: "Subscription does not belong to this organization."
            });
          }

          const storedPlanId = typeof subRecord.planId === "string" ? subRecord.planId.trim().toLowerCase() : "";
          const storedCycle = typeof subRecord.billingCycle === "string" ? subRecord.billingCycle.trim().toLowerCase() : "";
          const storedRzpPlanId = typeof subRecord.razorpayPlanId === "string" ? subRecord.razorpayPlanId.trim() : "";
          if (
            !["pro", "team"].includes(storedPlanId) ||
            !["monthly", "yearly"].includes(storedCycle) ||
            !storedRzpPlanId
          ) {
            return res.status(400).json({
              error: "Bad Request",
              code: "INVALID_SUBSCRIPTION_METADATA",
              message: "Subscription record is missing valid organization plan metadata."
            });
          }

          const razorpay = deps.getRazorpayClient ? deps.getRazorpayClient() : null;
          if (!razorpay) {
            return res.status(503).json({
              error: "Service Unavailable",
              message: "Payment verification service is unavailable. Cannot verify payment."
            });
          }
          if (typeof razorpay.subscriptions?.fetch !== "function" || typeof razorpay.payments?.fetch !== "function") {
            return res.status(503).json({
              error: "Service Unavailable",
              message: "Payment verification client is missing required Razorpay fetch methods."
            });
          }

          const sub = await razorpay.subscriptions.fetch(razorpay_subscription_id);
          if (!sub || sub.id !== razorpay_subscription_id) {
            return res.status(400).json({ error: "Bad Request", message: "Subscription not found in Razorpay." });
          }

          if (!sub?.notes?.organizationId || sub.notes.organizationId !== organizationId) {
            return res.status(403).json({
              error: "Forbidden",
              message: "Subscription does not have an explicit organizationId matching this organization."
            });
          }

          const subStatus = String(sub?.status || "").toLowerCase();
          if (!["active", "authenticated"].includes(subStatus)) {
            return res.status(400).json({
              error: "Bad Request",
              message: `Subscription is not active or authenticated (status: ${sub?.status || "missing"}).`
            });
          }

          const payment = await razorpay.payments.fetch(razorpay_payment_id);
          if (!payment || payment.id !== razorpay_payment_id) {
            return res.status(400).json({ error: "Bad Request", message: "Payment not found in Razorpay." });
          }
          if (payment?.status !== "captured" || payment?.captured !== true) {
            return res.status(400).json({
              error: "Bad Request",
              code: "PAYMENT_NOT_CAPTURED",
              message: `Payment is not captured (status: ${payment?.status || "missing"}).`
            });
          }
          if (!payment?.subscription_id || payment.subscription_id !== razorpay_subscription_id) {
            return res.status(400).json({
              error: "Bad Request",
              message: "Payment does not match the supplied subscription ID."
            });
          }
          if (!isInr(payment?.currency)) {
            return res.status(400).json({
              error: "Bad Request",
              code: "INVALID_PAYMENT_CURRENCY",
              message: "Unsupported payment currency; INR required."
            });
          }

          const rzpPlanId = String(sub?.plan_id || "").trim();
          if (!rzpPlanId || rzpPlanId !== storedRzpPlanId) {
            return res.status(400).json({
              error: "Bad Request",
              code: "PROVIDER_PLAN_MISMATCH",
              message: "Provider subscription plan ID does not match stored subscription plan."
            });
          }

          const teamMonthly = (process.env.RAZORPAY_TEAM_MONTHLY_PLAN_ID || "").trim();
          const teamYearly = (process.env.RAZORPAY_TEAM_YEARLY_PLAN_ID || "").trim();
          const proMonthly = (process.env.RAZORPAY_PRO_MONTHLY_PLAN_ID || "").trim();
          const proYearly = (process.env.RAZORPAY_PRO_YEARLY_PLAN_ID || "").trim();

          let resolvedPlanId: string | null = null;
          let resolvedCycle: "monthly" | "yearly" = "monthly";

          if (rzpPlanId && teamYearly && rzpPlanId === teamYearly) {
            resolvedPlanId = "team";
            resolvedCycle = "yearly";
          } else if (rzpPlanId && teamMonthly && rzpPlanId === teamMonthly) {
            resolvedPlanId = "team";
            resolvedCycle = "monthly";
          } else if (rzpPlanId && proYearly && rzpPlanId === proYearly) {
            resolvedPlanId = "pro";
            resolvedCycle = "yearly";
          } else if (rzpPlanId && proMonthly && rzpPlanId === proMonthly) {
            resolvedPlanId = "pro";
            resolvedCycle = "monthly";
          }

          if (!resolvedPlanId || !ORG_PLAN_LIMITS[resolvedPlanId] || resolvedPlanId !== storedPlanId || resolvedCycle !== storedCycle) {
            return res.status(400).json({
              error: "Bad Request",
              message: "Unknown or mismatched Razorpay plan ID."
            });
          }

          const planCfg = ORG_PLAN_LIMITS[resolvedPlanId];
          const amountVal = resolvedCycle === "yearly" ? planCfg.priceYearly * 12 : planCfg.priceMonthly;
          const expectedAmountPaise = amountVal * 100;
          const paymentAmountPaise = parsePositivePaise(payment.amount);
          if (paymentAmountPaise === null || paymentAmountPaise !== expectedAmountPaise) {
            return res.status(400).json({
              error: "Bad Request",
              code: "SUBSCRIPTION_AMOUNT_MISMATCH",
              message: "Payment amount does not match configured organization subscription price."
            });
          }

          const parseUnixSecondsToIso = (raw: unknown): string | null => {
            if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
            const d = new Date(raw * 1000);
            return Number.isNaN(d.getTime()) ? null : d.toISOString();
          };
          const providerCurrentPeriodEndIso = parseUnixSecondsToIso(sub?.current_end);

          const monthsToAdd = resolvedCycle === "yearly" ? 12 : 1;
          const renewalDate = new Date();
          renewalDate.setMonth(renewalDate.getMonth() + monthsToAdd);
          const effectiveRenewalIso = providerCurrentPeriodEndIso || renewalDate.toISOString();

          const result = await db.runTransaction(async (tx) => {
            const [orgSnap, curSubSnap] = await Promise.all([tx.get(orgRef), tx.get(subRef)]);
            if (!orgSnap.exists) {
              const err: any = new Error("Organization not found.");
              err.statusCode = 404;
              throw err;
            }
            if (!curSubSnap.exists) {
              const err: any = new Error("Subscription record not found.");
              err.statusCode = 404;
              err.code = "SUBSCRIPTION_NOT_FOUND";
              throw err;
            }
            const curSubData = curSubSnap.data() || {};
            if (
              curSubData.billingOwnerType !== "organization" ||
              typeof curSubData.organizationId !== "string" ||
              curSubData.organizationId.trim() === "" ||
              curSubData.organizationId !== organizationId
            ) {
              const err: any = new Error("Subscription does not belong to this organization.");
              err.statusCode = 403;
              err.code = "FORBIDDEN";
              throw err;
            }
            if (
              typeof curSubData.subscriptionId !== "string" ||
              curSubData.subscriptionId.trim() === "" ||
              curSubData.subscriptionId !== razorpay_subscription_id
            ) {
              const err: any = new Error("Subscription metadata ID mismatch.");
              err.statusCode = 400;
              err.code = "INVALID_SUBSCRIPTION_STATE";
              throw err;
            }
            const txPlanId = typeof curSubData.planId === "string" ? curSubData.planId.trim().toLowerCase() : "";
            const txCycle = typeof curSubData.billingCycle === "string" ? curSubData.billingCycle.trim().toLowerCase() : "";
            const txRzpPlanId = typeof curSubData.razorpayPlanId === "string" ? curSubData.razorpayPlanId.trim() : "";
            if (txPlanId !== storedPlanId || txCycle !== storedCycle || txRzpPlanId !== storedRzpPlanId) {
              const err: any = new Error("Subscription metadata changed before transaction commit.");
              err.statusCode = 409;
              err.code = "INVALID_SUBSCRIPTION_METADATA";
              throw err;
            }
            const orgData = orgSnap.data() || {};
            const existingBs = orgData.billingSettings || {};

            const invoiceId = `inv_${crypto.createHash("sha256").update(String(razorpay_payment_id)).digest("hex").slice(0, 12)}`;
            const invoiceRef = orgRef.collection("invoices").doc(invoiceId);
            const existingInv = await tx.get(invoiceRef);
            if (existingInv.exists) {
              return { alreadyProcessed: true, billingSettings: existingBs, invoice: existingInv.data(), plan: orgData.plan };
            }

            const newBillingSettings = {
              renewalDate: effectiveRenewalIso,
              seats: planCfg.seats,
              minutesIncluded: planCfg.minutes,
              thinkingRequestsIncluded: planCfg.thinking,
              topUpBalance: existingBs.topUpBalance ?? 0,
              billingContactName: existingBs.billingContactName || (orgData.ownerEmail ? String(orgData.ownerEmail).split("@")[0] : "Finance Administrator"),
              billingContactEmail: existingBs.billingContactEmail || orgData.ownerEmail || "",
              billingContactPhone: existingBs.billingContactPhone || "+91 99999 99999"
            };

            const nowIso = new Date().toISOString();
            const invoicePayload = {
              id: invoiceId,
              invoiceNumber: `INV-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
              date: nowIso,
              dueDate: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString(),
              amount: amountVal,
              status: "paid",
              plan: resolvedPlanId,
              billingCycle: resolvedCycle,
              seats: planCfg.seats,
              minutesIncluded: planCfg.minutes,
              thinkingRequestsIncluded: planCfg.thinking,
              paymentId: String(razorpay_payment_id),
              subscriptionId: String(razorpay_subscription_id),
              billingContactName: newBillingSettings.billingContactName,
              billingContactEmail: newBillingSettings.billingContactEmail,
              createdAt: nowIso
            };

            tx.update(orgRef, {
              plan: resolvedPlanId,
              subscriptionId: String(razorpay_subscription_id),
              billingStatus: "active",
              billingSettings: newBillingSettings,
              monthlyMinutesUsed: 0,
              thinkingEngineUsage: 0
            });
            tx.set(subRef, {
              ...curSubData,
              status: "active",
              activePaymentId: String(razorpay_payment_id),
              ...(providerCurrentPeriodEndIso ? { currentPeriodEnd: providerCurrentPeriodEndIso } : {}),
              updatedAt: nowIso
            });
            tx.set(invoiceRef, invoicePayload);

            return { alreadyProcessed: false, billingSettings: newBillingSettings, invoice: invoicePayload, plan: resolvedPlanId };
          });

          if (!result.alreadyProcessed) {
            await recordOrgAuditEvent(db, {
              organizationId,
              actorUserId: req.user!.uid,
              actorEmail: req.user!.email || "Admin",
              action: "SUBSCRIPTION_CHANGED",
              timestamp: new Date().toISOString(),
              source: "api",
              details: `Upgraded organization subscription to ${resolvedPlanId.toUpperCase()} (${resolvedCycle}).`
            });
          }

          return res.json({ success: true, ...result });
        }

        // Top-up order flow
        // 1. Durable Firestore order ownership & package preflight BEFORE calling Razorpay
        const orderRef = db.collection("orders").doc(String(razorpay_order_id));
        const orderRecordSnap = await orderRef.get();
        if (!orderRecordSnap.exists) {
          return res.status(404).json({
            error: "Not Found",
            code: "ORDER_NOT_FOUND",
            message: "Order record not found."
          });
        }
        const orderRecord = orderRecordSnap.data() || {};
        if (
          typeof orderRecord.orderId !== "string" ||
          orderRecord.orderId.trim() === "" ||
          orderRecord.orderId !== razorpay_order_id
        ) {
          return res.status(400).json({
            error: "Bad Request",
            code: "INVALID_ORDER_STATE",
            message: "Order metadata ID is missing or mismatched."
          });
        }
        if (
          orderRecord.billingOwnerType !== "organization" ||
          typeof orderRecord.organizationId !== "string" ||
          orderRecord.organizationId.trim() === "" ||
          orderRecord.organizationId !== organizationId
        ) {
          return res.status(403).json({
            error: "Forbidden",
            code: "FORBIDDEN",
            message: "Order does not belong to this organization."
          });
        }

        const storedMinutes = Number(orderRecord.minutes || 0);
        if (!(storedMinutes in MINUTE_TOPUP_PACKAGES)) {
          return res.status(400).json({
            error: "Bad Request",
            code: "INVALID_TOPUP_PACKAGE",
            message: "Order does not reference a valid minute top-up package."
          });
        }
        const expectedPkg = MINUTE_TOPUP_PACKAGES[storedMinutes as keyof typeof MINUTE_TOPUP_PACKAGES];
        const storedOrderAmountPaise = parsePositivePaise(orderRecord.amount ?? orderRecord.amountInPaise);
        if (storedOrderAmountPaise === null || storedOrderAmountPaise !== expectedPkg.amountInPaise) {
          return res.status(400).json({
            error: "Bad Request",
            code: "ORDER_AMOUNT_MISMATCH",
            message: "Stored order amount does not match configured package price."
          });
        }

        const razorpay = deps.getRazorpayClient ? deps.getRazorpayClient() : null;
        if (!razorpay) {
          return res.status(503).json({
            error: "Service Unavailable",
            message: "Payment verification service is unavailable. Cannot verify payment."
          });
        }
        if (typeof razorpay.orders?.fetch !== "function" || typeof razorpay.payments?.fetch !== "function") {
          return res.status(503).json({
            error: "Service Unavailable",
            message: "Payment verification client is missing required Razorpay order/payment fetch methods."
          });
        }

        const order = await razorpay.orders.fetch(razorpay_order_id);
        if (!order || order.id !== razorpay_order_id) {
          return res.status(400).json({ error: "Bad Request", message: "Order not found in Razorpay." });
        }
        if (!order?.notes?.organizationId || order.notes.organizationId !== organizationId) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Order does not have an explicit organizationId matching this organization."
          });
        }
        if (order?.notes?.minutes !== undefined) {
          const noteMinutes = Number(order.notes.minutes);
          if (!Number.isSafeInteger(noteMinutes) || noteMinutes !== storedMinutes) {
            return res.status(400).json({
              error: "Bad Request",
              code: "ORDER_MINUTES_MISMATCH",
              message: "Provider order minutes note does not match stored order package."
            });
          }
        }
        if (String(order?.status || "").toLowerCase() !== "paid") {
          return res.status(400).json({
            error: "Bad Request",
            message: `Order is not explicitly paid (status: ${order?.status || "missing"}).`
          });
        }
        if (!isInr(order?.currency)) {
          return res.status(400).json({
            error: "Bad Request",
            code: "INVALID_ORDER_CURRENCY",
            message: "Unsupported order currency; INR required."
          });
        }
        const providerOrderAmountPaise = parsePositivePaise(order?.amount);
        if (providerOrderAmountPaise === null || providerOrderAmountPaise !== storedOrderAmountPaise) {
          return res.status(400).json({
            error: "Bad Request",
            code: "ORDER_AMOUNT_MISMATCH",
            message: "Provider order amount does not match stored order amount."
          });
        }

        const payment = await razorpay.payments.fetch(razorpay_payment_id);
        if (!payment || payment.id !== razorpay_payment_id) {
          return res.status(400).json({ error: "Bad Request", message: "Top-up payment not found in Razorpay." });
        }
        if (payment?.status !== "captured" || payment?.captured !== true) {
          return res.status(400).json({
            error: "Bad Request",
            code: "PAYMENT_NOT_CAPTURED",
            message: `Top-up payment is not captured (status: ${payment?.status || "missing"}).`
          });
        }
        if (!payment?.order_id || payment.order_id !== razorpay_order_id) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Payment does not match the supplied order ID."
          });
        }
        if (!isInr(payment?.currency)) {
          return res.status(400).json({
            error: "Bad Request",
            code: "INVALID_PAYMENT_CURRENCY",
            message: "Unsupported payment currency; INR required."
          });
        }
        const paymentAmountPaise = parsePositivePaise(payment?.amount);
        if (paymentAmountPaise === null || paymentAmountPaise !== providerOrderAmountPaise) {
          return res.status(400).json({
            error: "Bad Request",
            code: "ORDER_PAYMENT_AMOUNT_MISMATCH",
            message: "Payment amount does not match order amount."
          });
        }

        const minutesToAdd = expectedPkg.minutes;
        const amountVal = providerOrderAmountPaise / 100;

        const topupResult = await db.runTransaction(async (tx) => {
          const [orgSnap, curOrderSnap] = await Promise.all([tx.get(orgRef), tx.get(orderRef)]);
          if (!orgSnap.exists) {
            const err: any = new Error("Organization not found.");
            err.statusCode = 404;
            throw err;
          }
          if (!curOrderSnap.exists) {
            const err: any = new Error("Order record not found.");
            err.statusCode = 404;
            err.code = "ORDER_NOT_FOUND";
            throw err;
          }
          const curOrderData = curOrderSnap.data() || {};
          if (
            curOrderData.billingOwnerType !== "organization" ||
            typeof curOrderData.organizationId !== "string" ||
            curOrderData.organizationId.trim() === "" ||
            curOrderData.organizationId !== organizationId
          ) {
            const err: any = new Error("Order does not belong to this organization.");
            err.statusCode = 403;
            err.code = "FORBIDDEN";
            throw err;
          }
          if (
            typeof curOrderData.orderId !== "string" ||
            curOrderData.orderId.trim() === "" ||
            curOrderData.orderId !== razorpay_order_id
          ) {
            const err: any = new Error("Order metadata ID mismatch.");
            err.statusCode = 400;
            err.code = "INVALID_ORDER_STATE";
            throw err;
          }
          const txMinutes = Number(curOrderData.minutes || 0);
          const txOrderAmountPaise = parsePositivePaise(curOrderData.amount ?? curOrderData.amountInPaise);
          if (txMinutes !== storedMinutes || txOrderAmountPaise !== storedOrderAmountPaise) {
            const err: any = new Error("Order metadata changed before transaction commit.");
            err.statusCode = 409;
            err.code = "ORDER_METADATA_CONFLICT";
            throw err;
          }

          const orgData = orgSnap.data() || {};
          const existingBs = orgData.billingSettings || {};
          const invoiceId = `inv_${crypto.createHash("sha256").update(String(razorpay_payment_id)).digest("hex").slice(0, 12)}`;
          const invoiceRef = orgRef.collection("invoices").doc(invoiceId);
          const existingInv = await tx.get(invoiceRef);
          if (existingInv.exists || curOrderData.status === "paid") {
            return { alreadyProcessed: true, billingSettings: existingBs, invoice: existingInv.exists ? existingInv.data() : undefined };
          }

          const newTopUpBalance = Number(existingBs.topUpBalance || 0) + minutesToAdd;
          const nowIso = new Date().toISOString();
          const invoicePayload = {
            id: invoiceId,
            invoiceNumber: `INV-TOP-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
            date: nowIso,
            dueDate: nowIso,
            amount: amountVal,
            status: "paid",
            plan: "Top-Up Minutes",
            billingCycle: "one-time",
            seats: existingBs.seats ?? 5,
            minutesIncluded: minutesToAdd,
            thinkingRequestsIncluded: 0,
            paymentId: String(razorpay_payment_id),
            orderId: String(razorpay_order_id),
            billingContactName: existingBs.billingContactName || "Finance Administrator",
            billingContactEmail: existingBs.billingContactEmail || orgData.ownerEmail || "",
            createdAt: nowIso
          };

          tx.update(orgRef, { "billingSettings.topUpBalance": newTopUpBalance });
          tx.set(orderRef, {
            ...curOrderData,
            status: "paid",
            paymentId: String(razorpay_payment_id),
            paidAt: nowIso
          });
          tx.set(invoiceRef, invoicePayload);

          return {
            alreadyProcessed: false,
            billingSettings: { ...existingBs, topUpBalance: newTopUpBalance },
            invoice: invoicePayload
          };
        });

        if (!topupResult.alreadyProcessed) {
          await recordOrgAuditEvent(db, {
            organizationId,
            actorUserId: req.user!.uid,
            actorEmail: req.user!.email || "Admin",
            action: "PAYMENT_COMPLETED",
            timestamp: new Date().toISOString(),
            source: "api",
            details: `Added ${minutesToAdd} top-up minutes via Razorpay.`
          });
        }

        return res.json({ success: true, ...topupResult });
      } catch (err: any) {
        const status = err?.statusCode || 500;
        return res.status(status).json({
          error: "Billing Verification Failed",
          ...(err?.code ? { code: err.code } : {}),
          message: err?.message || "Failed to verify organization payment."
        });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/billing/downgrade",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const rawTarget = req.body?.targetPlanId;
      const targetPlanId =
        rawTarget === undefined || rawTarget === null || rawTarget === ""
          ? "free"
          : String(rawTarget).toLowerCase().trim();

      if (targetPlanId !== "free") {
        return res.status(400).json({
          error: "Bad Request",
          code: "DOWNGRADE_TO_FREE_ONLY",
          message: "Organization downgrade supports paid-to-free cycle-end cancellation only."
        });
      }

      const LOCK_LEASE_MS = 60_000;
      const CANCELLATION_CONFIRMED_STATUSES = new Set(["cancelled", "completed", "expired"]);
      const hasDocumentedCancellationEvidence = (subObj: any): boolean => {
        if (!subObj || typeof subObj !== "object") return false;
        const st = String(subObj.status || "").toLowerCase().trim();
        if (st === "halted") return false;
        if (CANCELLATION_CONFIRMED_STATUSES.has(st)) return true;
        if (typeof subObj.cancelled_at === "number" && Number.isFinite(subObj.cancelled_at) && subObj.cancelled_at > 0) {
          return true;
        }
        if (typeof subObj.ended_at === "number" && Number.isFinite(subObj.ended_at) && subObj.ended_at > 0) {
          return true;
        }
        return false;
      };
      const validateProviderSubIdentity = (
        subObj: any,
        expected: { subId: string; orgId: string; rzpPlanId: string }
      ): { ok: true } | { ok: false; status: number; error: string; code: string; message: string } => {
        if (!subObj || typeof subObj !== "object" || typeof subObj.id !== "string" || subObj.id !== expected.subId) {
          return {
            ok: false,
            status: 400,
            error: "Bad Request",
            code: "INVALID_PROVIDER_SUBSCRIPTION",
            message: "Provider subscription record is missing or mismatched."
          };
        }
        if (
          !subObj.notes ||
          typeof subObj.notes.organizationId !== "string" ||
          subObj.notes.organizationId.trim() !== expected.orgId
        ) {
          return {
            ok: false,
            status: 403,
            error: "Forbidden",
            code: "FORBIDDEN",
            message: "Provider subscription is missing matching organization ownership metadata."
          };
        }
        const pPlanId = typeof subObj.plan_id === "string" ? subObj.plan_id.trim() : "";
        if (!pPlanId || pPlanId !== expected.rzpPlanId) {
          return {
            ok: false,
            status: 400,
            error: "Bad Request",
            code: "PROVIDER_PLAN_MISMATCH",
            message: "Provider subscription plan ID does not match stored subscription plan."
          };
        }
        return { ok: true };
      };
      const parseUnixSecondsToIso = (raw: unknown): string | null => {
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
        const d = new Date(raw * 1000);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      };
      const parseIsoDate = (raw: unknown): string | null => {
        if (typeof raw !== "string" || !raw.trim()) return null;
        const ms = Date.parse(raw.trim());
        if (!Number.isFinite(ms) || ms <= 0) return null;
        return new Date(ms).toISOString();
      };

      const orgRef = db.collection("organizations").doc(organizationId);
      const operationId = crypto.randomUUID();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const releaseLockIfOwned = async (subId: string) => {
        try {
          const sRef = db.collection("subscriptions").doc(subId);
          await db.runTransaction(async (tx) => {
            const sSnap = await tx.get(sRef);
            if (!sSnap.exists) return;
            const sData = sSnap.data() || {};
            if (sData.downgradeOperationId !== operationId) return;
            tx.set(sRef, {
              ...sData,
              downgradeInProgress: false,
              updatedAt: new Date().toISOString()
            });
          });
        } catch {
          // Best-effort lock release; stale lock TTL still protects recovery.
        }
      };

      let lockedSubId: string | null = null;
      try {
        // PHASE 1 — DURABLE FIRESTORE INTENT & OWNERSHIP VALIDATION
        const phase1 = await db.runTransaction(async (tx) => {
          const orgSnap = await tx.get(orgRef);
          if (!orgSnap.exists) {
            const err: any = new Error("Organization not found.");
            err.statusCode = 404;
            err.code = "ORGANIZATION_NOT_FOUND";
            throw err;
          }
          const orgData = orgSnap.data() || {};
          const currentPlanId = String(orgData.plan || "free").toLowerCase().trim();

          if (currentPlanId === "free") {
            const err: any = new Error("Organization is already on the Free plan.");
            err.statusCode = 400;
            err.code = "ALREADY_ON_TARGET_PLAN";
            throw err;
          }
          if (currentPlanId !== "pro" && currentPlanId !== "team") {
            const err: any = new Error("Self-serve downgrade is only supported for Pro and Team plans.");
            err.statusCode = 400;
            err.code = "DOWNGRADE_TO_FREE_ONLY";
            throw err;
          }

          const subId = typeof orgData.subscriptionId === "string" ? orgData.subscriptionId.trim() : "";
          if (!subId) {
            const err: any = new Error("Paid organization is missing a valid subscription ID; reconciliation required.");
            err.statusCode = 400;
            err.code = "MISSING_SUBSCRIPTION_ID";
            throw err;
          }

          const subRef = db.collection("subscriptions").doc(subId);
          const subSnap = await tx.get(subRef);
          if (!subSnap.exists) {
            const err: any = new Error("Subscription record not found.");
            err.statusCode = 404;
            err.code = "SUBSCRIPTION_NOT_FOUND";
            throw err;
          }
          const subData = subSnap.data() || {};

          if (
            subData.billingOwnerType !== "organization" ||
            typeof subData.organizationId !== "string" ||
            subData.organizationId.trim() === "" ||
            subData.organizationId !== organizationId
          ) {
            const err: any = new Error("Subscription does not belong to this organization.");
            err.statusCode = 403;
            err.code = "FORBIDDEN";
            throw err;
          }
          if (
            typeof subData.subscriptionId !== "string" ||
            subData.subscriptionId.trim() === "" ||
            subData.subscriptionId !== subId
          ) {
            const err: any = new Error("Subscription metadata ID mismatch.");
            err.statusCode = 400;
            err.code = "INVALID_SUBSCRIPTION_STATE";
            throw err;
          }
          const storedRzpPlanId = typeof subData.razorpayPlanId === "string" ? subData.razorpayPlanId.trim() : "";
          if (!storedRzpPlanId) {
            const err: any = new Error("Subscription record is missing mandatory razorpayPlanId metadata.");
            err.statusCode = 400;
            err.code = "INVALID_SUBSCRIPTION_METADATA";
            throw err;
          }
          const storedSubPlanId = typeof subData.planId === "string" ? subData.planId.trim().toLowerCase() : "";
          if (!storedSubPlanId || (storedSubPlanId !== "pro" && storedSubPlanId !== "team")) {
            const err: any = new Error("Subscription record is missing a valid supported planId.");
            err.statusCode = 400;
            err.code = "INVALID_SUBSCRIPTION_METADATA";
            throw err;
          }
          if (storedSubPlanId !== currentPlanId) {
            const err: any = new Error("Subscription planId does not match the organization's current paid plan.");
            err.statusCode = 409;
            err.code = "SUBSCRIPTION_PLAN_MISMATCH";
            throw err;
          }

          const existingPending = orgData.pendingDowngrade;
          if (existingPending && typeof existingPending === "object") {
            const pendingTarget = String(existingPending.targetPlanId || "").toLowerCase().trim();
            if (pendingTarget && pendingTarget !== "free") {
              const err: any = new Error("A conflicting pending downgrade already exists.");
              err.statusCode = 409;
              err.code = "PENDING_DOWNGRADE_EXISTS";
              throw err;
            }
            if (pendingTarget === "free") {
              return {
                mode: "reconcile_existing_pending" as const,
                subId,
                currentPlanId,
                orgData,
                subData,
                existingPending
              };
            }
          }

          if (subData.downgradeInProgress === true) {
            const lockTarget = typeof subData.downgradeTargetPlan === "string" ? subData.downgradeTargetPlan.toLowerCase().trim() : "";
            if (lockTarget && lockTarget !== "free") {
              const err: any = new Error("A conflicting downgrade operation is already in progress.");
              err.statusCode = 409;
              err.code = "PENDING_DOWNGRADE_EXISTS";
              throw err;
            }
            const lockReqAtMs =
              typeof subData.downgradeRequestedAtMs === "number" && Number.isFinite(subData.downgradeRequestedAtMs)
                ? subData.downgradeRequestedAtMs
                : 0;
            if (nowMs - lockReqAtMs <= LOCK_LEASE_MS) {
              const err: any = new Error("A downgrade operation is already in progress.");
              err.statusCode = 409;
              err.code = "DOWNGRADE_IN_PROGRESS";
              throw err;
            }
          }

          tx.set(subRef, {
            ...subData,
            downgradeInProgress: true,
            downgradeTargetPlan: "free",
            downgradeOperationId: operationId,
            downgradeRequestedAtMs: nowMs,
            downgradeRequestedAtIso: nowIso,
            downgradeRequestedBy: req.user!.uid,
            updatedAt: nowIso
          });

          return {
            mode: "locked" as const,
            subId,
            currentPlanId,
            storedRzpPlanId,
            storedSubPlanId,
            orgData,
            subData
          };
        });

        // PHASE 2 — RAZORPAY PROVIDER SYNCHRONIZATION (OUTSIDE TRANSACTION)
        const subId = phase1.subId;
        if (phase1.mode === "locked") lockedSubId = subId;
        const razorpay = deps.getRazorpayClient ? deps.getRazorpayClient() : null;
        if (!razorpay || typeof razorpay.subscriptions?.fetch !== "function" || typeof razorpay.subscriptions?.cancel !== "function") {
          if (phase1.mode === "locked") await releaseLockIfOwned(subId);
          return res.status(503).json({
            error: "Service Unavailable",
            code: "PAYMENT_PROVIDER_UNAVAILABLE",
            message: "Payment provider is unavailable to process subscription cancellation."
          });
        }

        let providerSub: any;
        try {
          providerSub = await razorpay.subscriptions.fetch(subId);
        } catch (fetchErr: any) {
          if (phase1.mode === "locked") await releaseLockIfOwned(subId);
          return res.status(502).json({
            error: "Bad Gateway",
            code: "RAZORPAY_FETCH_FAILED",
            message: fetchErr?.message || "Unable to fetch subscription status from payment provider."
          });
        }

        const storedRzpPlanId = String(phase1.subData.razorpayPlanId || "").trim();
        const initialIdCheck = validateProviderSubIdentity(providerSub, {
          subId,
          orgId: organizationId,
          rzpPlanId: storedRzpPlanId
        });
        if (initialIdCheck.ok === false) {
          if (phase1.mode === "locked") await releaseLockIfOwned(subId);
          return res.status(initialIdCheck.status).json({
            error: initialIdCheck.error,
            code: initialIdCheck.code,
            message: initialIdCheck.message
          });
        }

        const providerStatus = String(providerSub.status || "").toLowerCase().trim();
        if (providerStatus === "halted") {
          if (phase1.mode === "locked") await releaseLockIfOwned(subId);
          return res.status(409).json({
            error: "Conflict",
            code: "SUBSCRIPTION_HALTED_REQUIRES_RECONCILIATION",
            message: "Subscription is halted due to payment failure and does not confirm cycle-end cancellation; reconciliation required."
          });
        }

        const isCancellationConfirmed = hasDocumentedCancellationEvidence(providerSub);

        if (phase1.mode === "reconcile_existing_pending") {
          const pendingSubId =
            typeof phase1.existingPending?.subscriptionId === "string"
              ? phase1.existingPending.subscriptionId.trim()
              : "";
          const pendingEffectiveIso = parseIsoDate(phase1.existingPending?.effectiveAt);
          if (!pendingSubId || pendingSubId !== subId || !pendingEffectiveIso) {
            return res.status(409).json({
              error: "Conflict",
              code: "INVALID_PENDING_DOWNGRADE",
              message: "Existing pending downgrade metadata is incomplete or mismatched; reconciliation required."
            });
          }

          const providerPeriodIso = parseUnixSecondsToIso(providerSub?.current_end);
          const storedPeriodIso = parseIsoDate(phase1.subData.currentPeriodEnd);
          const authoritativePeriodIso = providerPeriodIso || storedPeriodIso;
          if (!authoritativePeriodIso || authoritativePeriodIso !== pendingEffectiveIso) {
            return res.status(409).json({
              error: "Conflict",
              code: "PENDING_DOWNGRADE_PERIOD_MISMATCH",
              message: "Existing pending downgrade effective date does not match authoritative subscription period end."
            });
          }

          if (isCancellationConfirmed) {
            return res.status(200).json({
              success: true,
              alreadyRequested: true,
              cancelAtCycleEnd: true,
              plan: phase1.currentPlanId,
              billingStatus: phase1.orgData.billingStatus || "cancel_scheduled",
              pendingDowngrade: phase1.existingPending,
              billingSettings: phase1.orgData.billingSettings || {}
            });
          }
          return res.status(409).json({
            error: "Conflict",
            code: "PENDING_DOWNGRADE_EXISTS",
            message: "A pending downgrade exists, but provider cancellation could not be confirmed."
          });
        }

        let cancelRes: any = null;
        if (!isCancellationConfirmed) {
          let needsRefetchVerification = false;
          try {
            cancelRes = await razorpay.subscriptions.cancel(subId, true);
            if (!cancelRes || typeof cancelRes !== "object") {
              needsRefetchVerification = true;
            } else if (typeof cancelRes.id === "string" && cancelRes.id !== subId) {
              await releaseLockIfOwned(subId);
              return res.status(502).json({
                error: "Bad Gateway",
                code: "RAZORPAY_CANCEL_MISMATCH",
                message: "Provider returned a mismatched subscription ID for cancellation."
              });
            } else if (typeof cancelRes.id !== "string" || !cancelRes.id.trim()) {
              needsRefetchVerification = true;
            } else {
              const cancelStatus = String(cancelRes.status || "").toLowerCase().trim();
              if (cancelStatus === "halted") {
                await releaseLockIfOwned(subId);
                return res.status(409).json({
                  error: "Conflict",
                  code: "SUBSCRIPTION_HALTED_REQUIRES_RECONCILIATION",
                  message: "Subscription is halted and cannot be confirmed as cycle-end cancelled."
                });
              }
              if (!["active", "authenticated", "cancelled", "completed", "expired"].includes(cancelStatus)) {
                needsRefetchVerification = true;
              }
            }
          } catch {
            needsRefetchVerification = true;
          }

          if (needsRefetchVerification) {
            let reconciled = false;
            try {
              const refetched = await razorpay.subscriptions.fetch(subId);
              if (refetched && typeof refetched === "object") {
                const refetchIdCheck = validateProviderSubIdentity(refetched, {
                  subId,
                  orgId: organizationId,
                  rzpPlanId: storedRzpPlanId
                });
                if (refetchIdCheck.ok === false) {
                  await releaseLockIfOwned(subId);
                  return res.status(refetchIdCheck.status).json({
                    error: refetchIdCheck.error,
                    code: refetchIdCheck.code,
                    message: refetchIdCheck.message
                  });
                }
                const refetchedStatus = String(refetched.status || "").toLowerCase().trim();
                if (refetchedStatus === "halted") {
                  await releaseLockIfOwned(subId);
                  return res.status(409).json({
                    error: "Conflict",
                    code: "SUBSCRIPTION_HALTED_REQUIRES_RECONCILIATION",
                    message: "Subscription is halted and cannot be confirmed as cycle-end cancelled."
                  });
                }
                if (hasDocumentedCancellationEvidence(refetched)) {
                  providerSub = refetched;
                  cancelRes = refetched;
                  reconciled = true;
                }
              }
            } catch {
              // Ignore refetch error; fail closed below.
            }
            if (!reconciled) {
              await releaseLockIfOwned(subId);
              return res.status(502).json({
                error: "Bad Gateway",
                code: "RAZORPAY_CANCEL_FAILED",
                message: "Unable to confirm cycle-end cancellation with payment provider. Paid entitlements preserved; please retry."
              });
            }
          }
        }

        const effectiveStatus = String(cancelRes?.status || providerSub?.status || "").toLowerCase().trim();
        const effectiveIsTerminal = CANCELLATION_CONFIRMED_STATUSES.has(effectiveStatus);

        const effectiveAtIso =
          parseUnixSecondsToIso(cancelRes?.current_end) ||
          parseUnixSecondsToIso(providerSub?.current_end) ||
          parseIsoDate(phase1.subData.currentPeriodEnd);

        if (!effectiveAtIso) {
          await releaseLockIfOwned(subId);
          return res.status(400).json({
            error: "Bad Request",
            code: "MISSING_CURRENT_PERIOD_END",
            message: "Unable to determine authoritative paid-through period end date for subscription."
          });
        }

        const alreadyDueForReconciliation = effectiveIsTerminal && Date.parse(effectiveAtIso) <= nowMs;

        // PHASE 3 — ATOMIC FIRESTORE FINALIZATION
        const finalResult = await db.runTransaction(async (tx) => {
          const [orgSnap, subSnap] = await Promise.all([
            tx.get(orgRef),
            tx.get(db.collection("subscriptions").doc(subId))
          ]);
          if (!orgSnap.exists) {
            const err: any = new Error("Organization not found.");
            err.statusCode = 404;
            err.code = "ORGANIZATION_NOT_FOUND";
            throw err;
          }
          if (!subSnap.exists) {
            const err: any = new Error("Subscription record not found.");
            err.statusCode = 404;
            err.code = "SUBSCRIPTION_NOT_FOUND";
            throw err;
          }
          const curOrg = orgSnap.data() || {};
          const curSub = subSnap.data() || {};

          if (
            curSub.billingOwnerType !== "organization" ||
            typeof curSub.organizationId !== "string" ||
            curSub.organizationId !== organizationId ||
            curSub.subscriptionId !== subId ||
            curOrg.subscriptionId !== subId
          ) {
            const err: any = new Error("Subscription ownership changed before finalization.");
            err.statusCode = 403;
            err.code = "FORBIDDEN";
            throw err;
          }

          if (curSub.downgradeOperationId !== operationId) {
            const err: any = new Error("Downgrade operation was superseded by a newer request.");
            err.statusCode = 409;
            err.code = "OPERATION_SUPERSEDED";
            throw err;
          }

          const curOrgPlanId = String(curOrg.plan || "free").toLowerCase().trim();
          if (curOrgPlanId !== phase1.currentPlanId) {
            const err: any = new Error("Organization plan changed before finalization.");
            err.statusCode = 409;
            err.code = "ORGANIZATION_PLAN_CHANGED";
            throw err;
          }

          const curSubRzpPlanId = typeof curSub.razorpayPlanId === "string" ? curSub.razorpayPlanId.trim() : "";
          const curSubPlanId = typeof curSub.planId === "string" ? curSub.planId.trim().toLowerCase() : "";
          if (curSubRzpPlanId !== phase1.storedRzpPlanId || curSubPlanId !== phase1.storedSubPlanId) {
            const err: any = new Error("Subscription plan metadata changed before finalization.");
            err.statusCode = 409;
            err.code = "SUBSCRIPTION_METADATA_CHANGED";
            throw err;
          }

          const requestedAtIso =
            typeof curSub.downgradeRequestedAtIso === "string" && curSub.downgradeRequestedAtIso
              ? curSub.downgradeRequestedAtIso
              : nowIso;

          const pendingDowngrade = {
            targetPlanId: "free",
            effectiveAt: effectiveAtIso,
            requestedAt: requestedAtIso,
            requestedBy: req.user!.uid,
            subscriptionId: subId,
            ...(alreadyDueForReconciliation ? { alreadyDueForReconciliation: true } : {})
          };

          const finalizedAtIso = new Date().toISOString();
          const auditLogId = `audit_downgrade_${operationId}`;
          const auditRef = orgRef.collection("auditLogs").doc(auditLogId);
          const auditPayload = {
            id: auditLogId,
            organizationId,
            actorUserId: req.user!.uid,
            actorEmail: req.user!.email || "Admin",
            targetUserId: null,
            targetUserEmail: null,
            previousRole: null,
            newRole: null,
            action: "SUBSCRIPTION_CHANGED",
            timestamp: finalizedAtIso,
            source: "api",
            details: `Scheduled cycle-end downgrade to FREE effective ${effectiveAtIso}.`,
            metadata: {
              subscriptionId: subId,
              targetPlanId: "free",
              effectiveAt: effectiveAtIso,
              operationId
            }
          };

          tx.update(orgRef, {
            billingStatus: "cancel_scheduled",
            pendingDowngrade
          });

          const subRef = db.collection("subscriptions").doc(subId);
          tx.set(subRef, {
            ...curSub,
            cancelAtCycleEndRequested: true,
            cancelRequestedAt: requestedAtIso,
            cancelRequestedBy: req.user!.uid,
            pendingDowngradeTargetPlan: "free",
            currentPeriodEnd: effectiveAtIso,
            downgradeInProgress: false,
            downgradeFinalizedAtIso: finalizedAtIso,
            updatedAt: finalizedAtIso
          });

          tx.set(auditRef, auditPayload);

          return {
            plan: curOrg.plan,
            billingStatus: "cancel_scheduled",
            cancelAtCycleEnd: true,
            pendingDowngrade,
            billingSettings: curOrg.billingSettings || {}
          };
        });

        return res.status(200).json({ success: true, ...finalResult });
      } catch (err: any) {
        if (lockedSubId && err?.code !== "OPERATION_SUPERSEDED") {
          await releaseLockIfOwned(lockedSubId);
        }
        const status = err?.statusCode || 500;
        return res.status(status).json({
          error: "Downgrade Failed",
          ...(err?.code ? { code: err.code } : {}),
          message: err?.message || "Failed to schedule organization downgrade."
        });
      }
    }
  );

  // =========================================================================
  // B. AUDIT LOGGING
  // =========================================================================

  app.post(
    "/api/organizations/:organizationId/audit-logs",
    requireAuth,
    requireOrgRole(db, "member"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const { action, project, organizationName, details } = req.body || {};

      if (typeof action !== "string" || !action.trim() || action.trim().length > 120) {
        return res.status(400).json({ error: "Bad Request", message: "Valid audit action is required." });
      }
      if (typeof details !== "string" || !details.trim() || details.trim().length > 2000) {
        return res.status(400).json({ error: "Bad Request", message: "Valid audit details are required." });
      }

      const cleanAction = action.trim();
      if (FORBIDDEN_CLIENT_AUDIT_ACTIONS.has(cleanAction) || cleanAction.startsWith("AUTH_DENIED_")) {
        return res.status(403).json({
          error: "Forbidden",
          message: "Privileged security and billing audit events cannot be submitted by clients."
        });
      }
      if (!CLIENT_ALLOWED_AUDIT_ACTIONS.has(cleanAction)) {
        return res.status(400).json({
          error: "Bad Request",
          code: "UNSUPPORTED_CLIENT_AUDIT_ACTION",
          message: "This audit action is not permitted for client submission."
        });
      }

      const orgRole = (req as any).orgRole as string | undefined;
      const isOrgAdmin = orgRole === "owner" || orgRole === "org_admin" || Boolean(req.user?.platform_admin);
      if (ADMIN_ONLY_AUDIT_ACTIONS.has(cleanAction) && !isOrgAdmin) {
        return res.status(403).json({
          error: "Forbidden",
          message: "Administrator role is required to record this audit event."
        });
      }

      const logId = `log_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      const forwardedFor = req.headers["x-forwarded-for"];
      const clientIp = Array.isArray(forwardedFor)
        ? forwardedFor[0]
        : typeof forwardedFor === "string"
        ? forwardedFor.split(",")[0].trim()
        : req.ip || "unknown";

      const auditData = {
        id: logId,
        organizationId,
        actorUserId: req.user!.uid,
        actorEmail: req.user!.email || "Unknown",
        actor: req.user!.email || req.user!.uid,
        action: cleanAction,
        project: typeof project === "string" && project.trim() ? project.trim().slice(0, 200) : "Global",
        organization: typeof organizationName === "string" && organizationName.trim() ? organizationName.trim().slice(0, 200) : organizationId,
        ip: clientIp,
        details: details.trim(),
        source: "api_client",
        timestamp: new Date().toISOString()
      };

      try {
        await db
          .collection("organizations")
          .doc(organizationId)
          .collection("auditLogs")
          .doc(logId)
          .set(auditData);

        return res.status(201).json({ success: true, auditLog: auditData });
      } catch (err: any) {
        console.error("❌ Failed to persist organization audit log:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to persist audit log." });
      }
    }
  );

  // =========================================================================
  // C. PROJECT ORGANIZATION LINKING
  // =========================================================================

  app.post(
    "/api/organizations/:organizationId/projects/link",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const rawIds: unknown = req.body?.projectIds ?? (req.body?.projectId ? [req.body.projectId] : []);

      if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 50) {
        return res.status(400).json({ error: "Bad Request", message: "projectIds must be a non-empty array of up to 50 project IDs." });
      }

      const projectIds = rawIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id.length > 0);

      if (projectIds.length !== rawIds.length) {
        return res.status(400).json({ error: "Bad Request", message: "All projectIds must be non-empty strings." });
      }

      try {
        const linkedProjectIds: string[] = [];

        for (const projectId of projectIds) {
          const projAccess = await resolveProjectAccess(db, req.user, projectId, { requiredPermission: "MANAGE_MEMBERS" });
          if (!projAccess.hasAccess) {
            if (projAccess.notFound) {
              return res.status(404).json({ error: "Not Found", message: `Project ${projectId} not found.` });
            }
            return res.status(403).json({ error: "Forbidden", message: `Permission denied for project ${projectId}.` });
          }

          const isProjectOwnerOrAdmin = projAccess.role === "owner" || projAccess.permissions.canManageMembers;
          if (!isProjectOwnerOrAdmin) {
            return res.status(403).json({ error: "Forbidden", message: `Project owner or admin privileges required to link project ${projectId}.` });
          }

          const projRef = db.collection("projects").doc(projectId);
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(projRef);
            if (!snap.exists) {
              const err: any = new Error(`Project ${projectId} not found.`);
              err.statusCode = 404;
              throw err;
            }
            const data = snap.data() || {};
            const existingOrgId = data.organizationId || data.orgId || null;
            if (existingOrgId && existingOrgId !== organizationId) {
              const err: any = new Error(`Cross-organization project reassignment is forbidden for project ${projectId}.`);
              err.statusCode = 403;
              throw err;
            }
            tx.update(projRef, {
              organizationId,
              status: "active",
              updatedAt: new Date().toISOString()
            });
          });

          linkedProjectIds.push(projectId);
        }

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "PROJECT_ORG_LINKED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: `Linked ${linkedProjectIds.length} project(s) to organization.`
        });

        return res.json({ success: true, linkedProjectIds });
      } catch (err: any) {
        const status = err?.statusCode || 500;
        return res.status(status).json({ error: status === 403 ? "Forbidden" : "Link Failed", message: err?.message || "Failed to link projects." });
      }
    }
  );

  // =========================================================================
  // D. ORGANIZATION API KEY MANAGEMENT (SERVER-SIDE SECRET BOUNDARY)
  // =========================================================================

  app.get(
    "/api/organizations/:organizationId/api-keys",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      try {
        const keysSnap = await db
          .collection("organizations")
          .doc(organizationId)
          .collection("apiKeys")
          .get();

        const serverKeys = keysSnap.docs.map((d) => projectSafeApiKeyMetadata({ id: d.id, ...d.data() }));

        // Project safe metadata from any legacy keys without exposing or mutating the legacy records
        const orgSnap = await db.collection("organizations").doc(organizationId).get();
        const legacyRawKeys: any[] = Array.isArray(orgSnap.data()?.securitySettings?.apiKeys)
          ? orgSnap.data()!.securitySettings.apiKeys
          : [];
        const seenIds = new Set(serverKeys.map((k) => k.id));
        const legacySafeKeys = legacyRawKeys
          .filter((k) => k && k.id && !seenIds.has(String(k.id)))
          .map((k) => projectSafeApiKeyMetadata(k));

        const combined = [...serverKeys, ...legacySafeKeys].sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );

        return res.json({ success: true, apiKeys: combined });
      } catch (err: any) {
        console.error("❌ Failed to list organization API keys:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to list API keys." });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/api-keys",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const label = typeof req.body?.label === "string" ? req.body.label.trim() : "";
      const role = typeof req.body?.role === "string" ? req.body.role.trim() : "Viewer";

      if (!label || label.length > 120) {
        return res.status(400).json({ error: "Bad Request", message: "Valid API key label is required." });
      }
      if (!ALLOWED_API_KEY_ROLES.has(role)) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid API key role." });
      }

      try {
        const keyId = `k_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        const rawKey = `en_live_${role.toLowerCase()}_${crypto.randomBytes(18).toString("base64url")}`;
        const keyHash = crypto.createHash("sha256").update(rawKey).digest("hex");
        const last4 = rawKey.slice(-4);
        const createdAt = new Date().toISOString();

        const serverRecord = {
          id: keyId,
          label,
          role,
          status: "active" as const,
          keyHash,
          last4,
          keyPreview: `••••••••••••••••••••${last4}`,
          createdAt,
          createdBy: req.user!.uid
        };

        await db
          .collection("organizations")
          .doc(organizationId)
          .collection("apiKeys")
          .doc(keyId)
          .set(serverRecord);

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "API_KEY_GENERATED",
          timestamp: createdAt,
          source: "api",
          details: `Generated new API key "${label}" with role "${role}".`
        });

        const safeMetadata = projectSafeApiKeyMetadata(serverRecord);
        return res.status(201).json({
          success: true,
          apiKey: safeMetadata,
          plaintextKey: rawKey
        });
      } catch (err: any) {
        console.error("❌ Failed to create organization API key:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to create API key." });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/api-keys/:keyId/revoke",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId, keyId } = req.params;
      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const keyRef = orgRef.collection("apiKeys").doc(keyId);
        const keySnap = await keyRef.get();
        let label = keyId;
        const revokedAt = new Date().toISOString();

        if (keySnap.exists) {
          label = String(keySnap.data()?.label || keyId);
          await keyRef.update({
            status: "revoked",
            revokedAt,
            revokedBy: req.user!.uid
          });
        } else {
          // Check legacy key record without copying or logging secret material
          const orgSnap = await orgRef.get();
          const legacyKeys: any[] = Array.isArray(orgSnap.data()?.securitySettings?.apiKeys)
            ? orgSnap.data()!.securitySettings.apiKeys
            : [];
          const found = legacyKeys.find((k) => k && String(k.id) === keyId);
          if (!found) {
            return res.status(404).json({ error: "Not Found", message: "API key not found." });
          }
          label = String(found.label || keyId);
          const updatedLegacy = legacyKeys.map((k) =>
            k && String(k.id) === keyId ? { ...k, status: "revoked", revokedAt } : k
          );
          await orgRef.update({ "securitySettings.apiKeys": updatedLegacy });
        }

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "API_KEY_REVOKED",
          timestamp: revokedAt,
          source: "api",
          details: `Revoked API key "${label}".`
        });

        return res.json({ success: true, keyId, status: "revoked" });
      } catch (err: any) {
        console.error("❌ Failed to revoke organization API key:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to revoke API key." });
      }
    }
  );

  // =========================================================================
  // E. ENTERPRISE SECURITY SETTINGS & ALERT RESOLUTION (SERVER-SIDE SECRETS)
  // =========================================================================

  app.put(
    "/api/organizations/:organizationId/security-settings",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const body = req.body || {};

      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) {
          return res.status(404).json({ error: "Not Found", message: "Organization not found." });
        }

        const existingSec = orgSnap.data()?.securitySettings || {};
        const secretsRef = orgRef.collection("securitySecrets").doc("sso_oauth");
        const existingSecretsSnap = await secretsRef.get();
        const existingSecrets = existingSecretsSnap.exists ? existingSecretsSnap.data() || {} : {};

        const newGoogleSecret = typeof body.googleClientSecret === "string" ? body.googleClientSecret.trim() : "";
        const newMicrosoftSecret = typeof body.microsoftClientSecret === "string" ? body.microsoftClientSecret.trim() : "";

        const secretUpdates: Record<string, any> = {};
        if (newGoogleSecret) secretUpdates.googleClientSecret = newGoogleSecret;
        if (newMicrosoftSecret) secretUpdates.microsoftClientSecret = newMicrosoftSecret;

        if (Object.keys(secretUpdates).length > 0) {
          await secretsRef.set(
            {
              ...existingSecrets,
              ...secretUpdates,
              updatedAt: new Date().toISOString(),
              updatedBy: req.user!.uid
            },
            { merge: true }
          );
        }

        const hasGoogleClientSecret = Boolean(
          newGoogleSecret || existingSecrets.googleClientSecret || existingSec.hasGoogleClientSecret || existingSec.googleClientSecret
        );
        const hasMicrosoftClientSecret = Boolean(
          newMicrosoftSecret || existingSecrets.microsoftClientSecret || existingSec.hasMicrosoftClientSecret || existingSec.microsoftClientSecret
        );

        // Build non-sensitive securitySettings update (never store OAuth client secrets in org doc)
        const nonSensitiveUpdates: Record<string, any> = {
          "securitySettings.googleAuthEnabled": Boolean(body.googleAuthEnabled),
          "securitySettings.googleClientId": typeof body.googleClientId === "string" ? body.googleClientId.trim() : "",
          "securitySettings.hasGoogleClientSecret": hasGoogleClientSecret,
          "securitySettings.microsoftAuthEnabled": Boolean(body.microsoftAuthEnabled),
          "securitySettings.microsoftClientId": typeof body.microsoftClientId === "string" ? body.microsoftClientId.trim() : "",
          "securitySettings.hasMicrosoftClientSecret": hasMicrosoftClientSecret,
          "securitySettings.entraTenantId": typeof body.entraTenantId === "string" ? body.entraTenantId.trim() : "",
          "securitySettings.entraClientId": typeof body.entraClientId === "string" ? body.entraClientId.trim() : "",
          "securitySettings.enforceSso": Boolean(body.enforceSso),
          "securitySettings.ssoStatus": body.ssoStatus === "enabled" ? "enabled" : "disabled",
          "securitySettings.ssoProtocol": String(body.ssoProtocol || "OIDC").toUpperCase() === "OIDC" ? "OIDC" : "SAML",
          "securitySettings.ssoIdpUrl": typeof body.ssoIdpUrl === "string" ? body.ssoIdpUrl.trim() : "",
          "securitySettings.samlStatus": body.samlStatus === "enabled" ? "enabled" : "disabled",
          "securitySettings.samlEntityId": typeof body.samlEntityId === "string" ? body.samlEntityId.trim() : "",
          "securitySettings.samlSsoUrl": typeof body.samlSsoUrl === "string" ? body.samlSsoUrl.trim() : "",
          "securitySettings.samlCertificate": typeof body.samlCertificate === "string" ? body.samlCertificate.trim() : "",
          "securitySettings.pwdMinLength": Number(body.pwdMinLength) || 8,
          "securitySettings.pwdEnforceSpecial": Boolean(body.pwdEnforceSpecial),
          "securitySettings.pwdEnforceNumbers": Boolean(body.pwdEnforceNumbers),
          "securitySettings.pwdMaxAge": Number(body.pwdMaxAge) || 90,
          "securitySettings.twoFactorStatus": typeof body.twoFactorStatus === "string" ? body.twoFactorStatus : "optional",
          "securitySettings.sessionTimeout": typeof body.sessionTimeout === "string" ? body.sessionTimeout : "1h",
          "securitySettings.allowedDomains": typeof body.allowedDomains === "string" ? body.allowedDomains.trim() : "",
          "securitySettings.blockedDomains": typeof body.blockedDomains === "string" ? body.blockedDomains.trim() : "",
          updatedAt: new Date().toISOString()
        };

        // SAML provider metadata is server-owned. Only the dedicated lifecycle
        // route may write it after Identity Platform confirms the provider.
        await orgRef.update(nonSensitiveUpdates);

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SECURITY_UPDATED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: "Saved updated security policies in Enterprise Security Center."
        });

        return res.json({
          success: true,
          hasGoogleClientSecret,
          hasMicrosoftClientSecret
        });
      } catch (err: any) {
        console.error("❌ Failed to save organization security settings:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to save security settings." });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/security-events/:eventId/resolve",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId, eventId } = req.params;
      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const resolvedAt = new Date().toISOString();
        const resolvedEventName = await db.runTransaction(async (tx: admin.firestore.Transaction) => {
          const orgSnap = await tx.get(orgRef);
          if (!orgSnap.exists) {
            const err: any = new Error("Organization not found.");
            err.statusCode = 404;
            err.code = "ORGANIZATION_NOT_FOUND";
            throw err;
          }

          const sec = orgSnap.data()?.securitySettings || {};
          const events: any[] = Array.isArray(sec.securityEvents) ? sec.securityEvents : [];
          let eventName: string | null = null;
          const updatedEvents = events.map((ev) => {
            if (ev && String(ev.id) === eventId) {
              eventName = String(ev.event || eventId);
              return { ...ev, status: "resolved", resolvedAt, resolvedBy: req.user!.uid };
            }
            return ev;
          });

          if (eventName === null) {
            const err: any = new Error("Security event not found.");
            err.statusCode = 404;
            err.code = "SECURITY_EVENT_NOT_FOUND";
            throw err;
          }

          tx.update(orgRef, {
            "securitySettings.securityEvents": updatedEvents
          });
          return eventName;
        });

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SECURITY_EVENT_RESOLVED",
          timestamp: resolvedAt,
          source: "api",
          details: `Resolved alert: "${resolvedEventName}".`
        });

        return res.json({ success: true, eventId, status: "resolved" });
      } catch (err: any) {
        const status = err?.statusCode === 404 ? 404 : 500;
        console.error("❌ Failed to resolve security event:", err?.message || err);
        return res.status(status).json({
          error: status === 404 ? "Not Found" : "Internal Server Error",
          ...(err?.code ? { code: err.code } : {}),
          message: status === 404 ? (err?.message || "Security event not found.") : "Failed to resolve security event."
        });
      }
    }
  );
}
