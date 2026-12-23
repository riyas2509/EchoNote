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
        const razorpay = deps.getRazorpayClient ? deps.getRazorpayClient() : null;

        if (!razorpay) {
          return res.status(503).json({
            error: "Service Unavailable",
            message: "Payment verification service is unavailable. Cannot verify payment."
          });
        }

        if (razorpay_subscription_id) {
          if (typeof razorpay.subscriptions?.fetch !== "function" || typeof razorpay.payments?.fetch !== "function") {
            return res.status(503).json({
              error: "Service Unavailable",
              message: "Payment verification client is missing required Razorpay fetch methods."
            });
          }

          const sub = await razorpay.subscriptions.fetch(razorpay_subscription_id);
          if (!sub) {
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
          if (!payment) {
            return res.status(400).json({ error: "Bad Request", message: "Payment not found in Razorpay." });
          }
          const payStatus = String(payment?.status || "").toLowerCase();
          if (!["captured", "authorized"].includes(payStatus)) {
            return res.status(400).json({
              error: "Bad Request",
              message: `Payment is not in an accepted final state (status: ${payment?.status || "missing"}).`
            });
          }
          if (!payment?.subscription_id || payment.subscription_id !== razorpay_subscription_id) {
            return res.status(400).json({
              error: "Bad Request",
              message: "Payment does not match the supplied subscription ID."
            });
          }

          const rzpPlanId = String(sub?.plan_id || "").trim();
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

          if (!resolvedPlanId || !ORG_PLAN_LIMITS[resolvedPlanId]) {
            return res.status(400).json({
              error: "Bad Request",
              message: "Unknown or unmapped Razorpay plan ID."
            });
          }

          const planCfg = ORG_PLAN_LIMITS[resolvedPlanId];
          const amountVal = resolvedCycle === "yearly" ? planCfg.priceYearly * 12 : planCfg.priceMonthly;
          const monthsToAdd = resolvedCycle === "yearly" ? 12 : 1;
          const renewalDate = new Date();
          renewalDate.setMonth(renewalDate.getMonth() + monthsToAdd);

          const result = await db.runTransaction(async (tx) => {
            const orgSnap = await tx.get(orgRef);
            if (!orgSnap.exists) {
              const err: any = new Error("Organization not found.");
              err.statusCode = 404;
              throw err;
            }
            const orgData = orgSnap.data() || {};
            const existingBs = orgData.billingSettings || {};

            const newBillingSettings = {
              renewalDate: renewalDate.toISOString(),
              seats: planCfg.seats,
              minutesIncluded: planCfg.minutes,
              thinkingRequestsIncluded: planCfg.thinking,
              topUpBalance: existingBs.topUpBalance ?? 0,
              billingContactName: existingBs.billingContactName || (orgData.ownerEmail ? String(orgData.ownerEmail).split("@")[0] : "Finance Administrator"),
              billingContactEmail: existingBs.billingContactEmail || orgData.ownerEmail || "",
              billingContactPhone: existingBs.billingContactPhone || "+91 99999 99999"
            };

            const invoiceId = `inv_${crypto.createHash("sha256").update(String(razorpay_payment_id)).digest("hex").slice(0, 12)}`;
            const invoiceRef = orgRef.collection("invoices").doc(invoiceId);
            const existingInv = await tx.get(invoiceRef);
            if (existingInv.exists) {
              return { alreadyProcessed: true, billingSettings: existingBs, invoice: existingInv.data(), plan: orgData.plan };
            }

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
        if (typeof razorpay.orders?.fetch !== "function" || typeof razorpay.payments?.fetch !== "function") {
          return res.status(503).json({
            error: "Service Unavailable",
            message: "Payment verification client is missing required Razorpay order/payment fetch methods."
          });
        }

        const order = await razorpay.orders.fetch(razorpay_order_id);
        if (!order) {
          return res.status(400).json({ error: "Bad Request", message: "Order not found in Razorpay." });
        }
        if (!order?.notes?.organizationId || order.notes.organizationId !== organizationId) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Order does not have an explicit organizationId matching this organization."
          });
        }
        if (String(order?.status || "").toLowerCase() !== "paid") {
          return res.status(400).json({
            error: "Bad Request",
            message: `Order is not explicitly paid (status: ${order?.status || "missing"}).`
          });
        }

        const payment = await razorpay.payments.fetch(razorpay_payment_id);
        if (!payment) {
          return res.status(400).json({ error: "Bad Request", message: "Top-up payment not found in Razorpay." });
        }
        if (String(payment?.status || "").toLowerCase() !== "captured") {
          return res.status(400).json({
            error: "Bad Request",
            message: `Top-up payment is not captured (status: ${payment?.status || "missing"}).`
          });
        }
        if (!payment?.order_id || payment.order_id !== razorpay_order_id) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Payment does not match the supplied order ID."
          });
        }

        const minutesToAdd = Number(order?.notes?.minutes || 0);
        const amountVal = Number(order?.amount || 0) / 100;
        if (!Number.isFinite(amountVal) || amountVal <= 0) {
          return res.status(400).json({ error: "Bad Request", message: "Order amount is invalid." });
        }

        if (!Number.isFinite(minutesToAdd) || minutesToAdd <= 0) {
          return res.status(400).json({ error: "Bad Request", message: "Unable to resolve authoritative top-up minutes from order." });
        }

        const topupResult = await db.runTransaction(async (tx) => {
          const orgSnap = await tx.get(orgRef);
          if (!orgSnap.exists) {
            const err: any = new Error("Organization not found.");
            err.statusCode = 404;
            throw err;
          }
          const orgData = orgSnap.data() || {};
          const existingBs = orgData.billingSettings || {};
          const invoiceId = `inv_${crypto.createHash("sha256").update(String(razorpay_payment_id)).digest("hex").slice(0, 12)}`;
          const invoiceRef = orgRef.collection("invoices").doc(invoiceId);
          const existingInv = await tx.get(invoiceRef);
          if (existingInv.exists) {
            return { alreadyProcessed: true, billingSettings: existingBs, invoice: existingInv.data() };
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
        return res.status(status).json({ error: "Billing Verification Failed", message: err?.message || "Failed to verify organization payment." });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/billing/downgrade",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const { organizationId } = req.params;
      const targetPlanId = String(req.body?.targetPlanId || "free").toLowerCase().trim();
      const targetCfg = ORG_PLAN_LIMITS[targetPlanId];
      if (!targetCfg || targetPlanId === "enterprise") {
        return res.status(400).json({ error: "Bad Request", message: "Invalid downgrade targetPlanId." });
      }

      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const result = await db.runTransaction(async (tx) => {
          const orgSnap = await tx.get(orgRef);
          if (!orgSnap.exists) {
            const err: any = new Error("Organization not found.");
            err.statusCode = 404;
            throw err;
          }
          const orgData = orgSnap.data() || {};
          const currentPlanId = String(orgData.plan || "free").toLowerCase();
          const currentCfg = ORG_PLAN_LIMITS[currentPlanId] || ORG_PLAN_LIMITS.free;

          if (targetCfg.rank > currentCfg.rank) {
            const err: any = new Error("Cannot upgrade plan through downgrade endpoint. Payment is required.");
            err.statusCode = 400;
            throw err;
          }

          const existingBs = orgData.billingSettings || {};
          const renewalDate = new Date();
          renewalDate.setMonth(renewalDate.getMonth() + 1);

          const bsPayload = {
            renewalDate: renewalDate.toISOString(),
            seats: targetCfg.seats,
            minutesIncluded: targetCfg.minutes,
            thinkingRequestsIncluded: targetCfg.thinking,
            topUpBalance: existingBs.topUpBalance ?? 0,
            billingContactName: existingBs.billingContactName || (orgData.ownerEmail ? String(orgData.ownerEmail).split("@")[0] : "Finance Administrator"),
            billingContactEmail: existingBs.billingContactEmail || orgData.ownerEmail || "",
            billingContactPhone: existingBs.billingContactPhone || "+91 99999 99999"
          };

          const invoiceId = `inv_down_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const nowIso = new Date().toISOString();
          const invoicePayload = {
            id: invoiceId,
            invoiceNumber: `INV-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
            date: nowIso,
            dueDate: nowIso,
            amount: 0,
            status: "paid",
            plan: targetPlanId,
            billingCycle: "monthly",
            seats: targetCfg.seats,
            minutesIncluded: targetCfg.minutes,
            thinkingRequestsIncluded: targetCfg.thinking,
            paymentId: `downgrade_${targetPlanId}_${Date.now()}`,
            orderId: "N/A",
            billingContactName: bsPayload.billingContactName,
            billingContactEmail: bsPayload.billingContactEmail,
            createdAt: nowIso
          };

          tx.update(orgRef, {
            plan: targetPlanId,
            billingSettings: bsPayload
          });
          tx.set(orgRef.collection("invoices").doc(invoiceId), invoicePayload);

          return { plan: targetPlanId, billingSettings: bsPayload, invoice: invoicePayload };
        });

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SUBSCRIPTION_CHANGED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: `Downgraded organization subscription to ${targetPlanId.toUpperCase()} (Monthly).`
        });

        return res.json({ success: true, ...result });
      } catch (err: any) {
        const status = err?.statusCode || 500;
        return res.status(status).json({ error: "Downgrade Failed", message: err?.message || "Failed to downgrade organization plan." });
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
          "securitySettings.ssoProtocol": body.ssoProtocol === "oidc" ? "oidc" : "saml",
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

        if (body.samlProvider && typeof body.samlProvider === "object") {
          nonSensitiveUpdates["securitySettings.samlProvider"] = body.samlProvider;
        }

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
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) {
          return res.status(404).json({ error: "Not Found", message: "Organization not found." });
        }

        const sec = orgSnap.data()?.securitySettings || {};
        const events: any[] = Array.isArray(sec.securityEvents) ? sec.securityEvents : [];
        let resolvedEventName = eventId;
        let found = false;

        const updatedEvents = events.map((ev) => {
          if (ev && String(ev.id) === eventId) {
            found = true;
            resolvedEventName = String(ev.event || eventId);
            return { ...ev, status: "resolved", resolvedAt: new Date().toISOString(), resolvedBy: req.user!.uid };
          }
          return ev;
        });

        if (!found) {
          return res.status(404).json({ error: "Not Found", message: "Security event not found." });
        }

        await orgRef.update({
          "securitySettings.securityEvents": updatedEvents
        });

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SECURITY_EVENT_RESOLVED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: `Resolved alert: "${resolvedEventName}".`
        });

        return res.json({ success: true, eventId, status: "resolved" });
      } catch (err: any) {
        console.error("❌ Failed to resolve security event:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to resolve security event." });
      }
    }
  );
}
