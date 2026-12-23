import type express from 'express';
import type admin from 'firebase-admin';
import { resolveSpeakerDisplayName } from './speakerMapping.ts';
import {
  PdfRenderError,
  renderTranscriptPdfBuffer,
  validatePdfRenderInput,
  type PdfRenderInput,
  type PdfTranscriptSegment,
} from './pdfRendererService.ts';
import {
  loadAllTranscriptSegmentsForExport,
  TranscriptPaginationError,
  type TranscriptChunkReader,
} from './transcriptPaginationService.ts';
import { createFirestoreTranscriptChunkReader } from './transcriptPaginationRoutes.ts';
import type { TranscriptVersionMetadata } from '../types.ts';
import { resolveLanguageLabel } from './languageUtils.ts';

export interface PdfExportRoutesDeps {
  app: express.Application;
  requireAuth: express.RequestHandler;
  authorizeRecordingAccess: (
    user: any,
    recordingId: string,
    options?: { allowDeleted?: boolean; requiredAction?: 'VIEW' | 'COMMENT' | 'EDIT_CONTENT' | 'DELETE' }
  ) => Promise<{
    authorized: boolean;
    record?: any;
    status: number;
    message: string;
  }>;
  db?: admin.firestore.Firestore;
  chunkReaderOverride?: TranscriptChunkReader;
  cursorSecret?: string;
  renderPdf?: typeof renderTranscriptPdfBuffer;
}

const FORBIDDEN_TRANSIENT_KEYS = new Set([
  'userId',
  'ownerEmail',
  'projectId',
  'projectIds',
  'organizationId',
  'orgId',
  'recordingId',
]);

function sanitizePdfAttachmentName(rawName: string): string {
  const base = (rawName || 'transcript')
    .trim()
    .replace(/\.(mp3|wav|webm|ogg|m4a|mp4|aac|flac|opus|txt|docx|doc|pdf)$/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  return `${base || 'transcript'}.pdf`;
}

export function registerPdfExportRoutes(deps: PdfExportRoutesDeps): void {
  const {
    app,
    requireAuth,
    authorizeRecordingAccess,
    db,
    chunkReaderOverride,
    cursorSecret,
    renderPdf = renderTranscriptPdfBuffer,
  } = deps;

  const chunkReader =
    chunkReaderOverride ?? (db ? createFirestoreTranscriptChunkReader(db) : undefined);
  const resolvedSecret =
    cursorSecret !== undefined
      ? cursorSecret
      : (process.env.TRANSCRIPT_CURSOR_SECRET ?? process.env.PLAYBACK_SECRET ?? '');

  /**
   * POST /api/recordings/:id/export/pdf
   * Persisted recording PDF export: loads authoritative record and enforces VIEW authorization.
   * Supports chunked versioned transcripts (via staging or direct chunks) and legacy inline transcripts.
   */
  app.post('/api/recordings/:id/export/pdf', requireAuth, async (req: any, res: express.Response) => {
    try {
      const recordingId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!recordingId || recordingId.includes('/') || recordingId.length > 200) {
        return res.status(400).json({ error: 'Bad Request', message: 'Invalid recording ID.' });
      }
      if (!req.user?.uid) {
        return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required.' });
      }

      const authResult = await authorizeRecordingAccess(req.user, recordingId, {
        requiredAction: 'VIEW',
      });
      if (!authResult.authorized || !authResult.record) {
        return res.status(authResult.status).json({
          error: authResult.status === 404 ? 'Not Found' : authResult.status === 410 ? 'Gone' : 'Forbidden',
          message: authResult.message,
        });
      }

      const record = authResult.record;

      // Parse optional requested version from query parameter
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

      // Step A.3B.1: Enforce strict, fail-closed storage mode branching
      const rawMode = record.transcriptStorageMode;
      let isLegacyInline = false;

      if (rawMode === 'inline_v1') {
        if (requestedVersion === undefined) {
          isLegacyInline = true;
        } else {
          // If explicit version requested, never fall back to inline content
          isLegacyInline = false;
        }
      } else if (rawMode === 'chunked_v2' || rawMode === 'dual_v1_v2') {
        // chunked_v2 and dual_v1_v2 require a valid active or explicitly requested published version
        // Never fall back to inline projection, even if present
        isLegacyInline = false;
      } else if (rawMode === undefined || rawMode === null || rawMode === '') {
        // Storage mode is genuinely absent:
        // Genuine legacy records only: no active version, no schema v2, has inline transcript array
        const hasNoVersionMeta =
          record.activeTranscriptVersion === undefined || record.activeTranscriptVersion === null;
        const isHistoricalSchema = !record.schemaVersion || record.schemaVersion === 1;
        const hasInlineTranscript = Array.isArray(record.transcript);

        if (requestedVersion === undefined && hasNoVersionMeta && isHistoricalSchema && hasInlineTranscript) {
          isLegacyInline = true;
        } else if (requestedVersion !== undefined) {
          // Explicit version requested on untagged record -> must retrieve version via chunkReader
          isLegacyInline = false;
        } else {
          // Missing storage mode on a versioned/schema-v2 record or record without transcript -> fail closed
          return res.status(500).json({
            error: 'INVALID_STORAGE_MODE',
            message: `Recording "${recordingId}" has missing or inconsistent transcript storage mode.`,
          });
        }
      } else {
        // Unknown or unsupported storage mode -> fail closed
        return res.status(500).json({
          error: 'INVALID_STORAGE_MODE',
          message: `Unknown or inconsistent transcript storage mode "${String(rawMode)}" for recording "${recordingId}".`,
        });
      }

      let segmentsForPdf: PdfTranscriptSegment[] = [];
      let targetVersionMetadata: TranscriptVersionMetadata | null = null;
      let targetVersion: number | undefined = undefined;

      if (isLegacyInline) {
        const rawTranscript = Array.isArray(record.transcript) ? record.transcript : [];
        const bookmarks = Array.isArray(record.bookmarks) ? record.bookmarks : [];
        const bookmarkedIndices = new Set<number>(
          bookmarks.map((b: any) => (typeof b?.segmentIndex === 'number' ? b.segmentIndex : -1))
        );
        const bookmarkedIds = new Set<string>(
          bookmarks.map((b: any) => (typeof b?.segmentId === 'string' ? b.segmentId : ''))
        );

        segmentsForPdf = rawTranscript.map((seg: any, idx: number) => ({
          speaker: resolveSpeakerDisplayName(record.speakerMap, seg?.speaker),
          text: typeof seg?.text === 'string' ? seg.text : '',
          startTime: typeof seg?.startTime === 'number' ? seg.startTime : undefined,
          endTime: typeof seg?.endTime === 'number' ? seg.endTime : undefined,
          isBookmarked:
            bookmarkedIndices.has(idx) ||
            (Boolean(seg?.id) && bookmarkedIds.has(seg.id)) ||
            (Boolean(seg?.segmentId) && bookmarkedIds.has(seg.segmentId)),
        }));
      } else {
        targetVersion = requestedVersion ?? record.activeTranscriptVersion;
        if (
          targetVersion === undefined ||
          typeof targetVersion !== 'number' ||
          !Number.isInteger(targetVersion) ||
          targetVersion < 1
        ) {
          return res.status(404).json({
            error: 'VERSION_NOT_FOUND',
            message:
              requestedVersion !== undefined
                ? `Transcript version ${targetVersion} does not exist for recording "${recordingId}".`
                : `Active transcript version metadata is missing for recording "${recordingId}".`,
          });
        }

        if (!chunkReader) {
          return res.status(500).json({
            error: 'Internal Server Error',
            message: 'Transcript chunk reader is not available.',
          });
        }

        const versionMeta = await chunkReader.getVersionMetadata(recordingId, targetVersion);
        if (!versionMeta) {
          const message =
            requestedVersion !== undefined
              ? `Transcript version ${targetVersion} does not exist for recording "${recordingId}".`
              : `Active transcript version ${targetVersion} metadata is missing for recording "${recordingId}".`;
          return res.status(404).json({
            error: 'VERSION_NOT_FOUND',
            message,
          });
        }

        if (versionMeta.published !== true) {
          return res.status(409).json({
            error: 'TRANSCRIPT_NOT_PUBLISHED',
            message: `Transcript version ${targetVersion} is not published for recording "${recordingId}".`,
          });
        }

        if (versionMeta.recordingId !== recordingId || versionMeta.version !== targetVersion) {
          return res.status(500).json({
            error: 'INCONSISTENT_CHUNK',
            message: 'Transcript version metadata does not match requested recording or version.',
          });
        }

        targetVersionMetadata = versionMeta;

        if (!resolvedSecret || resolvedSecret.trim().length === 0) {
          return res.status(500).json({
            error: 'CURSOR_SECRET_UNAVAILABLE',
            message: 'Transcript pagination cursor signing is unavailable.',
          });
        }

        const exportResult = await loadAllTranscriptSegmentsForExport({
          recording: {
            id: record.id || recordingId,
            activeTranscriptVersion: record.activeTranscriptVersion,
            transcriptStorageMode: record.transcriptStorageMode,
            transcript: Array.isArray(record.transcript) ? record.transcript : [],
          },
          chunkReader,
          requestedVersion: targetVersion,
          cursorSecret: resolvedSecret,
        });

        const bookmarks = Array.isArray(record.bookmarks) ? record.bookmarks : [];
        const bookmarkedIndices = new Set<number>(
          bookmarks.map((b: any) => (typeof b?.segmentIndex === 'number' ? b.segmentIndex : -1))
        );
        const bookmarkedIds = new Set<string>(
          bookmarks.map((b: any) => (typeof b?.segmentId === 'string' ? b.segmentId : ''))
        );

        segmentsForPdf = exportResult.segments.map((seg: any, idx: number) => ({
          speaker: resolveSpeakerDisplayName(record.speakerMap, seg.speaker),
          text: typeof seg.text === 'string' ? seg.text : '',
          startTime: typeof seg.startTime === 'number' ? seg.startTime : undefined,
          endTime: typeof seg.endTime === 'number' ? seg.endTime : undefined,
          isBookmarked:
            bookmarkedIndices.has(idx) ||
            (Boolean(seg.segmentId) && bookmarkedIds.has(seg.segmentId)) ||
            (Boolean(seg.id) && bookmarkedIds.has(seg.id)),
        }));
      }

      const title =
        (typeof record.fileName === 'string' && record.fileName.trim()) ||
        (typeof record.title === 'string' && record.title.trim()) ||
        'Transcript';

      // Step A.3B.1: Server-authoritative translation and language resolution
      let languageLabel: string | undefined = undefined;
      let isTranslation = false;

      if (isLegacyInline) {
        // Genuine legacy inline transcripts: determine language from stored sourceLanguage, never translated
        const storedSourceLang = record.sourceLanguage;
        if (typeof storedSourceLang === 'string' && storedSourceLang.trim()) {
          languageLabel = resolveLanguageLabel(storedSourceLang);
        }
        isTranslation = false;
      } else {
        // Versioned transcripts: determine strictly from authoritative stored version metadata
        const rawStrat = typeof targetVersionMetadata?.targetLanguageStrategy === 'string'
          ? targetVersionMetadata.targetLanguageStrategy.trim().toLowerCase()
          : '';

        if (rawStrat && rawStrat !== 'original' && rawStrat !== 'original_transcript') {
          // Non-original strategy represents a translation
          const resolved = resolveLanguageLabel(rawStrat);
          if (!resolved) {
            // Cannot map strategy to a recognized language -> fail closed rather than guessing
            return res.status(500).json({
              error: 'INCONSISTENT_LANGUAGE_METADATA',
              message: `Transcript version ${targetVersion} has unrecognized targetLanguageStrategy "${targetVersionMetadata?.targetLanguageStrategy}".`,
            });
          }
          isTranslation = true;
          languageLabel = resolved;
        } else {
          // Original transcript: strictly NOT a translation
          isTranslation = false;
          const storedLang = targetVersionMetadata?.sourceLanguage || record.sourceLanguage;
          if (typeof storedLang === 'string' && storedLang.trim()) {
            languageLabel = resolveLanguageLabel(storedLang);
          }
        }
      }

      const renderInput: PdfRenderInput = {
        title,
        segments: segmentsForPdf,
        ...(languageLabel ? { languageLabel } : {}),
        ...(isTranslation ? { isTranslation: true } : {}),
      };

      const pdfBuffer = await renderPdf(renderInput);
      const downloadName = sanitizePdfAttachmentName(`${title}_transcript`);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).send(pdfBuffer);
    } catch (err: any) {
      if (err instanceof TranscriptPaginationError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      if (err instanceof PdfRenderError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      console.error('[Persisted PDF Export Error]:', err?.message || 'Unexpected error');
      return res.status(500).json({ error: 'Internal Server Error', message: 'Failed to export transcript PDF.' });
    }
  });

  /**
   * POST /api/export/pdf
   * Current-session (unpersisted) authenticated PDF export.
   * Does not persist transient data and rejects client-supplied ownership/tenancy fields.
   */
  app.post('/api/export/pdf', requireAuth, async (req: any, res: express.Response) => {
    try {
      if (!req.user?.uid) {
        return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required.' });
      }

      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ error: 'Bad Request', message: 'Request body must be a JSON object.' });
      }

      for (const key of Object.keys(body)) {
        if (FORBIDDEN_TRANSIENT_KEYS.has(key)) {
          return res.status(400).json({
            error: 'Bad Request',
            message: `Field '${key}' is not accepted on transient PDF export.`,
          });
        }
      }

      const validated = validatePdfRenderInput(body);
      const pdfBuffer = await renderPdf(validated);
      const downloadName = sanitizePdfAttachmentName(validated.title);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).send(pdfBuffer);
    } catch (err: any) {
      if (err instanceof PdfRenderError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      console.error('[Transient PDF Export Error]:', err?.message || 'Unexpected error');
      return res.status(500).json({ error: 'Internal Server Error', message: 'Failed to export transcript PDF.' });
    }
  });
}

