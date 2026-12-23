import type express from "express";
import type admin from "firebase-admin";
import {
  getRecordingDiarizationKeys,
  SpeakerValidationError,
  validateAndBuildSpeakerMapUpdate,
} from "./speakerMapping.ts";
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from "./recordingLifecycleService.ts";

export interface SpeakerRoutesDeps {
  app: express.Application;
  db: admin.firestore.Firestore;
  requireAuth: express.RequestHandler;
  authorizeRecordingAccess: (
    user: any,
    recordingId: string,
    options?: { allowDeleted?: boolean; requiredAction?: "VIEW" | "COMMENT" | "EDIT_CONTENT" | "DELETE" }
  ) => Promise<{
    authorized: boolean;
    record?: any;
    status: number;
    message: string;
    role?: string | null;
  }>;
  recordAuthAuditEvent: (db: admin.firestore.Firestore, event: any) => Promise<any>;
}

/**
 * Registers PATCH /api/recordings/:id/speakers for atomic, meeting-local speaker renaming.
 */
export function registerSpeakerRoutes(deps: SpeakerRoutesDeps): void {
  const { app, db, requireAuth, authorizeRecordingAccess, recordAuthAuditEvent } = deps;

  app.patch("/api/recordings/:id/speakers", requireAuth, async (req: any, res: express.Response) => {
    try {
      const recordingId = typeof req.params.id === "string" ? req.params.id.trim() : "";
      if (!recordingId || recordingId.includes("/") || recordingId.length > 200) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid recording ID." });
      }

      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return res.status(400).json({ error: "Bad Request", message: "Request body must be a JSON object." });
      }

      const bodyKeys = Object.keys(body);
      if (bodyKeys.some((k) => k !== "speakerMap")) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Only 'speakerMap' updates are permitted on this endpoint.",
        });
      }

      if (!req.user?.uid) {
        return res.status(401).json({ error: "Unauthorized", message: "Authentication required." });
      }

      const authResult = await authorizeRecordingAccess(req.user, recordingId, {
        requiredAction: "EDIT_CONTENT",
      });

      if (!authResult.authorized) {
        return res.status(authResult.status).json({
          error: authResult.status === 404 ? "Not Found" : authResult.status === 410 ? "Gone" : "Forbidden",
          message: authResult.message,
        });
      }

      const recRef = db.collection("recordings").doc(recordingId);
      const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);
      const trnRef = db.collection("transcriptions").doc(recordingId);

      let persistedSpeakerMap: Record<string, string> = {};
      let updatedKeys: string[] = [];

      await db.runTransaction(async (tx) => {
        let targetRef = recRef;
        const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
        let snap = recSnap;
        const guardData = guardSnap?.exists ? guardSnap.data() : null;
        const recData = recSnap?.exists ? recSnap.data() : null;
        assertPurgeGuardAllowsWrite(guardData, recordingId, recData?.lifecycleId);

        if (!snap.exists) {
          targetRef = trnRef;
          snap = await tx.get(trnRef);
        }
        if (!snap.exists) {
          throw new Error("RECORDING_NOT_FOUND");
        }

        const data = snap.data() || {};
        if (targetRef === recRef) {
          if (!isValidLifecycleId(data.lifecycleId)) {
            throw new RecordingLifecycleError(
              data.lifecycleId == null ? "MISSING_LIFECYCLE_ID" : "INVALID_LIFECYCLE_ID",
              `Recording "${recordingId}" has missing or invalid lifecycleId.`
            );
          }
          if (isRecordingPurgeFrozenState(data.purgeState)) {
            throw new RecordingLifecycleError(
              "RECORDING_FROZEN",
              `Recording "${recordingId}" is frozen for deletion.`
            );
          }
        }
        const allowedKeys = getRecordingDiarizationKeys({
          transcript: Array.isArray(data.transcript) ? data.transcript : [],
          speakers: Array.isArray(data.speakers) ? data.speakers : [],
        });

        const { nextSpeakerMap, normalizedUpdates } = validateAndBuildSpeakerMapUpdate({
          existingSpeakerMap: data.speakerMap && typeof data.speakerMap === "object" ? data.speakerMap : {},
          allowedKeys,
          updates: (body as any).speakerMap,
        });

        tx.update(targetRef, { speakerMap: nextSpeakerMap });
        persistedSpeakerMap = nextSpeakerMap;
        updatedKeys = Object.keys(normalizedUpdates);
      });

      recordAuthAuditEvent(db, {
        eventType: "SPEAKER_IDENTITY_UPDATED",
        action: "recording.speakers.update",
        status: "allowed",
        severity: "low",
        actorUserId: req.user.uid,
        actorEmail: req.user.email,
        organizationId: authResult.record?.orgId || authResult.record?.organizationId,
        projectId: authResult.record?.projectId,
        resourceId: recordingId,
        resourceType: "recording",
        requiredPermission: "EDIT_CONTENT",
        callerRole: authResult.role || "unknown",
        details: `Updated speaker identities (${updatedKeys.join(", ")}) for recording ${recordingId}.`,
      }).catch(() => {});

      return res.status(200).json({
        ok: true,
        recordingId,
        speakerMap: persistedSpeakerMap,
      });
    } catch (err: any) {
      if (err instanceof SpeakerValidationError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      if (err instanceof RecordingLifecycleError) {
        const status = err.code === "RECORDING_NOT_FOUND" ? 404 : 409;
        return res.status(status).json({ error: err.code, code: err.code, message: err.message });
      }
      if (err?.message === "RECORDING_NOT_FOUND") {
        return res.status(404).json({ error: "Not Found", message: "Recording not found." });
      }
      console.error("[Update Recording Speakers Error]:", err?.message || err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to update speaker identities." });
    }
  });
}
