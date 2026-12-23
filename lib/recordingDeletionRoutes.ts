import type express from "express";
import type admin from "firebase-admin";
import type { AuthenticatedRequest } from "../types.ts";
import { evaluateAuthoritativeRetentionEligibility } from "./retentionPolicyService.ts";

/**
 * Resolves the Cloud Storage file path for a recording record.
 */
export function resolveStoragePath(record: any): string | null {
  if (record.storagePath && typeof record.storagePath === "string") {
    return record.storagePath;
  }
  const url = record.originalAudioUrl || record.audioUrl;
  if (url && typeof url === "string") {
    const match = url.match(/\/o\/([^?]+)/);
    if (match && match[1]) {
      return decodeURIComponent(match[1]);
    }
  }
  if (record.userId && record.id) {
    const fileName =
      record.fileName ||
      (record.audioUrl?.includes(".mp3")
        ? `synthesis_${record.id}.mp3`
        : "audio.webm");
    return `recordings/${record.userId}/${record.id}/${fileName}`;
  }
  return null;
}

export interface PurgeRecordingResult {
  storageDeleted: boolean;
  firestoreDeleted: boolean;
  deletedPaths?: string[];
}

/**
 * Safely purges a recording's Cloud Storage assets and Firestore documents.
 *
 * Failure semantics:
 * 1. Storage cleanup is performed FIRST before Firestore documents are deleted.
 * 2. If Cloud Storage deletion fails (network error, storage 500, etc.), the error
 *    is thrown and Firestore metadata documents are NOT deleted. This prevents
 *    leaving media files orphaned without metadata and ensures a retry is safe.
 * 3. Idempotent: already-missing objects (404 / exists === false) are safely ignored.
 * 4. Cleans up both the primary resolved storagePath and the recording-specific prefix.
 * 5. Deletes Firestore recording, transcription, and linked decisionHistory documents.
 * 6. Cloud Storage and Firestore are separate distributed systems; no false claim
 *    of cross-system atomicity is made. If storage succeeds and Firestore fails,
 *    a subsequent retry safely treats missing storage objects idempotently.
 */
export async function collectCanonicalContributionRefsForRecording(
  firestoreDb: admin.firestore.Firestore,
  recordingId: string,
  record: any,
  seenPaths: Set<string>
): Promise<FirebaseFirestore.DocumentReference[]> {
  const refs: FirebaseFirestore.DocumentReference[] = [];
  const discoveredSourceIds = new Set<string>();

  if (typeof record?.monitoredSourceId === "string" && record.monitoredSourceId.trim()) {
    discoveredSourceIds.add(record.monitoredSourceId.trim());
  }

  const addRefIfNew = (ref: FirebaseFirestore.DocumentReference | null | undefined) => {
    if (!ref || typeof ref.path !== "string") return;
    if (!seenPaths.has(ref.path)) {
      seenPaths.add(ref.path);
      refs.push(ref);
    }
  };

  // 1. Paired root index documents (`sourceIntelligenceContributions`)
  const rootColl =
    typeof firestoreDb?.collection === "function"
      ? firestoreDb.collection("sourceIntelligenceContributions")
      : null;
  if (rootColl && typeof rootColl.where === "function") {
    const rootQuery = rootColl.where("recordingId", "==", recordingId);
    if (rootQuery && typeof rootQuery.get === "function") {
      const rootSnap = await rootQuery.get();
      for (const d of rootSnap.docs || []) {
        addRefIfNew(d.ref);
        const data: any = typeof d.data === "function" ? d.data() : d.data;
        const sid =
          (typeof data?.sourceId === "string" && data.sourceId.trim()) ||
          (typeof data?.monitoredSourceId === "string" && data.monitoredSourceId.trim());
        if (sid) discoveredSourceIds.add(sid);
      }
    }
  }

  // 2. Discover monitored sources via discoveries in case root index is missing
  const discColl =
    typeof firestoreDb?.collection === "function"
      ? firestoreDb.collection("monitoredSourceDiscoveries")
      : null;
  if (discColl && typeof discColl.where === "function") {
    for (const fieldName of ["canonicalRecordingId", "recordingId"] as const) {
      const discQuery = discColl.where(fieldName, "==", recordingId);
      if (discQuery && typeof discQuery.get === "function") {
        const discSnap = await discQuery.get();
        for (const d of discSnap.docs || []) {
          const data: any = typeof d.data === "function" ? d.data() : d.data;
          const sid =
            (typeof data?.sourceId === "string" && data.sourceId.trim()) ||
            (typeof data?.monitoredSourceId === "string" && data.monitoredSourceId.trim());
          if (sid) discoveredSourceIds.add(sid);
        }
      }
    }
  }

  // 3. CollectionGroup lookup for canonical subcollection docs (explicitly skipped only if adapter lacks collectionGroup)
  if (typeof (firestoreDb as any)?.collectionGroup === "function") {
    const cg = (firestoreDb as any).collectionGroup("contributions");
    if (cg && typeof cg.where === "function") {
      const cgQuery = cg.where("recordingId", "==", recordingId);
      if (cgQuery && typeof cgQuery.get === "function") {
        const groupSnap = await cgQuery.get();
        for (const d of groupSnap.docs || []) {
          addRefIfNew(d.ref);
          const parentSourceId = d.ref?.parent?.parent?.id;
          if (typeof parentSourceId === "string" && parentSourceId.trim()) {
            discoveredSourceIds.add(parentSourceId.trim());
          }
        }
      }
    }
  }

  // 4. Canonical subcollection (`monitoredSources/{sourceId}/contributions/{recordingId}`)
  //    and deterministic paired root index (`sourceIntelligenceContributions/{sourceId}_{recordingId}`)
  if (typeof firestoreDb?.collection === "function") {
    for (const sourceId of discoveredSourceIds) {
      const sourceDoc = firestoreDb.collection("monitoredSources").doc(sourceId);
      if (sourceDoc && typeof sourceDoc.collection === "function") {
        addRefIfNew(sourceDoc.collection("contributions").doc(recordingId));
      }
      addRefIfNew(
        firestoreDb
          .collection("sourceIntelligenceContributions")
          .doc(`${sourceId}_${recordingId}`)
      );
    }
  }

  return refs;
}

export async function purgeRecordingStorageAndDocs(
  firestoreDb: admin.firestore.Firestore,
  storageBucketObj: any,
  record: any,
  options?: {
    mode?: "direct_delete" | "admin_purge";
    requestedRetentionDays?: number;
    now?: Date | string | number;
  }
): Promise<PurgeRecordingResult> {
  const recordingId = record?.id;
  if (!recordingId) {
    throw new Error("Recording ID is required for permanent deletion.");
  }

  // Authoritative retention & legal hold gate (enforced on every caller without bypass)
  const eligibility = evaluateAuthoritativeRetentionEligibility({
    recording: record,
    mode: options?.mode || "direct_delete",
    requestedRetentionDays: options?.requestedRetentionDays,
    now: options?.now,
  });
  if (!eligibility.allowed) {
    const err: any = new Error(eligibility.reason);
    err.statusCode = eligibility.statusCode;
    err.code = eligibility.code;
    err.retentionUntil = eligibility.effectiveRetentionUntil;
    throw err;
  }

  // Cloud Storage bucket is a required dependency. Fail closed if unavailable or invalid.
  if (!storageBucketObj || typeof storageBucketObj.file !== "function") {
    throw new Error(
      "Cloud Storage bucket is unavailable or invalid; permanent deletion aborted before modifying Firestore documents."
    );
  }

  let storageDeleted = false;
  const deletedPaths: string[] = [];

  // 1. Delete associated Cloud Storage object(s)
  const storagePath = resolveStoragePath(record);
  if (storagePath) {
    try {
      const file = storageBucketObj.file(storagePath);
      const [exists] = await file.exists();
      if (exists) {
        await file.delete();
        storageDeleted = true;
        deletedPaths.push(storagePath);
      }
    } catch (fileErr: any) {
      // Idempotent: 404 / already missing is treated as already cleaned up
      const isNotFound =
        fileErr?.code === 404 ||
        fileErr?.statusCode === 404 ||
        fileErr?.status === 404 ||
        fileErr?.message?.includes("No such object");
      if (!isNotFound) {
        console.error(
          `[Storage Deletion Error for ${recordingId} at path ${storagePath}]:`,
          fileErr?.message || fileErr
        );
        throw new Error(
          `Storage deletion failed for path ${storagePath}: ${fileErr?.message || fileErr}`
        );
      }
    }
  }

  if (record.userId && record.id) {
    const prefix = `recordings/${record.userId}/${record.id}/`;
    let files: any[] = [];
    try {
      const [fileList] = await storageBucketObj.getFiles({ prefix });
      files = Array.isArray(fileList) ? fileList : [];
    } catch (listErr: any) {
      const isNotFound =
        listErr?.code === 404 ||
        listErr?.statusCode === 404 ||
        listErr?.status === 404;
      if (!isNotFound) {
        console.error(
          `[Storage Listing Error for ${recordingId} with prefix ${prefix}]:`,
          listErr?.message || listErr
        );
        throw new Error(
          `Storage listing failed for prefix ${prefix}: ${listErr?.message || listErr}`
        );
      }
    }

    for (const f of files) {
      try {
        const filePath = f.name || f.path || storagePath;
        if (
          storagePath &&
          filePath === storagePath &&
          deletedPaths.includes(storagePath)
        ) {
          continue;
        }
        await f.delete();
        storageDeleted = true;
        if (filePath && !deletedPaths.includes(filePath)) {
          deletedPaths.push(filePath);
        }
      } catch (delErr: any) {
        const isNotFound =
          delErr?.code === 404 ||
          delErr?.statusCode === 404 ||
          delErr?.status === 404 ||
          delErr?.message?.includes("No such object");
        if (!isNotFound) {
          console.error(
            `[Storage Object Deletion Error for ${recordingId}]:`,
            delErr?.message || delErr
          );
          throw new Error(
            `Storage object deletion failed for ${f.name || prefix}: ${delErr?.message || delErr}`
          );
        }
      }
    }
  }

  // 2. Delete Firestore documents and linked metadata/intelligence/report records (preserving audit logs)
  // Executed strictly after Storage cleanup completes successfully.
  const refsToDelete: FirebaseFirestore.DocumentReference[] = [
    firestoreDb.collection("recordings").doc(recordingId),
    firestoreDb.collection("transcriptions").doc(recordingId),
  ];

  const linkedQueries: Array<[string, string]> = [
    ["decisionHistory", "recordingId"],
    ["transcriptVersions", "recordingId"],
    ["transcriptChunks", "recordingId"],
    ["transcriptChangeManifests", "recordingId"],
    ["translationVersions", "recordingId"],
    ["translationChunks", "recordingId"],
    ["keywordIntelligence", "recordingId"],
    ["recordingKeywordIntelligence", "recordingId"],
    ["generatedReports", "recordingId"],
    ["generatedReports", "meetingId"],
  ];

  const seenPaths = new Set<string>(refsToDelete.map((r) => r.path));
  const contributionRefs = await collectCanonicalContributionRefsForRecording(
    firestoreDb,
    recordingId,
    record,
    seenPaths
  );
  refsToDelete.push(...contributionRefs);
  for (const [collectionName, fieldName] of linkedQueries) {
    const snap = await firestoreDb
      .collection(collectionName)
      .where(fieldName, "==", recordingId)
      .get();
    for (const d of snap.docs) {
      if (!seenPaths.has(d.ref.path)) {
        seenPaths.add(d.ref.path);
        refsToDelete.push(d.ref);
      }
    }
  }

  for (let i = 0; i < refsToDelete.length; i += 450) {
    const batch = firestoreDb.batch();
    for (const ref of refsToDelete.slice(i, i + 450)) {
      batch.delete(ref);
    }
    await batch.commit();
  }

  return { storageDeleted, firestoreDeleted: true, deletedPaths };
}

export interface RecordingDeleteHandlerDeps {
  db: admin.firestore.Firestore;
  getBucket?: () => any;
  authorizeRecordingAccess: (
    user: any,
    recordingId: string,
    options?: {
      allowDeleted?: boolean;
      requiredAction?: "VIEW" | "COMMENT" | "EDIT_CONTENT" | "DELETE";
    }
  ) => Promise<{
    authorized: boolean;
    record?: any;
    status: number;
    message: string;
    permissions?: {
      canView: boolean;
      canComment: boolean;
      canEditContent: boolean;
      canDelete: boolean;
    };
  }>;
  purgeRecordingStorageAndDocs?: typeof purgeRecordingStorageAndDocs;
}

/**
 * Creates the production route handler for DELETE /api/recordings/:id.
 */
export function createRecordingDeleteHandler(
  deps: RecordingDeleteHandlerDeps
): express.RequestHandler {
  const purgeFn =
    deps.purgeRecordingStorageAndDocs || purgeRecordingStorageAndDocs;

  return async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const recordingId = req.params.id;
      if (!recordingId) {
        return res
          .status(400)
          .json({ error: "Bad Request", message: "Recording ID is required." });
      }

      // Authoritative access & permission check enforcing Policy C
      const authResult = await deps.authorizeRecordingAccess(
        req.user,
        recordingId,
        {
          allowDeleted: true,
          requiredAction: "DELETE",
        }
      );

      if (!authResult.authorized) {
        if (authResult.status === 404 && req.query.idempotent === "true") {
          return res.json({
            success: true,
            message: "Recording already deleted or does not exist.",
            recordingId,
          });
        }
        return res.status(authResult.status).json({
          error:
            authResult.status === 404
              ? "Not Found"
              : authResult.status === 410
                ? "Gone"
                : "Forbidden",
          message: authResult.message,
        });
      }

      // Explicit permission check: Must possess canDelete permission from authoritative helper
      if (!authResult.permissions?.canDelete) {
        return res.status(403).json({
          error: "Forbidden",
          message:
            "You do not have permission to permanently delete this recording.",
        });
      }

      const record = authResult.record;
      let bucket: any = null;
      if (deps.getBucket) {
        try {
          bucket = deps.getBucket();
        } catch (bucketErr: any) {
          console.error(
            "[Storage Bucket Resolution Error]:",
            bucketErr?.message || bucketErr
          );
          throw new Error(
            `Storage bucket resolution failed: ${bucketErr?.message || bucketErr}`
          );
        }
      }

      if (!bucket || typeof bucket.file !== "function") {
        throw new Error(
          "Cloud Storage bucket is unavailable or invalid; permanent deletion aborted before modifying Firestore documents."
        );
      }

      await purgeFn(deps.db, bucket, record, { mode: "direct_delete" });

      return res.json({
        success: true,
        message:
          "Recording and associated storage assets permanently deleted via server-coordinated deletion.",
        recordingId,
      });
    } catch (err: any) {
      if (err?.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({
          error: err.statusCode === 409 ? "Conflict" : "Bad Request",
          ...(err.code ? { code: err.code } : {}),
          ...(err.retentionUntil ? { retentionUntil: err.retentionUntil } : {}),
          message: err.message,
        });
      }
      console.error("[Permanent Delete Error]:", err?.message || err);
      return res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to permanently delete recording.",
      });
    }
  };
}

/**
 * Mounts the production DELETE /api/recordings/:id endpoint on an Express app or router.
 */
export function registerRecordingDeletionRoutes(
  app: express.Application | express.Router,
  deps: RecordingDeleteHandlerDeps & { requireAuth: express.RequestHandler }
): void {
  (app as any).delete(
    "/api/recordings/:id",
    deps.requireAuth,
    createRecordingDeleteHandler(deps)
  );
}
