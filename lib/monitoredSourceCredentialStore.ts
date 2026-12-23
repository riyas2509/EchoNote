/**
 * EchoNote Monitored Source Credential Store & DAO
 *
 * Phase 2, Step C.5B.5.4.2: Dedicated, tenant-isolated persistence DAO for
 * Google Drive OAuth credentials (monitoredSourceCredentials collection).
 *
 * Security Invariants:
 * 1. Refresh tokens are stored encrypted using versioned AES-256-GCM.
 * 2. Access tokens are NEVER persisted to Firestore or disk.
 * 3. Credential retrieval strictly enforces dual-key ownership (organizationId + userId).
 * 4. General-purpose DAO methods never decrypt or expose raw tokens.
 * 5. Distributed refresh lease coordination prevents concurrent token refresh races.
 */

import type {
  EncryptedPayload,
  MonitoredSourceCredentialRecord,
} from '../types.js';
import {
  MonitoredSourceProviderError,
} from './monitoredSourceProviderClient.js';
import type {
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from './monitoredSourceFirestoreAdapter.js';

export const CREDENTIALS_COLLECTION = 'monitoredSourceCredentials';

export interface PersistRefreshResultParams {
  credentialId: string;
  leaseOwner: string;
  expectedGeneration: number;
  expectedVersion?: number;
  lastRefreshedAt: string;
  rotatedEncryptedRefreshToken?: EncryptedPayload;
}

export interface PersistRefreshResultOutcome {
  success: boolean;
  reason?: 'NOT_FOUND' | 'REVOKED' | 'GENERATION_MISMATCH' | 'VERSION_MISMATCH';
  newVersion?: number;
}

export interface ReauthorizeCredentialParams {
  credentialId: string;
  organizationId: string | null;
  userId: string;
  connectedAccountSubject: string;
  connectedAccountEmail?: string;
  encryptedRefreshToken: EncryptedPayload;
  scopes?: string[];
  expectedVersion?: number;
  stateIssuedAt: string;
}

/**
 * Validates that a numeric lease generation value is a finite, non-negative integer.
 * Rejects NaN, positive/negative Infinity, negative integers, and fractional numbers.
 */
export function isValidLeaseGeneration(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 && Number.isFinite(val);
}

function parseValidTimestampMs(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (val instanceof Date) {
    const t = val.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const t = new Date(trimmed).getTime();
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export class MonitoredSourceCredentialStore {
  constructor(
    private readonly db: FirestoreLike,
    private readonly collectionName: string = CREDENTIALS_COLLECTION
  ) { }

  /**
   * Retrieves a credential record by its reference, strictly enforcing
   * tenant and user ownership at the DAO boundary.
   */
  async getByIdForOwner(
    credentialRef: string,
    organizationId: string | null,
    userId: string
  ): Promise<MonitoredSourceCredentialRecord | null> {
    const cleanRef = (credentialRef || '').trim();
    const cleanUserId = (userId || '').trim();
    if (!cleanRef || !cleanUserId) {
      return null;
    }

    const docRef = this.db.collection(this.collectionName).doc(cleanRef);
    let snap: FirestoreDocSnapshotLike;
    if (typeof docRef.get === 'function') {
      snap = await docRef.get();
    } else if (typeof this.db.runTransaction === 'function') {
      snap = await this.db.runTransaction(async (tx) => tx.get(docRef));
    } else {
      throw new Error('Firestore adapter does not support document reading.');
    }

    if (!snap || !snap.exists) {
      return null;
    }

    const cred = snap.data() as MonitoredSourceCredentialRecord;
    if (!cred) {
      return null;
    }

    // Strict dual-key tenant boundary check
    const orgMatches =
      (cred.organizationId === null && organizationId === null) ||
      (cred.organizationId === organizationId);
    const userMatches = cred.userId === cleanUserId;

    if (!orgMatches || !userMatches) {
      throw new MonitoredSourceProviderError({
        code: 'AUTHORIZATION_FAILED',
        message: `Tenant boundary violation: Credential "${cleanRef}" does not belong to user "${cleanUserId}" in organization "${organizationId}".`,
        statusCode: 403,
        retryable: false,
      });
    }

    return cred;
  }

  /**
   * Directly retrieves a credential by reference without ownership check.
   * Internal use ONLY for admin or background cleanup within trusted server context.
   */
  async getById(credentialRef: string): Promise<MonitoredSourceCredentialRecord | null> {
    const cleanRef = (credentialRef || '').trim();
    if (!cleanRef) return null;

    const docRef = this.db.collection(this.collectionName).doc(cleanRef);
    let snap: FirestoreDocSnapshotLike;
    if (typeof docRef.get === 'function') {
      snap = await docRef.get();
    } else if (typeof this.db.runTransaction === 'function') {
      snap = await this.db.runTransaction(async (tx) => tx.get(docRef));
    } else {
      return null;
    }

    if (!snap || !snap.exists) return null;
    return (snap.data() as MonitoredSourceCredentialRecord) || null;
  }

  /**
   * Persists an encrypted credential record.
   * Asserts that plaintext tokens are NEVER passed, and encrypted payload is intact.
   */
  async saveCredential(cred: MonitoredSourceCredentialRecord): Promise<void> {
    if (!cred || typeof cred !== 'object') {
      throw new Error('Invalid credential record provided for persistence.');
    }

    const cleanId = (cred.id || '').trim();
    const cleanUserId = (cred.userId || '').trim();
    if (!cleanId) {
      throw new Error('Credential record requires a non-empty id.');
    }
    if (!cleanUserId) {
      throw new Error('Credential record requires a non-empty userId.');
    }
    if (cred.provider !== 'google_drive') {
      throw new Error(`Unsupported credential provider: ${cred.provider}`);
    }

    // Security validation: verify encryptedRefreshToken structure
    const enc = cred.encryptedRefreshToken;
    if (
      !enc ||
      typeof enc !== 'object' ||
      typeof enc.ciphertext !== 'string' ||
      typeof enc.iv !== 'string' ||
      typeof enc.tag !== 'string' ||
      typeof enc.keyId !== 'string'
    ) {
      throw new Error(
        'SECURITY_VIOLATION: Plaintext or malformed encryptedRefreshToken provided to credential store.'
      );
    }

    // Assert no raw access token is present
    if ((cred as any).accessToken || (cred as any).access_token) {
      throw new Error(
        'SECURITY_VIOLATION: Attempted to persist access token in monitoredSourceCredentials.'
      );
    }

    const docRef = this.db.collection(this.collectionName).doc(cleanId);

    const resolveRecordData = (
      existingData: MonitoredSourceCredentialRecord | null
    ): MonitoredSourceCredentialRecord => {
      // ARCH-C5B54-07: Validate incoming leaseGeneration if provided
      if (typeof cred.leaseGeneration !== 'undefined') {
        if (!isValidLeaseGeneration(cred.leaseGeneration)) {
          throw new Error(
            `INVALID_ARGUMENT: leaseGeneration must be a non-negative integer. Received: ${cred.leaseGeneration}`
          );
        }
      }

      // ARCH-C5B54-07: Extract and validate existing stored generation
      let existingGen: number | undefined = undefined;
      if (existingData) {
        if (typeof existingData.leaseGeneration !== 'undefined') {
          if (!isValidLeaseGeneration(existingData.leaseGeneration)) {
            throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned leaseGeneration.');
          }
          existingGen = existingData.leaseGeneration;
        } else if (typeof existingData.refreshLease?.generation !== 'undefined') {
          if (!isValidLeaseGeneration(existingData.refreshLease.generation)) {
            throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned refreshLease.generation.');
          }
          existingGen = existingData.refreshLease.generation;
        }
      }

      let resolvedGen: number;
      if (typeof cred.leaseGeneration !== 'undefined') {
        resolvedGen = existingGen !== undefined ? Math.max(existingGen, cred.leaseGeneration) : cred.leaseGeneration;
      } else if (existingGen !== undefined) {
        resolvedGen = existingGen;
      } else {
        if (typeof cred.refreshLease?.generation !== 'undefined') {
          if (!isValidLeaseGeneration(cred.refreshLease.generation)) {
            throw new Error(
              `INVALID_ARGUMENT: refreshLease.generation must be a non-negative integer. Received: ${cred.refreshLease.generation}`
            );
          }
          resolvedGen = cred.refreshLease.generation;
        } else {
          resolvedGen = 0;
        }
      }

      // ARCH-C5B54-08: Revocation check - generic persistence cannot reactivate revoked credentials
      if (existingData && existingData.status === 'revoked' && cred.status !== 'revoked') {
        throw new Error(
          'INVALID_STATE: Cannot reactivate revoked credential via generic saveCredential. Explicit reauthorization is required.'
        );
      }

      // ARCH-C5B54-09: Token and version integrity check
      let resolvedVersion: number;
      let resolvedRefreshToken: EncryptedPayload;

      if (existingData) {
        const existingVersion =
          typeof existingData.version === 'number' && existingData.version > 0 ? existingData.version : 1;
        const incomingVersion =
          typeof cred.version === 'number' && cred.version > 0 ? cred.version : 1;

        if (incomingVersion < existingVersion) {
          throw new Error(
            `VERSION_MISMATCH: Stale credential version ${incomingVersion}. Stored version is ${existingVersion}.`
          );
        }

        const tokenPayloadMatches =
          existingData.encryptedRefreshToken &&
          existingData.encryptedRefreshToken.ciphertext === cred.encryptedRefreshToken.ciphertext &&
          existingData.encryptedRefreshToken.iv === cred.encryptedRefreshToken.iv &&
          existingData.encryptedRefreshToken.tag === cred.encryptedRefreshToken.tag &&
          existingData.encryptedRefreshToken.keyId === cred.encryptedRefreshToken.keyId;

        if (incomingVersion === existingVersion && !tokenPayloadMatches) {
          throw new Error(
            'TOKEN_CONFLICT: Cannot replace encrypted refresh token without incrementing credential version.'
          );
        }

        if (incomingVersion > existingVersion + 1) {
          throw new Error(
            `VERSION_MISMATCH: Version jump detected. Expected ${existingVersion + 1}, received ${incomingVersion}.`
          );
        }

        if (tokenPayloadMatches) {
          resolvedVersion = existingVersion;
          resolvedRefreshToken = existingData.encryptedRefreshToken;
        } else {
          resolvedVersion = incomingVersion;
          resolvedRefreshToken = {
            ciphertext: enc.ciphertext,
            iv: enc.iv,
            tag: enc.tag,
            keyId: enc.keyId,
          };
        }
      } else {
        resolvedVersion = typeof cred.version === 'number' && cred.version > 0 ? cred.version : 1;
        resolvedRefreshToken = {
          ciphertext: enc.ciphertext,
          iv: enc.iv,
          tag: enc.tag,
          keyId: enc.keyId,
        };
      }

      const docData: MonitoredSourceCredentialRecord = {
        id: cleanId,
        provider: 'google_drive',
        organizationId: cred.organizationId ?? existingData?.organizationId ?? null,
        userId: cleanUserId,
        connectedAccountEmail: cred.connectedAccountEmail ?? existingData?.connectedAccountEmail,
        connectedAccountSubject: cred.connectedAccountSubject ?? existingData?.connectedAccountSubject,
        scopes: Array.isArray(cred.scopes)
          ? cred.scopes
          : (existingData?.scopes || ['https://www.googleapis.com/auth/drive.readonly']),
        encryptedRefreshToken: resolvedRefreshToken,
        status: existingData?.status === 'revoked' ? 'revoked' : (cred.status || existingData?.status || 'active'),
        version: resolvedVersion,
        leaseGeneration: resolvedGen,
        createdAt: cred.createdAt || existingData?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt:
          cred.lastRefreshedAt !== undefined
            ? cred.lastRefreshedAt
            : (existingData?.lastRefreshedAt ?? null),
        revokedAt:
          existingData?.status === 'revoked'
            ? (existingData.revokedAt || new Date().toISOString())
            : (cred.revokedAt !== undefined ? cred.revokedAt : (existingData?.revokedAt ?? null)),
        revocationReason:
          existingData?.status === 'revoked'
            ? (existingData.revocationReason || 'REVOKED')
            : (cred.revocationReason !== undefined ? cred.revocationReason : (existingData?.revocationReason ?? null)),
        diagnosticMetadata:
          cred.diagnosticMetadata !== undefined
            ? cred.diagnosticMetadata
            : existingData?.diagnosticMetadata,
        refreshLease:
          cred.refreshLease !== undefined
            ? cred.refreshLease
            : (existingData?.refreshLease ?? null),
      };

      if (docData.diagnosticMetadata === undefined) {
        delete (docData as any).diagnosticMetadata;
      }

      return docData;
    };

    if (typeof this.db.runTransaction === 'function') {
      await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const existingData = snap && snap.exists ? (snap.data() as MonitoredSourceCredentialRecord) : null;
        const docData = resolveRecordData(existingData);
        tx.set(docRef, docData, { merge: true });
      });
    } else {
      let existingData: MonitoredSourceCredentialRecord | null = null;
      const col = this.db.collection(this.collectionName) as any;
      const doc = col.doc(cleanId);
      if (typeof doc.get === 'function') {
        try {
          const snap = await doc.get();
          if (snap && snap.exists) {
            existingData = snap.data() as MonitoredSourceCredentialRecord;
          }
        } catch {
          // Ignore in non-transactional fallback
        }
      }
      const docData = resolveRecordData(existingData);
      if (typeof doc.set === 'function') {
        await doc.set(docData, { merge: true });
      }
    }
  }

  /**
   * Updates credential status (e.g. active -> revoked or expired).
   */
  async updateCredentialStatus(
    credentialId: string,
    status: 'active' | 'revoked' | 'expired',
    reason?: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const cleanId = (credentialId || '').trim();
    if (!cleanId) return;

    const docRef = this.db.collection(this.collectionName).doc(cleanId);
    const updates: Record<string, any> = {
      status,
      updatedAt: new Date().toISOString(),
    };
    if (status === 'revoked') {
      updates.revokedAt = new Date().toISOString();
      updates.refreshLease = null;
      if (reason) updates.revocationReason = reason;
    }
    if (metadata) {
      updates.diagnosticMetadata = metadata;
      if (metadata.disconnectedBy) {
        updates.disconnectedBy = metadata.disconnectedBy;
      }
      if (metadata.disconnectedAt) {
        updates.disconnectedAt = metadata.disconnectedAt;
      }
    }

    if (typeof this.db.runTransaction === 'function') {
      await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const existingData = snap.exists ? (snap.data() as any) : null;
        const currentVersion =
          typeof existingData?.version === 'number' && existingData.version > 0
            ? existingData.version
            : 1;
        tx.set(
          docRef,
          {
            ...updates,
            version: currentVersion + 1,
          },
          { merge: true }
        );
      });
    } else {
      const col = this.db.collection(this.collectionName) as any;
      if (typeof col.doc(cleanId).set === 'function') {
        const existing = await this.getById(cleanId);
        const currentVersion =
          typeof existing?.version === 'number' && existing.version > 0 ? existing.version : 1;
        await col.doc(cleanId).set(
          {
            ...updates,
            version: currentVersion + 1,
          },
          { merge: true }
        );
      }
    }
  }

  /**
   * Updates lastRefreshedAt timestamp.
   */
  async updateLastRefreshedAt(
    credentialId: string,
    lastRefreshedAt: string
  ): Promise<void> {
    const cleanId = (credentialId || '').trim();
    if (!cleanId) return;

    const docRef = this.db.collection(this.collectionName).doc(cleanId);
    const updates = {
      lastRefreshedAt,
      updatedAt: new Date().toISOString(),
    };

    if (typeof this.db.runTransaction === 'function') {
      await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const existingData = snap.exists ? (snap.data() as any) : null;
        const currentVersion =
          typeof existingData?.version === 'number' && existingData.version > 0
            ? existingData.version
            : 1;
        tx.set(
          docRef,
          {
            ...updates,
            version: currentVersion + 1,
          },
          { merge: true }
        );
      });
    } else {
      const col = this.db.collection(this.collectionName) as any;
      if (typeof col.doc(cleanId).set === 'function') {
        const existing = await this.getById(cleanId);
        const currentVersion =
          typeof existing?.version === 'number' && existing.version > 0 ? existing.version : 1;
        await col.doc(cleanId).set(
          {
            ...updates,
            version: currentVersion + 1,
          },
          { merge: true }
        );
      }
    }
  }

  /**
   * Transactionally acquires a distributed refresh lease.
   * Prevents multiple worker instances from concurrently refreshing the same Google OAuth token.
   * Increments a monotonic lease generation counter upon each successful lease acquisition.
   */
  async acquireRefreshLease(
    credentialId: string,
    leaseOwner: string,
    leaseDurationMs: number = 30_000
  ): Promise<{ acquired: boolean; cred?: MonitoredSourceCredentialRecord }> {
    const cleanId = (credentialId || '').trim();
    const cleanOwner = (leaseOwner || '').trim();
    if (!cleanId || !cleanOwner) {
      return { acquired: false };
    }

    const docRef = this.db.collection(this.collectionName).doc(cleanId);

    if (typeof this.db.runTransaction !== 'function') {
      // Fallback for non-transactional test doubles
      const snap = typeof docRef.get === 'function' ? await docRef.get() : null;
      if (!snap || !snap.exists) return { acquired: false };
      const cred = snap.data() as MonitoredSourceCredentialRecord;
      if (cred.status !== 'active') return { acquired: false, cred };
      const now = Date.now();
      if (cred.refreshLease?.leaseExpiresAt) {
        const expiresAt = new Date(cred.refreshLease.leaseExpiresAt).getTime();
        if (expiresAt > now && cred.refreshLease.leaseOwner !== cleanOwner) {
          return { acquired: false, cred };
        }
      }
      let currentDurableGen = 0;
      if (typeof cred.leaseGeneration !== 'undefined') {
        if (!isValidLeaseGeneration(cred.leaseGeneration)) {
          throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned leaseGeneration.');
        }
        currentDurableGen = cred.leaseGeneration;
      } else if (typeof cred.refreshLease?.generation !== 'undefined') {
        if (!isValidLeaseGeneration(cred.refreshLease.generation)) {
          throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned refreshLease.generation.');
        }
        currentDurableGen = cred.refreshLease.generation;
      }
      const nextGen = currentDurableGen + 1;
      const leaseExpiresAt = new Date(now + leaseDurationMs).toISOString();
      const updatedCred: MonitoredSourceCredentialRecord = {
        ...cred,
        leaseGeneration: nextGen,
        refreshLease: {
          leaseOwner: cleanOwner,
          leaseExpiresAt,
          generation: nextGen,
        },
        updatedAt: new Date().toISOString(),
      };
      const col = this.db.collection(this.collectionName) as any;
      if (typeof col.doc(cleanId).set === 'function') {
        await col.doc(cleanId).set(updatedCred, { merge: true });
      }
      return { acquired: true, cred: updatedCred };
    }

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { acquired: false };
      }
      const cred = snap.data() as MonitoredSourceCredentialRecord;
      if (cred.status !== 'active') {
        return { acquired: false, cred };
      }

      const now = Date.now();
      if (cred.refreshLease && cred.refreshLease.leaseExpiresAt) {
        const expiresAt = new Date(cred.refreshLease.leaseExpiresAt).getTime();
        // Lease is actively held by another owner and has not expired
        if (expiresAt > now && cred.refreshLease.leaseOwner !== cleanOwner) {
          return { acquired: false, cred };
        }
      }

      let currentDurableGen = 0;
      if (typeof cred.leaseGeneration !== 'undefined') {
        if (!isValidLeaseGeneration(cred.leaseGeneration)) {
          throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned leaseGeneration.');
        }
        currentDurableGen = cred.leaseGeneration;
      } else if (typeof cred.refreshLease?.generation !== 'undefined') {
        if (!isValidLeaseGeneration(cred.refreshLease.generation)) {
          throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned refreshLease.generation.');
        }
        currentDurableGen = cred.refreshLease.generation;
      }
      const nextGen = currentDurableGen + 1;
      const leaseExpiresAt = new Date(now + leaseDurationMs).toISOString();
      const updatedLease = {
        leaseOwner: cleanOwner,
        leaseExpiresAt,
        generation: nextGen,
      };

      tx.set(
        docRef,
        {
          leaseGeneration: nextGen,
          refreshLease: updatedLease,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      return {
        acquired: true,
        cred: {
          ...cred,
          leaseGeneration: nextGen,
          refreshLease: updatedLease,
        },
      };
    });
  }

  /**
   * Transactionally releases a distributed refresh lease.
   * If expectedGeneration is provided, the lease is only cleared if the current lease generation matches.
   */
  async releaseRefreshLease(
    credentialId: string,
    leaseOwner: string,
    expectedGeneration?: number,
    updates?: Partial<MonitoredSourceCredentialRecord>
  ): Promise<boolean> {
    const cleanId = (credentialId || '').trim();
    const cleanOwner = (leaseOwner || '').trim();
    if (!cleanId) return false;

    if (typeof expectedGeneration !== 'undefined') {
      if (!isValidLeaseGeneration(expectedGeneration)) {
        throw new Error('INVALID_ARGUMENT: expectedGeneration must be a non-negative integer.');
      }
    }

    const docRef = this.db.collection(this.collectionName).doc(cleanId);
    const applyUpdates = {
      ...(updates || {}),
      refreshLease: null,
      updatedAt: new Date().toISOString(),
    };

    if (typeof this.db.runTransaction === 'function') {
      return this.db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) return false;
        const cred = snap.data() as MonitoredSourceCredentialRecord;
        if (cred.refreshLease) {
          if (cred.refreshLease.leaseOwner !== cleanOwner) {
            return false;
          }
          if (typeof expectedGeneration === 'number' && cred.refreshLease.generation !== expectedGeneration) {
            return false;
          }
        }
        tx.set(docRef, applyUpdates, { merge: true });
        return true;
      });
    } else {
      const col = this.db.collection(this.collectionName) as any;
      if (typeof col.doc(cleanId).set === 'function') {
        await col.doc(cleanId).set(applyUpdates, { merge: true });
        return true;
      }
      return false;
    }
  }

  /**
   * Transactionally persists the result of a token refresh operation.
   *
   * Validates:
   * 1. Credential status is still 'active' (fails closed if revoked in the meantime).
   * 2. Lease generation matches expectedGeneration (discards stale write if lease was superseded).
   * 3. Credential version matches expectedVersion (optimistic concurrency protection).
   *
   * If rotatedEncryptedRefreshToken is provided (ARCH-C5B54-03), updates encryptedRefreshToken
   * and increments the monotonic version number atomically.
   */
  async persistRefreshResult(
    params: PersistRefreshResultParams
  ): Promise<PersistRefreshResultOutcome> {
    const cleanId = (params.credentialId || '').trim();
    const cleanOwner = (params.leaseOwner || '').trim();
    if (!cleanId || !cleanOwner) {
      return { success: false, reason: 'NOT_FOUND' };
    }

    if (!isValidLeaseGeneration(params.expectedGeneration)) {
      return { success: false, reason: 'GENERATION_MISMATCH' };
    }

    const docRef = this.db.collection(this.collectionName).doc(cleanId);

    const executeInTx = async (
      txGet: () => Promise<FirestoreDocSnapshotLike>,
      txSet: (data: any) => Promise<void> | void
    ): Promise<PersistRefreshResultOutcome> => {
      const snap = await txGet();
      if (!snap || !snap.exists) {
        return { success: false, reason: 'NOT_FOUND' };
      }
      const cred = snap.data() as MonitoredSourceCredentialRecord;
      if (!cred) {
        return { success: false, reason: 'NOT_FOUND' };
      }

      // 1. Status check: Revocation during refresh prevents reactivation or update
      if (cred.status !== 'active') {
        return { success: false, reason: 'REVOKED' };
      }

      // 2. Generation check: lease must be owned by cleanOwner with matching generation
      if (
        !cred.refreshLease ||
        cred.refreshLease.leaseOwner !== cleanOwner ||
        cred.refreshLease.generation !== params.expectedGeneration
      ) {
        return { success: false, reason: 'GENERATION_MISMATCH' };
      }

      // 3. Version check: optimistic concurrency check on credential version
      if (
        typeof params.expectedVersion === 'number' &&
        typeof cred.version === 'number' &&
        cred.version !== params.expectedVersion
      ) {
        return { success: false, reason: 'VERSION_MISMATCH' };
      }

      const currentVersion = typeof cred.version === 'number' && cred.version > 0 ? cred.version : 1;
      const updates: Partial<MonitoredSourceCredentialRecord> = {
        lastRefreshedAt: params.lastRefreshedAt,
        refreshLease: null,
        updatedAt: new Date().toISOString(),
      };

      let newVersion = currentVersion;
      if (params.rotatedEncryptedRefreshToken) {
        updates.encryptedRefreshToken = params.rotatedEncryptedRefreshToken;
        newVersion = currentVersion + 1;
        updates.version = newVersion;
      }

      await txSet(updates);
      return { success: true, newVersion };
    };

    if (typeof this.db.runTransaction === 'function') {
      return this.db.runTransaction(async (tx) => {
        return executeInTx(
          () => tx.get(docRef),
          (data) => tx.set(docRef, data, { merge: true })
        );
      });
    } else {
      const col = this.db.collection(this.collectionName) as any;
      return executeInTx(
        () => (typeof docRef.get === 'function' ? docRef.get() : col.doc(cleanId).get()),
        (data) => col.doc(cleanId).set(data, { merge: true })
      );
    }
  }

  /**
   * Finds an active credential by user, organization, and Google account email or subject.
   * Used during OAuth reconnection to retain existing refresh token if Google omits it.
   */
  async findActiveByAccount(
    provider: 'google_drive',
    organizationId: string | null,
    userId: string,
    connectedAccountSubject?: string,
    connectedAccountEmail?: string
  ): Promise<MonitoredSourceCredentialRecord | null> {
    const colRef = this.db.collection(this.collectionName);
    if (typeof colRef.where !== 'function') {
      return null;
    }

    let q = colRef.where('provider', '==', provider).where('userId', '==', userId);
    if (organizationId !== undefined) {
      q = q.where('organizationId', '==', organizationId);
    }
    q = q.where('status', '==', 'active');

    const snap = await q.get();
    if (snap.empty) {
      return null;
    }

    const sub = (connectedAccountSubject || '').trim();
    const email = (connectedAccountEmail || '').trim().toLowerCase();

    for (const doc of snap.docs) {
      const data = doc.data() as MonitoredSourceCredentialRecord;
      if (sub && data.connectedAccountSubject === sub) {
        return data;
      }
      if (email && data.connectedAccountEmail?.toLowerCase() === email) {
        return data;
      }
    }

    // If no specific account match but single active credential for user exists
    if (snap.docs.length === 1 && !sub && !email) {
      return snap.docs[0].data() as MonitoredSourceCredentialRecord;
    }

    return null;
  }

  /**
   * Finds any credential record matching account subject/email for a user (active or revoked).
   */
  async findByAccount(
    provider: 'google_drive',
    organizationId: string | null,
    userId: string,
    connectedAccountSubject?: string,
    connectedAccountEmail?: string
  ): Promise<MonitoredSourceCredentialRecord | null> {
    const colRef = this.db.collection(this.collectionName);
    if (typeof colRef.where !== 'function') {
      return null;
    }

    let q = colRef.where('provider', '==', provider).where('userId', '==', userId);
    if (organizationId !== undefined) {
      q = q.where('organizationId', '==', organizationId);
    }

    const snap = await q.get();
    if (snap.empty) {
      return null;
    }

    const sub = (connectedAccountSubject || '').trim();
    const email = (connectedAccountEmail || '').trim().toLowerCase();

    for (const doc of snap.docs) {
      const data = doc.data() as MonitoredSourceCredentialRecord;
      if (sub && data.connectedAccountSubject === sub) {
        return data;
      }
      if (email && data.connectedAccountEmail?.toLowerCase() === email) {
        return data;
      }
    }

    // If no specific account match but single credential for user exists
    if (snap.docs.length === 1 && !sub && !email) {
      return snap.docs[0].data() as MonitoredSourceCredentialRecord;
    }

    return null;
  }

  /**
   * Reauthorizes an existing credential via user-authorized OAuth reconnection.
   * Narrowly scoped lifecycle transition:
   * 1. Validates ownership (userId, organizationId, connectedAccountSubject).
   * 2. Atomic protection against concurrent disconnect: fails if revokedAt >= stateIssuedAt.
   * 3. Validates durable leaseGeneration without resetting fencing.
   * 4. Updates encryptedRefreshToken, transitions status -> active, increments version atomically.
   */
  async reauthorizeCredential(
    params: ReauthorizeCredentialParams
  ): Promise<MonitoredSourceCredentialRecord> {
    const cleanId = (params.credentialId || '').trim();
    const cleanUserId = (params.userId || '').trim();
    const cleanSubject = (params.connectedAccountSubject || '').trim();
    if (!cleanId || !cleanUserId || !cleanSubject) {
      throw new Error('credentialId, userId, and connectedAccountSubject are required for reauthorization.');
    }

    const enc = params.encryptedRefreshToken;
    if (
      !enc ||
      typeof enc !== 'object' ||
      typeof enc.ciphertext !== 'string' ||
      typeof enc.iv !== 'string' ||
      typeof enc.tag !== 'string' ||
      typeof enc.keyId !== 'string'
    ) {
      throw new Error('SECURITY_VIOLATION: Plaintext or malformed encryptedRefreshToken provided.');
    }

    if (typeof params.stateIssuedAt !== 'undefined') {
      const parsedTime = parseValidTimestampMs(params.stateIssuedAt);
      if (parsedTime === null) {
        throw new Error('INVALID_ARGUMENT: stateIssuedAt must be a valid ISO date string.');
      }
    }

    const docRef = this.db.collection(this.collectionName).doc(cleanId);

    const executeInTx = async (
      txGet: () => Promise<FirestoreDocSnapshotLike>,
      txSet: (data: any) => Promise<void> | void
    ): Promise<MonitoredSourceCredentialRecord> => {
      const snap = await txGet();
      if (!snap || !snap.exists) {
        throw new Error(`Credential "${cleanId}" not found for reauthorization.`);
      }
      const existing = snap.data() as MonitoredSourceCredentialRecord;

      // 1. Tenant and identity ownership check
      if (existing.userId !== cleanUserId) {
        throw new MonitoredSourceProviderError({
          code: 'AUTHORIZATION_FAILED',
          message: `Cannot reauthorize credential belonging to another user.`,
          statusCode: 403,
          retryable: false,
        });
      }
      if (params.organizationId !== undefined && existing.organizationId !== params.organizationId) {
        throw new MonitoredSourceProviderError({
          code: 'AUTHORIZATION_FAILED',
          message: `Cannot reauthorize credential across tenant boundary.`,
          statusCode: 403,
          retryable: false,
        });
      }
      if (existing.connectedAccountSubject !== cleanSubject) {
        throw new MonitoredSourceProviderError({
          code: 'AUTHORIZATION_FAILED',
          message: `Subject mismatch during reauthorization. Expected ${existing.connectedAccountSubject}, received ${cleanSubject}.`,
          statusCode: 403,
          retryable: false,
        });
      }

      // 2. Revocation timestamp fencing (ARCH-C5B54-08 & ARCH-C5B54-10)
      if (existing.status === 'revoked') {
        if (!existing.revokedAt) {
          throw new Error('INTEGRITY_ERROR: Revoked credential is missing revokedAt timestamp.');
        }
        const revokedTime = parseValidTimestampMs(existing.revokedAt);
        if (revokedTime === null) {
          throw new Error('INTEGRITY_ERROR: Revoked credential has invalid or malformed revokedAt timestamp.');
        }

        if (!params.stateIssuedAt) {
          throw new Error('INVALID_ARGUMENT: stateIssuedAt is required to reauthorize a revoked credential.');
        }
        const stateIssuedTime = parseValidTimestampMs(params.stateIssuedAt);
        if (stateIssuedTime === null) {
          throw new Error('INVALID_ARGUMENT: stateIssuedAt must be a valid ISO date string.');
        }

        if (stateIssuedTime <= revokedTime) {
          throw new Error(
            'STALE_CALLBACK: Credential was revoked after this authorization flow was initiated. Reactivation rejected.'
          );
        }
      }

      // 3. Expected version check (optimistic concurrency)
      const existingVersion = typeof existing.version === 'number' && existing.version > 0 ? existing.version : 1;
      if (typeof params.expectedVersion === 'number' && existingVersion !== params.expectedVersion) {
        throw new Error(
          `VERSION_MISMATCH: Stale credential version ${params.expectedVersion}. Current stored version is ${existingVersion}.`
        );
      }

      // 4. Validate durable leaseGeneration
      let durableGen = 0;
      if (typeof existing.leaseGeneration !== 'undefined') {
        if (!isValidLeaseGeneration(existing.leaseGeneration)) {
          throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned leaseGeneration.');
        }
        durableGen = existing.leaseGeneration;
      } else if (typeof existing.refreshLease?.generation !== 'undefined') {
        if (!isValidLeaseGeneration(existing.refreshLease.generation)) {
          throw new Error('INTEGRITY_ERROR: Stored credential has invalid or poisoned refreshLease.generation.');
        }
        durableGen = existing.refreshLease.generation;
      }

      // 5. Atomic reauthorization update:
      // Bumps version by 1, transitions status to active, clears lease, resets revocation fields
      const newVersion = existingVersion + 1;
      const updatedCred: MonitoredSourceCredentialRecord = {
        ...existing,
        status: 'active',
        version: newVersion,
        encryptedRefreshToken: {
          ciphertext: enc.ciphertext,
          iv: enc.iv,
          tag: enc.tag,
          keyId: enc.keyId,
        },
        leaseGeneration: durableGen,
        refreshLease: null,
        revokedAt: null,
        revocationReason: null,
        lastRefreshedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        connectedAccountEmail: params.connectedAccountEmail ?? existing.connectedAccountEmail,
        scopes: Array.isArray(params.scopes) ? params.scopes : existing.scopes,
      };

      await txSet(updatedCred);
      return updatedCred;
    };

    if (typeof this.db.runTransaction === 'function') {
      return this.db.runTransaction(async (tx) => {
        return executeInTx(
          () => tx.get(docRef),
          (data) => tx.set(docRef, data, { merge: true })
        );
      });
    } else {
      const col = this.db.collection(this.collectionName) as any;
      return executeInTx(
        () => (typeof docRef.get === 'function' ? docRef.get() : col.doc(cleanId).get()),
        (data) => col.doc(cleanId).set(data, { merge: true })
      );
    }
  }

  /**
   * Lists all credentials belonging to a user/organization.
   */
  async listCredentialsForOwner(
    organizationId: string | null,
    userId: string
  ): Promise<MonitoredSourceCredentialRecord[]> {
    const colRef = this.db.collection(this.collectionName);
    if (typeof colRef.where !== 'function') {
      return [];
    }

    let q = colRef.where('userId', '==', userId);
    if (organizationId !== undefined) {
      q = q.where('organizationId', '==', organizationId);
    }

    const snap = await q.get();
    if (snap.empty) return [];

    return snap.docs.map((d) => d.data() as MonitoredSourceCredentialRecord);
  }
}
