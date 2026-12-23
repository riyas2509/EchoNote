/**
 * EchoNote Google Drive OAuth Token Provider
 *
 * Phase 2, Step C.5B.5.4.2: Implements MonitoredSourceTokenProvider.
 *
 * Key Responsibilities:
 * 1. Resolves authorized Google Drive OAuth access tokens for background workers and consumers.
 * 2. Enforces strict organizationId and userId ownership boundaries at the DAO boundary.
 * 3. Caches access tokens in-memory only, with a 5-minute expiry safety buffer.
 * 4. Coalesces concurrent in-process refresh requests (single-flight promise map).
 * 5. Coordinates multi-instance workers via distributed Firestore refresh leases.
 * 6. Decrypts AES-256-GCM refresh tokens inside the secure provider boundary.
 * 7. Transitions credential to 'revoked' and fails closed when Google returns invalid_grant.
 * 8. Sanitizes all error messages to ensure zero token leakage in logs.
 */

import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import type {
  MonitoredSourceCredentialRecord,
} from '../types.js';
import {
  decryptSecret,
  encryptSecret,
} from './integrationSecurity.js';
import type {
  MonitoredSourceCredentialStore,
} from './monitoredSourceCredentialStore.js';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
} from './monitoredSourceProviderClient.js';

export const DEFAULT_SAFETY_BUFFER_MS = 5 * 60 * 1000; // 5 minutes before actual expiry
export const DEFAULT_LEASE_DURATION_MS = 30 * 1000; // 30 seconds distributed lease
export const DEFAULT_REQUEST_TIMEOUT_MS = 15 * 1000; // 15 seconds upstream HTTP timeout (ARCH-C5B54-05)
export const DEFAULT_CACHE_REVALIDATION_TTL_MS = 15 * 1000; // 15 seconds authoritative status/version revalidation

export interface CachedTokenEntry {
  accessToken: string;
  expiresAtMs: number;
  credentialVersion: number;
  checkedAtMs: number;
}

export interface GoogleDriveOAuthTokenProviderDeps {
  credentialStore: MonitoredSourceCredentialStore;
  clientId: string;
  clientSecret: string;
  safetyBufferMs?: number;
  leaseDurationMs?: number;
  requestTimeoutMs?: number;
  coordinationTimeoutMs?: number;
  pollIntervalMs?: number;
  cacheRevalidationTtlMs?: number;
  nowProvider?: () => number;
  oauth2ClientFactory?: (
    clientId: string,
    clientSecret: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) => {
    setCredentials(credentials: any): void;
    getAccessToken(): Promise<{ token?: string | null; res?: any }>;
    transporter?: any;
  };
}

export function sanitizeOAuthError(error: unknown): string {
  if (!error) return 'Unknown OAuth error';
  const str = typeof error === 'string' ? error : (error as any)?.message || String(error);
  // Strip Bearer tokens, refresh tokens, auth codes, and secrets
  return str
    .replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:refresh_token|access_token|client_secret|code)=)[^\s&]+/gi, '$1[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9_\-]+/g, '[REDACTED_ACCESS_TOKEN]')
    .replace(/1\/\/[A-Za-z0-9_\-]+/g, '[REDACTED_REFRESH_TOKEN]');
}

export class GoogleDriveOAuthTokenProvider implements MonitoredSourceTokenProvider {
  private readonly credentialStore: MonitoredSourceCredentialStore;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly safetyBufferMs: number;
  private readonly leaseDurationMs: number;
  private readonly requestTimeoutMs: number;
  private readonly coordinationTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly cacheRevalidationTtlMs: number;
  private readonly nowProvider: () => number;
  private readonly oauth2ClientFactory: (
    clientId: string,
    clientSecret: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) => {
    setCredentials(credentials: any): void;
    getAccessToken(): Promise<{ token?: string | null; res?: any }>;
    transporter?: any;
  };

  // In-memory token cache keyed by credentialRef
  private readonly tokenCache = new Map<string, CachedTokenEntry>();

  // Process-level single-flight concurrency map keyed by credentialRef
  private readonly inFlightRefreshes = new Map<string, Promise<string>>();

  constructor(deps: GoogleDriveOAuthTokenProviderDeps) {
    if (!deps?.credentialStore) {
      throw new Error('GoogleDriveOAuthTokenProvider requires a valid MonitoredSourceCredentialStore.');
    }
    const cleanClientId = (deps.clientId || '').trim();
    const cleanClientSecret = (deps.clientSecret || '').trim();
    if (!cleanClientId || !cleanClientSecret) {
      throw new Error(
        'GOOGLE_DRIVE_OAUTH_CLIENT_ID and GOOGLE_DRIVE_OAUTH_CLIENT_SECRET are required.'
      );
    }

    this.credentialStore = deps.credentialStore;
    this.clientId = cleanClientId;
    this.clientSecret = cleanClientSecret;
    this.safetyBufferMs = deps.safetyBufferMs ?? DEFAULT_SAFETY_BUFFER_MS;
    this.leaseDurationMs = deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    if (this.requestTimeoutMs >= this.leaseDurationMs) {
      throw new Error(
        `Configuration error: requestTimeoutMs (${this.requestTimeoutMs}ms) must be strictly less than leaseDurationMs (${this.leaseDurationMs}ms).`
      );
    }

    this.coordinationTimeoutMs = deps.coordinationTimeoutMs ?? 10_000;
    this.pollIntervalMs = deps.pollIntervalMs ?? 100;
    this.cacheRevalidationTtlMs =
      deps.cacheRevalidationTtlMs ?? DEFAULT_CACHE_REVALIDATION_TTL_MS;
    this.nowProvider = deps.nowProvider ?? (() => Date.now());
    this.oauth2ClientFactory =
      deps.oauth2ClientFactory ||
      ((cid, csec, opts) => {
        const client = new OAuth2Client(cid, csec);
        if (opts?.timeoutMs && client.transporter?.defaults) {
          client.transporter.defaults.timeout = opts.timeoutMs;
        }
        if (opts?.signal && client.transporter?.defaults) {
          client.transporter.defaults.signal = opts.signal;
        }
        return client;
      });
  }

  /**
   * Invalidates a cached token for the specified credential.
   * Invoked upon HTTP 401 authentication failures or credential disconnect.
   */
  invalidateToken(auth: ProviderAuthContext): void {
    const credRef = (auth?.credentialRef || '').trim();
    if (credRef) {
      this.tokenCache.delete(credRef);
    }
  }

  /**
   * Directly purges the internal token cache (for testing and maintenance).
   */
  clearCache(): void {
    this.tokenCache.clear();
    this.inFlightRefreshes.clear();
  }

  /**
   * Retrieves a valid Google Drive OAuth access token for the given auth context.
   */
  async getAccessToken(auth: ProviderAuthContext): Promise<string> {
    if (!auth || typeof auth !== 'object') {
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: 'Invalid ProviderAuthContext provided to token provider.',
        statusCode: 401,
        retryable: false,
      });
    }

    const credRef = (auth.credentialRef || '').trim();
    if (!credRef) {
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: `Monitored source "${auth.sourceId || 'unknown'}" has no associated credentialRef. Re-authorization required.`,
        statusCode: 401,
        retryable: false,
      });
    }

    // 1. Check in-memory cache with bounded authoritative revalidation
    const cached = this.tokenCache.get(credRef);
    const now = this.nowProvider();
    if (cached && now < cached.expiresAtMs - this.safetyBufferMs) {
      if (now - cached.checkedAtMs < this.cacheRevalidationTtlMs) {
        return cached.accessToken;
      }

      const authoritativeCred = await this.credentialStore.getById(credRef);
      if (!authoritativeCred) {
        this.tokenCache.delete(credRef);
        throw new MonitoredSourceProviderError({
          code: 'AUTHENTICATION_FAILED',
          message: `Credential "${credRef}" no longer exists. Re-authorization required.`,
          statusCode: 401,
          retryable: false,
        });
      }
      if (authoritativeCred.status !== 'active') {
        this.tokenCache.delete(credRef);
        throw new MonitoredSourceProviderError({
          code: 'AUTHENTICATION_FAILED',
          message: `Credential "${credRef}" is ${authoritativeCred.status}. Re-authorization required.`,
          statusCode: 401,
          retryable: false,
        });
      }
      if ((authoritativeCred.version ?? 1) === cached.credentialVersion) {
        cached.checkedAtMs = now;
        return cached.accessToken;
      }
      // Version changed (e.g. re-authorized): evict stale entry and refresh
      this.tokenCache.delete(credRef);
    }

    // 2. Coalesce concurrent in-process refresh requests (single-flight)
    if (this.inFlightRefreshes.has(credRef)) {
      return this.inFlightRefreshes.get(credRef)!;
    }

    const refreshPromise = this.executeRefreshCycle(auth, credRef).finally(() => {
      this.inFlightRefreshes.delete(credRef);
    });

    this.inFlightRefreshes.set(credRef, refreshPromise);
    return refreshPromise;
  }

  /**
   * Executes the token refresh cycle under distributed lease coordination.
   *
   * Security & Concurrency Invariants:
   * 1. Multi-instance coordination: When a peer holds an active lease, enters a bounded poll loop.
   *    Never falls through to refresh concurrently without holding a valid lease.
   * 2. Bounded timeout: Fails closed with 503 SERVICE_UNAVAILABLE if coordination timeout is exceeded.
   * 3. Monotonic lease generation: Preserves generation checks across error release and result persistence.
   * 4. Refresh token rotation (ARCH-C5B54-03): If Google returns a replacement refresh_token, encrypts
   *    and persists it with atomic version increment.
   * 5. Revocation & Crash safety: Discards stale tokens on generation or version mismatch; enforces
   *    revoked credential lock-out even if refresh succeeds upstream.
   */
  private async executeRefreshCycle(
    auth: ProviderAuthContext,
    credRef: string
  ): Promise<string> {
    const workerId = `worker_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
    const startTime = Date.now();

    let acquiredCred: MonitoredSourceCredentialRecord | null = null;
    let expectedGeneration = 0;
    let expectedVersion = 1;

    // 1. Bounded distributed coordination loop
    while (true) {
      // Check in-memory cache first (in case peer or concurrent task populated it)
      const cached = this.tokenCache.get(credRef);
      const loopNow = this.nowProvider();
      if (
        cached &&
        loopNow < cached.expiresAtMs - this.safetyBufferMs &&
        loopNow - cached.checkedAtMs < this.cacheRevalidationTtlMs
      ) {
        return cached.accessToken;
      }

      // Retrieve credential with strict ownership enforcement
      const cred = await this.credentialStore.getByIdForOwner(
        credRef,
        auth.organizationId,
        auth.userId
      );

      if (!cred) {
        throw new MonitoredSourceProviderError({
          code: 'AUTHENTICATION_FAILED',
          message: `Credential "${credRef}" was not found or is inaccessible.`,
          statusCode: 401,
          retryable: false,
        });
      }

      if (cred.status !== 'active') {
        throw new MonitoredSourceProviderError({
          code: 'AUTHENTICATION_FAILED',
          message: `Credential "${credRef}" is in status "${cred.status}". Only active credentials can issue access tokens.`,
          statusCode: 401,
          retryable: false,
        });
      }

      // Attempt to acquire distributed refresh lease
      const leaseOutcome = await this.credentialStore.acquireRefreshLease(
        credRef,
        workerId,
        this.leaseDurationMs
      );

      if (leaseOutcome.acquired && leaseOutcome.cred) {
        acquiredCred = leaseOutcome.cred;
        expectedGeneration = leaseOutcome.cred.refreshLease?.generation || 1;
        expectedVersion = typeof leaseOutcome.cred.version === 'number' && leaseOutcome.cred.version > 0
          ? leaseOutcome.cred.version
          : 1;
        break;
      }

      // Lease held by another instance. Check timeout before polling again.
      if (Date.now() - startTime >= this.coordinationTimeoutMs) {
        throw new MonitoredSourceProviderError({
          code: 'SERVICE_UNAVAILABLE',
          message: `Distributed refresh coordination timeout exceeded for credential "${credRef}". Refresh is currently held by another worker.`,
          statusCode: 503,
          retryable: true,
        });
      }

      // Sleep for poll interval before retrying lease acquisition
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }

    if (!acquiredCred) {
      throw new MonitoredSourceProviderError({
        code: 'SERVICE_UNAVAILABLE',
        message: `Failed to acquire refresh lease for credential "${credRef}".`,
        statusCode: 503,
        retryable: true,
      });
    }

    // 2. Decrypt refresh token inside secure provider boundary
    let plaintextRefreshToken: string;
    try {
      plaintextRefreshToken = decryptSecret(acquiredCred.encryptedRefreshToken);
    } catch (decryptErr: any) {
      await this.credentialStore.releaseRefreshLease(credRef, workerId, expectedGeneration);
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: `Failed to decrypt refresh token for credential "${credRef}": ${decryptErr?.message || decryptErr}`,
        statusCode: 401,
        retryable: false,
        originalError: decryptErr,
      });
    }

    if (!plaintextRefreshToken || typeof plaintextRefreshToken !== 'string' || !plaintextRefreshToken.trim()) {
      await this.credentialStore.releaseRefreshLease(credRef, workerId, expectedGeneration);
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: `Decrypted refresh token for credential "${credRef}" is empty.`,
        statusCode: 401,
        retryable: false,
      });
    }

    // 3. Upstream token exchange with Google OAuth token endpoint (ARCH-C5B54-05)
    // Create AbortController to strictly bound the upstream network request
    const abortController = new AbortController();
    let timeoutTimer: NodeJS.Timeout | null = null;

    const client = this.oauth2ClientFactory(this.clientId, this.clientSecret, {
      timeoutMs: this.requestTimeoutMs,
      signal: abortController.signal,
    });

    // Directly bind timeout and abort signal on transporter defaults (gaxios transport)
    if (client && (client as any).transporter?.defaults) {
      (client as any).transporter.defaults.timeout = this.requestTimeoutMs;
      (client as any).transporter.defaults.signal = abortController.signal;
    }

    client.setCredentials({ refresh_token: plaintextRefreshToken.trim() });

    // Arm watchdog timer to ensure cancellation even if transporter does not self-abort
    timeoutTimer = setTimeout(() => {
      abortController.abort();
    }, this.requestTimeoutMs);

    let tokenResponse: { token?: string | null; res?: any };
    try {
      tokenResponse = await client.getAccessToken();
    } catch (refreshErr: any) {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      await this.credentialStore.releaseRefreshLease(credRef, workerId, expectedGeneration);

      const rawMsg = String(refreshErr?.message || refreshErr);
      const isAbortOrTimeout =
        abortController.signal.aborted ||
        refreshErr?.name === 'AbortError' ||
        rawMsg.includes('aborted') ||
        rawMsg.includes('timeout') ||
        rawMsg.includes('ETIMEDOUT') ||
        rawMsg.includes('ECONNABORTED');

      if (isAbortOrTimeout) {
        throw new MonitoredSourceProviderError({
          code: 'SERVICE_UNAVAILABLE',
          message: `Upstream Google OAuth refresh request timed out or was aborted after ${this.requestTimeoutMs}ms.`,
          statusCode: 503,
          retryable: true,
          originalError: refreshErr,
        });
      }

      const isInvalidGrant =
        rawMsg.includes('invalid_grant') ||
        refreshErr?.response?.data?.error === 'invalid_grant' ||
        refreshErr?.status === 400;

      if (isInvalidGrant) {
        // Mark credential revoked in store
        await this.credentialStore.updateCredentialStatus(
          credRef,
          'revoked',
          'INVALID_GRANT',
          { revokedAt: new Date().toISOString(), upstreamError: sanitizeOAuthError(rawMsg) }
        );
        this.tokenCache.delete(credRef);

        throw new MonitoredSourceProviderError({
          code: 'AUTHENTICATION_FAILED',
          message: 'Google OAuth authorization revoked or expired (invalid_grant). Re-authorization required.',
          statusCode: 401,
          retryable: false,
          originalError: refreshErr,
        });
      }

      throw new MonitoredSourceProviderError({
        code: 'SERVICE_UNAVAILABLE',
        message: `Transient failure refreshing Google OAuth access token: ${sanitizeOAuthError(rawMsg)}`,
        statusCode: 503,
        retryable: true,
        originalError: refreshErr,
      });
    } finally {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
    }

    // Guard against late resolution: if request was aborted or timed out, discard token immediately!
    if (abortController.signal.aborted) {
      await this.credentialStore.releaseRefreshLease(credRef, workerId, expectedGeneration);
      throw new MonitoredSourceProviderError({
        code: 'SERVICE_UNAVAILABLE',
        message: `Upstream Google OAuth refresh response arrived after timeout of ${this.requestTimeoutMs}ms and was discarded.`,
        statusCode: 503,
        retryable: true,
      });
    }

    const accessToken = tokenResponse?.token;
    if (!accessToken || typeof accessToken !== 'string' || !accessToken.trim()) {
      await this.credentialStore.releaseRefreshLease(credRef, workerId, expectedGeneration);
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: 'Google OAuth token endpoint returned an empty access token.',
        statusCode: 401,
        retryable: false,
      });
    }

    // 4. Handle Google refresh token rotation (ARCH-C5B54-03)
    const replacementRefreshToken = tokenResponse.res?.data?.refresh_token;
    let rotatedEncryptedRefreshToken;
    if (typeof replacementRefreshToken === 'string' && replacementRefreshToken.trim().length > 0) {
      rotatedEncryptedRefreshToken = encryptSecret(replacementRefreshToken.trim());
    }

    // 5. Persist refresh result transactionally with version & generation checks
    const nowIso = new Date().toISOString();
    const persistOutcome = await this.credentialStore.persistRefreshResult({
      credentialId: credRef,
      leaseOwner: workerId,
      expectedGeneration,
      expectedVersion,
      lastRefreshedAt: nowIso,
      rotatedEncryptedRefreshToken,
    });

    if (!persistOutcome.success) {
      if (persistOutcome.reason === 'REVOKED') {
        this.tokenCache.delete(credRef);
        throw new MonitoredSourceProviderError({
          code: 'AUTHENTICATION_FAILED',
          message: `Credential "${credRef}" was revoked during refresh coordination. Re-authorization required.`,
          statusCode: 401,
          retryable: false,
        });
      }

      // Discard token if lease was superseded or version collided
      throw new MonitoredSourceProviderError({
        code: 'SERVICE_UNAVAILABLE',
        message: `Concurrent refresh collision or lease generation mismatch (${persistOutcome.reason}) for credential "${credRef}".`,
        statusCode: 503,
        retryable: true,
      });
    }

    // 6. Calculate expiration timestamp and cache in memory
    // Default Google access token TTL is 3600 seconds (1 hour)
    const nowMs = this.nowProvider();
    const expiryDate =
      tokenResponse.res?.data?.expiry_date ||
      nowMs + (Number(tokenResponse.res?.data?.expires_in) || 3600) * 1000;
    const cachedVersion = rotatedEncryptedRefreshToken ? expectedVersion + 1 : expectedVersion;

    this.tokenCache.set(credRef, {
      accessToken: accessToken.trim(),
      expiresAtMs: expiryDate,
      credentialVersion: cachedVersion,
      checkedAtMs: nowMs,
    });

    return accessToken.trim();
  }
}
