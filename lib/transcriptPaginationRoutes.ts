import crypto from 'crypto';
import type express from 'express';
import type admin from 'firebase-admin';
import type { TranscriptChunkDocument, TranscriptVersionMetadata } from '../types';
import {
  getPaginatedTranscript,
  TranscriptPaginationError,
  type TranscriptChunkReader,
} from './transcriptPaginationService';

export interface FirestoreTranscriptChunkReaderOptions {
  db: admin.firestore.Firestore;
}

export function createFirestoreTranscriptChunkReader(
  db: admin.firestore.Firestore | any
): TranscriptChunkReader {
  // Ephemeral per-reader metadata cache so pagination chunk loops don't re-fetch version doc
  const metadataCache = new Map<string, TranscriptVersionMetadata | null>();

  return {
    async getVersionMetadata(
      recordingId: string,
      version: number
    ): Promise<TranscriptVersionMetadata | null> {
      const cacheKey = `${recordingId}:${version}`;
      const snap = await db
        .collection('recordings')
        .doc(recordingId)
        .collection('transcriptVersions')
        .doc(String(version))
        .get();
      if (!snap.exists) {
        metadataCache.set(cacheKey, null);
        return null;
      }
      const data = snap.data() as TranscriptVersionMetadata;
      metadataCache.set(cacheKey, data);
      return data;
    },

    async getChunk(
      recordingId: string,
      version: number,
      chunkIndex: number
    ): Promise<TranscriptChunkDocument | null> {
      const cacheKey = `${recordingId}:${version}`;
      let versionMeta = metadataCache.get(cacheKey);
      if (versionMeta === undefined) {
        versionMeta = await this.getVersionMetadata(recordingId, version);
      }

      // Step 2.2.4B.1A: Authoritative staged attempt resolution for published versions
      if (versionMeta && versionMeta.published === true) {
        const attemptKey =
          versionMeta.stagedAttemptKey ||
          (versionMeta.transcriptionAttemptId && versionMeta.leaseGeneration !== undefined
            ? `${recordingId}_att_${versionMeta.transcriptionAttemptId}_gen_${versionMeta.leaseGeneration}`
            : null);

        if (attemptKey && versionMeta.transcriptionAttemptId && versionMeta.leaseGeneration !== undefined) {
          const stagedChunkId = `${recordingId}_att_${versionMeta.transcriptionAttemptId}_gen_${versionMeta.leaseGeneration}_v${version}_chk_${chunkIndex}`;
          const stagedSnap = await db
            .collection('recordings')
            .doc(recordingId)
            .collection('stagedAttempts')
            .doc(attemptKey)
            .collection('chunks')
            .doc(stagedChunkId)
            .get();

          if (stagedSnap && stagedSnap.exists) {
            const chunk = stagedSnap.data() as TranscriptChunkDocument;
            if (
              chunk.recordingId === recordingId &&
              chunk.version === version &&
              chunk.chunkIndex === chunkIndex
            ) {
              return chunk;
            }
          }
        }
      }

      // Fallback: direct chunks subcollection (backward compatibility)
      const snap = await db
        .collection('recordings')
        .doc(recordingId)
        .collection('transcriptVersions')
        .doc(String(version))
        .collection('chunks')
        .doc(String(chunkIndex))
        .get();
      if (!snap.exists) {
        return null;
      }
      return snap.data() as TranscriptChunkDocument;
    },
  };
}

export interface RegisterTranscriptPaginationRoutesDeps {
  app: express.Express;
  requireAuth: express.RequestHandler;
  authorizeRecordingAccess: (
    user: any,
    recordingId: string,
    options?: { allowDeleted?: boolean; requiredAction?: string }
  ) => Promise<{
    authorized: boolean;
    status: number;
    message?: string;
    record?: any;
  }>;
  db: admin.firestore.Firestore;
  chunkReaderOverride?: TranscriptChunkReader;
  cursorSecret?: string;
}

let localEphemeralCursorSecret: string | null = null;

function resolveTranscriptCursorSecret(explicitSecret?: string): string {
  if (explicitSecret !== undefined) {
    return explicitSecret;
  }
  const envSecret = (
    process.env.TRANSCRIPT_CURSOR_SECRET ??
    process.env.PLAYBACK_SECRET ??
    ''
  ).trim();
  if (envSecret) {
    return envSecret;
  }
  const isLocalDev =
    process.env.LOCAL_EMULATOR_MODE === 'true' &&
    process.env.NODE_ENV !== 'production' &&
    !process.env.K_SERVICE;
  if (isLocalDev) {
    if (!localEphemeralCursorSecret) {
      localEphemeralCursorSecret = crypto.randomBytes(32).toString('hex');
    }
    return localEphemeralCursorSecret;
  }
  return '';
}

export function registerTranscriptPaginationRoutes(
  deps: RegisterTranscriptPaginationRoutesDeps
): void {
  const { app, requireAuth, authorizeRecordingAccess, db, chunkReaderOverride, cursorSecret } =
    deps;

  const chunkReader = chunkReaderOverride ?? createFirestoreTranscriptChunkReader(db);
  const resolvedSecret = resolveTranscriptCursorSecret(cursorSecret);

  const handleGetPaginatedTranscript = async (req: any, res: express.Response) => {
    try {
      if (!req.user || !req.user.uid) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Authentication is required.',
        });
      }

      const recordingId = String(req.params.id || '').trim();
      if (!recordingId) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Recording ID is required.',
        });
      }

      // Enforce recording-level VIEW access and tenant isolation
      const authResult = await authorizeRecordingAccess(req.user, recordingId, {
        requiredAction: 'VIEW',
      });
      if (!authResult.authorized || !authResult.record) {
        return res.status(authResult.status).json({
          error:
            authResult.status === 404
              ? 'Not Found'
              : authResult.status === 410
                ? 'Gone'
                : 'Forbidden',
          message: authResult.message || 'Access denied.',
        });
      }

      const rawVersion = req.query?.version;
      let requestedVersion: number | undefined = undefined;
      if (rawVersion !== undefined && rawVersion !== '') {
        const parsed = Number(rawVersion);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return res.status(400).json({
            error: 'INVALID_VERSION',
            message: 'Query parameter "version" must be a positive integer.',
          });
        }
        requestedVersion = parsed;
      }

      const rawLimit = req.query?.limit ?? req.query?.pageSize;
      let pageSize: number | undefined = undefined;
      if (rawLimit !== undefined && rawLimit !== '') {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed)) {
          return res.status(400).json({
            error: 'INVALID_PAGE_SIZE',
            message: 'Query parameter "limit" must be an integer.',
          });
        }
        pageSize = parsed;
      }

      const cursor =
        typeof req.query?.cursor === 'string' && req.query.cursor.trim().length > 0
          ? req.query.cursor.trim()
          : undefined;

      const record = authResult.record;
      const page = await getPaginatedTranscript({
        recording: {
          id: record.id || recordingId,
          activeTranscriptVersion: record.activeTranscriptVersion,
          transcriptStorageMode: record.transcriptStorageMode,
          transcript: Array.isArray(record.transcript) ? record.transcript : [],
        },
        chunkReader,
        requestedVersion,
        cursor,
        pageSize,
        cursorSecret: resolvedSecret,
      });

      return res.json(page);
    } catch (err: any) {
      if (err instanceof TranscriptPaginationError) {
        return res.status(err.status).json({
          error: err.code,
          message: err.message,
        });
      }
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to retrieve paginated transcript.',
      });
    }
  };

  app.get('/api/recordings/:id/transcript', requireAuth, handleGetPaginatedTranscript);
}

