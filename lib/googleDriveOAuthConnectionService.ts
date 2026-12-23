/**
 * EchoNote Google Drive OAuth Connection Service
 *
 * Phase 2, Step C.5B.5.4.2: Handles OAuth 2.0 connection lifecycle:
 * - Authorization URL generation with HMAC-signed, single-use, server-persisted state.
 * - Callback validation with atomic replay protection and tenant boundary enforcement.
 * - Authorization code exchange for tokens using google-auth-library.
 * - AES-256-GCM encryption of refresh tokens before storage.
 * - Safe reconnection preserving existing refresh token if Google omits it.
 * - Clean disconnect/revocation pausing all associated monitored sources and auditing.
 */

import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import type {
  EncryptedPayload,
  GoogleDriveOAuthStatePayload,
  MonitoredSourceCredentialRecord,
} from '../types.js';
import {
  encryptSecret,
} from './integrationSecurity.js';
import type {
  MonitoredSourceCredentialStore,
} from './monitoredSourceCredentialStore.js';
import type {
  FirestoreDocSnapshotLike,
  FirestoreLike,
} from './monitoredSourceFirestoreAdapter.js';
import {
  MonitoredSourceProviderError,
} from './monitoredSourceProviderClient.js';
import type {
  GoogleDriveOAuthTokenProvider,
} from './googleDriveOAuthTokenProvider.js';

export const OAUTH_STATES_COLLECTION = 'oauthStates';
export const GOOGLE_DRIVE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
];
export const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes maximum
export const RETURN_URL_MAX_LENGTH = 2048;

/**
 * Validates that a returnUrl strictly conforms to the safe relative path security policy:
 * 1. Non-empty string within maximum length of 2,048 characters.
 * 2. Relative path beginning with exactly one '/' (not protocol-relative '//').
 * 3. Rejects backslashes anywhere in the value ('\').
 * 4. Rejects URI schemes (e.g. 'https:', 'http:', 'javascript:', 'data:', etc.).
 * 5. Rejects control characters (0x00-0x1F and 0x7F DEL).
 * 6. Does NOT silently normalize (e.g. no trimming whitespace or stripping characters).
 */
export function isSafeReturnUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > RETURN_URL_MAX_LENGTH) {
    return false;
  }
  // Must begin with exactly one '/'
  if (url[0] !== '/') {
    return false;
  }
  // Reject protocol-relative URLs (starts with '//')
  if (url.length > 1 && url[1] === '/') {
    return false;
  }
  // Reject backslashes anywhere in the value
  if (url.includes('\\')) {
    return false;
  }
  // Reject control characters: ASCII 0x00-0x1F and 0x7F (DEL)
  if (/[\x00-\x1F\x7F]/.test(url)) {
    return false;
  }
  // Reject URI schemes in path part
  const pathPart = url.split('?')[0];
  if (pathPart.includes(':')) {
    return false;
  }
  // Reject leading or trailing whitespace (no silent normalization)
  if (url.trim() !== url) {
    return false;
  }
  return true;
}

export interface OAuth2ClientLike {
  generateAuthUrl(options: any): string;
  getToken(code: string): Promise<{ tokens: any }>;
  getTokenInfo?(accessToken: string): Promise<any>;
  setCredentials?(credentials: any): void;
  getAccessToken?(): Promise<{ token?: string | null; res?: any }>;
  revokeToken?(token: string): Promise<any>;
  verifyIdToken?(options: { idToken: string; audience?: string | string[] }): Promise<{
    getPayload(): any;
  }>;
}

export interface GoogleDriveOAuthConnectionServiceDeps {
  db: FirestoreLike;
  credentialStore: MonitoredSourceCredentialStore;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  stateSecret: string;
  oauth2ClientFactory?: (
    clientId: string,
    clientSecret: string,
    redirectUri?: string
  ) => OAuth2ClientLike;
}

export interface CreateAuthUrlParams {
  organizationId: string | null;
  userId: string;
  returnUrl?: string;
}

export interface HandleCallbackParams {
  code: string;
  state: string;
  sessionUser: {
    organizationId: string | null;
    userId: string;
  };
}

export interface DisconnectCredentialParams {
  credentialId: string;
  organizationId: string | null;
  userId: string;
  actingUserId?: string;
  tokenProvider?: GoogleDriveOAuthTokenProvider;
  auditLogger?: (event: Record<string, any>) => Promise<void> | void;
}

export class GoogleDriveOAuthConnectionService {
  private readonly db: FirestoreLike;
  private readonly credentialStore: MonitoredSourceCredentialStore;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly stateSecret: string;
  private readonly oauth2ClientFactory: (
    clientId: string,
    clientSecret: string,
    redirectUri?: string
  ) => OAuth2ClientLike;

  constructor(deps: GoogleDriveOAuthConnectionServiceDeps) {
    if (!deps?.db) {
      throw new Error('GoogleDriveOAuthConnectionService requires a valid Firestore instance.');
    }
    if (!deps?.credentialStore) {
      throw new Error('GoogleDriveOAuthConnectionService requires a MonitoredSourceCredentialStore.');
    }
    const cleanClientId = (deps.clientId || '').trim();
    const cleanClientSecret = (deps.clientSecret || '').trim();
    const cleanRedirectUri = (deps.redirectUri || '').trim();
    const cleanStateSecret = (deps.stateSecret || '').trim();

    if (!cleanClientId || !cleanClientSecret) {
      throw new Error(
        'GOOGLE_DRIVE_OAUTH_CLIENT_ID and GOOGLE_DRIVE_OAUTH_CLIENT_SECRET are required.'
      );
    }
    if (!cleanRedirectUri) {
      throw new Error('GOOGLE_DRIVE_OAUTH_REDIRECT_URI is required.');
    }
    if (!cleanStateSecret) {
      throw new Error(
        'GOOGLE_DRIVE_OAUTH_STATE_SECRET is required to sign and verify OAuth state. Falling back to encryption key is strictly prohibited.'
      );
    }

    this.db = deps.db;
    this.credentialStore = deps.credentialStore;
    this.clientId = cleanClientId;
    this.clientSecret = cleanClientSecret;
    this.redirectUri = cleanRedirectUri;
    this.stateSecret = cleanStateSecret;
    this.oauth2ClientFactory =
      deps.oauth2ClientFactory ||
      ((cid, csec, ruri) => new OAuth2Client(cid, csec, ruri));
  }

  /**
   * Helper to sign state payloads using HMAC-SHA256 with GOOGLE_DRIVE_OAUTH_STATE_SECRET.
   */
  private signStatePayload(payload: GoogleDriveOAuthStatePayload): string {
    const jsonStr = JSON.stringify(payload);
    const b64Payload = Buffer.from(jsonStr, 'utf8').toString('base64url');
    const hmac = crypto
      .createHmac('sha256', this.stateSecret)
      .update(b64Payload)
      .digest('base64url');
    return `${b64Payload}.${hmac}`;
  }

  /**
   * Helper to verify and parse signed state tokens.
   */
  public verifyStateToken(stateToken: string): GoogleDriveOAuthStatePayload {
    if (!stateToken || typeof stateToken !== 'string') {
      throw new Error('Missing or empty OAuth state parameter.');
    }

    const parts = stateToken.split('.');
    if (parts.length !== 2) {
      throw new Error('Malformed OAuth state format.');
    }

    const [b64Payload, signature] = parts;
    const expectedHmac = crypto
      .createHmac('sha256', this.stateSecret)
      .update(b64Payload)
      .digest('base64url');

    const expectedBuf = Buffer.from(expectedHmac, 'utf8');
    const actualBuf = Buffer.from(signature, 'utf8');

    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      throw new Error('Invalid OAuth state signature (tampering or state secret mismatch).');
    }

    let payload: GoogleDriveOAuthStatePayload;
    try {
      const jsonStr = Buffer.from(b64Payload, 'base64url').toString('utf8');
      payload = JSON.parse(jsonStr);
    } catch {
      throw new Error('Failed to deserialize OAuth state payload.');
    }

    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid OAuth state payload structure.');
    }

    if (payload.provider !== 'google_drive') {
      throw new Error(`Invalid provider in OAuth state: ${payload.provider}`);
    }

    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) {
      throw new Error('OAuth state has expired. Please initiate authorization again.');
    }

    return payload;
  }

  /**
   * Generates a Google Drive OAuth authorization URL with signed, single-use state.
   */
  async createAuthorizationUrl(
    params: CreateAuthUrlParams
  ): Promise<{ url: string; state: string }> {
    const cleanUserId = (params.userId || '').trim();
    if (!cleanUserId) {
      throw new Error('userId is required to generate OAuth authorization URL.');
    }

    if (params.returnUrl && !isSafeReturnUrl(params.returnUrl)) {
      throw new Error('Invalid returnUrl: must be a safe relative URL path.');
    }

    const nonce = crypto.randomBytes(32).toString('hex');
    const stateId = `gdrive_state_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
    const exp = Date.now() + OAUTH_STATE_MAX_AGE_MS;

    const payload: GoogleDriveOAuthStatePayload = {
      stateId,
      nonce,
      organizationId: params.organizationId ?? null,
      userId: cleanUserId,
      provider: 'google_drive',
      exp,
      returnUrl: params.returnUrl || null,
    };

    // Persist single-use state record in Firestore atomically
    const stateDocRef = this.db.collection(OAUTH_STATES_COLLECTION).doc(stateId);
    const stateDocData = {
      id: stateId,
      nonce,
      organizationId: params.organizationId ?? null,
      userId: cleanUserId,
      provider: 'google_drive',
      returnUrl: params.returnUrl || null,
      consumed: false,
      expiresAt: new Date(exp).toISOString(),
      createdAt: new Date().toISOString(),
    };

    if (typeof this.db.runTransaction !== 'function') {
      throw new Error('Atomic transaction support is required to persist OAuth state.');
    }
    await this.db.runTransaction(async (tx) => {
      tx.set(stateDocRef, stateDocData);
    });

    const stateToken = this.signStatePayload(payload);
    const client = this.oauth2ClientFactory(
      this.clientId,
      this.clientSecret,
      this.redirectUri
    );

    const url = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: GOOGLE_DRIVE_OAUTH_SCOPES,
      state: stateToken,
      include_granted_scopes: true,
    });

    return { url, state: stateToken };
  }

  /**
   * Validates OAuth callback, exchanges authorization code, verifies identity,
   * encrypts refresh token, and persists credential record.
   */
  async handleCallback(
    params: HandleCallbackParams
  ): Promise<MonitoredSourceCredentialRecord> {
    const cleanCode = (params.code || '').trim();
    const cleanState = (params.state || '').trim();

    if (!cleanCode) {
      throw new Error('Authorization code is missing from callback query.');
    }
    if (!cleanState) {
      throw new Error('OAuth state is missing from callback query.');
    }

    // 1. Verify signed state token and extract payload
    const payload = this.verifyStateToken(cleanState);

    // 2. Enforce initiating user and organization context
    const cleanSessionUserId = (params.sessionUser?.userId || '').trim();
    const sessionOrgId = params.sessionUser?.organizationId ?? null;

    if (!cleanSessionUserId) {
      throw new Error('Unauthenticated callback: Valid session user is required.');
    }

    if (payload.userId !== cleanSessionUserId) {
      throw new Error(
        `OAuth state user mismatch: initiated by "${payload.userId}", callback by "${cleanSessionUserId}".`
      );
    }

    const orgMatches =
      (payload.organizationId === null && sessionOrgId === null) ||
      payload.organizationId === sessionOrgId;
    if (!orgMatches) {
      throw new Error(
        `OAuth state organization mismatch: initiated for "${payload.organizationId}", callback in "${sessionOrgId}".`
      );
    }

    // 3. Atomically consume single-use state in Firestore (requires atomic transaction support)
    if (typeof this.db.runTransaction !== 'function') {
      throw new Error('Atomic transaction support is required for OAuth callback state consumption.');
    }

    let stateRecord: any = null;
    const stateDocRef = this.db.collection(OAUTH_STATES_COLLECTION).doc(payload.stateId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(stateDocRef);
      if (!snap || !snap.exists) {
        throw new Error('OAuth state record does not exist on server.');
      }
      const data = typeof snap.data === 'function' ? snap.data() : (snap as any).data;
      if (!data) {
        throw new Error('OAuth state record is empty.');
      }
      if (data.consumed) {
        throw new Error('OAuth state has already been consumed (replay attempt detected).');
      }
      if (data.nonce !== payload.nonce) {
        throw new Error('OAuth state nonce mismatch.');
      }
      if (data.userId !== payload.userId) {
        throw new Error('OAuth state stored user mismatch.');
      }
      if ((data.organizationId ?? null) !== (payload.organizationId ?? null)) {
        throw new Error('OAuth state stored organization mismatch.');
      }
      if (data.provider !== payload.provider) {
        throw new Error('OAuth state stored provider mismatch.');
      }
      const expiresAtMs = typeof data.expiresAt === 'string'
        ? new Date(data.expiresAt).getTime()
        : (typeof data.expiresAt === 'number' ? data.expiresAt : NaN);
      if (isNaN(expiresAtMs) || expiresAtMs < Date.now()) {
        throw new Error('OAuth state record has expired.');
      }
      tx.set(
        stateDocRef,
        {
          consumed: true,
          consumedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      stateRecord = data;
    });

    // 4. Exchange authorization code for tokens
    const client = this.oauth2ClientFactory(
      this.clientId,
      this.clientSecret,
      this.redirectUri
    );

    let tokenResponse: { tokens: any };
    try {
      tokenResponse = await client.getToken(cleanCode);
    } catch (exchangeErr: any) {
      throw new Error(
        `Google OAuth token exchange failed: ${exchangeErr?.message || exchangeErr}`
      );
    }

    const tokens = tokenResponse?.tokens;
    if (!tokens) {
      throw new Error('Google OAuth token exchange returned empty token payload.');
    }

    // 5. Cryptographically verify Google ID token identity (SEC-C5B54-01)
    if (!tokens.id_token || typeof tokens.id_token !== 'string' || !tokens.id_token.trim()) {
      throw new Error('Google OAuth token response missing required id_token for cryptographic verification.');
    }

    if (typeof client.verifyIdToken !== 'function') {
      throw new Error('OAuth2Client does not support verifyIdToken.');
    }

    let ticket: any;
    try {
      ticket = await client.verifyIdToken({
        idToken: tokens.id_token.trim(),
        audience: this.clientId,
      });
    } catch (verifyErr: any) {
      throw new Error(
        `Google ID token cryptographic verification failed: ${verifyErr?.message || verifyErr}`
      );
    }

    const verifiedPayload = ticket?.getPayload();
    if (!verifiedPayload || typeof verifiedPayload !== 'object') {
      throw new Error('Google ID token verification returned empty payload.');
    }

    // Validate accepted Google issuers
    const acceptedIssuers = ['https://accounts.google.com', 'accounts.google.com'];
    if (!verifiedPayload.iss || !acceptedIssuers.includes(verifiedPayload.iss)) {
      throw new Error(`Invalid Google ID token issuer: "${verifiedPayload.iss}".`);
    }

    // Validate expected audience
    if (verifiedPayload.aud !== this.clientId) {
      throw new Error(
        `Google ID token audience mismatch: expected "${this.clientId}", got "${verifiedPayload.aud}".`
      );
    }

    // Validate token expiry
    if (typeof verifiedPayload.exp === 'number' && Date.now() >= verifiedPayload.exp * 1000) {
      throw new Error('Google ID token has expired.');
    }

    // Validate non-empty stable subject
    const connectedSubject = (verifiedPayload.sub || '').trim();
    if (!connectedSubject) {
      throw new Error('Google ID token missing required non-empty "sub" (subject) claim.');
    }

    const connectedEmail = verifiedPayload.email
      ? String(verifiedPayload.email).trim().toLowerCase()
      : undefined;

    // 6. Handle refresh token and safe reconnection
    let encryptedRefreshToken: EncryptedPayload;
    const existingCredential: MonitoredSourceCredentialRecord | null =
      await this.credentialStore.findByAccount(
        'google_drive',
        sessionOrgId,
        cleanSessionUserId,
        connectedSubject,
        connectedEmail
      );

    if (tokens.refresh_token && typeof tokens.refresh_token === 'string' && tokens.refresh_token.trim()) {
      encryptedRefreshToken = encryptSecret(tokens.refresh_token.trim());
    } else {
      // Reconnection: Google may omit refresh_token if the user already consented
      if (existingCredential && existingCredential.encryptedRefreshToken) {
        encryptedRefreshToken = existingCredential.encryptedRefreshToken;
      } else {
        throw new Error(
          'Google did not return a refresh token, and no existing credential was found. Please re-authorize and ensure the consent prompt is accepted.'
        );
      }
    }

    // 7. Persist encrypted credential record:
    // If existingCredential exists, execute the explicit atomic reauthorization transition!
    if (existingCredential) {
      const stateIssuedAt =
        stateRecord?.createdAt || new Date(payload.exp - OAUTH_STATE_MAX_AGE_MS).toISOString();
      const reauthorized = await this.credentialStore.reauthorizeCredential({
        credentialId: existingCredential.id,
        organizationId: sessionOrgId,
        userId: cleanSessionUserId,
        connectedAccountSubject: connectedSubject,
        connectedAccountEmail: connectedEmail,
        encryptedRefreshToken,
        scopes: GOOGLE_DRIVE_OAUTH_SCOPES,
        expectedVersion: existingCredential.version,
        stateIssuedAt,
      });
      return reauthorized;
    }

    const credentialId = `gdrive_cred_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const credentialRecord: MonitoredSourceCredentialRecord = {
      id: credentialId,
      provider: 'google_drive',
      organizationId: sessionOrgId,
      userId: cleanSessionUserId,
      connectedAccountEmail: connectedEmail,
      connectedAccountSubject: connectedSubject,
      scopes: GOOGLE_DRIVE_OAUTH_SCOPES,
      encryptedRefreshToken,
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastRefreshedAt: new Date().toISOString(),
    };

    await this.credentialStore.saveCredential(credentialRecord);

    return credentialRecord;
  }

  /**
   * Disconnects and revokes a Google Drive credential:
   * 1. Marks credential revoked in monitoredSourceCredentials.
   * 2. Invalidates in-memory token cache.
   * 3. Pauses all associated active monitored sources in Firestore with CREDENTIAL_REVOKED.
   * 4. Records structured audit event.
   * 5. Preserves historical discoveries, recordings, and active C.5A ingestion leases!
   */
  async disconnectCredential(params: DisconnectCredentialParams): Promise<void> {
    const cleanCredId = (params.credentialId || '').trim();
    const cleanOwnerUserId = (params.userId || '').trim();
    const cleanActingUserId = (params.actingUserId || params.userId || '').trim();
    if (!cleanCredId || !cleanOwnerUserId) {
      throw new Error('credentialId and userId are required for disconnect.');
    }
    if (!cleanActingUserId) {
      throw new Error('actingUserId is required for disconnect.');
    }

    // 1. Ownership check and credential retrieval for the credential owner
    const cred = await this.credentialStore.getByIdForOwner(
      cleanCredId,
      params.organizationId,
      cleanOwnerUserId
    );
    if (!cred) {
      throw new Error(`Credential "${cleanCredId}" not found for this user.`);
    }

    // 2. Mark credential revoked with acting user attribution (skip if already revoked on retry)
    if (cred.status !== 'revoked') {
      await this.credentialStore.updateCredentialStatus(
        cleanCredId,
        'revoked',
        'USER_DISCONNECTED',
        { disconnectedAt: new Date().toISOString(), disconnectedBy: cleanActingUserId }
      );
    }

    // 3. Invalidate in-memory token cache for the credential owner
    if (params.tokenProvider) {
      params.tokenProvider.invalidateToken({
        sourceId: '',
        folderId: '',
        credentialRef: cleanCredId,
        organizationId: params.organizationId,
        userId: cleanOwnerUserId,
      });
    }

    // 4. Identify and atomically pause all active monitored sources AND their schedules
    const sourcesCol = this.db.collection('monitoredSources');
    const schedulesCol = this.db.collection('sourceSyncSchedules');
    if (typeof sourcesCol.where === 'function') {
      let q = sourcesCol.where('credentialRef', '==', cleanCredId).where('status', '==', 'active');
      if (params.organizationId !== undefined) {
        q = q.where('organizationId', '==', params.organizationId);
      }
      const activeSourcesSnap = await q.get();

      for (const doc of activeSourcesSnap.docs) {
        const docRef = sourcesCol.doc(doc.id);
        const schedRef = schedulesCol.doc(doc.id);
        const nowIso = new Date().toISOString();

        if (typeof this.db.runTransaction === 'function') {
          await this.db.runTransaction(async (tx) => {
            // Read both source and schedule BEFORE writing (Firestore invariant)
            const freshSourceSnap = await tx.get(docRef);
            const freshSchedSnap = await tx.get(schedRef);

            // Never recreate a source that was deleted between the initial query and this transaction
            if (!freshSourceSnap.exists) {
              return;
            }

            const freshSourceData = freshSourceSnap.data() as any;
            const sourceUpdates = {
              status: 'paused',
              errorMessage:
                'CREDENTIAL_REVOKED: The connected Google Drive account was disconnected by the user.',
              version: (freshSourceData?.version || 1) + 1,
              updatedAt: nowIso,
            };
            tx.set(docRef, sourceUpdates, { merge: true });

            if (freshSchedSnap.exists) {
              const schedData = freshSchedSnap.data() as any;
              tx.set(
                schedRef,
                {
                  status: 'paused',
                  activeDispatchId: null,
                  dispatchClaimOwner: null,
                  dispatchClaimExpiresAt: null,
                  dispatchFencingToken: (schedData?.dispatchFencingToken || 1) + 1,
                  version: (schedData?.version || 1) + 1,
                  updatedAt: nowIso,
                },
                { merge: true }
              );
            }
          });
        } else {
          if (typeof (docRef as any).get !== 'function') {
            throw new Error(
              `FRESH_SOURCE_READ_REQUIRED: Cannot safely disconnect monitored source "${doc.id}" without fresh document read support.`
            );
          }
          const freshSourceSnap = await (docRef as any).get();
          if (!freshSourceSnap.exists) {
            continue;
          }
          const freshSourceData = freshSourceSnap.data() as any;
          const sourceUpdates = {
            status: 'paused',
            errorMessage:
              'CREDENTIAL_REVOKED: The connected Google Drive account was disconnected by the user.',
            version: (freshSourceData?.version || 1) + 1,
            updatedAt: nowIso,
          };
          if (typeof (docRef as any).set === 'function') {
            await (docRef as any).set(sourceUpdates, { merge: true });
          }
          if (typeof (schedRef as any).get === 'function' && typeof (schedRef as any).set === 'function') {
            const schedSnap = await (schedRef as any).get();
            if (schedSnap.exists) {
              const schedData = schedSnap.data() as any;
              await (schedRef as any).set(
                {
                  status: 'paused',
                  activeDispatchId: null,
                  dispatchClaimOwner: null,
                  dispatchClaimExpiresAt: null,
                  dispatchFencingToken: (schedData?.dispatchFencingToken || 1) + 1,
                  version: (schedData?.version || 1) + 1,
                  updatedAt: nowIso,
                },
                { merge: true }
              );
            }
          }
        }
      }
    }

    // 5. Audit event attributing action to acting user
    if (params.auditLogger) {
      await params.auditLogger({
        action: 'google_drive_credential_disconnected',
        credentialId: cleanCredId,
        organizationId: params.organizationId,
        userId: cleanActingUserId,
        actorUserId: cleanActingUserId,
        credentialOwnerUserId: cleanOwnerUserId,
        timestamp: new Date().toISOString(),
      });
    }
  }
}
