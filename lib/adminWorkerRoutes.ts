/**
 * lib/adminWorkerRoutes.ts
 *
 * Administrative Worker Route Handlers & Internal Worker Authentication
 *
 * Endpoints:
 * 1. POST /api/admin/retention/purge-expired
 * 2. POST /api/admin/tasks/scan-overdue
 *
 * Security Invariants:
 * - Worker authorization requires dedicated worker credentials:
 *   1. x-cron-key matching CRON_SECRET (timing-safe comparison).
 *   2. Authorization: Bearer matching INTERNAL_WORKER_SECRET (timing-safe comparison).
 *   3. Authorization: Bearer matching Google Cloud Scheduler OIDC token (verified audience, issuer, email, SA).
 * - Fails closed when unconfigured.
 * - Firebase user ID tokens (including platform-admin and admin roles) are strictly prohibited
 *   from invoking internal worker endpoints.
 * - Rejection occurs before any retention purge or overdue task scanning side effects.
 */

import express from "express";
import crypto from "crypto";
import { OAuth2Client } from "google-auth-library";
import { purgeRecordingStorageAndDocs as purgeRecordingStorageAndDocsHelper } from "./recordingDeletionRoutes.ts";
import { getAdminBucket } from "./firebaseAdmin.ts";
import { scanAndCreateOverdueNotifications as scanAndCreateOverdueNotificationsHelper } from "./overdueTaskAlertService.ts";
import { parseCalendarDate as parseCalendarDateHelper } from "./taskScheduling.ts";
import {
  AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS,
  evaluateAuthoritativeRetentionEligibility,
} from "./retentionPolicyService.ts";

// Maximum supported retention period: 36,500 days (100 years)
// Guarantees cutoff calculation (Date.now() - retentionDays * 86400000) remains finite and never overflows
export const MAX_RETENTION_DAYS = 36500;

// Cryptographically secure constant-time string comparison to prevent timing analysis attacks
export function timingSafeStringCompare(a?: string | null, b?: string | null): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface InternalWorkerAuthOptions {
  cronSecret?: string;
  workerSecret?: string;
  schedulerAudience?: string;
  schedulerServiceAccount?: string;
  oidcClient?: {
    verifyIdToken: (options: { idToken: string; audience: string }) => Promise<{
      getPayload: () => {
        iss?: string;
        email?: string;
        email_verified?: boolean;
        nbf?: number | null;
        [key: string]: any;
      } | null | undefined;
    }>;
  };
}

// Singleton OIDC client for production use
let defaultOidcClient: OAuth2Client | null = null;
function getDefaultOidcClient(): OAuth2Client {
  if (!defaultOidcClient) {
    defaultOidcClient = new OAuth2Client();
  }
  return defaultOidcClient;
}

/**
 * Shared Internal Worker Authentication Helper
 *
 * Implements the canonical policy:
 * - x-cron-key validated against CRON_SECRET using timing-safe comparison.
 * - Authorization: Bearer with INTERNAL_WORKER_SECRET using timing-safe comparison.
 * - Google Cloud Scheduler OIDC token verified against audience and authorized service account.
 * - Fails closed when credentials are not configured or invalid.
 * - Strictly prohibits Firebase user ID tokens (including platform_admin).
 */
export async function authenticateInternalWorker(
  req: express.Request,
  options?: InternalWorkerAuthOptions
): Promise<{ authorized: boolean; reason?: string; identity?: string }> {
  const cronKey = req.headers["x-cron-key"];
  const configuredCronSecret = (
    options?.cronSecret !== undefined ? options.cronSecret : process.env.CRON_SECRET || ""
  ).trim();

  if (typeof cronKey === "string" && configuredCronSecret) {
    if (timingSafeStringCompare(cronKey, configuredCronSecret)) {
      return { authorized: true, identity: "cron_secret" };
    }
  }

  const authHeader = req.headers.authorization;
  if (authHeader && typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match) {
      const token = match[1].trim();
      const configuredWorkerSecret = (
        options?.workerSecret !== undefined ? options.workerSecret : process.env.INTERNAL_WORKER_SECRET || ""
      ).trim();

      if (configuredWorkerSecret && timingSafeStringCompare(token, configuredWorkerSecret)) {
        return { authorized: true, identity: "internal_worker_secret" };
      }

      // Dedicated Google Cloud Scheduler & Worker OIDC verification path
      const expectedAudience = (
        options?.schedulerAudience !== undefined
          ? options.schedulerAudience
          : process.env.SCHEDULER_OIDC_AUDIENCE || process.env.INGESTION_WORKER_OIDC_AUDIENCE || ""
      ).trim();
      const rawAuthorizedAccounts = (
        options?.schedulerServiceAccount !== undefined
          ? options.schedulerServiceAccount
          : process.env.SCHEDULER_SERVICE_ACCOUNT || process.env.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL || ""
      );
      const authorizedAccounts = rawAuthorizedAccounts
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

      if (expectedAudience && authorizedAccounts.length > 0) {
        try {
          const client = options?.oidcClient || getDefaultOidcClient();
          const ticket = await client.verifyIdToken({
            idToken: token,
            audience: expectedAudience
          });
          const payload = ticket.getPayload();
          if (payload) {
            const issuer = payload.iss;
            const isGoogleIssuer = issuer === "https://accounts.google.com" || issuer === "accounts.google.com";
            const tokenEmail = (payload.email || "").trim().toLowerCase();
            const isEmailVerified = payload.email_verified === true;

            // Validate optional Not-Before ('nbf') claim.
            // Google OIDC tokens may omit 'nbf'; when absent (undefined), it is accepted.
            // If 'nbf' is present, it must NOT be null, must be a finite numeric Unix timestamp,
            // and must not exceed the allowed 300-second future clock skew.
            let isNbfValid = true;
            if (Object.prototype.hasOwnProperty.call(payload, "nbf") || (payload as any).nbf !== undefined) {
              const rawNbf = (payload as any).nbf;
              if (rawNbf === null || typeof rawNbf !== "number" || !Number.isFinite(rawNbf)) {
                isNbfValid = false;
              } else {
                const nowSec = Math.floor(Date.now() / 1000);
                const CLOCK_SKEW_SECS = 300;
                if (nowSec < rawNbf - CLOCK_SKEW_SECS) {
                  isNbfValid = false;
                }
              }
            }

            if (isGoogleIssuer && isEmailVerified && isNbfValid && authorizedAccounts.includes(tokenEmail)) {
              return { authorized: true, identity: tokenEmail };
            }
          }
        } catch {
          // Token verification failed (invalid signature, expired, wrong audience, etc.)
        }
      }

      // Strict worker credential isolation:
      // Firebase user ID tokens (even with admin or platform_admin claims) are explicitly prohibited
      // from invoking internal worker endpoints.
    }
  }

  return { authorized: false, reason: "Valid x-cron-key, authorized OIDC token, or worker Bearer token required." };
}

export interface RetentionPurgeHandlerDeps {
  db: FirebaseFirestore.Firestore | any;
  getBucket?: () => any;
  purgeRecordingStorageAndDocs?: (db: any, bucket: any, recData: any, options?: any) => Promise<any>;
  authenticateWorker?: (req: express.Request) => Promise<{ authorized: boolean; reason?: string; identity?: string }>;
}

/**
 * Creates the production request handler for POST /api/admin/retention/purge-expired.
 * Configurable policy, bounded batch, idempotent.
 */
export function createRetentionPurgeHandler(deps: RetentionPurgeHandlerDeps): express.RequestHandler {
  const activeGetBucket = deps.getBucket || getAdminBucket;
  const activePurgeHelper = deps.purgeRecordingStorageAndDocs || purgeRecordingStorageAndDocsHelper;
  const activeAuth = deps.authenticateWorker || authenticateInternalWorker;

  return async (req: express.Request, res: express.Response) => {
    try {
      // 1. Worker Authentication
      const authResult = await activeAuth(req);
      if (!authResult.authorized) {
        return res.status(403).json({
          error: "Forbidden",
          message: authResult.reason || "Valid worker credentials required."
        });
      }

      // 2. Retention days validation (must be finite positive integer >= 1)
      const rawRetentionDays = req.body?.retentionDays !== undefined ? req.body.retentionDays : req.query?.retentionDays;

      if (
        rawRetentionDays === undefined ||
        rawRetentionDays === null ||
        (typeof rawRetentionDays === "string" && !rawRetentionDays.trim())
      ) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Configurable retentionDays parameter (>= 1) must be explicitly provided. Business retention policy must not be assumed."
        });
      }

      // Reject non-number, non-string types
      if (typeof rawRetentionDays !== "number" && typeof rawRetentionDays !== "string") {
        return res.status(400).json({
          error: "Bad Request",
          message: "Invalid retentionDays parameter. Expected a finite positive integer (>= 1)."
        });
      }

      // If string, ensure integer format (optional leading +, followed strictly by digits)
      if (typeof rawRetentionDays === "string") {
        const trimmed = rawRetentionDays.trim();
        if (!/^\+?\d+$/.test(trimmed)) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Invalid retentionDays parameter. Expected a finite positive integer (>= 1)."
          });
        }
      }

      const retentionDays = Number(rawRetentionDays);
      if (
        !Number.isFinite(retentionDays) ||
        !Number.isSafeInteger(retentionDays) ||
        retentionDays < 1
      ) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Configurable retentionDays parameter (>= 1) must be explicitly provided as a safe integer. Business retention policy must not be assumed."
        });
      }

      if (retentionDays > MAX_RETENTION_DAYS) {
        return res.status(400).json({
          error: "Bad Request",
          message: `Configurable retentionDays parameter exceeds maximum supported retention period of ${MAX_RETENTION_DAYS} days (100 years).`
        });
      }

      // Enforce the authoritative 8-year retention floor; arbitrary caller retentionDays cannot shorten it.
      const effectiveRetentionDays = Math.max(retentionDays, AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS);
      const cutoffMs = effectiveRetentionDays * 86400000;
      const nowMs = Date.now();
      const thresholdTimestamp = nowMs - cutoffMs;

      if (!Number.isFinite(cutoffMs) || !Number.isFinite(thresholdTimestamp)) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Calculated retention cutoff timestamp is not finite."
        });
      }

      // 3. maxBatch validation (bounded batch guarantee: finite integer, default 50, max 100)
      const rawMaxBatch = req.body?.maxBatch !== undefined ? req.body.maxBatch : req.query?.maxBatch;
      let maxBatch = 50; // default bounded batch size

      if (rawMaxBatch !== undefined && rawMaxBatch !== null) {
        const parsedBatch = Number(rawMaxBatch);
        if (Number.isFinite(parsedBatch) && Number.isInteger(parsedBatch) && parsedBatch >= 1) {
          maxBatch = Math.min(parsedBatch, 100);
        } else {
          // Non-integer, negative, zero, NaN, or non-finite values safely fall back to the bounded default
          maxBatch = 50;
        }
      }

      const dryRun = req.body?.dryRun === true || req.query?.dryRun === "true";

      const nowIso = new Date(nowMs).toISOString();
      const [deletedSnap, retentionSnap] = await Promise.all([
        deps.db.collection("recordings")
          .where("deletedAt", "!=", null)
          .limit(maxBatch * 2)
          .get(),
        deps.db.collection("recordings")
          .where("retentionUntil", "<=", nowIso)
          .limit(maxBatch * 2)
          .get(),
      ]);

      const mergedById = new Map<string, any>();
      for (const d of [...deletedSnap.docs, ...retentionSnap.docs]) {
        if (!mergedById.has(d.id)) {
          mergedById.set(d.id, d);
        }
      }

      const allScannedDocs = Array.from(mergedById.values());
      const candidateDocs = allScannedDocs.filter((d: any) => {
        const rec = { ...(d.data() || {}), id: d.id };
        const eligibility = evaluateAuthoritativeRetentionEligibility({
          recording: rec,
          mode: "admin_purge",
          requestedRetentionDays: retentionDays,
          now: nowMs,
        });
        return eligibility.allowed;
      }).slice(0, maxBatch);

      if (dryRun) {
        return res.json({
          success: true,
          dryRun: true,
          retentionDays,
          effectiveRetentionDays,
          scanned: allScannedDocs.length,
          eligibleCount: candidateDocs.length,
          eligibleRecordingIds: candidateDocs.map((d: any) => d.id)
        });
      }

      const bucket = activeGetBucket ? activeGetBucket() : null;
      let purgedCount = 0;
      let failedCount = 0;

      for (const d of candidateDocs) {
        try {
          const recData = d.data() || {};
          recData.id = d.id;
          await activePurgeHelper(deps.db, bucket, recData, {
            mode: "admin_purge",
            requestedRetentionDays: retentionDays,
            now: nowMs,
          });
          purgedCount++;
        } catch (purgeErr) {
          failedCount++;
          console.error(`[Retention Purge Error for ${d.id}]:`, purgeErr);
        }
      }

      return res.json({
        success: true,
        dryRun: false,
        retentionDays,
        effectiveRetentionDays,
        scanned: allScannedDocs.length,
        eligibleCount: candidateDocs.length,
        purgedCount,
        failedCount
      });
    } catch (err: any) {
      console.error("[Retention Purge Job Error]:", err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to execute retention purge job." });
    }
  };
}

export interface ScanOverdueHandlerDeps {
  db: FirebaseFirestore.Firestore | any;
  scanAndCreateOverdueNotifications?: (db: any, options: any) => Promise<any>;
  parseCalendarDate?: (str: string) => any;
  authenticateWorker?: (req: express.Request) => Promise<{ authorized: boolean; reason?: string; identity?: string }>;
}

/**
 * Creates the production request handler for POST /api/admin/tasks/scan-overdue.
 * Administrative endpoint to scan for overdue tasks and atomically create notifications.
 */
export function createScanOverdueHandler(deps: ScanOverdueHandlerDeps): express.RequestHandler {
  const activeScanner = deps.scanAndCreateOverdueNotifications || scanAndCreateOverdueNotificationsHelper;
  const activeParseDate = deps.parseCalendarDate || parseCalendarDateHelper;
  const activeAuth = deps.authenticateWorker || authenticateInternalWorker;

  return async (req: express.Request, res: express.Response) => {
    try {
      // 1. Worker Authentication
      const authResult = await activeAuth(req);
      if (!authResult.authorized) {
        return res.status(403).json({
          error: "Forbidden",
          message: authResult.reason || "Valid worker credentials required."
        });
      }

      // 2. Request validation
      const rawProjectId = req.body?.projectId !== undefined ? req.body.projectId : req.query?.projectId;
      let projectId: string | undefined = undefined;
      if (rawProjectId !== undefined && rawProjectId !== null) {
        if (typeof rawProjectId !== "string" || !rawProjectId.trim()) {
          return res.status(400).json({ error: "Bad Request", message: "Invalid projectId provided." });
        }
        projectId = rawProjectId.trim();
      }

      const rawEvalDate = req.body?.evaluationDate !== undefined ? req.body.evaluationDate : req.query?.evaluationDate;
      let evaluationDate: string | undefined = undefined;
      if (rawEvalDate !== undefined && rawEvalDate !== null) {
        if (typeof rawEvalDate !== "string" || !activeParseDate(rawEvalDate.trim())) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Invalid evaluationDate format. Expected calendar date in YYYY-MM-DD format."
          });
        }
        evaluationDate = rawEvalDate.trim();
      }

      const rawPageSize = req.body?.pageSize !== undefined ? req.body.pageSize : req.query?.pageSize;
      let pageSize: number | undefined = undefined;
      if (rawPageSize !== undefined && rawPageSize !== null) {
        const parsed = Number(rawPageSize);
        if (isNaN(parsed) || !Number.isInteger(parsed) || parsed < 1) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Invalid pageSize. Expected a positive integer."
          });
        }
        pageSize = Math.min(parsed, 500);
      }

      const dryRun = req.body?.dryRun === true || req.query?.dryRun === "true";

      const scanResult = await activeScanner(deps.db, {
        projectId,
        evaluationDate,
        pageSize,
        dryRun
      });

      return res.status(200).json({
        success: true,
        dryRun,
        scannedCount: scanResult.scannedCount,
        eligibleOverdueCount: scanResult.eligibleOverdueCount,
        createdCount: scanResult.createdCount,
        alreadyNotifiedCount: scanResult.alreadyNotifiedCount,
        skippedCount: scanResult.skippedCount,
        errorCount: scanResult.errorCount,
        evaluationDate: scanResult.evaluationDate,
        durationMs: scanResult.durationMs,
        details: scanResult.details
      });
    } catch (err: any) {
      console.error("[Admin Scan Overdue Tasks Error]:", err?.message || err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to scan and process overdue tasks." });
    }
  };
}
