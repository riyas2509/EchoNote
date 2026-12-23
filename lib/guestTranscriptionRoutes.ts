/**
 * lib/guestTranscriptionRoutes.ts
 *
 * Dedicated, server-enforced guest transcription routes:
 * - POST /api/guest/session
 * - POST /api/guest/transcribe-audio
 * - POST /api/guest/convert-opus (when audio conversion handler is provided)
 *
 * Keeps `requireAuth` on `/api/ai/transcribe-audio` and all authenticated endpoints
 * completely untouched, while giving Guest Sandbox users a real, server-metered
 * transcription path bounded by `PLAN_FEATURES.guest` (15 total min, 5 min/file).
 */

import crypto from 'crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  GUEST_HEARTBEAT_INTERVAL_MS,
  GuestTranscriptionService,
  validateGuestSigningSecretConfig,
  verifyGuestSessionToken,
} from './guestTranscriptionService.js';

export interface GuestRouteDeps {
  db: any;
  probeAudioDurationSeconds: (
    audioBuffer: Buffer,
    opts?: { mimeType?: string; fileName?: string }
  ) => Promise<{ durationSeconds: number }>;
  normalizeAudioMimeType: (mimeType?: string) => { containerMime: string };
  runGuestInference: (params: {
    base64Data: string;
    geminiMime: string;
    targetLanguage?: string;
  }) => Promise<{ text?: string; usageMetadata?: any }>;
  admitAiOperation?: (
    req: Request,
    res: Response
  ) => { release: () => void } | null;
  handleAudioConversion?: (req: Request, res: Response) => Promise<any>;
  maxSessionsPerIpPerWindow?: number;
  sessionWindowMs?: number;
  heartbeatIntervalMs?: number;
  leaseDurationMs?: number;
}

export interface GuestAuthenticatedRequest extends Request {
  guestSessionId?: string;
}

export function requireGuestSession(
  req: GuestAuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  const token =
    typeof req.headers['x-guest-token'] === 'string'
      ? req.headers['x-guest-token'].trim()
      : '';
  if (!token) {
    res.status(401).json({
      error: 'Unauthorized',
      code: 'GUEST_TOKEN_MISSING',
      message: 'Missing x-guest-token header for guest transcription.',
    });
    return;
  }

  const verified = verifyGuestSessionToken(token);
  if (!verified) {
    res.status(401).json({
      error: 'Unauthorized',
      code: 'GUEST_TOKEN_INVALID',
      message: 'Guest session token is invalid or expired.',
    });
    return;
  }

  req.guestSessionId = verified.sid;
  next();
}

export function registerGuestTranscriptionRoutes(
  app: Express,
  deps: GuestRouteDeps
): void {
  // Fail fast in production if GUEST_SESSION_SECRET / SESSION_SECRET is missing or weak
  validateGuestSigningSecretConfig();

  const guestService = new GuestTranscriptionService(deps.db);
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? GUEST_HEARTBEAT_INTERVAL_MS;

  app.post('/api/guest/session', async (req: Request, res: Response) => {
    try {
      const existingToken =
        typeof req.headers['x-guest-token'] === 'string'
          ? req.headers['x-guest-token'].trim()
          : '';
      if (existingToken) {
        const verified = verifyGuestSessionToken(existingToken);
        if (verified) {
          const existingUsage = await guestService.getSessionUsage(verified.sid);
          if (existingUsage) {
            return res.json({
              guestToken: existingToken,
              ...existingUsage,
            });
          }
        }
      }

      const clientIp = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
      const created = await guestService.createSession({
        clientIp,
        maxSessionsPerIp: deps.maxSessionsPerIpPerWindow,
        windowMs: deps.sessionWindowMs,
      });

      if (created.ok === false) {
        const rateErr = created as Extract<typeof created, { ok: false }>;
        return res.status(rateErr.status).json({
          error: rateErr.code,
          code: rateErr.code,
          message: rateErr.message,
        });
      }

      const success = created as Extract<typeof created, { ok: true }>;
      return res.status(201).json({
        guestToken: success.guestToken,
        ...success.usage,
      });
    } catch (err: any) {
      console.error('[GuestSession] Failed to issue guest session:', err);
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to initialize guest session.',
      });
    }
  });

  if (deps.handleAudioConversion) {
    app.post(
      '/api/guest/convert-opus',
      requireGuestSession,
      deps.handleAudioConversion
    );
  }

  app.post(
    '/api/guest/transcribe-audio',
    requireGuestSession,
    async (req: GuestAuthenticatedRequest, res: Response) => {
      const guestSessionId = req.guestSessionId!;
      const { base64Data, mimeType, targetLanguage, allowDuplicate, fileName } = req.body || {};

      if (!base64Data || typeof base64Data !== 'string') {
        return res.status(400).json({
          error: 'Bad Request',
          code: 'MISSING_AUDIO_DATA',
          message: 'Missing sound data.',
        });
      }

      const slot = deps.admitAiOperation ? deps.admitAiOperation(req, res) : null;
      if (deps.admitAiOperation && !slot) {
        return;
      }

      const audioBuffer = Buffer.from(base64Data, 'base64');
      const authoritativeHash = crypto.createHash('sha256').update(audioBuffer).digest('hex');
      const normalized = deps.normalizeAudioMimeType(mimeType);
      const geminiMime =
        normalized.containerMime === 'audio/x-wav' ? 'audio/wav' : normalized.containerMime;

      let reservedOpId: string | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let heartbeatInFlight = false;

      const stopHeartbeat = () => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      };

      const onResponseClose = () => {
        if (!res.writableFinished) {
          stopHeartbeat();
        }
      };
      res.on('close', onResponseClose);

      try {
        let probedDurationSeconds: number;
        try {
          const probeRes = await deps.probeAudioDurationSeconds(audioBuffer, {
            mimeType: geminiMime,
            fileName: typeof fileName === 'string' ? fileName : undefined,
          });
          probedDurationSeconds = probeRes.durationSeconds;
        } catch (probeErr: any) {
          const status = probeErr?.isRetryable ? 503 : 400;
          return res.status(status).json({
            error: status === 503 ? 'Service Unavailable' : 'Bad Request',
            code: probeErr?.code || 'AUDIO_DURATION_PROBE_FAILED',
            message: probeErr?.message || 'Unable to verify audio duration.',
          });
        }

        const reserveRes = await guestService.reserveGuestTranscription({
          guestSessionId,
          contentHash: authoritativeHash,
          audioDurationSeconds: probedDurationSeconds,
          allowDuplicate: allowDuplicate === true,
          leaseDurationMs: deps.leaseDurationMs,
        });

        if (reserveRes.ok === false) {
          const failure = reserveRes as Extract<typeof reserveRes, { ok: false }>;
          return res.status(failure.status).json({
            error: failure.code,
            code: failure.code,
            message: failure.message,
            usedMinutes: failure.usedMinutes,
            totalMinutes: failure.totalMinutes,
            remainingMinutes: failure.remainingMinutes,
            minutesPerFileLimit: failure.minutesPerFileLimit,
          });
        }

        reservedOpId = reserveRes.operationId;
        const activeOpId = reservedOpId;

        if (heartbeatIntervalMs > 0) {
          heartbeatTimer = setInterval(() => {
            if (heartbeatInFlight) return;
            heartbeatInFlight = true;
            guestService
              .renewGuestTranscriptionLease({
                guestSessionId,
                contentHash: authoritativeHash,
                operationId: activeOpId,
                leaseDurationMs: deps.leaseDurationMs,
              })
              .then((renewRes) => {
                if (!renewRes.renewed) {
                  stopHeartbeat();
                }
              })
              .catch(() => {
                // Keep retrying until lease expires or inference completes
              })
              .finally(() => {
                heartbeatInFlight = false;
              });
          }, heartbeatIntervalMs);
          if (typeof heartbeatTimer.unref === 'function') {
            heartbeatTimer.unref();
          }
        }

        const response = await deps.runGuestInference({
          base64Data,
          geminiMime,
          targetLanguage,
        });

        stopHeartbeat();

        const jsonStr =
          response?.text ||
          '{"transcript": [], "qualityScore": 0, "summary": {"mainTopic": "", "keyPoints": [], "decisions": [], "actionItems": []}}';
        const parsed = JSON.parse(jsonStr);

        const guestUsage = await guestService.settleGuestTranscription({
          guestSessionId,
          contentHash: authoritativeHash,
          operationId: activeOpId,
        });
        reservedOpId = null;

        return res.json({
          ...parsed,
          guestUsage,
        });
      } catch (err: any) {
        stopHeartbeat();
        if (reservedOpId) {
          await guestService
            .releaseGuestTranscription({
              guestSessionId,
              contentHash: authoritativeHash,
              operationId: reservedOpId,
            })
            .catch((e) => console.warn('[GuestTranscription] Failed to release reservation:', e));
        }
        console.error('[GuestTranscription] Error:', err);
        return res.status(500).json({
          error: 'Transcription Failed',
          message: err?.message || 'Guest transcription failed.',
        });
      } finally {
        stopHeartbeat();
        res.removeListener('close', onResponseClose);
        if (slot) {
          slot.release();
        }
      }
    }
  );
}
