/**
 * lib/zoomImportRoutes.ts
 *
 * Production route handler and registration for Zoom cloud recording imports:
 * POST /api/integrations/zoom/import-recording
 *
 * Enforces:
 * 1. Strict user authentication (requireAuth).
 * 2. Input validation for externalMeetingId, optional organizationId, and optional projectId.
 * 3. Authoritative organization access check (checkOrgAccess) with MFA enforcement.
 * 4. Authoritative project access check (resolveProjectAccess) requiring EDIT_CONTENT permission with MFA enforcement.
 * 5. Cross-resource tenant boundary validation (verifies project belongs to specified organization).
 * 6. Forwarding of only authenticated identity and validated tenant IDs to importZoomRecording.
 */

import type express from "express";
import type admin from "firebase-admin";
import {
  checkOrgAccess,
  resolveProjectAccess,
  createMfaForbiddenResponse,
  AuthenticatedRequest,
} from "../middleware/auth.ts";
import { computeZoomProvenanceManifestId } from "./zoomWebhookSecurity.ts";
import { importZoomRecording as defaultImportZoomRecording } from "./zoomRecordingImportService.ts";
import { getAdminBucket } from "./firebaseAdmin.ts";
import { assertAutomatedIngestionAllowed } from "./aiRequestQuotaService.ts";

export interface ZoomImportHandlerDeps {
  db: admin.firestore.Firestore | any;
  getStorageBucket?: () => any;
  importRecording?: (db: any, params: any, options?: any) => Promise<any>;
}

export interface ZoomImportRoutesDeps extends ZoomImportHandlerDeps {
  app: express.Application;
  requireAuth: express.RequestHandler;
}

/**
 * Creates the production route handler for POST /api/integrations/zoom/import-recording.
 */
export function createZoomImportHandler(
  deps: ZoomImportHandlerDeps
): express.RequestHandler {
  const getBucket = deps.getStorageBucket || getAdminBucket;
  const importFn = deps.importRecording || defaultImportZoomRecording;

  return async (req: AuthenticatedRequest, res: express.Response) => {
    const { externalMeetingId, meetingInstanceUuid, organizationId, projectId, recordingFiles } = req.body || {};
    const callerUid = req.user?.uid;
    const callerEmail = (req.user?.email || "").toLowerCase().trim();

    if (!callerUid) {
      return res.status(401).json({ error: "Unauthorized", message: "Authentication required" });
    }

    const integrationEntitlement = await assertAutomatedIngestionAllowed(deps.db, callerUid);
    if (!integrationEntitlement.allowed) {
      return res.status(integrationEntitlement.status).json({
        error: integrationEntitlement.code,
        code: integrationEntitlement.code,
        message: integrationEntitlement.message,
      });
    }


    if (!externalMeetingId || typeof externalMeetingId !== "string" || !externalMeetingId.trim()) {
      return res.status(400).json({ error: "Missing or invalid externalMeetingId" });
    }

    // Validate optional organizationId format if supplied
    let cleanOrgId: string | null = null;
    if (organizationId !== undefined && organizationId !== null) {
      if (
        typeof organizationId !== "string" ||
        !organizationId.trim() ||
        !/^[a-zA-Z0-9_\-]+$/.test(organizationId.trim()) ||
        organizationId.trim().length > 128
      ) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid organization ID format." });
      }
      cleanOrgId = organizationId.trim();
    }

    // Validate optional projectId format if supplied
    let cleanProjectId: string | null = null;
    if (projectId !== undefined && projectId !== null) {
      if (
        typeof projectId !== "string" ||
        !projectId.trim() ||
        !/^[a-zA-Z0-9_\-]+$/.test(projectId.trim()) ||
        projectId.trim().length > 128
      ) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid project ID format." });
      }
      cleanProjectId = projectId.trim();
    }

    // 1. Authoritative organization access verification
    if (cleanOrgId) {
      const orgAccess = await checkOrgAccess(
        deps.db,
        callerEmail,
        cleanOrgId,
        ["owner", "org_admin", "team_manager", "member"],
        req.user
      );
      if (orgAccess.mfaRequired) {
        return res.status(403).json(
          createMfaForbiddenResponse(
            orgAccess.mfaRequirement,
            orgAccess.mfaViolationReason,
            req.user,
            orgAccess.mfaEnrolled,
            { organizationId: cleanOrgId }
          )
        );
      }
      if (!orgAccess.hasAccess) {
        return res.status(403).json({ error: "Forbidden", message: "You do not have access to this organization's integrations." });
      }
    }

    // 2. Authoritative project access verification (requires EDIT_CONTENT permission)
    let projAccess: any = null;
    if (cleanProjectId) {
      projAccess = await resolveProjectAccess(deps.db, req.user, cleanProjectId, {
        requiredPermission: 'EDIT_CONTENT'
      });
      if (projAccess.notFound) {
        return res.status(404).json({ error: "Not Found", message: "Target project not found." });
      }
      if (projAccess.mfaRequired) {
        return res.status(403).json(
          createMfaForbiddenResponse(
            projAccess.mfaRequirement,
            projAccess.reason,
            req.user,
            projAccess.mfaEnrolled,
            { organizationId: projAccess.organizationId }
          )
        );
      }
      if (!projAccess.hasAccess || !projAccess.permissions?.canEditContent) {
        return res.status(403).json({ error: "Forbidden", message: "You do not have permission to import recordings into this project." });
      }
    }

    // 3. Enforce cross-resource organization and project consistency
    if (cleanOrgId && cleanProjectId && projAccess) {
      const targetProjectOrgId =
        projAccess.organizationId ||
        projAccess.project?.organizationId ||
        projAccess.project?.orgId ||
        null;

      if (targetProjectOrgId !== cleanOrgId) {
        return res.status(403).json({
          error: "Forbidden",
          message: "Specified project does not belong to the specified organization."
        });
      }
    }

    try {
      const storageBucket = getBucket ? getBucket() : null;

      // If recording files not explicitly passed, inspect existing provenance manifest
      let filesToImport = recordingFiles;
      if (!filesToImport || !Array.isArray(filesToImport) || filesToImport.length === 0) {
        const manifestId = computeZoomProvenanceManifestId(externalMeetingId, meetingInstanceUuid);
        const manifestDoc = await deps.db.collection("meetingProvenanceManifests").doc(manifestId).get();
        if (manifestDoc.exists) {
          const mData = manifestDoc.data() || {};
          const rawArtifacts = mData.rawArtifacts || [];
          filesToImport = rawArtifacts
            .filter((a: any) => a.type === "recording" && a.uri && a.uri.startsWith("http"))
            .map((a: any) => ({
              id: a.artifactId,
              downloadUrl: a.uri,
              fileSize: a.sizeBytes,
              fileType: a.mimeType?.includes("mp4") ? "MP4" : "M4A"
            }));
        }
      }

      if (!filesToImport || filesToImport.length === 0) {
        return res.status(404).json({
          error: "Not Found",
          message: "No eligible recording files found for this meeting instance."
        });
      }

      const importResult = await importFn(
        deps.db,
        {
          externalMeetingId,
          meetingInstanceUuid,
          recordingFiles: filesToImport,
          organizationId: cleanOrgId || null,
          projectId: cleanProjectId || null,
          userId: callerUid
        },
        {
          customStorageBucket: storageBucket
        }
      );

      return res.status(importResult.status === "failed" ? 500 : 200).json(importResult);
    } catch (err: any) {
      console.error("[Manual Zoom Import Error]:", err?.message || err);
      return res.status(500).json({
        error: "Internal Error",
        message: err?.message || "Failed to process Zoom recording import"
      });
    }
  };
}

/**
 * Registers the production route POST /api/integrations/zoom/import-recording.
 */
export function registerZoomImportRoutes(deps: ZoomImportRoutesDeps): void {
  const handler = createZoomImportHandler(deps);
  deps.app.post("/api/integrations/zoom/import-recording", deps.requireAuth, handler);
}
