/**
 * EchoNote Google Drive OAuth Express Routes
 *
 * Phase 2, Step C.5B.5.4.3: User-facing authenticated endpoints for
 * Google Drive OAuth authorization, callbacks, connection status,
 * refresh, and revocation.
 *
 * Security Requirements:
 * 1. Protected by standard user requireAuth middleware.
 * 2. Active organization membership and role authorization revalidated against
 *    authoritative database state on every operation before accessing/mutating resources.
 * 3. Client-supplied organization IDs cannot bypass server-side membership checks.
 * 4. OAuth state cryptographically verified (HMAC-SHA256) and bound to initiating user and tenant.
 * 5. Open-redirect prevention: returnUrl strictly validated as a safe relative path.
 * 6. Never return raw tokens, refresh tokens, or encryption metadata to clients.
 * 7. Fails closed (503) if Google Drive OAuth configuration is absent.
 */

import crypto from 'crypto';
import type { Express, Request, Response, NextFunction } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import { checkOrgAccess } from '../middleware/auth.js';
import type { GoogleDriveOAuthConnectionService } from './googleDriveOAuthConnectionService.js';
import { isSafeReturnUrl, RETURN_URL_MAX_LENGTH } from './googleDriveOAuthConnectionService.js';
export { isSafeReturnUrl, RETURN_URL_MAX_LENGTH } from './googleDriveOAuthConnectionService.js';
import type { GoogleDriveOAuthTokenProvider } from './googleDriveOAuthTokenProvider.js';
import type { MonitoredSourceCredentialStore } from './monitoredSourceCredentialStore.js';
import { sanitizeOAuthError } from './googleDriveOAuthTokenProvider.js';
import {
  GoogleDriveProviderAdapter,
  isValidDriveItemId,
  validateBrowsePageSize,
  validateBrowsePageToken,
  type RemoteBrowseAuthContext,
  type RemoteFolderScope,
} from './googleDriveProviderAdapter.js';
import { MonitoredSourceProviderError } from './monitoredSourceProviderClient.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type MonitoredSourceOutboxPersistenceAdapter,
} from './monitoredSourceFirestoreAdapter.js';
import { verifyTranscriptPublicationGate } from './transcriptPublicationGate.js';
import { hasValidRecordingKeywordProvenance } from './keywordProvenance.js';
import {
  getMonitoredSourceAnalytics,
  getMonitoredSourceKeywordAnalytics,
  getMonitoredSourceSpeakerAnalytics,
} from './folderIntelligenceService.js';
import { getIntegrationKeyring } from './integrationSecurity.js';
import { assertAutomatedIngestionAllowed } from './aiRequestQuotaService.js';
import type {
  GoogleDriveOAuthStatePayload,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDiscoveryStatus,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
  MonitoredSourceDispatchRecord,
} from '../types.js';
import type { GoogleDriveSyncWorkerRunner } from './googleDriveSyncWorkerRunner.js';
import {
  processMonitoredSourceSyncTask,
  DEFAULT_WORKER_CLAIM_DURATION_MS,
  type MonitoredSourceTaskPayload,
  type MonitoredSourceSyncWorkerRunner,
} from './monitoredSourceDispatchService.js';

/**
 * Deterministically constructs a monitored source ID for a given workspace and folder.
 * This guarantees atomic uniqueness inside Firestore transactions.
 */
export function buildMonitoredSourceId(
  organizationId: string | null,
  userId: string,
  folderId: string
): string {
  const scopeKey = organizationId ? `org:${organizationId}` : `user:${userId}`;
  const canonical = `${scopeKey}:google_drive:${folderId}`;
  const hash = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return `src_gdrive_${hash}`;
}

export interface RegisterGoogleDriveOAuthRoutesDeps {
  app: Express;
  connectionService?: GoogleDriveOAuthConnectionService | null;
  credentialStore?: MonitoredSourceCredentialStore | null;
  tokenProvider?: GoogleDriveOAuthTokenProvider | null;
  driveClient?: GoogleDriveProviderAdapter | null;
  requireAuth: (req: Request, res: Response, next: NextFunction) => void;
  recordOrgAuditEvent?: (db: any, event: any) => Promise<void>;
  db?: any;
  checkOrgAccess?: typeof checkOrgAccess;
  persistence?: MonitoredSourceOutboxPersistenceAdapter | null;
  syncRunner?: GoogleDriveSyncWorkerRunner | MonitoredSourceSyncWorkerRunner | null;
  getSyncRunner?: () => GoogleDriveSyncWorkerRunner | MonitoredSourceSyncWorkerRunner | null;
  assertPaidIntegration?: (userId: string) => Promise<
    | { allowed: true }
    | { allowed: false; status: number; code: string; message: string }
  >;
}

export async function revalidateOrgMembership(params: {
  db: any;
  userEmail: string;
  organizationId: string | null;
  sessionUser: any;
  checkOrgFn: typeof checkOrgAccess;
  requiredRoles?: string[];
}): Promise<{ hasAccess: boolean; isOwner?: boolean; role?: string; error?: string }> {
  const {
    db,
    userEmail,
    organizationId,
    sessionUser,
    checkOrgFn,
    requiredRoles = ['owner', 'org_admin', 'team_manager', 'member'],
  } = params;

  // Personal workspace requires no org membership check
  if (organizationId === null || organizationId === undefined || organizationId === '') {
    return { hasAccess: true };
  }

  if (!db) {
    return {
      hasAccess: false,
      error: 'Database adapter unavailable for membership revalidation.',
    };
  }

  const cleanEmail = (userEmail || '').trim().toLowerCase();
  const cleanOrgId = (organizationId || '').trim();

  if (!cleanEmail || !cleanOrgId) {
    return {
      hasAccess: false,
      error: 'User email and organizationId required for membership check.',
    };
  }

  const orgAccess = await checkOrgFn(
    db,
    cleanEmail,
    cleanOrgId,
    requiredRoles,
    sessionUser
  );

  if (orgAccess.mfaRequired) {
    return {
      hasAccess: false,
      error: orgAccess.mfaViolationReason || 'MFA required for this organization.',
    };
  }

  if (!orgAccess.hasAccess) {
    return {
      hasAccess: false,
      error: 'You do not have active membership in this organization.',
    };
  }

  return {
    hasAccess: true,
    isOwner: orgAccess.isOwner,
    role: orgAccess.role,
  };
}

export function registerGoogleDriveOAuthRoutes(
  deps: RegisterGoogleDriveOAuthRoutesDeps
): void {
  const {
    app,
    connectionService,
    credentialStore,
    tokenProvider,
    driveClient,
    requireAuth,
    recordOrgAuditEvent,
    db,
    checkOrgAccess: checkOrgAccessDep,
    persistence: persistenceDep,
    syncRunner: syncRunnerDep,
    getSyncRunner,
    assertPaidIntegration,
  } = deps;

  const checkOrgFn = checkOrgAccessDep || checkOrgAccess;
  const persistence =
    persistenceDep || (db ? createFirestoreMonitoredSourcePersistenceAdapter(db) : null);
  const resolveActiveSyncRunner = () => syncRunnerDep || getSyncRunner?.() || null;

  // Provider-backed ingestion is a paid-plan capability. Resolve entitlement from the
  // authoritative user + subscription documents on every request; never trust client plan data.
  const requirePaidIntegration: express.RequestHandler = async (req, res, next) => {
    const userId = (req as AuthenticatedRequest).user?.uid;
    if (!userId) {
      return res.status(401).json({
        error: 'UNAUTHENTICATED',
        code: 'UNAUTHENTICATED',
        message: 'Authentication required.',
      });
    }
    try {
      const entitlement = assertPaidIntegration
        ? await assertPaidIntegration(userId)
        : await assertAutomatedIngestionAllowed(db, userId);
      if (!entitlement.allowed) {
        return res.status(entitlement.status).json({
          error: entitlement.code,
          code: entitlement.code,
          message: entitlement.message,
        });
      }
      return next();
    } catch {
      return res.status(503).json({
        error: 'ENTITLEMENT_VERIFICATION_FAILED',
        code: 'ENTITLEMENT_VERIFICATION_FAILED',
        message: 'Unable to verify paid integration entitlement.',
      });
    }
  };

  /**
   * GET /api/integrations/google-drive/auth-url
   * Generates a signed, single-use OAuth authorization URL with bound user and tenant.
   */
  app.get(
    '/api/integrations/google-drive/auth-url',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!connectionService) {
        return res.status(503).json({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();

        // Authoritative organization resolution: client parameter cannot override without authorization
        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'You do not have active membership in this organization.',
            });
          }
        }

        // Open-redirect protection on returnUrl
        const returnUrl = typeof req.query.returnUrl === 'string' ? req.query.returnUrl : undefined;
        if (returnUrl && !isSafeReturnUrl(returnUrl)) {
          return res.status(400).json({
            error: 'INVALID_RETURN_URL',
            message: 'returnUrl must be a safe relative URL path.',
          });
        }

        const { url, state } = await connectionService.createAuthorizationUrl({
          organizationId: targetOrgId,
          userId,
          returnUrl,
        });

        return res.status(200).json({ url, state });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'OAUTH_URL_GENERATION_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/callback
   * Consumes single-use OAuth state, revalidates active membership, exchanges code for encrypted refresh token.
   */
  app.get(
    '/api/integrations/google-drive/callback',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!connectionService) {
        return res.status(503).json({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        const state = typeof req.query.state === 'string' ? req.query.state : '';

        if (!code || !state) {
          return res.status(400).json({
            error: 'INVALID_CALLBACK_QUERY',
            message: 'Both "code" and "state" query parameters are required.',
          });
        }

        // 1. Verify signed state token format, signature, expiration, and provider
        let statePayload: GoogleDriveOAuthStatePayload;
        try {
          statePayload = connectionService.verifyStateToken(state);
        } catch (stateErr: any) {
          return res.status(400).json({
            error: 'OAUTH_CALLBACK_FAILED',
            message: sanitizeOAuthError(stateErr?.message || stateErr),
          });
        }

        // 2. Strict user binding check: callback user must match state initiator
        if (statePayload.userId !== userId) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            message: `OAuth state user mismatch: initiated by "${statePayload.userId}", callback by "${userId}".`,
          });
        }

        // 3. Authoritative active membership revalidation BEFORE state consumption or token exchange
        if (statePayload.organizationId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: statePayload.organizationId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required to complete OAuth connection.',
            });
          }
        }

        // 4. Handle callback in service (atomic state consumption, token exchange, encryption, persistence)
        const credRecord = await connectionService.handleCallback({
          code,
          state,
          sessionUser: {
            organizationId: statePayload.organizationId,
            userId,
          },
        });

        // Strict security sanitization: NEVER return encryptedRefreshToken or ciphertext to client
        return res.status(200).json({
          success: true,
          credentialId: credRecord.id,
          provider: credRecord.provider,
          connectedAccountEmail: credRecord.connectedAccountEmail,
          status: credRecord.status,
          createdAt: credRecord.createdAt,
          returnUrl: statePayload.returnUrl || undefined,
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(400).json({
          error: 'OAUTH_CALLBACK_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/status
   * Retrieves sanitized Google Drive connection status for current user / tenant.
   */
  app.get(
    '/api/integrations/google-drive/status',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!connectionService || !credentialStore) {
        return res.status(503).json({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();

        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
        }

        const allCreds = await credentialStore.listCredentialsForOwner(targetOrgId, userId);
        const activeCreds = allCreds.filter((c) => c.status === 'active');

        return res.status(200).json({
          connected: activeCreds.length > 0,
          provider: 'google_drive',
          organizationId: targetOrgId,
          credentials: activeCreds.map((c) => ({
            id: c.id,
            provider: c.provider,
            connectedAccountEmail: c.connectedAccountEmail,
            status: c.status,
            createdAt: c.createdAt,
            lastRefreshedAt: c.lastRefreshedAt,
          })),
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'STATUS_CHECK_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/credentials/:credentialId
   * Retrieves sanitized metadata for a specific credential with tenant boundary enforcement.
   */
  app.get(
    '/api/integrations/google-drive/credentials/:credentialId',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!credentialStore) {
        return res.status(503).json({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const credentialId = req.params.credentialId;

        // Authoritatively determine caller's tenant context before inspecting credential
        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const callerOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined = undefined;
        if (callerOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: callerOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        const cred = await credentialStore.getById(credentialId);
        if (!cred) {
          return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
        }

        // Strict tenant isolation and existence masking:
        // If credential does not belong to caller's tenant, return 404 to avoid exposing foreign existence.
        if (callerOrgId !== null) {
          if (cred.organizationId !== callerOrgId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
          if (cred.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: 'You do not have permission to access this credential.',
            });
          }
        } else {
          // Personal context: credential must be personal and belong to caller
          if (cred.organizationId !== null || cred.userId !== userId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
        }

        return res.status(200).json({
          id: cred.id,
          provider: cred.provider,
          organizationId: cred.organizationId,
          connectedAccountEmail: cred.connectedAccountEmail,
          status: cred.status,
          createdAt: cred.createdAt,
          lastRefreshedAt: cred.lastRefreshedAt,
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'CREDENTIAL_RETRIEVAL_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * DELETE /api/integrations/google-drive/credentials/:credentialId
   * Disconnects a credential and pauses all associated active monitored sources with active membership revalidation.
   */
  app.delete(
    '/api/integrations/google-drive/credentials/:credentialId',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!connectionService || !credentialStore) {
        return res.status(503).json({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const credentialId = req.params.credentialId;

        // Authoritatively determine caller's tenant context before inspecting credential
        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const callerOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined = undefined;
        if (callerOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: callerOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        const cred = await credentialStore.getById(credentialId);
        if (!cred) {
          return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
        }

        // Strict tenant isolation and existence masking:
        if (callerOrgId !== null) {
          if (cred.organizationId !== callerOrgId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
          if (cred.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: 'You do not have permission to disconnect this credential.',
            });
          }
        } else {
          if (cred.organizationId !== null || cred.userId !== userId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
        }

        await connectionService.disconnectCredential({
          credentialId,
          organizationId: cred.organizationId,
          userId: cred.userId,
          actingUserId: userId,
          tokenProvider: tokenProvider || undefined,
          auditLogger: async (event?: Record<string, any>) => {
            if (recordOrgAuditEvent && db && cred.organizationId) {
              await recordOrgAuditEvent(db, {
                organizationId: cred.organizationId,
                actorUserId: userId,
                actorEmail: userEmail || 'unknown',
                action: 'google_drive_credential_revoked',
                details: `Google Drive credential ${credentialId} was disconnected.`,
                metadata: {
                  credentialId,
                  disconnectedBy: userId,
                  credentialOwnerUserId: cred.userId,
                  ...event,
                },
              });
            }
          },
        });

        return res.status(200).json({
          success: true,
          status: 'revoked',
          credentialId,
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(400).json({
          error: 'CREDENTIAL_DISCONNECT_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * POST /api/integrations/google-drive/credentials/:credentialId/refresh
   * Triggers an authorized token refresh for an existing credential.
   */
  app.post(
    '/api/integrations/google-drive/credentials/:credentialId/refresh',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!tokenProvider || !credentialStore) {
        return res.status(503).json({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const credentialId = req.params.credentialId;

        // Authoritatively determine caller's tenant context before inspecting credential
        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const callerOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined = undefined;
        if (callerOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: callerOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        const cred = await credentialStore.getById(credentialId);
        if (!cred) {
          return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
        }

        // Strict tenant isolation and existence masking:
        if (callerOrgId !== null) {
          if (cred.organizationId !== callerOrgId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
          if (cred.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: 'You do not have permission to refresh this credential.',
            });
          }
        } else {
          if (cred.organizationId !== null || cred.userId !== userId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
        }

        tokenProvider.invalidateToken({
          sourceId: '',
          folderId: '',
          credentialRef: credentialId,
          organizationId: cred.organizationId,
          userId: cred.userId,
        });

        await tokenProvider.getAccessToken({
          sourceId: '',
          folderId: '',
          credentialRef: credentialId,
          organizationId: cred.organizationId,
          userId: cred.userId,
        });

        return res.status(200).json({
          success: true,
          credentialId,
          status: 'active',
          refreshedAt: new Date().toISOString(),
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(400).json({
          error: 'TOKEN_REFRESH_FAILED',
          message: sanitized,
        });
      }
    }
  );

  // ==========================================================================
  // Monitored Folder CRUD & Lifecycle Endpoints (C.5B.5.4.4)
  // ==========================================================================

  /**
   * POST /api/integrations/google-drive/folders
   * Registers a Google Drive folder for automated monitoring.
   */
  app.post(
    '/api/integrations/google-drive/folders',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!persistence || !credentialStore) {
        return res.status(503).json({
          error: 'MONITORED_SOURCE_UNCONFIGURED',
          message: 'Monitored source persistence adapter or credential store is unavailable.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();

        // Authoritative tenant context
        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined;
        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        // Validate request body
        const {
          folderId,
          displayName,
          credentialId: rawCredId,
          credentialRef: rawCredRef,
        } = req.body || {};

        const cleanFolderId = typeof folderId === 'string' ? folderId.trim() : '';
        if (!isValidDriveItemId(cleanFolderId, true)) {
          return res.status(400).json({
            error: 'INVALID_FOLDER_ID',
            message: 'folderId must be 1-128 characters of letters, digits, underscore, or hyphen without path traversal.',
          });
        }

        const cleanDisplayName =
          typeof displayName === 'string' && displayName.trim()
            ? displayName.trim().slice(0, 255)
            : cleanFolderId;

        const targetCredId =
          typeof rawCredId === 'string' && rawCredId.trim()
            ? rawCredId.trim()
            : (typeof rawCredRef === 'string' ? rawCredRef.trim() : '');

        if (!targetCredId) {
          return res.status(400).json({
            error: 'CREDENTIAL_REQUIRED',
            message: 'credentialId or credentialRef is required to register a folder.',
          });
        }

        // Retrieve and authorize credential
        const cred = await credentialStore.getById(targetCredId);
        if (!cred) {
          return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
        }

        // Enforce tenant boundary on credential
        if (targetOrgId !== null) {
          if (cred.organizationId !== targetOrgId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
        } else {
          if (cred.organizationId !== null) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Credential not found.' });
          }
        }

        // Enforce strict credential ownership for both personal and organization workspaces
        // (organization owners and admins must not register folders using another member's credential)
        if (cred.userId !== userId) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            message: 'You do not have permission to use another user\'s credential.',
          });
        }

        if (typeof cred.provider !== 'string' || cred.provider !== 'google_drive') {
          return res.status(400).json({
            error: 'INVALID_CREDENTIAL_PROVIDER',
            message: 'Credential is not a valid Google Drive credential.',
          });
        }

        if (cred.status !== 'active') {
          return res.status(400).json({
            error: 'INACTIVE_CREDENTIAL',
            message: `Credential is in status "${cred.status}". Only active credentials can be used for monitoring.`,
          });
        }

        if (!driveClient) {
          return res.status(503).json({
            error: 'DRIVE_CLIENT_UNAVAILABLE',
            message: 'Google Drive provider client is not configured on this server.',
          });
        }

        // Remote folder validation against Google Drive API BEFORE persistence transaction
        // (applies identically to new registration and disconnected-source reactivation)
        let remoteMeta: Awaited<ReturnType<GoogleDriveProviderAdapter['getFileMetadata']>>;
        try {
          remoteMeta = await driveClient.getFileMetadata(
            {
              sourceId: '',
              folderId: cleanFolderId,
              credentialRef: cred.id,
              organizationId: cred.organizationId ?? null,
              userId,
            },
            cleanFolderId
          );
        } catch (driveErr: any) {
          return handleRemoteBrowseError(res, driveErr);
        }

        if (!remoteMeta) {
          return res.status(404).json({
            error: 'DRIVE_FOLDER_NOT_FOUND',
            message: 'The specified Google Drive folder was not found or is not accessible.',
          });
        }

        if (remoteMeta.trashed) {
          return res.status(400).json({
            error: 'FOLDER_TRASHED',
            message: 'Cannot monitor a trashed Google Drive folder.',
          });
        }

        if (remoteMeta.mimeType === 'application/vnd.google-apps.shortcut') {
          return res.status(400).json({
            error: 'SHORTCUT_NOT_SUPPORTED',
            message: 'Shortcuts cannot be registered as monitored folder roots; select the target folder directly.',
          });
        }

        if (remoteMeta.mimeType !== 'application/vnd.google-apps.folder') {
          return res.status(400).json({
            error: 'NOT_A_FOLDER',
            message: 'The specified Google Drive item is not a folder.',
          });
        }

        const resolvedDisplayName =
          typeof displayName === 'string' && displayName.trim()
            ? displayName.trim().slice(0, 255)
            : (typeof remoteMeta.name === 'string' && remoteMeta.name.trim()
              ? remoteMeta.name.trim().slice(0, 255)
              : cleanFolderId);

        // Deterministic uniqueness identity for atomic duplicate protection inside transaction
        const sourceId = buildMonitoredSourceId(targetOrgId, userId, cleanFolderId);

        let savedSource!: MonitoredSourceRecord;
        let isReactivation = false;

        await persistence.runTransaction(async (tx) => {
          // Read all required documents up-front before any transaction writes (Firestore read-before-write ordering)
          const existingSource = await tx.getSource(sourceId);
          const existingSchedule = await tx.getSchedule(sourceId);

          if (existingSource) {
            if (existingSource.status !== 'disconnected') {
              // Check if audit record was previously completed (retry-safety after audit callback failure)
              let isAuditFailureRetry = false;
              if (recordOrgAuditEvent && db && targetOrgId) {
                const auditLogId = `audit_folder_create_${existingSource.id}_${existingSource.version}`;
                const auditDocRef = typeof db.collection === 'function'
                  ? db.collection('organizations').doc(targetOrgId).collection('auditLogs').doc(auditLogId)
                  : null;
                const auditSnap = auditDocRef && typeof auditDocRef.get === 'function' ? await auditDocRef.get() : null;
                if (!auditSnap || !auditSnap.exists) {
                  if (
                    existingSource.organizationId === targetOrgId &&
                    (existingSource.userId === userId || ['owner', 'org_admin'].includes(membershipRole || ''))
                  ) {
                    isAuditFailureRetry = true;
                  }
                }
              }

              if (!isAuditFailureRetry) {
                const err: any = new Error(`Folder "${cleanFolderId}" is already monitored in this workspace.`);
                err.code = 'FOLDER_ALREADY_MONITORED';
                err.statusCode = 409;
                throw err;
              }

              savedSource = existingSource;
              return;
            }

            // Disconnected folder: safe, explicit re-activation with incremented version
            isReactivation = true;
            const nowIso = new Date().toISOString();
            const nextVersion = (existingSource.version || 1) + 1;
            savedSource = {
              ...existingSource,
              status: 'active',
              displayName: resolvedDisplayName,
              credentialRef: cred.id,
              errorMessage: null,
              version: nextVersion,
              updatedAt: nowIso,
              lastTransition: {
                action: 'google_drive_folder_reactivated',
                actorUserId: userId,
                actorEmail: userEmail || 'unknown',
                timestamp: nowIso,
                transitionVersion: nextVersion,
                credentialRef: cred.id,
              },
            };

            const scheduleRecord: SourceSyncScheduleRecord = existingSchedule
              ? {
                ...existingSchedule,
                status: 'active',
                nextSyncAt: nowIso,
                version: (existingSchedule.version || 1) + 1,
                updatedAt: nowIso,
              }
              : {
                id: sourceId,
                organizationId: targetOrgId,
                userId,
                status: 'active',
                nextSyncAt: nowIso,
                activeDispatchId: null,
                dispatchClaimOwner: null,
                dispatchClaimExpiresAt: null,
                dispatchFencingToken: 1,
                version: 1,
                updatedAt: nowIso,
              };

            // Queue writes only after all reads have completed
            await tx.saveSource(savedSource);
            await tx.saveSchedule(scheduleRecord);
            return;
          }

          // New source registration: validate orphan schedule tenant if present
          if (existingSchedule && (existingSchedule.organizationId !== targetOrgId || existingSchedule.userId !== userId)) {
            const err: any = new Error('Schedule tenant mismatch.');
            err.code = 'TENANT_MISMATCH';
            err.statusCode = 403;
            throw err;
          }

          const nowIso = new Date().toISOString();
          savedSource = {
            id: sourceId,
            organizationId: targetOrgId,
            userId,
            sourceType: 'google_drive',
            folderId: cleanFolderId,
            displayName: resolvedDisplayName,
            status: 'active',
            credentialRef: cred.id,
            syncCursor: null,
            lastSyncAt: null,
            nextSyncAt: nowIso,
            descendantFolderIds: [],
            shortcutTargetIds: [],
            errorMessage: null,
            inventoryCheckpoint: null,
            folderHierarchy: {},
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
            lastTransition: {
              action: 'google_drive_folder_registered',
              actorUserId: userId,
              actorEmail: userEmail || 'unknown',
              timestamp: nowIso,
              transitionVersion: 1,
              credentialRef: cred.id,
            },
          };

          const scheduleRecord: SourceSyncScheduleRecord = existingSchedule
            ? {
              ...existingSchedule,
              status: 'active',
              nextSyncAt: nowIso,
              version: (existingSchedule.version || 1) + 1,
              updatedAt: nowIso,
            }
            : {
              id: sourceId,
              organizationId: targetOrgId,
              userId,
              status: 'active',
              nextSyncAt: nowIso,
              activeDispatchId: null,
              dispatchClaimOwner: null,
              dispatchClaimExpiresAt: null,
              dispatchFencingToken: 1,
              version: 1,
              updatedAt: nowIso,
            };

          // Queue writes only after all reads have completed
          await tx.saveSource(savedSource);
          await tx.saveSchedule(scheduleRecord);
        });

        if (recordOrgAuditEvent && db && targetOrgId) {
          const auditLogId = `audit_folder_create_${savedSource.id}_${savedSource.version}`;
          const originalActorUserId = savedSource.lastTransition?.actorUserId || savedSource.userId || userId;
          const originalActorEmail = savedSource.lastTransition?.actorEmail || userEmail || 'unknown';
          const originalAction = savedSource.lastTransition?.action || (isReactivation ? 'google_drive_folder_reactivated' : 'google_drive_folder_registered');

          await recordOrgAuditEvent(db, {
            id: auditLogId,
            organizationId: targetOrgId,
            actorUserId: originalActorUserId,
            actorEmail: originalActorEmail,
            action: originalAction,
            details: `Google Drive folder "${cleanDisplayName}" (${cleanFolderId}) was registered for monitoring.`,
            metadata: {
              sourceId: savedSource.id,
              folderId: cleanFolderId,
              displayName: cleanDisplayName,
              credentialRef: cred.id,
              ...(userId !== originalActorUserId ? { retriedBy: userId } : {}),
            },
          });
        }

        return res.status(201).json({
          success: true,
          folder: {
            id: savedSource.id,
            organizationId: savedSource.organizationId,
            userId: savedSource.userId,
            sourceType: savedSource.sourceType,
            folderId: savedSource.folderId,
            displayName: savedSource.displayName,
            status: savedSource.status,
            credentialRef: savedSource.credentialRef,
            createdAt: savedSource.createdAt,
            updatedAt: savedSource.updatedAt,
          },
        });
      } catch (err: any) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({
            error: err.code || 'ERROR',
            message: err.message,
          });
        }
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'FOLDER_REGISTRATION_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/folders
   * Lists monitored Google Drive folders authorized for the caller.
   */
  app.get(
    '/api/integrations/google-drive/folders',
    requireAuth,
    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!persistence) {
        return res.status(503).json({
          error: 'MONITORED_SOURCE_UNCONFIGURED',
          message: 'Monitored source persistence adapter is unavailable.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();

        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let isAdmin = false;
        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          isAdmin = ['owner', 'org_admin'].includes(membership.role || '');
        }

        let folders: MonitoredSourceRecord[] = [];
        if (typeof persistence.listSources === 'function') {
          if (targetOrgId !== null) {
            // Admin sees all tenant folders; regular member sees their own within tenant
            folders = await persistence.listSources({
              organizationId: targetOrgId,
              userId: isAdmin ? undefined : userId,
              sourceType: 'google_drive',
            });
          } else {
            // Personal workspace: only caller's personal folders
            folders = await persistence.listSources({
              organizationId: null,
              userId,
              sourceType: 'google_drive',
            });
          }
        }

        const includeDisconnected = req.query.includeDisconnected === 'true';
        const filtered = folders.filter((f) => includeDisconnected || f.status !== 'disconnected');

        return res.status(200).json({
          folders: filtered.map((f) => ({
            id: f.id,
            organizationId: f.organizationId,
            userId: f.userId,
            sourceType: f.sourceType,
            folderId: f.folderId,
            displayName: f.displayName,
            status: f.status,
            credentialRef: f.credentialRef,
            lastSyncAt: f.lastSyncAt,
            nextSyncAt: f.nextSyncAt,
            errorMessage: f.errorMessage,
            createdAt: f.createdAt,
            updatedAt: f.updatedAt,
          })),
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'FOLDER_LIST_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/folders/:id
   * Retrieves an individual monitored Google Drive folder.
   */
  app.get(
    '/api/integrations/google-drive/folders/:id',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!persistence) {
        return res.status(503).json({
          error: 'MONITORED_SOURCE_UNCONFIGURED',
          message: 'Monitored source persistence adapter is unavailable.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const folderIdParam = req.params.id;

        // Authoritative tenant context
        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined;
        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        const source = await persistence.getSource(folderIdParam);
        if (!source || source.sourceType !== 'google_drive') {
          return res.status(404).json({ error: 'NOT_FOUND', message: 'Folder not found.' });
        }

        // Strict tenant isolation and existence masking
        if (targetOrgId !== null) {
          if (source.organizationId !== targetOrgId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Folder not found.' });
          }
          if (source.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: 'You do not have permission to access this folder.',
            });
          }
        } else {
          if (source.organizationId !== null || source.userId !== userId) {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Folder not found.' });
          }
        }

        return res.status(200).json({
          folder: {
            id: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            sourceType: source.sourceType,
            folderId: source.folderId,
            displayName: source.displayName,
            status: source.status,
            credentialRef: source.credentialRef,
            lastSyncAt: source.lastSyncAt,
            nextSyncAt: source.nextSyncAt,
            errorMessage: source.errorMessage,
            createdAt: source.createdAt,
            updatedAt: source.updatedAt,
          },
        });
      } catch (err: any) {
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'FOLDER_GET_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * Helper to retrieve the authoritative HMAC signing key for file registry cursors.
   * The active integration keyring is the sole key source.
   * Derives a cryptographically secure, domain-separated HMAC signing key
   * for File Registry pagination cursors, strictly derived from the active integration keyring.
   * Fails closed (returns null) when the active integration key is unavailable.
   * Never uses fallback secrets, never hardcodes keys, and never generates ephemeral startup keys.
   */
  const getFileRegistrySigningKey = (): Buffer | null => {
    const keyring = getIntegrationKeyring();
    if (!keyring?.activeKey) {
      return null;
    }
    // Standard domain-separated HMAC derivation from the active integration key
    return crypto
      .createHmac('sha256', keyring.activeKey)
      .update('echonote:monitored-source-file-registry:cursor-signing:v1')
      .digest();
  };

  interface FileRegistryCursorV1 {
    v: 1;
    src: string;
    st: string;
    fn: string;
    ws: string;
    sort: 'updatedAt_asc';
    seek: {
      updatedAt: string;
      id: string;
    };
    sig: string;
  }

  const createFileRegistryCursor = (params: {
    sourceId: string;
    statusFilter?: string;
    filterFileName?: string;
    workspaceContext: string;
    lastRecord: { updatedAt: string; id: string };
    signingKey: Buffer;
  }): string => {
    const v = 1;
    const src = params.sourceId;
    const st = params.statusFilter || '';
    const fn = params.filterFileName || '';
    const ws = params.workspaceContext;
    const sort = 'updatedAt_asc' as const;
    const seek = {
      updatedAt: params.lastRecord.updatedAt,
      id: params.lastRecord.id,
    };

    const payloadToSign = `${v}|${src}|${st}|${fn}|${ws}|${sort}|${seek.updatedAt}|${seek.id}`;
    const sig = crypto.createHmac('sha256', params.signingKey).update(payloadToSign).digest('hex');

    const cursorObj: FileRegistryCursorV1 = {
      v,
      src,
      st,
      fn,
      ws,
      sort,
      seek,
      sig,
    };

    return Buffer.from(JSON.stringify(cursorObj), 'utf8').toString('base64url');
  };

  const verifyAndParseFileRegistryCursor = (params: {
    rawCursor: string;
    expectedSourceId: string;
    expectedStatusFilter?: string;
    expectedFilterFileName?: string;
    expectedWorkspaceContext: string;
    signingKey: Buffer;
  }): { valid: boolean; error?: string; seek?: { updatedAt: string; id: string } } => {
    if (typeof params.rawCursor !== 'string') {
      return { valid: false, error: 'Cursor must be a string.' };
    }

    // Hardening: validate cursor length and base64url format
    if (params.rawCursor.length < 10 || params.rawCursor.length > 2048) {
      return { valid: false, error: 'Cursor length is invalid or oversized.' };
    }
    if (!/^[A-Za-z0-9_-]+$/.test(params.rawCursor)) {
      return { valid: false, error: 'Cursor is not valid base64url format.' };
    }

    let parsed: any;
    try {
      const jsonStr = Buffer.from(params.rawCursor, 'base64url').toString('utf8');
      parsed = JSON.parse(jsonStr);
    } catch {
      return { valid: false, error: 'Malformed base64url or JSON in cursor.' };
    }

    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
      return { valid: false, error: 'Unsupported or missing cursor version.' };
    }

    if (parsed.src !== params.expectedSourceId) {
      return { valid: false, error: 'Cursor is bound to a different source.' };
    }

    const expectedSt = params.expectedStatusFilter || '';
    if (parsed.st !== expectedSt) {
      return { valid: false, error: 'Cursor status filter mismatch.' };
    }

    const expectedFn = params.expectedFilterFileName || '';
    if (parsed.fn !== expectedFn) {
      return { valid: false, error: 'Cursor filterFileName mismatch.' };
    }

    if (parsed.ws !== params.expectedWorkspaceContext) {
      return { valid: false, error: 'Cursor workspace context mismatch.' };
    }

    if (parsed.sort !== 'updatedAt_asc') {
      return { valid: false, error: 'Cursor sort order mismatch.' };
    }

    if (
      !parsed.seek ||
      typeof parsed.seek.updatedAt !== 'string' ||
      typeof parsed.seek.id !== 'string' ||
      !parsed.seek.id.trim()
    ) {
      return { valid: false, error: 'Cursor seek anchor fields are missing or invalid.' };
    }

    if (typeof parsed.sig !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.sig)) {
      return { valid: false, error: 'Cursor signature is missing or malformed.' };
    }

    const payloadToSign = `${parsed.v}|${parsed.src}|${parsed.st}|${parsed.fn}|${parsed.ws}|${parsed.sort}|${parsed.seek.updatedAt}|${parsed.seek.id}`;
    const expectedSig = crypto.createHmac('sha256', params.signingKey).update(payloadToSign).digest('hex');

    const sigBuf = Buffer.from(parsed.sig, 'hex');
    const expectedSigBuf = Buffer.from(expectedSig, 'hex');

    if (sigBuf.length !== expectedSigBuf.length || !crypto.timingSafeEqual(sigBuf, expectedSigBuf)) {
      return { valid: false, error: 'Cursor signature verification failed.' };
    }

    return { valid: true, seek: parsed.seek };
  };

  const ALLOWED_DISCOVERY_STATUSES: Set<string> = new Set([
    'discovered',
    'deferred',
    'ready',
    'enqueued',
    'processing',
    'completed',
    'failed',
    'unsupported',
    'superseded',
    'purged_recording',
  ]);

  /**
   * Core handler for GET /api/monitored-sources/:id/files and GET /api/integrations/google-drive/folders/:id/files
   */
  const handleMonitoredSourceFiles = async (req: AuthenticatedRequest, res: Response) => {
    if (!persistence) {
      return res.status(503).json({
        error: 'MONITORED_SOURCE_UNCONFIGURED',
        message: 'Monitored source persistence adapter is unavailable.',
      });
    }

    const signingKey = getFileRegistrySigningKey();
    if (!signingKey) {
      return res.status(503).json({
        error: 'SECURITY_CONFIG_UNAVAILABLE',
        code: 'SECURITY_CONFIG_UNAVAILABLE',
        message: 'Cursor signing key configuration is missing or unavailable.',
      });
    }

    try {
      const userId = req.user?.uid;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
      }
      const userEmail = (req.user?.email || '').toLowerCase();
      const folderIdParam = req.params.id;

      // 1. Validate limit (defaults to 25, min 1, max 100, no silent clamping)
      let limit = 25;
      if (req.query.limit !== undefined) {
        const rawLimit = String(req.query.limit).trim();
        const parsed = Number(rawLimit);
        if (!/^-?\d+$/.test(rawLimit) || !Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
          return res.status(400).json({
            error: 'INVALID_PAGE_SIZE',
            code: 'INVALID_PAGE_SIZE',
            message: 'Parameter "limit" must be an integer between 1 and 100.',
          });
        }
        limit = parsed;
      }

      // 2. Validate status filter against actual MonitoredSourceDiscoveryStatus enum
      let statusFilter: MonitoredSourceDiscoveryStatus | undefined;
      if (typeof req.query.status === 'string' && req.query.status.trim().length > 0) {
        const cleanStatus = req.query.status.trim();
        if (!ALLOWED_DISCOVERY_STATUSES.has(cleanStatus)) {
          return res.status(400).json({
            error: 'INVALID_STATUS',
            code: 'INVALID_STATUS',
            message: `Invalid status "${cleanStatus}". Allowed values: ${Array.from(ALLOWED_DISCOVERY_STATUSES).join(', ')}.`,
          });
        }
        statusFilter = cleanStatus as MonitoredSourceDiscoveryStatus;
      }

      // 3. Validate and sanitize filterFileName (page-local filter)
      let filterFileName: string | undefined;
      if (typeof req.query.filterFileName === 'string' && req.query.filterFileName.length > 0) {
        if (req.query.filterFileName.length > 128) {
          return res.status(400).json({
            error: 'INVALID_FILTER_FILENAME',
            code: 'INVALID_FILTER_FILENAME',
            message: 'Parameter "filterFileName" exceeds maximum length of 128 characters.',
          });
        }
        if (/[\x00-\x1F\x7F]/.test(req.query.filterFileName)) {
          return res.status(400).json({
            error: 'INVALID_FILTER_FILENAME',
            code: 'INVALID_FILTER_FILENAME',
            message: 'Parameter "filterFileName" contains invalid control characters.',
          });
        }
        filterFileName = req.query.filterFileName;
      }

      // 4. Authoritative Source & Tenant Authorization Check (zero discovery reads before auth succeeds)
      const source = await persistence.getSource(folderIdParam);
      if (!source || (source.sourceType !== 'google_drive' && (source as any).provider !== 'google_drive')) {
        return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' });
      }

      // Determine requested workspace context selector
      const rawWorkspaceSelector = req.query.workspaceId ?? req.query.organizationId ?? req.query.orgId;
      const explicitWorkspace =
        typeof rawWorkspaceSelector === 'string' && rawWorkspaceSelector.trim().length > 0
          ? rawWorkspaceSelector.trim()
          : null;

      let workspaceContext: string;

      if (source.organizationId !== null) {
        // Source belongs to an organization
        if (explicitWorkspace !== null && explicitWorkspace !== source.organizationId) {
          // Caller explicitly supplied a conflicting workspace/org selector -> existence masking
          return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' });
        }

        // Check if caller has any membership affiliation with source.organizationId
        // to preserve existence masking against foreign tenant probes (Test 9).
        let hasAffiliation = false;
        if (db) {
          const orgSnap = await db.collection('organizations').doc(source.organizationId).get();
          if (orgSnap.exists) {
            const orgData = orgSnap.data() || {};
            if (orgData.ownerId === userId) {
              hasAffiliation = true;
            }
          }
          if (!hasAffiliation) {
            const memberCheckSnap = await db
              .collection('orgMembers')
              .where('orgId', '==', source.organizationId)
              .where('userId', '==', userId)
              .limit(1)
              .get();
            if (!memberCheckSnap.empty) {
              hasAffiliation = true;
            } else if (userEmail) {
              const emailCheckSnap = await db
                .collection('orgMembers')
                .where('orgId', '==', source.organizationId)
                .where('email', '==', userEmail)
                .limit(1)
                .get();
              if (!emailCheckSnap.empty) {
                hasAffiliation = true;
              }
            }
          }
        }

        if (!hasAffiliation) {
          // Foreign tenant caller: existence masking
          return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' });
        }

        // Always revalidate membership against the source's actual organization
        const membership = await revalidateOrgMembership({
          db,
          userEmail,
          organizationId: source.organizationId,
          sessionUser: req.user,
          checkOrgFn,
        });

        if (!membership.hasAccess) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            code: 'MEMBERSHIP_INACTIVE',
            message: membership.error || 'Active organization membership required.',
          });
        }

        const isPrivileged = ['owner', 'org_admin'].includes(membership.role || '');
        if (source.userId !== userId && !isPrivileged) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            code: 'FORBIDDEN',
            message: 'Insufficient permissions to view this folder.',
          });
        }

        workspaceContext = `org:${source.organizationId}`;
      } else {
        // Source is personal
        // 1. Require the source owner
        if (source.userId !== userId) {
          return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' });
        }
        // 2. Reject an explicitly supplied organization/workspace selector that does not represent personal workspace
        if (explicitWorkspace !== null && explicitWorkspace !== 'personal') {
          return res.status(404).json({ error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' });
        }

        workspaceContext = `user:${userId}`;
      }

      // 5. Cursor Verification (HMAC-bound)
      let seekCursor: { updatedAt: string; id: string } | undefined;
      if (req.query.cursor !== undefined) {
        const rawCursor = String(req.query.cursor).trim();
        if (!rawCursor) {
          return res.status(400).json({
            error: 'INVALID_CURSOR',
            code: 'INVALID_CURSOR',
            message: 'Pagination cursor cannot be empty.',
          });
        }

        const cursorResult = verifyAndParseFileRegistryCursor({
          rawCursor,
          expectedSourceId: source.id,
          expectedStatusFilter: statusFilter,
          expectedFilterFileName: filterFileName,
          expectedWorkspaceContext: workspaceContext,
          signingKey,
        });

        if (!cursorResult.valid) {
          return res.status(400).json({
            error: 'INVALID_CURSOR',
            code: 'INVALID_CURSOR',
            message: cursorResult.error || 'Invalid cursor.',
          });
        }
        seekCursor = cursorResult.seek;
      }

      // 6. Query Discoveries from Firestore
      let discoveriesQuery: any = db
        .collection('monitoredSourceDiscoveries')
        .where('sourceId', '==', source.id);

      if (statusFilter) {
        discoveriesQuery = discoveriesQuery.where('status', '==', statusFilter);
      }

      discoveriesQuery = discoveriesQuery.orderBy('updatedAt', 'asc').orderBy('__name__', 'asc');

      if (seekCursor) {
        discoveriesQuery = discoveriesQuery.startAfter(seekCursor.updatedAt, seekCursor.id);
      }

      const discoveriesSnap = await discoveriesQuery.limit(limit + 1).get();
      const rawDiscoveries: MonitoredSourceDiscoveryRecord[] = discoveriesSnap.docs.map(
        (doc: any) => {
          const data = doc.data() || {};
          return { ...data, id: doc.id };
        }
      );

      let hasMore = false;
      let nextCursor: string | null = null;
      let candidateBatch: MonitoredSourceDiscoveryRecord[] = [];

      if (rawDiscoveries.length > limit) {
        hasMore = true;
        candidateBatch = rawDiscoveries.slice(0, limit);
        const finalCandidate = candidateBatch[candidateBatch.length - 1];
        nextCursor = createFileRegistryCursor({
          sourceId: source.id,
          statusFilter,
          filterFileName,
          workspaceContext,
          lastRecord: { updatedAt: finalCandidate.updatedAt, id: finalCandidate.id },
          signingKey,
        });
      } else {
        hasMore = false;
        nextCursor = null;
        candidateBatch = rawDiscoveries;
      }

      // 7. Page-Local Filtering by Filename (filterFileName)
      let filteredCandidates = candidateBatch;
      if (filterFileName && filterFileName.trim().length > 0) {
        const cleanSub = filterFileName.trim().toLowerCase();
        filteredCandidates = candidateBatch.filter((d) =>
          (d.fileName || '').toLowerCase().includes(cleanSub)
        );
      }

      // 8. Batch Read Associated Recordings (strictly bounded by limit)
      const recordingIds = Array.from(
        new Set(
          filteredCandidates
            .map((d: any) => d.recordingId || d.canonicalRecordingId)
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        )
      );

      const recordingsMap = new Map<string, any>();
      if (recordingIds.length > 0 && db) {
        try {
          const refs = recordingIds.map((id) => db.collection('recordings').doc(id));
          let snapshots: any[] = [];
          if (typeof db.getAll === 'function') {
            snapshots = await db.getAll(...refs);
          } else {
            snapshots = await Promise.all(refs.map((r: any) => r.get()));
          }
          for (const snap of snapshots) {
            if (snap && snap.exists) {
              recordingsMap.set(snap.id, snap.data());
            }
          }
        } catch (recErr) {
          console.warn('[FileRegistry] Batch recording lookup error:', recErr);
        }
      }

      // 8b. Batch Read Transcript Versions for Completed Discoveries
      const versionMetaMap = new Map<string, any>();
      if (db) {
        try {
          const versionRefs: Array<{ recId: string; ver: number; ref: any }> = [];
          for (const d of filteredCandidates) {
            if (d.status === 'completed') {
              const recId = d.canonicalRecordingId || (d as any).recordingId;
              const recData = recId ? recordingsMap.get(recId) : null;
              const ver = recData?.activeTranscriptVersion;
              if (recId && typeof ver === 'number' && ver > 0) {
                const subRef = db
                  .collection('recordings')
                  .doc(recId)
                  .collection('transcriptVersions')
                  .doc(String(ver));
                versionRefs.push({ recId, ver, ref: subRef });
              }
            }
          }

          if (versionRefs.length > 0) {
            let vSnaps: any[] = [];
            if (typeof db.getAll === 'function') {
              vSnaps = await db.getAll(...versionRefs.map((v) => v.ref));
            } else {
              vSnaps = await Promise.all(versionRefs.map((v) => v.ref.get().catch(() => null)));
            }
            for (let i = 0; i < versionRefs.length; i++) {
              const snap = vSnaps[i];
              if (snap && snap.exists) {
                const vData = typeof snap.data === 'function' ? snap.data() : snap;
                const vKey = `${versionRefs[i].recId}_v${versionRefs[i].ver}`;
                versionMetaMap.set(vKey, vData);
              }
            }
          }
        } catch (vErr) {
          console.warn('[FileRegistry] Batch transcript version lookup error:', vErr);
        }
      }

      // 9. Batch Read Import Attempts Fallback (chunked into batches of <= 30 for Firestore limit)
      const allCandidateIdentifiers = new Set<string>();
      for (const d of filteredCandidates) {
        const dAny = d as any;
        if (!dAny.contentHash) {
          if (typeof dAny.driveFileId === 'string' && dAny.driveFileId.trim().length > 0) {
            allCandidateIdentifiers.add(dAny.driveFileId.trim());
          }
          if (typeof d.providerArtifactId === 'string' && d.providerArtifactId.trim().length > 0) {
            allCandidateIdentifiers.add(d.providerArtifactId.trim());
          }
        }
      }

      const attemptsByFileId = new Map<string, string>();
      if (allCandidateIdentifiers.size > 0 && db) {
        try {
          const uniqueFileIds = Array.from(allCandidateIdentifiers);
          const BATCH_SIZE = 30;
          const batches: string[][] = [];
          for (let i = 0; i < uniqueFileIds.length; i += BATCH_SIZE) {
            batches.push(uniqueFileIds.slice(i, i + BATCH_SIZE));
          }

          const snapshotPromises: Promise<any>[] = [];
          for (const batch of batches) {
            snapshotPromises.push(
              db
                .collection('monitoredSourceImportAttempts')
                .where('sourceId', '==', source.id)
                .where('driveFileId', 'in', batch)
                .get()
                .catch(() => ({ docs: [] })),
              db
                .collection('monitoredSourceImportAttempts')
                .where('sourceId', '==', source.id)
                .where('providerArtifactId', 'in', batch)
                .get()
                .catch(() => ({ docs: [] }))
            );
          }

          const snapshots = await Promise.all(snapshotPromises);
          for (const snap of snapshots) {
            for (const doc of snap.docs) {
              const data = doc.data();
              if (!data || data.sourceId !== source.id) continue;
              const hash =
                typeof data.contentHash === 'string' && data.contentHash.trim().length > 0
                  ? data.contentHash.trim()
                  : typeof data.audioHash === 'string' && data.audioHash.trim().length > 0
                    ? data.audioHash.trim()
                    : null;
              if (!hash) continue;

              // When an import attempt contains both identifiers, associate its hash with both
              if (typeof data.driveFileId === 'string' && data.driveFileId.trim().length > 0) {
                const k = data.driveFileId.trim();
                if (!attemptsByFileId.has(k)) {
                  attemptsByFileId.set(k, hash);
                }
              }
              if (typeof data.providerArtifactId === 'string' && data.providerArtifactId.trim().length > 0) {
                const k = data.providerArtifactId.trim();
                if (!attemptsByFileId.has(k)) {
                  attemptsByFileId.set(k, hash);
                }
              }
            }
          }
        } catch (attErr) {
          console.warn('[FileRegistry] Attempt fallback lookup error:', attErr);
        }
      }

      // 10. Format and Project Response Files
      const projectedFiles = await Promise.all(
        filteredCandidates.map(async (d: any) => {
          const driveFileId = d.driveFileId || d.providerArtifactId || '';
          const recId = d.recordingId || d.canonicalRecordingId || null;

          let resolvedHash =
            typeof d.contentHash === 'string' && d.contentHash.trim().length > 0
              ? d.contentHash.trim()
              : null;

          if (!resolvedHash) {
            const lookupKeys = [d.driveFileId, d.providerArtifactId].filter(
              (k): k is string => typeof k === 'string' && k.trim().length > 0
            );
            for (const k of lookupKeys) {
              const found = attemptsByFileId.get(k.trim());
              if (found) {
                resolvedHash = found;
                break;
              }
            }
          }

          let recordingInfo: {
            id: string | null;
            status: string | null;
            contentHash: string | null;
            date: string | null;
            speakers: string[];
            speakerMap: Record<string, string>;
            keywordCount: number;
            topKeywords: string[];
            hasSummary: boolean;
            hasTranscript: boolean;
            transcriptVersion?: number | null;
            intelligenceIndexedAt?: string | null;
            intelligenceIndexStatus?: string | null;
            error?: string | null;
          } | null = null;

          const recData = recId ? recordingsMap.get(recId) : null;
          const activeVer = recData?.activeTranscriptVersion;

          if (recId) {
            if (recData) {
              const safeStatus =
                typeof recData.status === 'string' && recData.status.trim().length > 0
                  ? recData.status.trim()
                  : null;
              const safeContentHash =
                typeof recData.contentHash === 'string' && recData.contentHash.trim().length > 0
                  ? recData.contentHash.trim()
                  : null;
              const safeDate =
                typeof recData.date === 'string' && recData.date.trim().length > 0
                  ? recData.date.trim()
                  : null;
              const safeSpeakers = Array.isArray(recData.speakers)
                ? recData.speakers.filter((s: any): s is string => typeof s === 'string')
                : [];

              let safeSpeakerMap: Record<string, string> = {};
              if (
                recData.speakerMap &&
                typeof recData.speakerMap === 'object' &&
                !Array.isArray(recData.speakerMap)
              ) {
                const validMap: Record<string, string> = {};
                for (const [k, v] of Object.entries(recData.speakerMap)) {
                  if (typeof v === 'string') {
                    validMap[k] = v;
                  }
                }
                safeSpeakerMap = validMap;
              }

              const hasAuthoritativeKeywords = hasValidRecordingKeywordProvenance({
                keywordIntelligence: recData.keywordIntelligence,
                keywordAnalysisStatus: recData.keywordAnalysisStatus,
                activeTranscriptVersion: recData.activeTranscriptVersion,
                contentHash: recData.contentHash,
              });

              let safeKeywordCount = 0;
              const rawUnique = hasAuthoritativeKeywords
                ? recData.keywordIntelligence?.totalUniqueKeywords
                : undefined;
              if (
                typeof rawUnique === 'number' &&
                Number.isFinite(rawUnique) &&
                Number.isInteger(rawUnique) &&
                rawUnique >= 0
              ) {
                safeKeywordCount = rawUnique;
              }

              let safeTopKeywords: string[] = [];
              if (
                hasAuthoritativeKeywords &&
                Array.isArray(recData.keywordIntelligence?.keywords)
              ) {
                safeTopKeywords = recData.keywordIntelligence.keywords
                  .map((k: any) => {
                    if (typeof k === 'string') return k.trim();
                    if (k && typeof k.keyword === 'string') return k.keyword.trim();
                    return '';
                  })
                  .filter((s: string) => s.length > 0)
                  .slice(0, 5);
              }

              const hasSummary = Boolean(
                recData.hasSummary === true ||
                recData.hasSummary === 'true' ||
                (recData.summary &&
                  (typeof recData.summary === 'object' ||
                    (typeof recData.summary === 'string' && recData.summary.trim().length > 0)))
              );
              const hasTranscript = Boolean(
                recData.hasTranscript === true ||
                recData.hasTranscript === 'true' ||
                (Array.isArray(recData.transcript) && recData.transcript.length > 0) ||
                (typeof recData.transcriptText === 'string' && recData.transcriptText.trim().length > 0)
              );

              recordingInfo = {
                id: recId,
                status: safeStatus,
                contentHash: safeContentHash,
                date: safeDate,
                speakers: safeSpeakers,
                speakerMap: safeSpeakerMap,
                keywordCount: safeKeywordCount,
                topKeywords: safeTopKeywords,
                hasSummary,
                hasTranscript,
              };
            } else {
              recordingInfo = {
                id: recId,
                status: 'missing',
                contentHash: null,
                date: null,
                speakers: [],
                speakerMap: {},
                keywordCount: 0,
                topKeywords: [],
                hasSummary: false,
                hasTranscript: false,
                error: 'Associated recording record not found',
              };
            }
          } else {
            recordingInfo = null;
          }

          let effectiveStatus = d.status;
          let effectiveError = d.error || d.lastError || null;

          // Section 8: Strict Shared Verifier for Historical Records
          if (d.status === 'completed') {
            const recData = recId ? recordingsMap.get(recId) : null;
            const activeVer = recData?.activeTranscriptVersion;
            const vMeta = recId && activeVer ? versionMetaMap.get(`${recId}_v${activeVer}`) : null;

            if (!recId || !recData || !recordingInfo || recordingInfo.status === 'missing') {
              effectiveStatus = 'failed';
              effectiveError = 'HISTORICAL_VALIDATION_FAILED: Linked recording not found';
            } else if (!resolvedHash) {
              effectiveStatus = 'failed';
              effectiveError = 'HISTORICAL_VALIDATION_FAILED: Missing independent content hash';
            } else {
              try {
                const gateRes = await verifyTranscriptPublicationGate({
                  recordingId: recId,
                  expectedTenant:
                    recData?.organizationId !== undefined || recData?.userId !== undefined
                      ? {
                          organizationId: source.organizationId,
                          userId: source.userId,
                        }
                      : undefined,
                  expectedSourceId: source.id,
                  expectedProviderArtifactId: d.providerArtifactId,
                  expectedVersion: typeof activeVer === 'number' ? activeVer : undefined,
                  expectedJobId: vMeta?.jobId || recData?.jobId,
                  expectedTranscriptionAttemptId: vMeta?.transcriptionAttemptId || recData?.transcriptionAttemptId,
                  expectedContentHash: resolvedHash,
                  db,
                });

                if (!gateRes.satisfied) {
                  effectiveStatus = 'failed';
                  effectiveError = `HISTORICAL_VALIDATION_FAILED: ${gateRes.reason || 'Publication gate failed'}`;
                }
              } catch (gateErr: any) {
                effectiveStatus = 'failed';
                effectiveError = 'HISTORICAL_VALIDATION_FAILED: Verification query error';
              }
            }
          }

          return {
            id: d.id,
            sourceId: source.id,
            driveFileId,
            fileName: d.fileName,
            mimeType: d.mimeType || 'application/octet-stream',
            status: effectiveStatus,
            discoveredAt: d.discoveredAt,
            updatedAt: d.updatedAt,
            importedAt: d.importedAt || null,
            processedAt: d.processedAt || null,
            contentHash: resolvedHash,
            recordingId: recId,
            attemptCount: typeof d.attemptCount === 'number' ? d.attemptCount : 0,
            transcriptVersion: typeof activeVer === 'number' ? activeVer : null,
            intelligenceIndexedAt: d.status === 'completed' ? (d.updatedAt || null) : null,
            intelligenceIndexStatus: d.status === 'completed' ? 'indexed' : (d.status === 'failed' ? 'failed' : 'pending'),
            error: effectiveError,
            recording: recordingInfo,
          };
        })
      );

      let finalFiles = projectedFiles;
      if (statusFilter) {
        finalFiles = projectedFiles.filter((f: any) => f.status === statusFilter);
      }

      return res.status(200).json({
        sourceId: source.id,
        files: finalFiles,
        pagination: {
          limit,
          nextCursor,
          hasMore,
        },
      });
    } catch (err: any) {
      const sanitized = sanitizeOAuthError(err?.message || err);
      return res.status(500).json({
        error: 'FILES_LIST_FAILED',
        message: sanitized,
      });
    }
  };

  /**
   * Reusable authorization helper for folder-level endpoints.
   * Enforces existence masking against foreign tenant probes and verifies active org membership.
   */
  const authorizeFolderAccess = async (
    req: AuthenticatedRequest,
    folderIdParam: string
  ): Promise<
    | { authorized: true; source: MonitoredSourceRecord }
    | { authorized: false; status: number; body: Record<string, any> }
  > => {
    const userId = req.user?.uid;
    const userEmail = (req.user?.email || '').toLowerCase();
    if (!userId) {
      return {
        authorized: false,
        status: 401,
        body: { error: 'UNAUTHORIZED', code: 'UNAUTHORIZED', message: 'User not authenticated.' },
      };
    }

    let source: MonitoredSourceRecord | null = null;
    if (persistence) {
      source = await persistence.getSource(folderIdParam);
    } else if (db && typeof db.collection === 'function') {
      const sSnap = await db.collection('monitoredSources').doc(folderIdParam).get();
      if (sSnap && sSnap.exists) {
        source = typeof sSnap.data === 'function' ? sSnap.data() : sSnap;
      }
    } else if (db && db.docs instanceof Map) {
      source = db.docs.get(`monitoredSources/${folderIdParam}`) || null;
    }

    if (!source || (source.sourceType !== 'google_drive' && (source as any).provider !== 'google_drive')) {
      return {
        authorized: false,
        status: 404,
        body: { error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' },
      };
    }

    const rawWorkspaceSelector = req.query.workspaceId ?? req.query.organizationId ?? req.query.orgId;
    const explicitWorkspace =
      typeof rawWorkspaceSelector === 'string' && rawWorkspaceSelector.trim().length > 0
        ? rawWorkspaceSelector.trim()
        : null;

    if (source.organizationId !== null) {
      if (explicitWorkspace !== null && explicitWorkspace !== source.organizationId) {
        return {
          authorized: false,
          status: 404,
          body: { error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' },
        };
      }

      let hasAffiliation = false;
      if (db) {
        let orgData: any = null;
        if (db.docs instanceof Map) {
          orgData = db.docs.get(`organizations/${source.organizationId}`);
        } else if (typeof db.collection === 'function') {
          const orgSnap = await db.collection('organizations').doc(source.organizationId).get();
          if (orgSnap && orgSnap.exists) {
            orgData = typeof orgSnap.data === 'function' ? orgSnap.data() : orgSnap;
          }
        }
        if (orgData && orgData.ownerId === userId) {
          hasAffiliation = true;
        }

        if (!hasAffiliation) {
          if (db.docs instanceof Map) {
            for (const [p, mData] of db.docs.entries()) {
              if (p.startsWith('orgMembers/')) {
                const m = mData as any;
                if (m && m.orgId === source.organizationId && (m.userId === userId || (userEmail && m.email === userEmail))) {
                  hasAffiliation = true;
                  break;
                }
              }
            }
          } else if (typeof db.collection === 'function') {
            const memberCheckSnap = await db
              .collection('orgMembers')
              .where('orgId', '==', source.organizationId)
              .where('userId', '==', userId)
              .limit(1)
              .get();
            if (memberCheckSnap && !memberCheckSnap.empty) {
              hasAffiliation = true;
            } else if (userEmail) {
              const emailCheckSnap = await db
                .collection('orgMembers')
                .where('orgId', '==', source.organizationId)
                .where('email', '==', userEmail)
                .limit(1)
                .get();
              if (emailCheckSnap && !emailCheckSnap.empty) {
                hasAffiliation = true;
              }
            }
          }
        }
      }

      if (!hasAffiliation) {
        return {
          authorized: false,
          status: 404,
          body: { error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' },
        };
      }

      const membership = await revalidateOrgMembership({
        db,
        userEmail,
        organizationId: source.organizationId,
        sessionUser: req.user,
        checkOrgFn,
      });

      if (!membership.hasAccess) {
        return {
          authorized: false,
          status: 403,
          body: {
            error: 'FORBIDDEN',
            code: 'MEMBERSHIP_INACTIVE',
            message: membership.error || 'Active organization membership required.',
          },
        };
      }

      const isPrivileged = ['owner', 'org_admin'].includes(membership.role || '');
      if (source.userId !== userId && !isPrivileged) {
        return {
          authorized: false,
          status: 403,
          body: {
            error: 'FORBIDDEN',
            code: 'FORBIDDEN',
            message: 'Insufficient permissions to view this folder.',
          },
        };
      }
    } else {
      // Personal source
      if (source.userId !== userId) {
        return {
          authorized: false,
          status: 404,
          body: { error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' },
        };
      }
      if (explicitWorkspace !== null && explicitWorkspace !== 'personal') {
        return {
          authorized: false,
          status: 404,
          body: { error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Folder not found.' },
        };
      }
    }

    return { authorized: true, source };
  };

  /**
   * GET /api/monitored-sources/:id/analytics
   * Returns folder-wide metrics and intelligence analytics across all recordings.
   */
  const handleMonitoredSourceAnalytics = async (req: AuthenticatedRequest, res: Response) => {
    try {
      const sourceId = req.params.id;
      const auth = await authorizeFolderAccess(req, sourceId);
      if (auth.authorized === false) {
        return res.status(auth.status).json(auth.body);
      }

      const effectiveDb = req.app?.locals?.db || (persistence as any)?.db || db;
      const analytics = await getMonitoredSourceAnalytics(auth.source.id, effectiveDb);
      return res.status(200).json(analytics);
    } catch (err: any) {
      const sanitized = sanitizeOAuthError(err?.message || err);
      return res.status(500).json({ error: 'ANALYTICS_FAILED', message: sanitized });
    }
  };

  /**
   * GET /api/monitored-sources/:id/keywords
   * Returns the searchable, ranked keyword database for a monitored folder.
   */
  const handleMonitoredSourceKeywords = async (req: AuthenticatedRequest, res: Response) => {
    try {
      const sourceId = req.params.id;
      const auth = await authorizeFolderAccess(req, sourceId);
      if (auth.authorized === false) {
        return res.status(auth.status).json(auth.body);
      }

      const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : undefined;
      const minOccurrences =
        typeof req.query.minOccurrences === 'string'
          ? parseInt(req.query.minOccurrences, 10)
          : undefined;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      const search =
        typeof req.query.search === 'string'
          ? req.query.search
          : typeof req.query.q === 'string'
          ? req.query.q
          : undefined;
      const sortBy = req.query.sortBy as 'occurrences' | 'recordings' | 'alphabetical' | undefined;
      const recordingId = typeof req.query.recordingId === 'string' ? req.query.recordingId : undefined;

      const effectiveDb = req.app?.locals?.db || (persistence as any)?.db || db;
      const result = await getMonitoredSourceKeywordAnalytics(auth.source.id, effectiveDb, {
        limit,
        minOccurrences,
        cursor,
        search,
        sortBy,
        recordingId,
      });

      return res.status(200).json(result);
    } catch (err: any) {
      if (err?.code === 'INVALID_CURSOR' || err?.message?.includes('INVALID_CURSOR') || err?.message?.includes('Cursor')) {
        return res.status(400).json({ error: 'INVALID_CURSOR', code: 'INVALID_CURSOR', message: err.message });
      }
      const sanitized = sanitizeOAuthError(err?.message || err);
      return res.status(500).json({ error: 'KEYWORDS_FAILED', message: sanitized });
    }
  };

  /**
   * GET /api/monitored-sources/:id/speakers
   * Returns the meeting-specific speaker database for a monitored folder.
   */
  const handleMonitoredSourceSpeakers = async (req: AuthenticatedRequest, res: Response) => {
    try {
      const sourceId = req.params.id;
      const auth = await authorizeFolderAccess(req, sourceId);
      if (auth.authorized === false) {
        return res.status(auth.status).json(auth.body);
      }

      const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : undefined;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      const search =
        typeof req.query.search === 'string'
          ? req.query.search
          : typeof req.query.q === 'string'
          ? req.query.q
          : undefined;
      const recordingId = typeof req.query.recordingId === 'string' ? req.query.recordingId : undefined;

      const effectiveDb = req.app?.locals?.db || (persistence as any)?.db || db;
      const result = await getMonitoredSourceSpeakerAnalytics(auth.source.id, effectiveDb, {
        limit,
        cursor,
        search,
        recordingId,
      });

      return res.status(200).json(result);
    } catch (err: any) {
      if (err?.code === 'INVALID_CURSOR' || err?.message?.includes('INVALID_CURSOR') || err?.message?.includes('Cursor')) {
        return res.status(400).json({ error: 'INVALID_CURSOR', code: 'INVALID_CURSOR', message: err.message });
      }
      const sanitized = sanitizeOAuthError(err?.message || err);
      return res.status(500).json({ error: 'SPEAKERS_FAILED', message: sanitized });
    }
  };

  /**
   * GET /api/monitored-sources/:id/files
   * Canonical endpoint to list discovered files for a monitored source.
   */
  app.get(
    '/api/monitored-sources/:id/files',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceFiles
  );

  /**
   * GET /api/integrations/google-drive/folders/:id/files
   * Route parity alias for Google Drive monitored folders.
   */
  app.get(
    '/api/integrations/google-drive/folders/:id/files',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceFiles
  );

  /**
   * GET /api/monitored-sources/:id/analytics
   * Canonical endpoint for folder-wide metrics and intelligence analytics.
   */
  app.get(
    '/api/monitored-sources/:id/analytics',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceAnalytics
  );

  /**
   * GET /api/integrations/google-drive/folders/:id/analytics
   * Parity alias for folder analytics.
   */
  app.get(
    '/api/integrations/google-drive/folders/:id/analytics',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceAnalytics
  );

  /**
   * GET /api/monitored-sources/:id/keywords
   * Canonical endpoint for cross-meeting keyword database and analytics.
   */
  app.get(
    '/api/monitored-sources/:id/keywords',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceKeywords
  );

  /**
   * GET /api/integrations/google-drive/folders/:id/keywords
   * Parity alias for keyword database.
   */
  app.get(
    '/api/integrations/google-drive/folders/:id/keywords',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceKeywords
  );

  /**
   * GET /api/monitored-sources/:id/speakers
   * Canonical endpoint for meeting speaker database.
   */
  app.get(
    '/api/monitored-sources/:id/speakers',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceSpeakers
  );

  /**
   * GET /api/integrations/google-drive/folders/:id/speakers
   * Parity alias for speaker database.
   */
  app.get(
    '/api/integrations/google-drive/folders/:id/speakers',
    requireAuth,\n    requirePaidIntegration,
    handleMonitoredSourceSpeakers
  );

  /**
   * POST /api/integrations/google-drive/folders/:id/pause
   * Pauses automated monitoring for a folder.
   */
  app.post(
    '/api/integrations/google-drive/folders/:id/pause',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!persistence) {
        return res.status(503).json({
          error: 'MONITORED_SOURCE_UNCONFIGURED',
          message: 'Monitored source persistence adapter is unavailable.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const folderIdParam = req.params.id;

        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined;
        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        let pauseResult!: {
          source: MonitoredSourceRecord;
          alreadyPaused: boolean;
        };

        await persistence.runTransaction(async (tx) => {
          const source = await tx.getSource(folderIdParam);
          if (!source || source.sourceType !== 'google_drive') {
            const err: any = new Error('Folder not found.');
            err.code = 'NOT_FOUND';
            err.statusCode = 404;
            throw err;
          }

          // Strict tenant isolation and existence masking
          if (targetOrgId !== null) {
            if (source.organizationId !== targetOrgId) {
              const err: any = new Error('Folder not found.');
              err.code = 'NOT_FOUND';
              err.statusCode = 404;
              throw err;
            }
            if (source.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
              const err: any = new Error('You do not have permission to pause this folder.');
              err.code = 'FORBIDDEN';
              err.statusCode = 403;
              throw err;
            }
          } else {
            if (source.organizationId !== null || source.userId !== userId) {
              const err: any = new Error('Folder not found.');
              err.code = 'NOT_FOUND';
              err.statusCode = 404;
              throw err;
            }
          }

          if (source.status === 'disconnected') {
            const err: any = new Error('Cannot pause a deactivated or deleted folder.');
            err.code = 'INVALID_STATE';
            err.statusCode = 400;
            throw err;
          }

          // Idempotent: already paused
          if (source.status === 'paused') {
            pauseResult = { source, alreadyPaused: true };
            return;
          }

          // Complete all reads before writes (Firestore read-before-write ordering)
          const schedule = await tx.getSchedule(source.id);

          const nowIso = new Date().toISOString();
          const nextVersion = (source.version || 1) + 1;
          const updatedSource: MonitoredSourceRecord = {
            ...source,
            status: 'paused',
            updatedAt: nowIso,
            version: nextVersion,
            lastTransition: {
              action: 'google_drive_folder_paused',
              actorUserId: userId,
              actorEmail: userEmail || 'unknown',
              timestamp: nowIso,
              transitionVersion: nextVersion,
              credentialRef: source.credentialRef,
            },
          };

          const updatedSchedule: SourceSyncScheduleRecord = schedule
            ? {
              ...schedule,
              status: 'paused',
              updatedAt: nowIso,
              version: (schedule.version || 1) + 1,
            }
            : {
              id: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              status: 'paused',
              nextSyncAt: nowIso,
              activeDispatchId: null,
              dispatchClaimOwner: null,
              dispatchClaimExpiresAt: null,
              dispatchFencingToken: 1,
              version: 1,
              updatedAt: nowIso,
            };

          // Queue writes only after all reads have completed
          await tx.saveSource(updatedSource);
          await tx.saveSchedule(updatedSchedule);

          pauseResult = { source: updatedSource, alreadyPaused: false };
        });

        if (recordOrgAuditEvent && db && targetOrgId) {
          const auditLogId = `audit_folder_pause_${pauseResult.source.id}_${pauseResult.source.version}`;
          let needsAudit = !pauseResult.alreadyPaused;
          if (pauseResult.alreadyPaused) {
            const auditDocRef = typeof db.collection === 'function'
              ? db.collection('organizations').doc(targetOrgId).collection('auditLogs').doc(auditLogId)
              : null;
            const auditSnap = auditDocRef && typeof auditDocRef.get === 'function' ? await auditDocRef.get() : null;
            if (!auditSnap || !auditSnap.exists) {
              needsAudit = true;
            }
          }

          if (needsAudit) {
            const originalActorUserId = pauseResult.source.lastTransition?.actorUserId || pauseResult.source.userId || userId;
            const originalActorEmail = pauseResult.source.lastTransition?.actorEmail || userEmail || 'unknown';
            const originalAction = pauseResult.source.lastTransition?.action || 'google_drive_folder_paused';

            await recordOrgAuditEvent(db, {
              id: auditLogId,
              organizationId: targetOrgId,
              actorUserId: originalActorUserId,
              actorEmail: originalActorEmail,
              action: originalAction,
              details: `Google Drive folder "${pauseResult.source.displayName}" (${pauseResult.source.folderId}) was paused.`,
              metadata: {
                sourceId: pauseResult.source.id,
                folderId: pauseResult.source.folderId,
                pausedBy: originalActorUserId,
                ...(userId !== originalActorUserId ? { retriedBy: userId } : {}),
              },
            });
          }
        }

        return res.status(200).json({
          success: true,
          status: 'paused',
          id: pauseResult.source.id,
          ...(pauseResult.alreadyPaused ? { message: 'Folder is already paused.' } : {}),
        });
      } catch (err: any) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({
            error: err.code || 'ERROR',
            message: err.message,
          });
        }
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'FOLDER_PAUSE_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * POST /api/integrations/google-drive/folders/:id/resume
   * Resumes automated monitoring for a paused folder.
   */
  app.post(
    '/api/integrations/google-drive/folders/:id/resume',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!persistence || !credentialStore) {
        return res.status(503).json({
          error: 'MONITORED_SOURCE_UNCONFIGURED',
          message: 'Monitored source persistence adapter or credential store is unavailable.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const folderIdParam = req.params.id;

        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined;
        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        let resumeResult!: {
          source: MonitoredSourceRecord;
          alreadyActive: boolean;
          credId: string;
        };

        await persistence.runTransaction(async (tx) => {
          const source = await tx.getSource(folderIdParam);
          if (!source || source.sourceType !== 'google_drive') {
            const err: any = new Error('Folder not found.');
            err.code = 'NOT_FOUND';
            err.statusCode = 404;
            throw err;
          }

          // Strict tenant isolation and existence masking
          if (targetOrgId !== null) {
            if (source.organizationId !== targetOrgId) {
              const err: any = new Error('Folder not found.');
              err.code = 'NOT_FOUND';
              err.statusCode = 404;
              throw err;
            }
            if (source.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
              const err: any = new Error('You do not have permission to resume this folder.');
              err.code = 'FORBIDDEN';
              err.statusCode = 403;
              throw err;
            }
          } else {
            if (source.organizationId !== null || source.userId !== userId) {
              const err: any = new Error('Folder not found.');
              err.code = 'NOT_FOUND';
              err.statusCode = 404;
              throw err;
            }
          }

          if (source.status === 'disconnected') {
            const err: any = new Error('Cannot resume a deactivated or deleted folder.');
            err.code = 'INVALID_STATE';
            err.statusCode = 400;
            throw err;
          }

          // Revalidate that the bound credential exists, belongs to tenant, and is active
          const credRef = source.credentialRef;
          if (!credRef) {
            const err: any = new Error('Cannot resume folder: No associated credential reference exists on the folder.');
            err.code = 'CREDENTIAL_MISSING';
            err.statusCode = 400;
            throw err;
          }

          // Unconditional transactional credential read (fails closed if unavailable, no fallback)
          if (typeof tx.getCredential !== 'function') {
            const err: any = new Error('Transactional credential access is unavailable.');
            err.code = 'TRANSACTIONAL_CREDENTIAL_UNAVAILABLE';
            err.statusCode = 500;
            throw err;
          }

          const cred = await tx.getCredential(credRef);
          if (!cred || cred.status !== 'active') {
            const err: any = new Error(`Cannot resume folder: Bound Google Drive credential is ${cred ? cred.status : 'missing'}. Re-authorization required.`);
            err.code = 'CREDENTIAL_INACTIVE';
            err.statusCode = 400;
            throw err;
          }

          if (cred.organizationId !== source.organizationId) {
            const err: any = new Error('Cannot resume folder: Bound credential belongs to a different tenant.');
            err.code = 'CREDENTIAL_TENANT_MISMATCH';
            err.statusCode = 400;
            throw err;
          }

          // Idempotent: already active
          if (source.status === 'active') {
            resumeResult = { source, alreadyActive: true, credId: cred.id };
            return;
          }

          // Complete all reads before writes (Firestore read-before-write ordering)
          const schedule = await tx.getSchedule(source.id);

          const nowIso = new Date().toISOString();
          const nextVersion = (source.version || 1) + 1;
          const updatedSource: MonitoredSourceRecord = {
            ...source,
            status: 'active',
            errorMessage: null,
            updatedAt: nowIso,
            version: nextVersion,
            lastTransition: {
              action: 'google_drive_folder_resumed',
              actorUserId: userId,
              actorEmail: userEmail || 'unknown',
              timestamp: nowIso,
              transitionVersion: nextVersion,
              credentialRef: cred.id,
            },
          };

          const updatedSchedule: SourceSyncScheduleRecord = schedule
            ? {
              ...schedule,
              status: 'active',
              nextSyncAt: nowIso,
              updatedAt: nowIso,
              version: (schedule.version || 1) + 1,
            }
            : {
              id: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              status: 'active',
              nextSyncAt: nowIso,
              activeDispatchId: null,
              dispatchClaimOwner: null,
              dispatchClaimExpiresAt: null,
              dispatchFencingToken: 1,
              version: 1,
              updatedAt: nowIso,
            };

          // Queue writes only after all reads have completed
          await tx.saveSource(updatedSource);
          await tx.saveSchedule(updatedSchedule);

          resumeResult = { source: updatedSource, alreadyActive: false, credId: cred.id };
        });

        if (recordOrgAuditEvent && db && targetOrgId) {
          const auditLogId = `audit_folder_resume_${resumeResult.source.id}_${resumeResult.source.version}`;
          let needsAudit = !resumeResult.alreadyActive;
          if (resumeResult.alreadyActive) {
            const auditDocRef = typeof db.collection === 'function'
              ? db.collection('organizations').doc(targetOrgId).collection('auditLogs').doc(auditLogId)
              : null;
            const auditSnap = auditDocRef && typeof auditDocRef.get === 'function' ? await auditDocRef.get() : null;
            if (!auditSnap || !auditSnap.exists) {
              needsAudit = true;
            }
          }

          if (needsAudit) {
            const originalActorUserId = resumeResult.source.lastTransition?.actorUserId || resumeResult.source.userId || userId;
            const originalActorEmail = resumeResult.source.lastTransition?.actorEmail || userEmail || 'unknown';
            const originalAction = resumeResult.source.lastTransition?.action || 'google_drive_folder_resumed';

            await recordOrgAuditEvent(db, {
              id: auditLogId,
              organizationId: targetOrgId,
              actorUserId: originalActorUserId,
              actorEmail: originalActorEmail,
              action: originalAction,
              details: `Google Drive folder "${resumeResult.source.displayName}" (${resumeResult.source.folderId}) was resumed.`,
              metadata: {
                sourceId: resumeResult.source.id,
                folderId: resumeResult.source.folderId,
                resumedBy: originalActorUserId,
                credentialRef: resumeResult.credId,
                ...(userId !== originalActorUserId ? { retriedBy: userId } : {}),
              },
            });
          }
        }

        return res.status(200).json({
          success: true,
          status: 'active',
          id: resumeResult.source.id,
          ...(resumeResult.alreadyActive ? { message: 'Folder is already active.' } : {}),
        });
      } catch (err: any) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({
            error: err.code || 'ERROR',
            message: err.message,
          });
        }
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'FOLDER_RESUME_FAILED',
          message: sanitized,
        });
      }
    }
  );

  /**
   * DELETE /api/integrations/google-drive/folders/:id
   * Deactivates/deletes a monitored folder safely.
   */
  app.delete(
    '/api/integrations/google-drive/folders/:id',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!persistence) {
        return res.status(503).json({
          error: 'MONITORED_SOURCE_UNCONFIGURED',
          message: 'Monitored source persistence adapter is unavailable.',
        });
      }

      try {
        const userId = req.user?.uid;
        if (!userId) {
          return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
        }
        const userEmail = (req.user?.email || '').toLowerCase();
        const folderIdParam = req.params.id;

        const rawOrgId = req.query.organizationId ?? req.query.orgId;
        const targetOrgId =
          typeof rawOrgId === 'string' && rawOrgId.trim()
            ? rawOrgId.trim()
            : (req.user?.orgId || null);

        let membershipRole: string | undefined;
        if (targetOrgId !== null) {
          const membership = await revalidateOrgMembership({
            db,
            userEmail,
            organizationId: targetOrgId,
            sessionUser: req.user,
            checkOrgFn,
          });
          if (!membership.hasAccess) {
            return res.status(403).json({
              error: 'FORBIDDEN',
              message: membership.error || 'Active organization membership is required.',
            });
          }
          membershipRole = membership.role;
        }

        let deleteResult!: {
          source: MonitoredSourceRecord;
          alreadyDisconnected: boolean;
        };

        await persistence.runTransaction(async (tx) => {
          const source = await tx.getSource(folderIdParam);
          if (!source || source.sourceType !== 'google_drive') {
            const err: any = new Error('Folder not found.');
            err.code = 'NOT_FOUND';
            err.statusCode = 404;
            throw err;
          }

          // Strict tenant isolation and existence masking
          if (targetOrgId !== null) {
            if (source.organizationId !== targetOrgId) {
              const err: any = new Error('Folder not found.');
              err.code = 'NOT_FOUND';
              err.statusCode = 404;
              throw err;
            }
            if (source.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
              const err: any = new Error('You do not have permission to delete this folder.');
              err.code = 'FORBIDDEN';
              err.statusCode = 403;
              throw err;
            }
          } else {
            if (source.organizationId !== null || source.userId !== userId) {
              const err: any = new Error('Folder not found.');
              err.code = 'NOT_FOUND';
              err.statusCode = 404;
              throw err;
            }
          }

          // Idempotent: already disconnected
          if (source.status === 'disconnected') {
            deleteResult = { source, alreadyDisconnected: true };
            return;
          }

          // Complete all reads before writes (Firestore read-before-write ordering)
          const schedule = await tx.getSchedule(source.id);

          const nowIso = new Date().toISOString();
          const nextVersion = (source.version || 1) + 1;
          const updatedSource: MonitoredSourceRecord = {
            ...source,
            status: 'disconnected',
            updatedAt: nowIso,
            version: nextVersion,
            lastTransition: {
              action: 'google_drive_folder_deleted',
              actorUserId: userId,
              actorEmail: userEmail || 'unknown',
              timestamp: nowIso,
              transitionVersion: nextVersion,
              credentialRef: source.credentialRef,
            },
          };

          const updatedSchedule: SourceSyncScheduleRecord = schedule
            ? {
              ...schedule,
              status: 'disabled',
              activeDispatchId: null,
              dispatchClaimOwner: null,
              dispatchClaimExpiresAt: null,
              dispatchFencingToken: (schedule.dispatchFencingToken || 0) + 1,
              updatedAt: nowIso,
              version: (schedule.version || 1) + 1,
            }
            : {
              id: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              status: 'disabled',
              nextSyncAt: nowIso,
              activeDispatchId: null,
              dispatchClaimOwner: null,
              dispatchClaimExpiresAt: null,
              dispatchFencingToken: 1,
              version: 1,
              updatedAt: nowIso,
            };

          // Queue writes only after all reads have completed
          await tx.saveSource(updatedSource);
          await tx.saveSchedule(updatedSchedule);

          deleteResult = { source: updatedSource, alreadyDisconnected: false };
        });

        if (recordOrgAuditEvent && db && targetOrgId) {
          const auditLogId = `audit_folder_delete_${deleteResult.source.id}_${deleteResult.source.version}`;
          let needsAudit = !deleteResult.alreadyDisconnected;
          if (deleteResult.alreadyDisconnected) {
            const auditDocRef = typeof db.collection === 'function'
              ? db.collection('organizations').doc(targetOrgId).collection('auditLogs').doc(auditLogId)
              : null;
            const auditSnap = auditDocRef && typeof auditDocRef.get === 'function' ? await auditDocRef.get() : null;
            if (!auditSnap || !auditSnap.exists) {
              needsAudit = true;
            }
          }

          if (needsAudit) {
            const originalActorUserId = deleteResult.source.lastTransition?.actorUserId || deleteResult.source.userId || userId;
            const originalActorEmail = deleteResult.source.lastTransition?.actorEmail || userEmail || 'unknown';
            const originalAction = deleteResult.source.lastTransition?.action || 'google_drive_folder_deleted';

            await recordOrgAuditEvent(db, {
              id: auditLogId,
              organizationId: targetOrgId,
              actorUserId: originalActorUserId,
              actorEmail: originalActorEmail,
              action: originalAction,
              details: `Google Drive folder "${deleteResult.source.displayName}" (${deleteResult.source.folderId}) was deactivated.`,
              metadata: {
                sourceId: deleteResult.source.id,
                folderId: deleteResult.source.folderId,
                deletedBy: originalActorUserId,
                ...(userId !== originalActorUserId ? { retriedBy: userId } : {}),
              },
            });
          }
        }

        return res.status(200).json({
          success: true,
          status: 'disconnected',
          id: deleteResult.source.id,
          ...(deleteResult.alreadyDisconnected ? { message: 'Folder is already deactivated.' } : {}),
        });
      } catch (err: any) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({
            error: err.code || 'ERROR',
            message: err.message,
          });
        }
        const sanitized = sanitizeOAuthError(err?.message || err);
        return res.status(500).json({
          error: 'FOLDER_DELETE_FAILED',
          message: sanitized,
        });
      }
    }
  );

  // ==========================================================================
  // Remote Google Drive Folder Browser Endpoints (Read-Only, Pre-Registration)
  // ==========================================================================

  /**
   * Authorizes a remote Google Drive browse request:
   * - Requires active credentialStore and driveClient (503 fail-closed otherwise).
   * - Validates workspaceScope ('personal' | 'organization') and organizationId.
   * - Revalidates active organization membership via revalidateOrgMembership().
   * - Enforces strict credential ownership via credentialStore.getByIdForOwner()
   *   (even org owners/admins cannot browse another member's private Drive).
   * - Never relies on in-memory token cache for authorization.
   */
  const authorizeRemoteBrowseRequest = async (
    req: AuthenticatedRequest,
    res: Response
  ): Promise<{ browseAuth: RemoteBrowseAuthContext; credentialId: string } | null> => {
    if (!credentialStore || !driveClient) {
      res.status(503).json({
        error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
        message: 'Google Drive remote folder browsing is not configured on this server.',
      });
      return null;
    }

    const userId = req.user?.uid;
    if (!userId) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
      return null;
    }
    const userEmail = (req.user?.email || '').toLowerCase();

    // Validate workspaceScope
    const rawWorkspaceScope = req.query.workspaceScope;
    if (rawWorkspaceScope !== 'personal' && rawWorkspaceScope !== 'organization') {
      res.status(400).json({
        error: 'INVALID_WORKSPACE_SCOPE',
        message: 'workspaceScope query parameter is required and must be "personal" or "organization".',
      });
      return null;
    }

    const rawOrgId = req.query.organizationId ?? req.query.orgId;
    const cleanOrgId = typeof rawOrgId === 'string' ? rawOrgId.trim() : '';

    let targetOrgId: string | null = null;
    if (rawWorkspaceScope === 'organization') {
      if (!cleanOrgId) {
        res.status(400).json({
          error: 'ORGANIZATION_ID_REQUIRED',
          message: 'organizationId is required when workspaceScope is "organization".',
        });
        return null;
      }
      const membership = await revalidateOrgMembership({
        db,
        userEmail,
        organizationId: cleanOrgId,
        sessionUser: req.user,
        checkOrgFn,
      });
      if (!membership.hasAccess) {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: membership.error || 'Active organization membership is required.',
        });
        return null;
      }
      targetOrgId = cleanOrgId;
    } else {
      // personal scope
      if (cleanOrgId) {
        res.status(400).json({
          error: 'INVALID_WORKSPACE_SCOPE',
          message: 'organizationId must not be provided when workspaceScope is "personal".',
        });
        return null;
      }
      targetOrgId = null;
    }

    const rawCredId = req.query.credentialId;
    const cleanCredId = typeof rawCredId === 'string' ? rawCredId.trim() : '';
    if (!cleanCredId) {
      res.status(400).json({
        error: 'CREDENTIAL_REQUIRED',
        message: 'credentialId query parameter is required.',
      });
      return null;
    }

    let cred;
    try {
      cred = await credentialStore.getByIdForOwner(cleanCredId, targetOrgId, userId);
    } catch (err: any) {
      if (err instanceof MonitoredSourceProviderError && err.code === 'AUTHORIZATION_FAILED') {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Credential not found or access denied.',
        });
        return null;
      }
      throw err;
    }

    if (!cred) {
      res.status(404).json({
        error: 'NOT_FOUND',
        message: 'Credential not found.',
      });
      return null;
    }

    if (typeof cred.provider !== 'string' || cred.provider !== 'google_drive') {
      res.status(400).json({
        error: 'INVALID_CREDENTIAL_PROVIDER',
        message: 'Credential is not a valid Google Drive credential.',
      });
      return null;
    }

    if (cred.status !== 'active') {
      res.status(400).json({
        error: 'INACTIVE_CREDENTIAL',
        message: 'Only active credentials can be used for remote folder browsing.',
      });
      return null;
    }

    return {
      credentialId: cred.id,
      browseAuth: {
        credentialRef: cred.id,
        organizationId: cred.organizationId ?? null,
        userId,
      },
    };
  };

  /**
   * Maps Google Drive provider errors to safe, structured HTTP responses.
   */
  const handleRemoteBrowseError = (res: Response, err: any): Response => {
    if (err instanceof MonitoredSourceProviderError) {
      const sanitizedMsg = sanitizeOAuthError(err.message);
      switch (err.code) {
        case 'AUTHENTICATION_FAILED':
          return res.status(401).json({
            error: 'GOOGLE_DRIVE_AUTH_FAILED',
            message: 'Google Drive authentication failed or expired. Please reconnect your account.',
          });
        case 'AUTHORIZATION_FAILED':
          return res.status(403).json({
            error: 'DRIVE_PERMISSION_DENIED',
            message: 'You do not have permission to access this Google Drive resource.',
          });
        case 'NOT_FOUND':
          return res.status(404).json({
            error: 'DRIVE_FOLDER_NOT_FOUND',
            message: 'The requested Google Drive folder or drive was not found.',
          });
        case 'RATE_LIMITED':
          if (typeof err.retryAfterSeconds === 'number' && err.retryAfterSeconds > 0) {
            res.setHeader('Retry-After', String(Math.ceil(err.retryAfterSeconds)));
          }
          return res.status(429).json({
            error: 'DRIVE_RATE_LIMITED',
            message: 'Google Drive API rate limit exceeded. Please try again shortly.',
            ...(typeof err.retryAfterSeconds === 'number' ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
          });
        case 'SERVICE_UNAVAILABLE':
        case 'NETWORK_ERROR':
          return res.status(503).json({
            error: 'DRIVE_UNAVAILABLE',
            message: 'Google Drive is temporarily unavailable. Please try again.',
          });
        case 'PAGE_TOKEN_EXPIRED':
          return res.status(400).json({
            error: 'INVALID_PAGE_TOKEN',
            message: 'The pagination token is invalid or expired.',
          });
        case 'INVALID_CONFIG':
          return res.status(400).json({
            error: 'INVALID_REQUEST',
            message: sanitizedMsg,
          });
        default:
          return res.status(502).json({
            error: 'DRIVE_REQUEST_FAILED',
            message: 'Failed to query Google Drive.',
          });
      }
    }

    const sanitized = sanitizeOAuthError(err?.message || err);
    return res.status(500).json({
      error: 'REMOTE_BROWSE_FAILED',
      message: sanitized || 'An unexpected error occurred while browsing Google Drive.',
    });
  };

  /**
   * GET /api/integrations/google-drive/remote/folders
   * Read-only listing of remote Google Drive folders for pre-registration browsing.
   */
  app.get(
    '/api/integrations/google-drive/remote/folders',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const authResult = await authorizeRemoteBrowseRequest(req, res);
        if (!authResult) return;

        const rawScope = req.query.scope;
        const scope: RemoteFolderScope =
          rawScope === undefined || rawScope === '' ? 'my_drive' : (rawScope as RemoteFolderScope);

        if (scope !== 'my_drive' && scope !== 'shared_with_me' && scope !== 'shared_drive') {
          return res.status(400).json({
            error: 'INVALID_BROWSE_SCOPE',
            message: 'scope must be "my_drive", "shared_with_me", or "shared_drive".',
          });
        }

        const rawParentId = typeof req.query.parentId === 'string' ? req.query.parentId : undefined;
        const rawDriveId = typeof req.query.driveId === 'string' ? req.query.driveId : undefined;

        if (scope === 'shared_drive' && !isValidDriveItemId(rawDriveId, false)) {
          return res.status(400).json({
            error: 'INVALID_DRIVE_ID',
            message: 'Valid driveId is required when scope is "shared_drive".',
          });
        }

        if (rawParentId !== undefined && rawParentId !== '') {
          const allowRoot = scope === 'my_drive';
          if (!isValidDriveItemId(rawParentId, allowRoot)) {
            return res.status(400).json({
              error: 'INVALID_PARENT_ID',
              message: 'parentId is malformed.',
            });
          }
        }

        const pageSize = validateBrowsePageSize(req.query.pageSize);
        const pageToken = validateBrowsePageToken(req.query.pageToken);

        const page = await driveClient!.listFolders(authResult.browseAuth, {
          scope,
          parentId: rawParentId || undefined,
          driveId: rawDriveId || undefined,
          pageToken,
          pageSize,
        });

        const effectiveParentId =
          scope === 'my_drive'
            ? rawParentId || 'root'
            : scope === 'shared_drive'
              ? (rawParentId && rawParentId !== 'root' ? rawParentId : rawDriveId!)
              : rawParentId || null;

        return res.status(200).json({
          credentialId: authResult.credentialId,
          scope,
          parentId: effectiveParentId,
          driveId: scope === 'shared_drive' ? rawDriveId! : null,
          folders: page.folders.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            isShortcut: f.isShortcut,
            targetFolderId: f.targetFolderId,
            effectiveFolderId: f.effectiveFolderId,
            targetAccessible: f.targetAccessible,
            driveId: f.driveId,
            modifiedTime: f.modifiedTime,
          })),
          nextPageToken: page.nextPageToken,
        });
      } catch (err: any) {
        return handleRemoteBrowseError(res, err);
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/remote/drives
   * Read-only listing of Google Shared Drives accessible to the credential.
   */
  app.get(
    '/api/integrations/google-drive/remote/drives',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const authResult = await authorizeRemoteBrowseRequest(req, res);
        if (!authResult) return;

        const pageSize = validateBrowsePageSize(req.query.pageSize);
        const pageToken = validateBrowsePageToken(req.query.pageToken);

        const page = await driveClient!.listSharedDrives(authResult.browseAuth, {
          pageToken,
          pageSize,
        });

        return res.status(200).json({
          credentialId: authResult.credentialId,
          drives: page.drives.map((d) => ({
            id: d.id,
            name: d.name,
          })),
          nextPageToken: page.nextPageToken,
        });
      } catch (err: any) {
        return handleRemoteBrowseError(res, err);
      }
    }
  );

  /**
   * GET /api/integrations/google-drive/remote/folders/:folderId
   * Read-only retrieval of folder metadata and bounded ancestor breadcrumb path (max depth 10).
   */
  app.get(
    '/api/integrations/google-drive/remote/folders/:folderId',
    requireAuth,\n    requirePaidIntegration,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const authResult = await authorizeRemoteBrowseRequest(req, res);
        if (!authResult) return;

        const folderId = typeof req.params.folderId === 'string' ? req.params.folderId : '';
        if (!isValidDriveItemId(folderId, true)) {
          return res.status(400).json({
            error: 'INVALID_FOLDER_ID',
            message: 'folderId is malformed.',
          });
        }

        const result = await driveClient!.getFolderMetadataWithPath(authResult.browseAuth, folderId);

        return res.status(200).json({
          credentialId: authResult.credentialId,
          id: result.id,
          name: result.name,
          driveId: result.driveId,
          pathSegments: result.pathSegments.map((seg) => ({
            id: seg.id,
            name: seg.name,
          })),
        });
      } catch (err: any) {
        return handleRemoteBrowseError(res, err);
      }
    }
  );

  /**
   * POST /api/integrations/google-drive/folders/:id/sync
   * Local-only direct synchronization endpoint for Google Drive folders.
   * Executes the authoritative GoogleDriveSyncWorkerRunner directly without Cloud Scheduler or Cloud Tasks.
   * Registered ONLY in local emulator mode.
   */
  if (process.env.LOCAL_EMULATOR_MODE === 'true' && process.env.NODE_ENV !== 'production') {
    app.post(
      '/api/integrations/google-drive/folders/:id/sync',
      requireAuth,\n    requirePaidIntegration,
      async (req: AuthenticatedRequest, res: Response) => {
        const activeSyncRunner = resolveActiveSyncRunner();
        if (!persistence || !activeSyncRunner) {
          return res.status(503).json({
            error: 'MONITORED_SOURCE_UNCONFIGURED',
            message: 'Monitored source persistence adapter or sync runner is unavailable.',
          });
        }

        try {
          const userId = req.user?.uid;
          if (!userId) {
            return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
          }
          const userEmail = (req.user?.email || '').toLowerCase();
          const folderIdParam = req.params.id;

          const rawOrgId =
            req.query.organizationId ?? req.query.orgId ?? req.query.workspaceId;
          const targetOrgId =
            typeof rawOrgId === 'string' && rawOrgId.trim()
              ? rawOrgId.trim()
              : (req.user?.orgId || null);

          let membershipRole: string | undefined;
          if (targetOrgId !== null) {
            const membership = await revalidateOrgMembership({
              db,
              userEmail,
              organizationId: targetOrgId,
              sessionUser: req.user,
              checkOrgFn,
            });
            if (!membership.hasAccess) {
              return res.status(403).json({
                error: 'FORBIDDEN',
                message: membership.error || 'Active organization membership is required.',
              });
            }
            membershipRole = membership.role;
          }

          const source = await persistence.getSource(folderIdParam);
          if (!source || source.sourceType !== 'google_drive') {
            return res.status(404).json({ error: 'NOT_FOUND', message: 'Folder not found.' });
          }

          // Strict tenant isolation and existence masking
          if (targetOrgId !== null) {
            if (source.organizationId !== targetOrgId) {
              return res.status(404).json({ error: 'NOT_FOUND', message: 'Folder not found.' });
            }
            if (source.userId !== userId && !['owner', 'org_admin'].includes(membershipRole || '')) {
              return res.status(403).json({
                error: 'FORBIDDEN',
                message: 'You do not have permission to access this folder.',
              });
            }
          } else {
            if (source.organizationId !== null || source.userId !== userId) {
              return res.status(404).json({ error: 'NOT_FOUND', message: 'Folder not found.' });
            }
          }

          // Only active folders can be synchronized
          if (source.status !== 'active') {
            return res.status(409).json({
              error: 'FOLDER_NOT_ACTIVE',
              message: `Folder is currently ${source.status}. Only active folders can be synchronized.`,
            });
          }

          const schedule = await persistence.getSchedule(source.id);
          if (!schedule) {
            return res.status(404).json({
              error: 'SCHEDULE_NOT_FOUND',
              message: 'No sync schedule found for folder.',
            });
          }
          if (schedule.status !== 'active') {
            return res.status(409).json({
              error: 'FOLDER_NOT_ACTIVE',
              message: 'Folder schedule is not active.',
            });
          }

          const nowMs = Date.now();
          const scheduledSlot = schedule.nextSyncAt || new Date(nowMs).toISOString();
          const workerId = `local_manual_sync_${userId}_${nowMs}`;

          let claimResult: { schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord };
          try {
            claimResult = await persistence.claimScheduleAndCreateDispatch({
              sourceId: schedule.id,
              scheduledSlot,
              claimOwner: workerId,
              claimDurationMs: DEFAULT_WORKER_CLAIM_DURATION_MS,
              nowMs,
            });
          } catch (claimErr: any) {
            if (
              claimErr?.code === 'LEASE_CONFLICT' ||
              claimErr?.message?.includes('currently leased') ||
              claimErr?.name === 'ScheduleLeaseConflictError'
            ) {
              return res.status(409).json({
                error: 'SYNC_IN_PROGRESS',
                message: 'A synchronization is already in progress for this folder.',
              });
            }
            if (claimErr?.code === 'SOURCE_INACTIVE') {
              return res.status(409).json({
                error: 'FOLDER_NOT_ACTIVE',
                message: claimErr.message || 'Folder schedule is not active.',
              });
            }
            throw claimErr;
          }

          const taskPayload: MonitoredSourceTaskPayload = {
            sourceId: schedule.id,
            dispatchId: claimResult.dispatch.id,
            scheduledSlot,
            fencingToken: claimResult.dispatch.fencingToken,
          };

          const workerResult = await processMonitoredSourceSyncTask(
            {
              persistence,
              runner: activeSyncRunner,
              workerId,
              leaseDurationMs: DEFAULT_WORKER_CLAIM_DURATION_MS,
            },
            taskPayload,
            nowMs
          );

          if (!workerResult.success) {
            return res.status(workerResult.statusCode || 500).json({
              error: workerResult.error || 'SYNC_FAILED',
              message: workerResult.message || 'Folder synchronization encountered an error.',
              dispatchId: workerResult.dispatchId,
            });
          }

          return res.status(200).json({
            success: true,
            dispatchId: workerResult.dispatchId,
            status: workerResult.status,
            message: workerResult.message || 'Folder synchronization completed successfully.',
          });
        } catch (err: any) {
          return res.status(500).json({
            error: 'INTERNAL_ERROR',
            message: err?.message || 'An unexpected error occurred during folder synchronization.',
          });
        }
      }
    );
  }
}
