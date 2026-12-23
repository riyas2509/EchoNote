import type express from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import {
  finalizeResumableUpload,
  initiateResumableUpload,
  UploadSessionError,
  type ResumableStorageAdapter,
  type UploadAuthorizationAdapter,
  type UploadPersistenceAdapter,
} from './uploadSessionService.js';
import {
  createOrEnqueueIngestionJob,
  IngestionJobError,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from './ingestionJobService.js';
import type { RetentionActorContext } from './retentionPolicyService.js';
import { assertPurgeGuardAllowsWrite, RecordingLifecycleError } from './recordingLifecycleService.js';

export interface ProjectAccessCheckResult {
  hasAccess: boolean;
  notFound?: boolean;
  reason?: string;
}

export interface DurableUploadRoutesDependencies {
  uploadPersistence: UploadPersistenceAdapter;
  uploadAuthAdapter: UploadAuthorizationAdapter;
  storageAdapter: ResumableStorageAdapter;
  ingestionPersistence: IngestionJobPersistenceAdapter;
  queueAdapter: IngestionQueueAdapter | null;
}

export interface RegisterDurableUploadRoutesOptions {
  app: express.Express;
  requireAuth: express.RequestHandler;
  isEnabled?: () => boolean;
  resolveDependencies: () => DurableUploadRoutesDependencies | null;
  verifyProjectAccess?: (
    user: NonNullable<AuthenticatedRequest['user']>,
    projectId: string
  ) => Promise<ProjectAccessCheckResult>;
  verifyManualTranscriptionEntitlement: (
    user: NonNullable<AuthenticatedRequest['user']>
  ) => Promise<
    | { allowed: true }
    | { allowed: false; status: number; code: string; message: string }
  >;
  logger?: (msg: string) => void;
}

function buildActorFromRequest(req: AuthenticatedRequest): RetentionActorContext {
  const user = req.user;
  if (!user || !user.uid) {
    throw new UploadSessionError('UNAUTHENTICATED', 'Authentication required.');
  }
  return {
    uid: user.uid,
    orgId: user.orgId ?? null,
    orgRole: user.orgRole ?? null,
    platform_admin: user.platform_admin === true,
  };
}

function mapUploadSessionErrorStatus(code: UploadSessionError['code']): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'TENANT_MISMATCH':
    case 'PROJECT_FORBIDDEN':
    case 'CANONICAL_ACCESS_DENIED':
    case 'TAMPERED_CLIENT_METADATA':
      return 403;
    case 'SESSION_NOT_FOUND':
    case 'OBJECT_NOT_FOUND':
    case 'CANONICAL_RECORDING_MISSING':
      return 404;
    case 'IDEMPOTENCY_CONFLICT':
    case 'INVALID_STATE_TRANSITION':
    case 'SESSION_ABORTED':
    case 'GENERATION_MISMATCH':
    case 'DEDUP_CONFLICT':
      return 409;
    case 'SESSION_EXPIRED':
      return 410;
    case 'FILE_TOO_LARGE':
      return 413;
    case 'INVALID_MIME_TYPE':
      return 415;
    case 'SIZE_MISMATCH':
    case 'CHECKSUM_MISMATCH':
      return 422;
    case 'INVALID_FILE_NAME':
    case 'INVALID_FILE_SIZE':
    case 'INVALID_CHECKSUM':
    case 'INVALID_IDEMPOTENCY_KEY':
    case 'UPLOAD_PURPOSE_MISMATCH':
    default:
      return 400;
  }
}

function mapIngestionJobErrorStatus(code: IngestionJobError['code']): number {
  switch (code) {
    case 'TENANT_MISMATCH':
      return 403;
    case 'JOB_NOT_FOUND':
    case 'RECORDING_NOT_FOUND':
      return 404;
    case 'INVALID_STATE_TRANSITION':
    case 'DUPLICATE_LINKED_EXCLUDED':
    case 'UPLOAD_NOT_VERIFIED':
      return 409;
    default:
      return 400;
  }
}

export function registerDurableUploadRoutes(options: RegisterDurableUploadRoutesOptions): void {
  const {
    app,
    requireAuth,
    isEnabled = () => process.env.ENABLE_DURABLE_UPLOAD_INGESTION === 'true',
    resolveDependencies,
    verifyProjectAccess,
    verifyManualTranscriptionEntitlement,
    logger = console.warn,
  } = options;

  app.post(
    '/api/uploads/resumable/initiate',
    requireAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      if (!isEnabled()) {
        return res.status(503).json({
          error: 'DURABLE_UPLOAD_DISABLED',
          code: 'DURABLE_UPLOAD_DISABLED',
          message: 'Durable upload ingestion is disabled by configuration.',
        });
      }

      const preBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const skipIngestionJob = preBody.skipIngestionJob === true;

      const deps = resolveDependencies();
      if (!deps || (!skipIngestionJob && !deps.queueAdapter)) {
        return res.status(503).json({
          error: 'DURABLE_INGESTION_UNAVAILABLE',
          code: 'DURABLE_INGESTION_UNAVAILABLE',
          message: 'Durable upload ingestion dependencies are not configured.',
        });
      }

      try {
        const actor = buildActorFromRequest(req);
        if (typeof verifyManualTranscriptionEntitlement !== 'function' || !req.user) {
          return res.status(500).json({
            error: 'ENTITLEMENT_VERIFICATION_UNAVAILABLE',
            code: 'ENTITLEMENT_VERIFICATION_UNAVAILABLE',
            message: 'Manual transcription entitlement verification is not configured.',
          });
        }
        let entCheck: Awaited<ReturnType<typeof verifyManualTranscriptionEntitlement>>;
        try {
          entCheck = await verifyManualTranscriptionEntitlement(req.user);
        } catch (entErr: any) {
          logger(`[DurableUpload] Entitlement verification error: ${entErr?.message || entErr}`);
          return res.status(503).json({
            error: 'ENTITLEMENT_VERIFICATION_FAILED',
            code: 'ENTITLEMENT_VERIFICATION_FAILED',
            message: 'Unable to verify manual transcription entitlement.',
          });
        }
        if (entCheck.allowed === false) {
          const failure = entCheck as Extract<typeof entCheck, { allowed: false }>;
          return res.status(failure.status).json({
            error: failure.code,
            code: failure.code,
            message: failure.message,
          });
        }
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
          string,
          unknown
        >;

        const rawProjectId =
          typeof body.projectId === 'string' && body.projectId.trim().length > 0
            ? body.projectId.trim()
            : null;

        if (rawProjectId && verifyProjectAccess && req.user) {
          const access = await verifyProjectAccess(req.user, rawProjectId);
          if (!access.hasAccess) {
            return res.status(access.notFound ? 404 : 403).json({
              error: access.notFound ? 'PROJECT_NOT_FOUND' : 'PROJECT_FORBIDDEN',
              code: access.notFound ? 'PROJECT_NOT_FOUND' : 'PROJECT_FORBIDDEN',
              message: access.reason || 'Access denied to requested project.',
            });
          }
        }

        const originHeader =
          typeof req.headers.origin === 'string' && req.headers.origin.trim().length > 0
            ? req.headers.origin.trim()
            : undefined;

        const result = await initiateResumableUpload({
          actor,
          input: body as any,
          authAdapter: deps.uploadAuthAdapter,
          storageAdapter: deps.storageAdapter,
          persistence: deps.uploadPersistence,
          options: {
            ...(originHeader ? { origin: originHeader } : {}),
          },
        });

        return res.status(result.idempotentReplay ? 200 : 201).json({
          sessionId: result.session.sessionId,
          recordingId: result.session.recordingId,
          state: result.session.state,
          uploadUrl: result.uploadUrl,
          expiresAt: result.session.expiresAt,
          expectedMimeType: result.session.expectedMimeType,
          expectedFileSize: result.session.expectedFileSize,
          idempotentReplay: result.idempotentReplay,
        });
      } catch (err: any) {
        if (err instanceof UploadSessionError) {
          return res.status(mapUploadSessionErrorStatus(err.code)).json({
            error: err.code,
            code: err.code,
            message: err.message,
          });
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        if (rawMsg.includes('UPLOAD_FAILED')) {
          logger(`[DurableUpload] Storage initiation failed: ${rawMsg}`);
          return res.status(503).json({
            error: 'UPLOAD_STORAGE_UNAVAILABLE',
            code: 'UPLOAD_STORAGE_UNAVAILABLE',
            message: 'Unable to initiate resumable upload session.',
          });
        }
        logger(`[DurableUpload] Unexpected initiation error: ${rawMsg}`);
        return res.status(500).json({
          error: 'UPLOAD_INITIATION_FAILED',
          code: 'UPLOAD_INITIATION_FAILED',
          message: 'Failed to initiate upload session.',
        });
      }
    }
  );

  app.post(
    '/api/uploads/resumable/finalize',
    requireAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      if (!isEnabled()) {
        return res.status(503).json({
          error: 'DURABLE_UPLOAD_DISABLED',
          code: 'DURABLE_UPLOAD_DISABLED',
          message: 'Durable upload ingestion is disabled by configuration.',
        });
      }

      const preBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const skipIngestionJob = preBody.skipIngestionJob === true;

      const deps = resolveDependencies();
      if (!deps || (!skipIngestionJob && !deps.queueAdapter)) {
        return res.status(503).json({
          error: 'DURABLE_INGESTION_UNAVAILABLE',
          code: 'DURABLE_INGESTION_UNAVAILABLE',
          message: 'Durable upload ingestion dependencies are not configured.',
        });
      }

      try {
        const actor = buildActorFromRequest(req);
        if (typeof verifyManualTranscriptionEntitlement !== 'function' || !req.user) {
          return res.status(500).json({
            error: 'ENTITLEMENT_VERIFICATION_UNAVAILABLE',
            code: 'ENTITLEMENT_VERIFICATION_UNAVAILABLE',
            message: 'Manual transcription entitlement verification is not configured.',
          });
        }
        let entCheck: Awaited<ReturnType<typeof verifyManualTranscriptionEntitlement>>;
        try {
          entCheck = await verifyManualTranscriptionEntitlement(req.user);
        } catch (entErr: any) {
          logger(`[DurableUpload] Entitlement verification error: ${entErr?.message || entErr}`);
          return res.status(503).json({
            error: 'ENTITLEMENT_VERIFICATION_FAILED',
            code: 'ENTITLEMENT_VERIFICATION_FAILED',
            message: 'Unable to verify manual transcription entitlement.',
          });
        }
        if (entCheck.allowed === false) {
          const failure = entCheck as Extract<typeof entCheck, { allowed: false }>;
          return res.status(failure.status).json({
            error: failure.code,
            code: failure.code,
            message: failure.message,
          });
        }
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
          string,
          unknown
        >;
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sessionId) {
          return res.status(400).json({
            error: 'INVALID_SESSION_ID',
            code: 'INVALID_SESSION_ID',
            message: 'sessionId is required.',
          });
        }

        const expectedGeneration =
          typeof body.expectedGeneration === 'string' || typeof body.expectedGeneration === 'number'
            ? body.expectedGeneration
            : undefined;
        const clientPayload =
          body.clientPayload && typeof body.clientPayload === 'object' && !Array.isArray(body.clientPayload)
            ? (body.clientPayload as Record<string, unknown>)
            : undefined;

        const finResult = await finalizeResumableUpload({
          actor,
          sessionId,
          authAdapter: deps.uploadAuthAdapter,
          storageAdapter: deps.storageAdapter,
          persistence: deps.uploadPersistence,
          expectedGeneration,
          clientPayload,
          skipIngestionJob,
        });

        if (finResult.deduplicated || finResult.session.state === 'duplicate_linked') {
          return res.status(200).json({
            recordingId: finResult.recording.id,
            recordingStatus: finResult.recording.status ?? 'completed',
            sessionId: finResult.session.sessionId,
            state: finResult.session.state,
            deduplicated: true,
            idempotentReplay: finResult.idempotentReplay,
            jobId: null,
            canonicalJobId: finResult.recording.ingestionJobId ?? null,
            jobStatus: 'duplicate_linked_excluded',
            taskEnqueued: false,
            audioUrl: `/api/recordings/${finResult.recording.id}/audio`,
          });
        }

        if (skipIngestionJob) {
          return res.status(200).json({
            recordingId: finResult.recording.id,
            recordingStatus: finResult.recording.status ?? 'completed',
            sessionId: finResult.session.sessionId,
            state: finResult.session.state,
            deduplicated: false,
            idempotentReplay: finResult.idempotentReplay,
            jobId: null,
            jobStatus: 'skipped_storage_only',
            taskEnqueued: false,
            audioUrl: `/api/recordings/${finResult.recording.id}/audio`,
          });
        }

        let jobRes: Awaited<ReturnType<typeof createOrEnqueueIngestionJob>>;
        try {
          jobRes = await createOrEnqueueIngestionJob({
            actor,
            uploadSession: finResult.session,
            persistence: deps.ingestionPersistence,
            queueAdapter: deps.queueAdapter,
          });
        } catch (jobErr: any) {
          if (jobErr instanceof IngestionJobError) {
            return res.status(mapIngestionJobErrorStatus(jobErr.code)).json({
              error: jobErr.code,
              code: jobErr.code,
              message: jobErr.message,
              recordingId: finResult.recording.id,
              sessionId: finResult.session.sessionId,
            });
          }
          logger(
            `[DurableUpload] Ingestion job creation failed after upload verification (sessionId=${sessionId}): ${jobErr?.message || jobErr}`
          );
          return res.status(503).json({
            error: 'JOB_CREATION_FAILED',
            code: 'JOB_CREATION_FAILED',
            message:
              'Upload verified and recording saved, but ingestion job creation failed; retry finalization.',
            recordingId: finResult.recording.id,
            sessionId: finResult.session.sessionId,
            state: finResult.session.state,
            deduplicated: false,
            idempotentReplay: finResult.idempotentReplay,
            taskEnqueued: false,
            retryable: true,
          });
        }

        try {
          await deps.ingestionPersistence.runTransaction(async (tx) => {
            if (typeof tx.getPurgeGuard !== 'function') {
              throw new RecordingLifecycleError(
                'MISSING_TRANSACTION_READ',
                `Cannot link ingestionJobId on recording "${finResult.recording.id}": adapter lacks mandatory getPurgeGuard() read.`
              );
            }
            const [rec, guard] = await Promise.all([
              tx.getRecording ? tx.getRecording(finResult.recording.id) : Promise.resolve(null),
              tx.getPurgeGuard(finResult.recording.id),
            ]);
            assertPurgeGuardAllowsWrite(guard, finResult.recording.id, rec?.lifecycleId);
            if (rec) {
              const nextRecStatus =
                jobRes.job.status === 'completed'
                  ? 'completed'
                  : jobRes.job.status === 'failed' || jobRes.job.status === 'cancelled'
                    ? 'error'
                    : 'processing';
              await tx.saveRecording({
                ...rec,
                status: rec.status === 'completed' ? 'completed' : nextRecStatus,
                ingestionJobId: jobRes.job.jobId,
                uploadSessionId: finResult.session.sessionId,
                ingestionStatus: jobRes.job.status,
              });
            }
          });
        } catch (linkErr: any) {
          logger(
            `[DurableUpload] Non-fatal: failed to link ingestionJobId on recording ${finResult.recording.id}: ${linkErr?.message || linkErr}`
          );
        }

        if (jobRes.queueError) {
          return res.status(503).json({
            error: 'QUEUE_DISPATCH_FAILED',
            code: 'QUEUE_DISPATCH_FAILED',
            message:
              'Upload verified and ingestion job persisted, but task dispatch failed; retry finalization.',
            recordingId: finResult.recording.id,
            sessionId: finResult.session.sessionId,
            state: finResult.session.state,
            deduplicated: false,
            idempotentReplay: finResult.idempotentReplay,
            jobId: jobRes.job.jobId,
            jobStatus: jobRes.job.status,
            dispatchStatus: jobRes.job.dispatchStatus,
            taskEnqueued: false,
            retryable: true,
          });
        }

        return res.status(200).json({
          recordingId: finResult.recording.id,
          sessionId: finResult.session.sessionId,
          state: finResult.session.state,
          deduplicated: false,
          idempotentReplay: finResult.idempotentReplay,
          jobId: jobRes.job.jobId,
          jobStatus: jobRes.job.status,
          dispatchStatus: jobRes.job.dispatchStatus,
          taskEnqueued: true,
        });
      } catch (err: any) {
        if (err instanceof UploadSessionError) {
          return res.status(mapUploadSessionErrorStatus(err.code)).json({
            error: err.code,
            code: err.code,
            message: err.message,
          });
        }
        logger(`[DurableUpload] Unexpected finalization error: ${err?.message || err}`);
        return res.status(500).json({
          error: 'UPLOAD_FINALIZATION_FAILED',
          code: 'UPLOAD_FINALIZATION_FAILED',
          message: 'Failed to finalize upload session.',
        });
      }
    }
  );

  app.get(
    '/api/uploads/resumable/jobs/:jobId',
    requireAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      if (!isEnabled()) {
        return res.status(503).json({
          error: 'DURABLE_UPLOAD_DISABLED',
          code: 'DURABLE_UPLOAD_DISABLED',
          message: 'Durable upload ingestion is disabled by configuration.',
        });
      }

      const deps = resolveDependencies();
      if (!deps) {
        return res.status(503).json({
          error: 'DURABLE_INGESTION_UNAVAILABLE',
          code: 'DURABLE_INGESTION_UNAVAILABLE',
          message: 'Durable upload ingestion dependencies are not configured.',
        });
      }

      try {
        const actor = buildActorFromRequest(req);
        const rawJobId = req.params?.jobId;
        const jobId = typeof rawJobId === 'string' ? rawJobId.trim() : '';
        if (!jobId) {
          return res.status(400).json({
            error: 'INVALID_JOB_ID',
            code: 'INVALID_JOB_ID',
            message: 'jobId is required.',
          });
        }

        const job = await deps.ingestionPersistence.runTransaction((tx) => tx.getJob(jobId));
        if (!job) {
          return res.status(404).json({
            error: 'JOB_NOT_FOUND',
            code: 'JOB_NOT_FOUND',
            message: `Ingestion job "${jobId}" not found.`,
          });
        }

        if ((job.organizationId ?? null) !== (actor.orgId ?? null)) {
          return res.status(403).json({
            error: 'TENANT_MISMATCH',
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant access to ingestion job is forbidden.',
          });
        }
        if (!job.organizationId && job.userId !== actor.uid) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            code: 'FORBIDDEN',
            message: 'Access denied to ingestion job.',
          });
        }

        return res.status(200).json({
          jobId: job.jobId,
          recordingId: job.recordingId,
          status: job.status,
          dispatchStatus: job.dispatchStatus,
          attemptCount: job.attemptCount,
          publishedTranscriptVersion: job.result?.transcriptVersion ?? null,
          lastErrorCode: job.lastErrorCode ?? null,
          lastErrorMessage: job.lastErrorMessage ?? null,
          updatedAt: job.updatedAt,
        });
      } catch (err: any) {
        logger(`[DurableUpload] Unexpected job status error: ${err?.message || err}`);
        return res.status(500).json({
          error: 'JOB_STATUS_FAILED',
          code: 'JOB_STATUS_FAILED',
          message: 'Failed to retrieve ingestion job status.',
        });
      }
    }
  );
}
