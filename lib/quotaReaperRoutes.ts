/**
 * lib/quotaReaperRoutes.ts
 *
 * OIDC-authenticated (and local-emulator secret-eligible) internal routes for:
 * - POST /api/internal/workers/quota/reap: Bounded cursor-paginated scavenging of expired quota leases.
 * - POST /api/internal/workers/quota/reconcile: Authorized recovery reconciliation for 'recovery_required' reservations.
 */

import type express from 'express';
import {
  createGoogleOidcVerifier,
  isLocalWorkerAuthEligible,
  type LocalWorkerAuthEligibilityOptions,
  type OidcTokenVerifier,
  type WorkerOidcConfig,
} from './ingestionWorkerRoutes.js';
import { timingSafeStringCompare } from './adminWorkerRoutes.js';

const DEFAULT_GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
import {
  deriveLateEvidenceKey,
  QUOTA_LATE_EVIDENCE_COLLECTION,
  QuotaValidationError,
  TranscriptionQuotaService,
} from './transcriptionQuotaService.js';

export interface RegisterQuotaReaperRoutesDeps {
  app: express.Express;
  quotaService: TranscriptionQuotaService;
  oidcConfig: WorkerOidcConfig | null;
  oidcVerifier?: OidcTokenVerifier;
  localAuthEligibilityOptions?: LocalWorkerAuthEligibilityOptions;
  localWorkerSecret?: string;
  requireAdminAuth?: express.RequestHandler;
  defaultPageSize?: number;
  defaultMaxPages?: number;
  nowProvider?: () => number;
  isShuttingDown?: () => boolean;
  trackOperation?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const DEFAULT_QUOTA_REAPER_PAGE_SIZE = 50;
const DEFAULT_QUOTA_REAPER_MAX_PAGES = 10;

async function authenticateInternalQuotaRequest(
  req: express.Request,
  res: express.Response,
  deps: Pick<
    RegisterQuotaReaperRoutesDeps,
    'oidcConfig' | 'oidcVerifier' | 'localAuthEligibilityOptions' | 'localWorkerSecret'
  >
): Promise<boolean> {
  const {
    oidcConfig,
    oidcVerifier = createGoogleOidcVerifier(),
    localAuthEligibilityOptions,
    localWorkerSecret,
  } = deps;

  const authHeader =
    typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Bearer authentication token is required.',
    });
    return false;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Bearer authentication token is required.',
    });
    return false;
  }

  const isLocalEligible = isLocalWorkerAuthEligible(localAuthEligibilityOptions);
  if (isLocalEligible) {
    const configuredSecret = (
      localWorkerSecret !== undefined
        ? localWorkerSecret
        : process.env.INTERNAL_WORKER_SECRET || ''
    ).trim();
    if (configuredSecret && timingSafeStringCompare(token, configuredSecret)) {
      return true;
    }
  }

  if (
    !oidcConfig ||
    !oidcConfig.expectedAudience ||
    !Array.isArray(oidcConfig.allowedServiceAccountEmails) ||
    oidcConfig.allowedServiceAccountEmails.length === 0
  ) {
    res.status(isLocalEligible ? 403 : 500).json({
      error: isLocalEligible ? 'Forbidden' : 'Internal Server Error',
      message: isLocalEligible
        ? 'Invalid quota worker credentials.'
        : 'Quota worker authentication is not configured.',
    });
    return false;
  }

  try {
    const claims = await oidcVerifier.verifyBearerToken(token, oidcConfig.expectedAudience);
    const allowedIssuers = oidcConfig.expectedIssuers ?? DEFAULT_GOOGLE_ISSUERS;
    if (!claims.iss || !allowedIssuers.includes(claims.iss)) {
      res.status(403).json({ error: 'Forbidden', message: 'Invalid token issuer.' });
      return false;
    }

    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(oidcConfig.expectedAudience)) {
      res.status(403).json({ error: 'Forbidden', message: 'Invalid token audience.' });
      return false;
    }

    const normalizedAllowed = new Set(
      oidcConfig.allowedServiceAccountEmails.map((e) => e.toLowerCase().trim())
    );
    const claimEmail = (claims.email ?? '').toLowerCase().trim();
    if (!claimEmail || claims.email_verified !== true || !normalizedAllowed.has(claimEmail)) {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Unauthorized quota worker service identity.',
      });
      return false;
    }

    return true;
  } catch {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Token verification failed.',
    });
    return false;
  }
}

export function registerQuotaReaperRoutes(deps: RegisterQuotaReaperRoutesDeps): void {
  const {
    app,
    quotaService,
    defaultPageSize = DEFAULT_QUOTA_REAPER_PAGE_SIZE,
    defaultMaxPages = DEFAULT_QUOTA_REAPER_MAX_PAGES,
    nowProvider = () => Date.now(),
    isShuttingDown,
    trackOperation,
  } = deps;

  app.post(
    '/api/internal/workers/quota/reap',
    async (req: express.Request, res: express.Response) => {
      const execute = async () => {
        const authed = await authenticateInternalQuotaRequest(req, res, deps);
        if (!authed) return;

        if (isShuttingDown?.()) {
          return res.status(503).json({
            error: 'Service Unavailable',
            code: 'WORKER_SHUTTING_DOWN',
            message: 'Worker is shutting down.',
          });
        }

        try {
          const rawPageSize = Number(req.body?.pageSize);
          const pageSize =
            Number.isInteger(rawPageSize) && rawPageSize > 0 && rawPageSize <= 100
              ? rawPageSize
              : defaultPageSize;
          const rawMaxPages = Number(req.body?.maxPages);
          const maxPages =
            Number.isInteger(rawMaxPages) && rawMaxPages > 0 && rawMaxPages <= 50
              ? rawMaxPages
              : defaultMaxPages;

          let pageToken =
            typeof req.body?.pageToken === 'string' && req.body.pageToken.trim()
              ? req.body.pageToken.trim()
              : undefined;

          let pagesProcessed = 0;
          let scannedCount = 0;
          let reclaimedCount = 0;
          let recoveryRequiredCount = 0;
          let integrityHoldCount = 0;
          let skippedCount = 0;

          while (pagesProcessed < maxPages) {
            const pageRes = await quotaService.reapExpiredReservations({
              pageSize,
              pageToken,
              now: nowProvider(),
            });
            pagesProcessed++;
            scannedCount += pageRes.scannedCount;
            reclaimedCount += pageRes.reclaimedCount;
            recoveryRequiredCount += pageRes.recoveryRequiredCount;
            integrityHoldCount += pageRes.integrityHoldCount;
            skippedCount += pageRes.skippedCount;

            if (!pageRes.nextPageToken) {
              pageToken = undefined;
              break;
            }
            pageToken = pageRes.nextPageToken;
          }

          return res.status(200).json({
            status: 'completed',
            pagesProcessed,
            scannedCount,
            reclaimedCount,
            recoveryRequiredCount,
            integrityHoldCount,
            skippedCount,
            hasMore: Boolean(pageToken),
            nextPageToken: pageToken ?? null,
          });
        } catch (err: any) {
          console.error('[QuotaReaper] Sweep failed:', err?.message || err);
          return res.status(500).json({
            error: 'Internal Server Error',
            message: 'Quota reaper sweep failed.',
          });
        }
      };

      return trackOperation ? trackOperation(execute) : execute();
    }
  );

  app.post(
    '/api/internal/workers/quota/reconcile',
    async (req: express.Request, res: express.Response) => {
      const execute = async () => {
        const authed = await authenticateInternalQuotaRequest(req, res, deps);
        if (!authed) return;

        if (isShuttingDown?.()) {
          return res.status(503).json({
            error: 'Service Unavailable',
            code: 'WORKER_SHUTTING_DOWN',
            message: 'Worker is shutting down.',
          });
        }

        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return res.status(400).json({
            error: 'Bad Request',
            message: 'Request body must be a JSON object.',
          });
        }

        // Ordinary worker credentials may ONLY perform evidence-backed settlement,
        // never release recovery reservations (even if verifiedNonExecution=true is supplied).
        if (body.outcome !== 'settled') {
          return res.status(403).json({
            error: 'Forbidden',
            errorCode: 'ADMIN_AUTHORIZATION_REQUIRED',
            message:
              'Worker credentials may only perform evidence-backed settlement. Release of recovery reservations requires privileged administrative authorization.',
          });
        }

        try {
          if (typeof body.userId !== 'string' || !body.userId.trim() || typeof body.reservationId !== 'string' || !body.reservationId.trim()) {
            return res.status(400).json({
              error: 'Bad Request',
              errorCode: 'INVALID_IDENTIFIER',
              message: 'userId and reservationId are required.',
            });
          }

          // Require verified late-completion evidence on disk before allowing worker settlement
          const evidenceKey = deriveLateEvidenceKey(body.userId.trim(), body.reservationId.trim());
          const evidenceSnap = await quotaService
            .getDb()
            .collection(QUOTA_LATE_EVIDENCE_COLLECTION)
            .doc(evidenceKey)
            .get();

          if (!evidenceSnap.exists) {
            return res.status(409).json({
              success: false,
              error: 'Conflict',
              errorCode: 'LATE_COMPLETION_EVIDENCE_REQUIRED',
              message:
                'Evidence-backed worker settlement requires persisted late-completion evidence. Use privileged admin reconciliation for manual resolution.',
            });
          }

          const result = await quotaService.reconcileRecoveryReservation({
            userId: body.userId,
            reservationId: body.reservationId,
            outcome: 'settled',
            inferenceOperationId: body.inferenceOperationId,
            expectedRecoveryGeneration: body.expectedRecoveryGeneration,
            expectedOperationId: body.expectedOperationId,
            organizationId: body.organizationId,
            // Do not trust caller-supplied duration on worker route; derive from verified evidence
            actualMinutes: undefined,
            allowCrossBillingPeriodSettlement: body.allowCrossBillingPeriodSettlement,
            reconciliationLockCredentials: body.reconciliationLockCredentials,
            now: nowProvider(),
          });

          if (!result.success) {
            const status =
              result.errorCode === 'RESERVATION_NOT_FOUND' || result.errorCode === 'USER_NOT_FOUND'
                ? 404
                : result.errorCode === 'TENANT_MISMATCH' || result.errorCode === 'ORGANIZATION_MISMATCH'
                  ? 403
                  : 409;
            return res.status(status).json(result);
          }

          return res.status(200).json(result);
        } catch (err: any) {
          if (err instanceof QuotaValidationError) {
            return res.status(400).json({
              error: 'Bad Request',
              errorCode: err.code,
              message: err.message,
            });
          }
          console.error('[QuotaReconciler] Evidence-backed settlement failed:', err?.message || err);
          return res.status(500).json({
            error: 'Internal Server Error',
            message: 'Quota reconciliation failed.',
          });
        }
      };

      return trackOperation ? trackOperation(execute) : execute();
    }
  );

  if (deps.requireAdminAuth) {
    app.post(
      '/api/admin/quota/reconcile',
      deps.requireAdminAuth,
      async (req: express.Request, res: express.Response) => {
        const execute = async () => {
          if (isShuttingDown?.()) {
            return res.status(503).json({
              error: 'Service Unavailable',
              code: 'WORKER_SHUTTING_DOWN',
              message: 'Server is shutting down.',
            });
          }

          const body = req.body;
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return res.status(400).json({
              error: 'Bad Request',
              message: 'Request body must be a JSON object.',
            });
          }

          try {
            const result = await quotaService.reconcileRecoveryReservation({
              userId: body.userId,
              reservationId: body.reservationId,
              outcome: body.outcome,
              inferenceOperationId: body.inferenceOperationId,
              expectedRecoveryGeneration: body.expectedRecoveryGeneration,
              expectedOperationId: body.expectedOperationId,
              organizationId: body.organizationId,
              actualMinutes: body.actualMinutes,
              verifiedNonExecution: body.verifiedNonExecution,
              reason: body.reason,
              allowCrossBillingPeriodSettlement: body.allowCrossBillingPeriodSettlement,
              reconciliationLockCredentials: body.reconciliationLockCredentials,
              now: nowProvider(),
            });

            if (!result.success) {
              const status =
                result.errorCode === 'RESERVATION_NOT_FOUND' || result.errorCode === 'USER_NOT_FOUND'
                  ? 404
                  : result.errorCode === 'TENANT_MISMATCH' || result.errorCode === 'ORGANIZATION_MISMATCH'
                    ? 403
                    : 409;
              return res.status(status).json(result);
            }

            return res.status(200).json(result);
          } catch (err: any) {
            if (err instanceof QuotaValidationError) {
              return res.status(400).json({
                error: 'Bad Request',
                errorCode: err.code,
                message: err.message,
              });
            }
            console.error('[AdminQuotaReconciler] Reconciliation failed:', err?.message || err);
            return res.status(500).json({
              error: 'Internal Server Error',
              message: 'Quota reconciliation failed.',
            });
          }
        };

        return trackOperation ? trackOperation(execute) : execute();
      }
    );
  }
}
