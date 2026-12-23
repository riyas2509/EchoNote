import type express from 'express';
import {
  createGoogleOidcVerifier,
  isLocalWorkerAuthEligible,
  type LocalWorkerAuthEligibilityOptions,
  type OidcTokenVerifier,
  type WorkerOidcConfig,
} from './ingestionWorkerRoutes.js';
import { timingSafeStringCompare } from './adminWorkerRoutes.js';
import type {
  IngestionJobPersistenceAdapter,
  IngestionQueueAdapter,
} from './ingestionJobService.js';
import {
  DEFAULT_RECONCILER_LEASE_DURATION_MS,
  DEFAULT_RECONCILER_MAX_PAGES,
  DEFAULT_RECONCILER_PAGE_SIZE,
  reconcileIngestionJobs,
  type ReconcilerCursorStore,
  type ReconcilerLogEvent,
} from './ingestionJobReconciler.js';

const DEFAULT_GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export interface RegisterIngestionReconcilerRoutesDeps {
  app: express.Express;
  persistence: IngestionJobPersistenceAdapter;
  cursorStore: ReconcilerCursorStore;
  queueAdapter: IngestionQueueAdapter;
  oidcConfig: WorkerOidcConfig | null;
  oidcVerifier?: OidcTokenVerifier;
  localAuthEligibilityOptions?: LocalWorkerAuthEligibilityOptions;
  localWorkerSecret?: string;
  defaultPageSize?: number;
  defaultMaxPages?: number;
  leaseDurationMs?: number;
  nowProvider?: () => number;
  logger?: (event: ReconcilerLogEvent) => void;
  shutdownSignal?: AbortSignal;
  isShuttingDown?: () => boolean;
  trackOperation?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/**
 * Registers the OIDC-authenticated internal reconciler endpoint:
 *   POST /api/internal/workers/ingestion/reconcile
 *
 * Fails closed unless authenticated via Google Cloud Scheduler / Cloud Tasks OIDC
 * (or strict local emulator secret mode when eligible).
 */
export function registerIngestionReconcilerRoutes(
  deps: RegisterIngestionReconcilerRoutesDeps
): void {
  const {
    app,
    persistence,
    cursorStore,
    queueAdapter,
    oidcConfig,
    oidcVerifier = createGoogleOidcVerifier(),
    localAuthEligibilityOptions,
    localWorkerSecret,
    defaultPageSize = DEFAULT_RECONCILER_PAGE_SIZE,
    defaultMaxPages = DEFAULT_RECONCILER_MAX_PAGES,
    leaseDurationMs = DEFAULT_RECONCILER_LEASE_DURATION_MS,
    nowProvider = () => Date.now(),
    logger,
    shutdownSignal,
    isShuttingDown,
    trackOperation,
  } = deps;

  app.post(
    '/api/internal/workers/ingestion/reconcile',
    async (req: express.Request, res: express.Response) => {
      const execute = async () => {
        const authHeader =
          typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
      if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Bearer authentication token is required.',
        });
      }

      const token = authHeader.slice('Bearer '.length).trim();
      if (!token) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Bearer authentication token is required.',
        });
      }

      let isAuthenticated = false;
      const isLocalEligible = isLocalWorkerAuthEligible(localAuthEligibilityOptions);
      if (isLocalEligible) {
        const configuredSecret = (
          localWorkerSecret !== undefined
            ? localWorkerSecret
            : process.env.INTERNAL_WORKER_SECRET || ''
        ).trim();
        if (configuredSecret && timingSafeStringCompare(token, configuredSecret)) {
          isAuthenticated = true;
        }
      }

      if (!isAuthenticated) {
        if (
          !oidcConfig ||
          !oidcConfig.expectedAudience ||
          !Array.isArray(oidcConfig.allowedServiceAccountEmails) ||
          oidcConfig.allowedServiceAccountEmails.length === 0
        ) {
          return res.status(isLocalEligible ? 403 : 500).json({
            error: isLocalEligible ? 'Forbidden' : 'Internal Server Error',
            message: isLocalEligible
              ? 'Invalid reconciler credentials.'
              : 'Reconciler authentication is not configured.',
          });
        }

        try {
          const claims = await oidcVerifier.verifyBearerToken(
            token,
            oidcConfig.expectedAudience
          );
          const allowedIssuers = oidcConfig.expectedIssuers ?? DEFAULT_GOOGLE_ISSUERS;
          if (!claims.iss || !allowedIssuers.includes(claims.iss)) {
            return res.status(403).json({ error: 'Forbidden', message: 'Invalid token issuer.' });
          }

          const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
          if (!audiences.includes(oidcConfig.expectedAudience)) {
            return res.status(403).json({ error: 'Forbidden', message: 'Invalid token audience.' });
          }

          const normalizedAllowed = new Set(
            oidcConfig.allowedServiceAccountEmails.map((e) => e.toLowerCase().trim())
          );
          const claimEmail = (claims.email ?? '').toLowerCase().trim();
          if (
            !claimEmail ||
            claims.email_verified !== true ||
            !normalizedAllowed.has(claimEmail)
          ) {
            return res.status(403).json({
              error: 'Forbidden',
              message: 'Unauthorized reconciler service identity.',
            });
          }

          isAuthenticated = true;
        } catch {
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Token verification failed.',
          });
        }
      }

      if (isShuttingDown?.()) {
        return res.status(503).json({
          error: 'Service Unavailable',
          code: 'WORKER_SHUTTING_DOWN',
          message: 'Worker is shutting down.',
        });
      }

      // Bounded pageSize and maxPages enforced regardless of request payload
      const rawPageSize = Number(req.body?.pageSize);
      const pageSize =
        Number.isInteger(rawPageSize) && rawPageSize >= 1
          ? Math.min(100, rawPageSize)
          : defaultPageSize;

      const rawMaxPages = Number(req.body?.maxPages);
      const maxPages =
        Number.isInteger(rawMaxPages) && rawMaxPages >= 1
          ? Math.min(20, rawMaxPages)
          : defaultMaxPages;

      try {
        const result = await reconcileIngestionJobs({
          persistence,
          queueAdapter,
          cursorStore,
          leaseDurationMs,
          pageSize,
          maxPages,
          abortSignal: shutdownSignal,
          nowProvider,
          logger,
        });

        if (res.headersSent || res.writableEnded) {
          return;
        }
        if (result.aborted) {
          return res.status(503).json({
            status: 'aborted',
            ...result,
          });
        }
        return res.status(200).json({
          status: 'ok',
          ...result,
        });
      } catch {
        if (!res.headersSent && !res.writableEnded) {
          return res.status(500).json({
            error: 'Internal Server Error',
            message: 'Ingestion reconciliation failed.',
          });
        }
      }
      };
      return trackOperation ? trackOperation(execute) : execute();
    }
  );
}
