/**
 * EchoNote Monitored Source Internal Runtime Consumer & Worker Routes
 *
 * Phase 2, Step C.5A.2.2.2.2: Remediation for Finding F-09.
 *
 * Implements:
 * 1. MonitoredSourceRegistry: Explicit server-side dependency container managing
 *    bridge retention, active state, and clean shutdown.
 * 2. MonitoredSourceInternalConsumer: Concrete internal execution service for
 *    processing discovered audio through the retained bridge.
 * 3. registerMonitoredSourceInternalWorkerRoutes: Authenticated internal HTTP endpoint
 *    (POST /api/workers/monitored-source-import) guarded by OIDC.
 */

import crypto from 'crypto';
import type { Express, Request, Response, NextFunction } from 'express';
import type {
  DiscoveredAudioPayload,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDiscoveryStatus,
  MonitoredSourceRecord,
} from '../types.js';
import {
  assertActorTenantMatch,
  buildCanonicalVersionIdentity,
  buildSourceImportIdempotencyKey,
  MonitoredSourceError,
  type ImportDiscoveredAudioParams,
  type ImportDiscoveredAudioResult,
  type MonitoredSourceIngestionBridge,
} from './monitoredSourceService.js';
import type { MonitoredSourceOutboxPersistenceAdapter } from './monitoredSourceFirestoreAdapter.js';
import type { RetentionActorContext } from './retentionPolicyService.js';
import type {
  MonitoredSourceProviderClient,
  MonitoredSourceTokenProvider,
  ProviderAuthContext,
} from './monitoredSourceProviderClient.js';
import {
  type WorkerOidcConfig,
  createGoogleOidcVerifier,
} from './ingestionWorkerRoutes.js';
import { completeDiscoveryWithPublicationGate } from './transcriptPublicationGate.js';

// ============================================================================
// Server-Side Dependency Registry
// ============================================================================

export class MonitoredSourceRegistry {
  private static instance: MonitoredSourceRegistry | null = null;
  private bridge: MonitoredSourceIngestionBridge | null = null;
  private enabled = false;

  static getInstance(): MonitoredSourceRegistry {
    if (!MonitoredSourceRegistry.instance) {
      MonitoredSourceRegistry.instance = new MonitoredSourceRegistry();
    }
    return MonitoredSourceRegistry.instance;
  }

  static resetForTesting(): void {
    if (MonitoredSourceRegistry.instance) {
      MonitoredSourceRegistry.instance.shutdown();
      MonitoredSourceRegistry.instance = null;
    }
  }

  initialize(bridge: MonitoredSourceIngestionBridge | null, enabled: boolean): void {
    this.bridge = bridge;
    this.enabled = enabled;
  }

  getBridge(): MonitoredSourceIngestionBridge | null {
    return this.bridge;
  }

  isActive(): boolean {
    return this.enabled && this.bridge !== null;
  }

  shutdown(): void {
    this.bridge = null;
    this.enabled = false;
  }
}

// ============================================================================
// Internal Runtime Consumer
// ============================================================================

export interface ProcessDiscoveredAudioParams {
  actor: RetentionActorContext;
  sourceId?: string;
  source?: Partial<MonitoredSourceRecord> | MonitoredSourceRecord;
  payload: DiscoveredAudioPayload;
  workerId?: string;
  projectId?: string | null;
}

export class MonitoredSourceInternalConsumer {
  constructor(private readonly registry: MonitoredSourceRegistry = MonitoredSourceRegistry.getInstance()) { }

  async processDiscoveredAudio(
    params: ProcessDiscoveredAudioParams
  ): Promise<ImportDiscoveredAudioResult> {
    const bridge = this.registry.getBridge();
    if (!bridge || !this.registry.isActive()) {
      throw new MonitoredSourceError(
        'SOURCE_NOT_FOUND',
        'Monitored source runtime consumer is inactive or disabled by configuration.'
      );
    }

    const sourceId = (params.sourceId || params.source?.id || '').trim();
    if (!sourceId) {
      throw new MonitoredSourceError('INVALID_SOURCE', 'Valid sourceId is required.');
    }

    // Retrieve authoritative source from persistent storage via bridge
    const authoritativeSource = await bridge.getSource(sourceId);
    if (!authoritativeSource) {
      throw new MonitoredSourceError(
        'SOURCE_NOT_FOUND',
        `Monitored source "${sourceId}" was not found.`
      );
    }

    if (authoritativeSource.status !== 'active') {
      throw new MonitoredSourceError(
        'SOURCE_INACTIVE',
        `Monitored source "${authoritativeSource.id}" is in state "${authoritativeSource.status}". Only active sources can import audio.`
      );
    }

    // Validate caller did not attempt to tamper with or substitute source metadata
    if (params.source) {
      if (params.source.userId && params.source.userId !== authoritativeSource.userId) {
        throw new MonitoredSourceError(
          'TAMPERED_METADATA',
          'Request attempts to substitute source userId.'
        );
      }
      if (
        params.source.organizationId !== undefined &&
        params.source.organizationId !== authoritativeSource.organizationId
      ) {
        throw new MonitoredSourceError(
          'TAMPERED_METADATA',
          'Request attempts to substitute source organizationId.'
        );
      }
      if (params.source.id && params.source.id !== authoritativeSource.id) {
        throw new MonitoredSourceError(
          'TAMPERED_METADATA',
          'Request attempts to substitute source id.'
        );
      }
      if (
        params.source.sourceType &&
        params.source.sourceType !== authoritativeSource.sourceType
      ) {
        throw new MonitoredSourceError(
          'TAMPERED_METADATA',
          'Request attempts to substitute source sourceType.'
        );
      }
      if (
        params.source.folderId &&
        params.source.folderId !== authoritativeSource.folderId
      ) {
        throw new MonitoredSourceError(
          'TAMPERED_METADATA',
          'Request attempts to substitute source folderId.'
        );
      }
    }

    // Validate actor relationship against authoritative persisted source data
    assertActorTenantMatch(
      params.actor,
      authoritativeSource.organizationId,
      authoritativeSource.userId
    );

    // Validate project ownership/association if projectId is supplied
    if (params.projectId) {
      const deps = bridge.getDeps?.();
      if (deps?.uploadAuthAdapter && typeof deps.uploadAuthAdapter.canAccessProject === 'function') {
        const canAccess = await deps.uploadAuthAdapter.canAccessProject(
          params.actor,
          params.projectId,
          authoritativeSource.organizationId
        );
        if (!canAccess) {
          throw new MonitoredSourceError(
            'PROJECT_FORBIDDEN',
            `Actor "${params.actor.uid}" is not authorized to access project "${params.projectId}".`
          );
        }
      }
    }

    // Ensure payload conforms to authoritative source
    if (params.payload.sourceId && params.payload.sourceId !== authoritativeSource.id) {
      throw new MonitoredSourceError(
        'INVALID_PAYLOAD',
        `Payload sourceId "${params.payload.sourceId}" does not match authoritative source "${authoritativeSource.id}".`
      );
    }
    params.payload.sourceId = authoritativeSource.id;

    const workerId = (params.workerId || '').trim() || `worker_inv_${crypto.randomBytes(8).toString('hex')}`;

    return bridge.importDiscoveredAudio({
      actor: params.actor,
      source: authoritativeSource,
      payload: params.payload,
      workerId,
      projectId: params.projectId,
    });
  }
}

// ============================================================================
// Discovery Outbox to C.5A Ingestion Bridge Orchestrator
// ============================================================================

/**
 * Builds the canonical C.5A import idempotency key for a discovery record.
 * Uses the exact same version-identity convention (`rev:${revision}`, `mod:${modifiedAt}`, etc.)
 * as monitoredSourceService.ts to guarantee 100% key consistency across all layers.
 */
export function buildDiscoveryImportIdempotencyKey(
  sourceId: string,
  discovery: {
    providerArtifactId: string;
    providerRevision?: string | null;
    providerModifiedAt?: string | null;
  }
): string {
  const versionIdentity = buildCanonicalVersionIdentity({
    providerRevision: discovery.providerRevision,
    providerModifiedAt: discovery.providerModifiedAt,
  });
  return buildSourceImportIdempotencyKey(sourceId, discovery.providerArtifactId, versionIdentity ?? 'pending');
}

export interface ImportDiscoveredAudioRecordDeps {
  bridge: MonitoredSourceIngestionBridge;
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  nowProvider?: () => number;
  providerClientFactory?: (source: MonitoredSourceRecord) => Promise<MonitoredSourceProviderClient>;
  tokenProvider?: MonitoredSourceTokenProvider;
}

export interface ImportDiscoveredAudioRecordParams {
  actor: RetentionActorContext;
  source: MonitoredSourceRecord;
  discovery: MonitoredSourceDiscoveryRecord;
  openStream?: () => Promise<NodeJS.ReadableStream | ReadableStream<Uint8Array> | Buffer>;
  expectedFencingToken?: number;
  workerId?: string;
  projectId?: string | null;
  nowIso?: string;
}

/**
 * Safely bridges a discovered audio outbox record into the authoritative C.5A
 * ingestion pipeline, updating discovery status through the valid state machine.
 *
 * Implements authoritative C.5A lease inspection and recovery (DEF-C5B5-04):
 * - If discovery is already 'completed', returns idempotent replay.
 * - If discovery is 'processing':
 *   - Checks authoritative C.5A import attempt.
 *   - If attempt already completed, reconciles recording and marks discovery 'completed'.
 *   - If an unexpired lease is held by another worker, rejects competing import (LEASE_CONFLICT).
 *   - If attempt is in ambiguous state (promotion_pending), halts with AMBIGUOUS_OUTCOME.
 *   - If lease expired, safely transitions 'processing' -> 'failed' before acquiring fresh lease.
 * - Transitions to 'processing' with canonical activeImportKey.
 * - Delegates streaming import to C.5A bridge.
 * - On success: transitions to 'completed' with canonicalRecordingId and activeImportKey.
 * - On failure: transitions to 'failed' to preserve recoverability for future cycles.
 */
export async function importDiscoveredAudioRecord(
  deps: ImportDiscoveredAudioRecordDeps,
  params: ImportDiscoveredAudioRecordParams
): Promise<ImportDiscoveredAudioResult> {
  const { bridge, persistence } = deps;
  const { actor, source, discovery, openStream, expectedFencingToken, workerId, projectId } = params;
  const nowMs = deps.nowProvider ? deps.nowProvider() : Date.now();
  const nowIso = params.nowIso ?? new Date(nowMs).toISOString();

  // SEC-C5B542-01: Authoritative actor identity derived strictly from authoritative source record.
  // Never trust caller-supplied actor identity to prevent user impersonation or cross-tenant spoofing.
  const authoritativeActor: RetentionActorContext = {
    uid: source.userId,
    orgId: source.organizationId,
  };

  // 1. Tenant match validation
  assertActorTenantMatch(authoritativeActor, source.organizationId, source.userId);
  if (
    discovery.sourceId !== source.id ||
    discovery.organizationId !== source.organizationId ||
    discovery.userId !== source.userId
  ) {
    throw new MonitoredSourceError(
      'TENANT_MISMATCH',
      `Discovery record "${discovery.id}" tenant does not match source "${source.id}".`
    );
  }

  // 2. Compute canonical idempotency key
  const canonicalImportKey = buildDiscoveryImportIdempotencyKey(source.id, discovery);

  // 3. Inspect durable discovery record
  const currentDiscovery = await persistence.getDiscovery(discovery.id);
  if (!currentDiscovery) {
    throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Discovery record "${discovery.id}" does not exist.`);
  }

  // Pre-C.5A lease: reject claims for superseded or unsupported discoveries
  if (currentDiscovery.status === 'superseded') {
    throw new MonitoredSourceError(
      'INVALID_STATE',
      `Discovery "${discovery.id}" has been superseded (file deleted or modified in provider) and cannot be imported.`
    );
  }
  if (currentDiscovery.status === 'unsupported') {
    throw new MonitoredSourceError(
      'INVALID_STATE',
      `Discovery "${discovery.id}" is marked unsupported and cannot be imported.`
    );
  }
  if (currentDiscovery.status === 'purged_recording') {
    throw new MonitoredSourceError(
      'INVALID_STATE',
      `Discovery "${discovery.id}" references a purged recording and cannot be imported.`
    );
  }

  // 4. Idempotent check: if already completed or enqueued, return cached recording
  if (
    (currentDiscovery.status === 'completed' || currentDiscovery.status === 'enqueued') &&
    currentDiscovery.canonicalRecordingId
  ) {
    return {
      outcome: 'already_imported',
      sourceId: source.id,
      providerArtifactId: discovery.providerArtifactId,
      recordingId: currentDiscovery.canonicalRecordingId,
      sessionId: '',
      deduplicated: true,
      contentHash: '',
      fileSize: discovery.fileSize,
      provenance: {
        sourceId: source.id,
        sourceType: source.sourceType,
        providerArtifactId: discovery.providerArtifactId,
        originalFileName: discovery.fileName,
        providerRevision: discovery.providerRevision ?? null,
        providerModifiedAt: discovery.providerModifiedAt ?? null,
        importedAt: currentDiscovery.updatedAt,
        contentHash: '',
        fileSize: discovery.fileSize,
      },
      idempotentReplay: true,
    };
  }

  // 5. Crash / Interruption Recovery for records in 'processing' (DEF-C5B5-04 remediation)
  if (currentDiscovery.status === 'processing') {
    const attempt = await persistence.getImportAttempt(canonicalImportKey);

    // Case 5a: C.5A import attempt already completed or duplicate linked
    if (attempt && (attempt.status === 'completed' || attempt.status === 'duplicate_linked') && attempt.recordingId) {
      // First, check whether the linked recording already has a verified published transcript
      let effectiveWorkerId = workerId;
      let effectiveFencingToken = expectedFencingToken;
      if (!effectiveWorkerId || typeof effectiveFencingToken !== 'number') {
        const sched = await persistence.getSchedule(source.id);
        if (sched && sched.dispatchClaimOwner && typeof sched.dispatchFencingToken === 'number') {
          effectiveWorkerId = sched.dispatchClaimOwner;
          effectiveFencingToken = sched.dispatchFencingToken;
        }
      }

      let gateSuccess = false;
      try {
        const gateRes = await completeDiscoveryWithPublicationGate({
          discoveryId: discovery.id,
          expectedRecordingId: attempt.recordingId,
          expectedJobId: attempt.jobId,
          expectedTranscriptionAttemptId: (attempt as any).transcriptionAttemptId || (attempt as any).attemptId,
          expectedContentHash: attempt.contentHash,
          persistence,
          expectedFencingToken: effectiveFencingToken,
          nowIso,
          workerId: effectiveWorkerId,
        });
        gateSuccess = Boolean(gateRes.success);
      } catch {
        gateSuccess = false;
      }

      if (!gateSuccess) {
        // Transcript not yet published: transition to nonterminal 'enqueued'
        await persistence.updateDiscoveryStatus({
          discoveryId: discovery.id,
          toStatus: 'enqueued',
          fromStatuses: ['processing'],
          expectedFencingToken,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          canonicalRecordingId: attempt.recordingId,
          activeImportKey: canonicalImportKey,
          lastError: null,
          nowIso,
        });
      }

      return {
        outcome: attempt.status === 'duplicate_linked' ? 'duplicate_linked' : 'already_imported',
        sourceId: source.id,
        providerArtifactId: discovery.providerArtifactId,
        recordingId: attempt.recordingId,
        sessionId: attempt.sessionId,
        jobId: attempt.jobId ?? null,
        deduplicated: attempt.status === 'duplicate_linked',
        contentHash: attempt.contentHash ?? '',
        fileSize: discovery.fileSize,
        provenance: {
          sourceId: source.id,
          sourceType: source.sourceType,
          providerArtifactId: discovery.providerArtifactId,
          originalFileName: discovery.fileName,
          providerRevision: discovery.providerRevision ?? null,
          providerModifiedAt: discovery.providerModifiedAt ?? null,
          importedAt: attempt.updatedAt || currentDiscovery.updatedAt,
          contentHash: attempt.contentHash ?? '',
          fileSize: discovery.fileSize,
        },
        idempotentReplay: true,
      };
    }

    // Case 5b: Active C.5A lease held by another worker
    if (
      attempt &&
      attempt.leaseExpiresAt &&
      attempt.leaseExpiresAt > nowMs &&
      attempt.leaseWorkerId &&
      workerId &&
      attempt.leaseWorkerId !== workerId
    ) {
      throw new MonitoredSourceError(
        'LEASE_CONFLICT',
        `Discovery "${discovery.id}" import attempt "${canonicalImportKey}" has an active C.5A lease held by worker "${attempt.leaseWorkerId}".`
      );
    }

    // Case 5c: Ambiguous state (e.g. promotion_pending)
    if (attempt && attempt.status === 'promotion_pending') {
      throw new MonitoredSourceError(
        'AMBIGUOUS_OUTCOME',
        `Discovery "${discovery.id}" import attempt "${canonicalImportKey}" is in ambiguous state "promotion_pending". Manual reconciliation required.`
      );
    }

    // Case 5d: Lease expired or safe to retry: transition processing -> failed with recovery audit
    await persistence.updateDiscoveryStatus({
      discoveryId: discovery.id,
      toStatus: 'failed',
      fromStatuses: ['processing'],
      expectedFencingToken,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      lastError: 'Interrupted processing lease expired; prepared for recovery retry.',
      nowIso,
    });
  }

  // 6. Atomically claim processing status from valid initial or recovered states
  await persistence.updateDiscoveryStatus({
    discoveryId: discovery.id,
    toStatus: 'processing',
    fromStatuses: ['discovered', 'ready', 'failed'],
    expectedFencingToken,
    sourceId: source.id,
    organizationId: source.organizationId,
    userId: source.userId,
    activeImportKey: canonicalImportKey,
    nowIso,
  });

  // 7. Delegate to C.5A Ingestion Bridge (sole authority for import attempt lease)
  const streamOpener =
    openStream ??
    (async () => {
      if (deps.providerClientFactory) {
        const client = await deps.providerClientFactory(source);
        return client.openFileStream(
          {
            sourceId: source.id,
            folderId: source.folderId,
            credentialRef: source.credentialRef,
            organizationId: source.organizationId,
            userId: source.userId,
          },
          discovery.providerArtifactId
        );
      }
      throw new Error(
        `No stream opener or providerClientFactory available for discovery "${discovery.id}".`
      );
    });

  try {
    const result = await bridge.importDiscoveredAudio({
      actor: authoritativeActor,
      source,
      payload: {
        sourceId: source.id,
        providerArtifactId: discovery.providerArtifactId,
        providerRevision: discovery.providerRevision,
        fileName: discovery.fileName,
        mimeType: discovery.mimeType,
        fileSize: discovery.fileSize,
        providerModifiedAt: discovery.providerModifiedAt,
        openStream: streamOpener,
      },
      workerId,
      projectId,
    });

    // 8. Update discovery status:
    // If duplicate linked or already imported, check publication gate;
    // otherwise transition to 'enqueued' while transcription is executing.
    if (result.outcome === 'duplicate_linked' || result.outcome === 'already_imported') {
      let effectiveWorkerId = workerId;
      let effectiveFencingToken = expectedFencingToken;
      if (!effectiveWorkerId || typeof effectiveFencingToken !== 'number') {
        const sched = await persistence.getSchedule(source.id);
        if (sched && sched.dispatchClaimOwner && typeof sched.dispatchFencingToken === 'number') {
          effectiveWorkerId = sched.dispatchClaimOwner;
          effectiveFencingToken = sched.dispatchFencingToken;
        }
      }

      let gateSuccess = false;
      try {
        const gateRes = await completeDiscoveryWithPublicationGate({
          discoveryId: discovery.id,
          expectedRecordingId: result.recordingId,
          expectedJobId: (result as any).jobId,
          expectedTranscriptionAttemptId: (result as any).transcriptionAttemptId,
          expectedContentHash: result.contentHash,
          persistence,
          expectedFencingToken: effectiveFencingToken,
          nowIso,
          workerId: effectiveWorkerId,
        });
        gateSuccess = Boolean(gateRes.success);
      } catch {
        gateSuccess = false;
      }

      if (!gateSuccess) {
        await persistence.updateDiscoveryStatus({
          discoveryId: discovery.id,
          toStatus: 'enqueued',
          fromStatuses: ['processing'],
          expectedFencingToken,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          canonicalRecordingId: result.recordingId,
          activeImportKey: canonicalImportKey,
          lastError: null,
          nowIso,
        });
      }
    } else {
      // Audio stream upload & job enqueueing leaves discovery nonterminal ('enqueued')
      await persistence.updateDiscoveryStatus({
        discoveryId: discovery.id,
        toStatus: 'enqueued',
        fromStatuses: ['processing'],
        expectedFencingToken,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        canonicalRecordingId: result.recordingId,
        activeImportKey: canonicalImportKey,
        lastError: null,
        nowIso,
      });
    }

    return result;
  } catch (err: any) {
    // 9. On failure, transition processing -> failed to preserve recoverability
    try {
      await persistence.updateDiscoveryStatus({
        discoveryId: discovery.id,
        toStatus: 'failed',
        fromStatuses: ['processing'],
        expectedFencingToken,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        lastError: err?.message || String(err),
        nowIso,
      });
    } catch {
      // Ignore secondary update error to re-throw primary failure
    }
    throw err;
  }
}

// ============================================================================
// Durable Outbox Discovery Consumer
// ============================================================================

export interface ConsumeSourceDiscoveriesDeps {
  bridge: MonitoredSourceIngestionBridge;
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  nowProvider?: () => number;
}

export interface ConsumeSourceDiscoveriesOptions {
  batchSize?: number;
  maxBatches?: number;
  workerId?: string;
  projectId?: string | null;
  actor?: RetentionActorContext;
  expectedFencingToken?: number;
}

export interface ConsumeSourceDiscoveriesResult {
  processed: number;
  enqueued: number;
  completed: number;
  failed: number;
  skipped: number;
  reconciled: number;
}

/**
 * Durably processes eligible discovered audio outbox records for a monitored source.
 * Scopes every query to the source, organization, and user.
 * Supports bounded batches, deterministic pagination, and safe recovery.
 */
export async function consumeSourceDiscoveries(
  deps: ConsumeSourceDiscoveriesDeps,
  source: MonitoredSourceRecord,
  client: MonitoredSourceProviderClient,
  options?: ConsumeSourceDiscoveriesOptions
): Promise<ConsumeSourceDiscoveriesResult> {
  const { persistence } = deps;
  const batchSize = Math.min(Math.max(options?.batchSize ?? 25, 1), 100);
  const maxBatches = Math.min(Math.max(options?.maxBatches ?? 4, 1), 20);
  const nowMs = deps.nowProvider ? deps.nowProvider() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // SEC-C5B542-01: Authoritative actor context strictly bound to authoritative source tenant and owner.
  // Never trust caller-supplied actor identity override.
  const actor: RetentionActorContext = {
    uid: source.userId,
    orgId: source.organizationId,
  };

  const authContext: ProviderAuthContext = {
    sourceId: source.id,
    folderId: source.folderId,
    credentialRef: source.credentialRef,
    organizationId: source.organizationId,
    userId: source.userId,
  };

  let processed = 0;
  let enqueued = 0;
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let reconciled = 0;

  const seenDiscoveryIds = new Set<string>();

  // Process eligible statuses: 'discovered', 'ready', 'enqueued', 'processing', 'failed'
  const targetStatuses: MonitoredSourceDiscoveryStatus[] = [
    'discovered',
    'ready',
    'enqueued',
    'processing',
    'failed',
  ];

  for (const status of targetStatuses) {
    let cursor: { updatedAt: string; id: string } | undefined = undefined;
    let batchCount = 0;

    while (batchCount < maxBatches) {
      batchCount++;
      const records = await persistence.listDiscoveriesBySource(source.id, {
        status,
        organizationId: source.organizationId,
        userId: source.userId,
        limit: batchSize,
        cursor,
      });

      if (!records || records.length === 0) break;

      for (const record of records) {
        if (seenDiscoveryIds.has(record.id)) continue;
        seenDiscoveryIds.add(record.id);

        processed++;
        cursor = { updatedAt: record.updatedAt, id: record.id };

        if (record.status === 'completed') {
          reconciled++;
          continue;
        }

        if (record.status === 'enqueued') {
          // If already enqueued, evaluate publication gate without re-importing audio
          try {
            const gateRes = await completeDiscoveryWithPublicationGate({
              discoveryId: record.id,
              persistence,
              expectedFencingToken: options?.expectedFencingToken,
              nowIso,
              workerId: options?.workerId,
            });
            if (gateRes.success && gateRes.status === 'completed') {
              completed++;
            } else if (gateRes.status === 'failed') {
              failed++;
            }
          } catch {
            // Publication gate not satisfied or schedule not claimed; remains nonterminal 'enqueued'
          }
          continue;
        }

        try {
          const result = await importDiscoveredAudioRecord(deps, {
            actor,
            source,
            discovery: record,
            openStream: () => client.openFileStream(authContext, record.providerArtifactId),
            expectedFencingToken: options?.expectedFencingToken,
            workerId: options?.workerId,
            projectId: options?.projectId,
            nowIso,
          });

          if (result.outcome === 'already_imported' && result.idempotentReplay) {
            reconciled++;
          } else if (result.outcome === 'duplicate_linked') {
            const updatedDisc = await persistence.getDiscovery(record.id);
            if (updatedDisc?.status === 'completed') {
              completed++;
            } else {
              enqueued++;
            }
          } else if (result.outcome === 'enqueued') {
            enqueued++;
          } else {
            enqueued++;
          }
        } catch (err: any) {
          if (err instanceof MonitoredSourceError && err.code === 'LEASE_CONFLICT') {
            skipped++;
            continue;
          }
          failed++;
        }
      }

      if (records.length < batchSize) break;
    }
  }

  return { processed, enqueued, completed, failed, skipped, reconciled };
}

// ============================================================================
// Internal Worker Route Registration
// ============================================================================

export interface RegisterMonitoredSourceRoutesOptions {
  app: Express;
  consumer?: MonitoredSourceInternalConsumer;
  oidcConfig?: WorkerOidcConfig | null;
  logger?: (msg: string) => void;
}

/**
 * Retired in Phase 2, Step C.5B.5.4.2 (Finding SEC-01 remediation).
 *
 * This HTTP route previously accepted untrusted caller-supplied actor identity and audio payloads over HTTP.
 * Production ingestion operates strictly via in-process discovery consumption through
 * consumeSourceDiscoveries -> bridge.importDiscoveredAudio(...).
 *
 * This function is retained as a safe no-op stub to preserve backward module interface compatibility,
 * but deliberately does NOT mount the retired route on Express app.
 */
export function registerMonitoredSourceInternalWorkerRoutes(
  options: RegisterMonitoredSourceRoutesOptions
): void {
  const logger = options?.logger ?? console.log;
  logger(
    '[MonitoredSource] POST /api/workers/monitored-source-import has been retired for security remediation (C.5B.5.4.2). Route is not registered.'
  );
}
