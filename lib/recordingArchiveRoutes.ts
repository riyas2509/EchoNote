import type express from 'express';
import {
  assertPurgeGuardAllowsWrite,
  assertValidLifecycleId,
  generateLifecycleId,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from './recordingLifecycleService.js';
import { computeAuthoritativeRetentionMetadata } from './retentionPolicyService.js';
import { stripUndefinedFields } from './transcriptStagingFirestoreAdapter.js';
import { resolveProjectAccess } from '../middleware/auth.js';
import { getRecordingKeywordProvenanceIssue } from './keywordProvenance.js';

export interface RecordingArchiveRouteDeps {
  db: any;
  requireAuth: express.RequestHandler;
  verifyAiResourceAccess: (
    user: any,
    options: {
      recordingId?: string | null;
      projectId?: string | null;
      operationType: 'read' | 'write';
    }
  ) => Promise<{
    allowed: boolean;
    status: number;
    message: string;
    record?: any;
  }>;
  onBeforeArchiveTransaction?: (recordingId: string) => Promise<void>;
}

export const ARCHIVE_UPDATE_ALLOWLIST = new Set([
  'fileName',
  'bookmarks',
  'readStatus',
  'speakerMap',
  'group',
  'selectedModules',
]);

export const ARCHIVE_CREATE_ALLOWLIST = new Set([
  'id',
  'fileName',
  'date',
  'sourceType',
  'duration',
  'group',
  'projectId',
  'bookmarks',
  'readStatus',
  'speakerMap',
  'selectedModules',
  'mimeType',
]);

function pickAllowlistedFields(
  input: Record<string, any>,
  allowlist: Set<string>
): { accepted: Record<string, any>; rejectedKeys: string[] } {
  const accepted: Record<string, any> = {};
  const rejectedKeys: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if (allowlist.has(k)) {
      accepted[k] = v;
    } else {
      rejectedKeys.push(k);
    }
  }
  return { accepted, rejectedKeys };
}

/**
 * Registers server-authoritative recording archive/update/trash routes:
 * - PUT /api/recordings/:id/archive
 * - PATCH /api/recordings/:id/trash
 *
 * Every mutation executes inside a Firestore transaction that reads both
 * `recordings/{id}` and `recordingPurgeGuards/{id}`, enforces valid UUIDv4
 * `lifecycleId`, and fails closed if frozen, purging, purged, or reused.
 */
export function registerRecordingArchiveRoutes(
  app: express.Express,
  deps: RecordingArchiveRouteDeps
): void {
  const { db, requireAuth, verifyAiResourceAccess } = deps;

  /**
   * Read-only canonical keyword feed for the workspace intelligence surfaces.
   * The query is scoped to either the caller's own recordings or one project
   * the caller can view. Each returned recording is independently authorized
   * and checked against its active transcript provenance and purge lifecycle.
   */
  app.get('/api/keyword-intelligence/recordings', requireAuth, async (req: any, res: express.Response) => {
    try {
      const projectId =
        typeof req.query?.projectId === 'string' ? req.query.projectId.trim() : '';
      if (projectId.length > 128 || (projectId && !/^[a-zA-Z0-9_\\-]+$/.test(projectId))) {
        return res.status(400).json({
          error: 'INVALID_PROJECT_ID',
          message: 'A valid projectId is required when project scope is selected.',
        });
      }

      const rawLimit = req.query?.limit;
      const requestedLimit = rawLimit === undefined ? 25 : Number(rawLimit);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
        return res.status(400).json({
          error: 'INVALID_LIMIT',
          message: 'limit must be an integer between 1 and 100.',
        });
      }

      const cursor =
        typeof req.query?.cursor === 'string' ? req.query.cursor.trim() : '';
      if (cursor && (cursor.length > 128 || !/^[a-zA-Z0-9_\\-]+$/.test(cursor))) {
        return res.status(400).json({
          error: 'INVALID_CURSOR',
          message: 'A valid pagination cursor is required.',
        });
      }

      if (projectId) {
        const projectAccess = await verifyAiResourceAccess(req.user, {
          projectId,
          operationType: 'read',
        });
        if (!projectAccess.allowed) {
          return res.status(projectAccess.status).json({
            error: 'FORBIDDEN',
            message: projectAccess.message,
          });
        }
      }

      let query = db.collection('recordings');
      query = projectId
        ? query.where('projectId', '==', projectId)
        : query.where('userId', '==', req.user.uid);
      query = query.orderBy('date', 'desc');

      if (cursor) {
        const cursorSnap = await db.collection('recordings').doc(cursor).get();
        if (!cursorSnap.exists) {
          return res.status(400).json({
            error: 'INVALID_CURSOR',
            message: 'The pagination cursor no longer exists.',
          });
        }
        const cursorData = cursorSnap.data() || {};
        const cursorInScope = projectId
          ? cursorData.projectId === projectId
          : cursorData.userId === req.user.uid;
        if (!cursorInScope || cursorData.date === undefined || cursorData.date === null) {
          return res.status(400).json({
            error: 'INVALID_CURSOR',
            message: 'The pagination cursor is outside the requested scope.',
          });
        }
        query = query.startAfter(cursorSnap);
      }

      const pageSnap = await query.limit(requestedLimit + 1).get();
      const pageDocs = pageSnap.docs.slice(0, requestedLimit);
      const hasMore = pageSnap.docs.length > requestedLimit;
      const recordings: Array<Record<string, any>> = [];
      const diagnostics = {
        scanned: pageDocs.length,
        deleted: 0,
        frozen: 0,
        inaccessible: 0,
        scopeMismatch: 0,
        purgeGuarded: 0,
        missing_intelligence: 0,
        pending: 0,
        failed: 0,
        status_incomplete: 0,
        transcript_version_mismatch: 0,
        invalid_content_hash: 0,
        content_hash_mismatch: 0,
      };

      for (const doc of pageDocs) {
        const raw = doc.data() || {};
        if (raw.deletedAt) {
          diagnostics.deleted++;
          continue;
        }
        if (isRecordingPurgeFrozenState(raw.purgeState)) {
          diagnostics.frozen++;
          continue;
        }

        const access = await verifyAiResourceAccess(req.user, {
          recordingId: doc.id,
          operationType: 'read',
        });
        if (!access.allowed || !access.record) {
          diagnostics.inaccessible++;
          continue;
        }

        const record = access.record;
        if ((projectId && record.projectId !== projectId) || (!projectId && record.userId !== req.user.uid)) {
          diagnostics.scopeMismatch++;
          continue;
        }

        const guardSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(doc.id).get();
        if (guardSnap.exists) {
          diagnostics.purgeGuarded++;
          continue;
        }

        const provenanceIssue = getRecordingKeywordProvenanceIssue({
          keywordIntelligence: record.keywordIntelligence,
          keywordAnalysisStatus: record.keywordAnalysisStatus,
          activeTranscriptVersion: record.activeTranscriptVersion,
          contentHash: record.contentHash,
        });
        if (provenanceIssue) {
          diagnostics[provenanceIssue]++;
          continue;
        }

        recordings.push({
          id: doc.id,
          fileName: typeof record.fileName === 'string' ? record.fileName : 'Untitled recording',
          date: record.date ?? record.createdAt ?? null,
          sourceType: record.sourceType ?? null,
          provider: record.provider ?? null,
          duration: record.duration ?? null,
          projectId: record.projectId ?? null,
          keywordIntelligence: record.keywordIntelligence,
          activeTranscriptVersion: record.activeTranscriptVersion ?? null,
          contentHash: record.contentHash ?? null,
        });
      }

      return res.status(200).json({
        recordings,
        pagination: {
          limit: requestedLimit,
          hasMore,
          nextCursor: hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1].id : null,
        },
        diagnostics,
        scope: projectId ? { type: 'project', projectId } : { type: 'personal' },
      });
    } catch (err: any) {
      console.error('[Keyword Intelligence Recordings Error]:', err?.message || err);
      return res.status(500).json({
        error: 'INTERNAL_ERROR',
        message: 'Failed to load keyword intelligence recordings.',
      });
    }
  });

  app.put('/api/recordings/:id/archive', requireAuth, async (req: any, res: express.Response) => {
    try {
      const recordingId = typeof req.params?.id === 'string' ? req.params.id.trim() : '';
      if (!recordingId || recordingId.length > 128 || !/^[a-zA-Z0-9_\-]+$/.test(recordingId)) {
        return res.status(400).json({ error: 'INVALID_RECORDING_ID', message: 'Valid recordingId is required.' });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const recordPayload = body.record && typeof body.record === 'object' ? body.record : body;
      const allowCreate = body.allowCreate === true;
      const expectedLifecycleIdRaw =
        typeof body.expectedLifecycleId === 'string'
          ? body.expectedLifecycleId.trim()
          : undefined;

      const requestedProjectId =
        typeof recordPayload.projectId === 'string' &&
        recordPayload.projectId.trim().length > 0 &&
        recordPayload.projectId.trim() !== 'general'
          ? recordPayload.projectId.trim()
          : null;

      // Preliminary authorization check and strict allowlist enforcement
      const existingPreSnap = await db.collection('recordings').doc(recordingId).get();
      const passedPreliminaryAsCreate = !existingPreSnap.exists;
      if (existingPreSnap.exists) {
        const { rejectedKeys } = pickAllowlistedFields(recordPayload, ARCHIVE_UPDATE_ALLOWLIST);
        if (rejectedKeys.length > 0) {
          return res.status(400).json({
            error: 'UNSUPPORTED_ARCHIVE_FIELDS',
            code: 'UNSUPPORTED_ARCHIVE_FIELDS',
            rejectedFields: rejectedKeys,
            message: `Unsupported or protected fields for archive update: ${rejectedKeys.join(', ')}.`,
          });
        }
        const access = await verifyAiResourceAccess(req.user, {
          recordingId,
          operationType: 'write',
        });
        if (!access.allowed) {
          return res.status(access.status).json({ error: 'FORBIDDEN', message: access.message });
        }
      } else {
        if (!allowCreate) {
          // Check guard before returning 404 vs 409
          const guardPreSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId).get();
          if (guardPreSnap.exists) {
            return res.status(409).json({
              error: 'RECORDING_ID_REUSE_BLOCKED',
              code: 'RECORDING_ID_REUSE_BLOCKED',
              message: `Recording "${recordingId}" has a permanent deletion guard and cannot be updated or reused.`,
            });
          }
          return res.status(404).json({ error: 'RECORDING_NOT_FOUND', message: 'Recording not found.' });
        }
        const guardPreCreateSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId).get();
        if (guardPreCreateSnap.exists) {
          return res.status(409).json({
            error: 'RECORDING_ID_REUSE_BLOCKED',
            code: 'RECORDING_ID_REUSE_BLOCKED',
            message: `Recording "${recordingId}" has a permanent deletion guard and cannot be recreated or reused.`,
          });
        }
        if (expectedLifecycleIdRaw !== undefined) {
          return res.status(400).json({
            error: 'CLIENT_LIFECYCLE_ID_NOT_ALLOWED',
            code: 'CLIENT_LIFECYCLE_ID_NOT_ALLOWED',
            message: 'Cannot supply expectedLifecycleId when creating a new recording; lifecycleId is server-generated.',
          });
        }
        const { rejectedKeys } = pickAllowlistedFields(recordPayload, ARCHIVE_CREATE_ALLOWLIST);
        if (rejectedKeys.length > 0) {
          return res.status(400).json({
            error: 'UNSUPPORTED_ARCHIVE_FIELDS',
            code: 'UNSUPPORTED_ARCHIVE_FIELDS',
            rejectedFields: rejectedKeys,
            message: `Unsupported or protected fields for archive creation: ${rejectedKeys.join(', ')}.`,
          });
        }
        if (recordPayload.id !== undefined && recordPayload.id !== recordingId) {
          return res.status(400).json({
            error: 'INVALID_RECORDING_ID',
            message: 'Payload id must match route recordingId.',
          });
        }
        if (requestedProjectId) {
          const projAccess = await resolveProjectAccess(db, req.user, requestedProjectId, {
            requiredPermission: 'EDIT_CONTENT',
          });
          if (!projAccess.hasAccess || !projAccess.permissions?.canEditContent) {
            return res.status(projAccess.notFound ? 404 : 403).json({
              error: projAccess.notFound ? 'PROJECT_NOT_FOUND' : 'FORBIDDEN',
              message: 'You do not have permission to create recordings in this project.',
            });
          }
        }
      }

      const nowIso = new Date().toISOString();
      const recRef = db.collection('recordings').doc(recordingId);
      const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);

      if (deps.onBeforeArchiveTransaction) {
        await deps.onBeforeArchiveTransaction(recordingId);
      }

      const savedRecord = await db.runTransaction(async (tx: any) => {
        const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
        const guardData = guardSnap?.exists ? guardSnap.data() : null;
        const existingData = recSnap?.exists ? recSnap.data() : null;

        if (guardData) {
          if (!existingData) {
            try {
              assertPurgeGuardAllowsWrite(guardData, recordingId);
            } catch (gErr: any) {
              if (gErr instanceof RecordingLifecycleError && gErr.code === 'RECORDING_FROZEN') {
                throw new RecordingLifecycleError(
                  'RECORDING_ID_REUSE_BLOCKED',
                  `Cannot create or reuse recordingId "${recordingId}": permanent deletion guard exists.`
                );
              }
              throw gErr;
            }
          }
          assertPurgeGuardAllowsWrite(
            guardData,
            recordingId,
            expectedLifecycleIdRaw ?? existingData?.lifecycleId
          );
        }

        if (passedPreliminaryAsCreate && existingData) {
          throw new RecordingLifecycleError(
            'RECORDING_ALREADY_EXISTS',
            `Recording "${recordingId}" was created concurrently; aborting archive creation without modifying existing recording.`
          );
        }

        if (!existingData) {
          if (!allowCreate) {
            throw new RecordingLifecycleError('RECORDING_NOT_FOUND', `Recording "${recordingId}" not found.`);
          }
          const { accepted, rejectedKeys } = pickAllowlistedFields(recordPayload, ARCHIVE_CREATE_ALLOWLIST);
          if (rejectedKeys.length > 0) {
            throw new RecordingLifecycleError(
              'INVALID_LIFECYCLE_ID',
              `Unsupported fields for archive creation: ${rejectedKeys.join(', ')}.`
            );
          }
          if (expectedLifecycleIdRaw !== undefined) {
            const err: any = new Error(
              'Cannot supply expectedLifecycleId when creating a new recording; lifecycleId is server-generated.'
            );
            err.statusCode = 400;
            err.code = 'CLIENT_LIFECYCLE_ID_NOT_ALLOWED';
            throw err;
          }
          const newLifecycleId = generateLifecycleId();
          const retentionMeta = computeAuthoritativeRetentionMetadata({
            createdAt: nowIso,
            date: accepted.date ?? nowIso,
            now: nowIso,
          });
          const newDoc = stripUndefinedFields({
            ...accepted,
            id: recordingId,
            userId: req.user.uid,
            projectId: requestedProjectId,
            ...(requestedProjectId ? { projectIds: [requestedProjectId] } : {}),
            status: 'draft',
            lifecycleId: newLifecycleId,
            retentionUntil: retentionMeta.retentionUntil,
            legalHold: retentionMeta.legalHold,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          tx.set(recRef, newDoc);
          return newDoc;
        }

        const { accepted: acceptedUpdate, rejectedKeys } = pickAllowlistedFields(
          recordPayload,
          ARCHIVE_UPDATE_ALLOWLIST
        );
        if (rejectedKeys.length > 0) {
          const err: any = new Error(`Unsupported or protected fields for archive update: ${rejectedKeys.join(', ')}.`);
          err.statusCode = 400;
          err.code = 'UNSUPPORTED_ARCHIVE_FIELDS';
          err.rejectedFields = rejectedKeys;
          throw err;
        }

        if (existingData.lifecycleId === undefined || existingData.lifecycleId === null || existingData.lifecycleId === '') {
          throw new RecordingLifecycleError(
            'MISSING_LIFECYCLE_ID',
            `Recording "${recordingId}" is missing authoritative lifecycleId; failing closed.`
          );
        }
        const authoritativeLifecycleId = assertValidLifecycleId(
          existingData.lifecycleId,
          `recording "${recordingId}"`
        );
        if (expectedLifecycleIdRaw !== undefined) {
          const cleanExpected = assertValidLifecycleId(
            expectedLifecycleIdRaw,
            `expectedLifecycleId for "${recordingId}"`
          );
          if (cleanExpected !== authoritativeLifecycleId) {
            throw new RecordingLifecycleError(
              'LIFECYCLE_MISMATCH',
              `Recording "${recordingId}" lifecycleId "${authoritativeLifecycleId}" does not match expected "${cleanExpected}".`
            );
          }
        }
        if (isRecordingPurgeFrozenState(existingData.purgeState)) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Recording "${recordingId}" is frozen for deletion (purgeState="${existingData.purgeState}").`
          );
        }

        const nextDoc = stripUndefinedFields({
          ...existingData,
          ...acceptedUpdate,
          id: recordingId,
          userId: existingData.userId,
          lifecycleId: authoritativeLifecycleId,
          updatedAt: nowIso,
        });

        tx.set(recRef, nextDoc);
        return nextDoc;
      });

      return res.status(200).json({ ok: true, recording: savedRecord });
    } catch (err: any) {
      if (err?.code === 'UNSUPPORTED_ARCHIVE_FIELDS' || err?.code === 'CLIENT_LIFECYCLE_ID_NOT_ALLOWED') {
        return res.status(400).json({
          error: err.code,
          code: err.code,
          ...(err.rejectedFields ? { rejectedFields: err.rejectedFields } : {}),
          message: err.message,
        });
      }
      if (err instanceof RecordingLifecycleError) {
        const status = err.code === 'RECORDING_NOT_FOUND' ? 404 : 409;
        return res.status(status).json({ error: err.code, code: err.code, message: err.message });
      }
      console.error('[Archive Save Error]:', err?.message || err);
      return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to save recording.' });
    }
  });

  app.patch('/api/recordings/:id/trash', requireAuth, async (req: any, res: express.Response) => {
    try {
      const recordingId = typeof req.params?.id === 'string' ? req.params.id.trim() : '';
      if (!recordingId || recordingId.length > 128 || !/^[a-zA-Z0-9_\-]+$/.test(recordingId)) {
        return res.status(400).json({ error: 'INVALID_RECORDING_ID', message: 'Valid recordingId is required.' });
      }

      const access = await verifyAiResourceAccess(req.user, {
        recordingId,
        operationType: 'write',
      });
      if (!access.allowed) {
        return res.status(access.status).json({ error: 'FORBIDDEN', message: access.message });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const trashed = body.trashed === true;
      const expectedLifecycleId =
        typeof body.expectedLifecycleId === 'string' ? body.expectedLifecycleId.trim() : undefined;
      const nowIso = new Date().toISOString();
      const deletedAt = trashed ? nowIso : null;

      const recRef = db.collection('recordings').doc(recordingId);
      const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);

      const updated = await db.runTransaction(async (tx: any) => {
        const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
        const guardData = guardSnap?.exists ? guardSnap.data() : null;
        const recData = recSnap?.exists ? recSnap.data() : null;

        assertPurgeGuardAllowsWrite(guardData, recordingId, expectedLifecycleId ?? recData?.lifecycleId);
        if (!recSnap?.exists || !recData) {
          throw new RecordingLifecycleError('RECORDING_NOT_FOUND', `Recording "${recordingId}" not found.`);
        }
        if (!isValidLifecycleId(recData.lifecycleId)) {
          throw new RecordingLifecycleError(
            recData.lifecycleId == null ? 'MISSING_LIFECYCLE_ID' : 'INVALID_LIFECYCLE_ID',
            `Recording "${recordingId}" has missing or invalid lifecycleId.`
          );
        }
        if (expectedLifecycleId !== undefined && recData.lifecycleId !== expectedLifecycleId) {
          throw new RecordingLifecycleError(
            'LIFECYCLE_MISMATCH',
            `Recording "${recordingId}" lifecycleId "${recData.lifecycleId}" does not match expected "${expectedLifecycleId}".`
          );
        }
        if (isRecordingPurgeFrozenState(recData.purgeState)) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Recording "${recordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
          );
        }

        if (typeof tx.update === 'function') {
          tx.update(recRef, { deletedAt, updatedAt: nowIso });
        } else {
          tx.set(recRef, { deletedAt, updatedAt: nowIso }, { merge: true });
        }
        return { id: recordingId, deletedAt, lifecycleId: recData.lifecycleId };
      });

      return res.status(200).json({ ok: true, ...updated });
    } catch (err: any) {
      if (err instanceof RecordingLifecycleError) {
        const status = err.code === 'RECORDING_NOT_FOUND' ? 404 : 409;
        return res.status(status).json({ error: err.code, code: err.code, message: err.message });
      }
      console.error('[Trash Recording Error]:', err?.message || err);
      return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to update recording trash state.' });
    }
  });
}
