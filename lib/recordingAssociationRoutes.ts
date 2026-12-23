/**
 * lib/recordingAssociationRoutes.ts
 *
 * Production route handler and authorization for Recording-to-Project Association:
 * POST /api/recordings/:id/projects
 *
 * Security & Tenant Boundary Invariants (Phase 1, Step 1.2.4):
 * 1. Strict Tenant Isolation:
 *    - An enterprise recording (organizationId non-null) can ONLY be associated with
 *      projects in the exact same organization (recOrgId === targetProjectOrgId).
 *    - Cross-tenant association and organization-to-personal project association are strictly forbidden.
 * 2. Personal Recording Ownership & Adoption:
 *    - Personal recordings (organizationId null) can only be associated with projects by their
 *      verified owner or a platform administrator.
 *    - When adopted into an organization project, the recording and transcription are stamped with
 *      the authoritative organizationId.
 * 3. Preflight & Transaction-Time Revalidation:
 *    - Preflight evaluation validates caller recording permissions, target project permissions,
 *      MFA policies, and tenant isolation.
 *    - All transaction reads (recording, transcription, project, user, organization, orgMember, projectMember)
 *      strictly precede all transaction writes.
 *    - Authoritative revalidation protects against concurrent organization transfer, membership revocation,
 *      project ownership changes, disabled/closed accounts, and MFA policy activation.
 * 4. Idempotency & Multi-Document Consistency:
 *    - Adding an existing association is an idempotent no-op.
 *    - Updates to recordings and transcriptions are committed atomically in the transaction.
 *    - Client-supplied tenant, user, or recording identifiers in request bodies are ignored.
 */

import type express from "express";
import type admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import {
  AuthenticatedRequest,
  authorizeRecordingAccess,
  resolveProjectAccess,
  resolveProjectMemberDocId,
  resolveOrgMemberDocId,
  revalidateProjectAccessTxn,
  evaluateRecordingAssociationAddAuth,
  revalidateRecordingAssociationAddTxn,
  createMfaForbiddenResponse
} from "../middleware/auth.ts";
import { recordAuthAuditEvent } from "./auditLogger.ts";

/**
 * Resolves associated projects for a caller, masking details of projects they lack access to.
 */
export async function resolveAssociatedProjectsForCaller(
  firestoreDb: admin.firestore.Firestore,
  caller: any,
  recording: any
): Promise<{
  projects: any[];
  primaryProjectId: string | null;
  projectIds: string[];
  canManageAssociations: boolean;
}> {
  const rawProjectIds: string[] = [];
  if (recording.projectId && typeof recording.projectId === 'string' && recording.projectId.trim()) {
    rawProjectIds.push(recording.projectId.trim());
  }
  if (Array.isArray(recording.projectIds)) {
    for (const pid of recording.projectIds) {
      if (typeof pid === 'string' && pid.trim() && !rawProjectIds.includes(pid.trim())) {
        rawProjectIds.push(pid.trim());
      }
    }
  }

  const isOwner = recording.userId === caller.uid;
  const isPlatformAdmin = Boolean(
    caller.platform_admin === true ||
    caller.role === 'admin' ||
    caller?.claims?.platform_admin === true
  );

  const projectList: any[] = [];
  let canManageAssociations = isOwner || isPlatformAdmin;

  for (const pid of rawProjectIds) {
    try {
      const projDoc = await firestoreDb.collection("projects").doc(pid).get();
      if (!projDoc.exists) continue;
      const pData = projDoc.data() || {};
      const pOrgId = (typeof pData.organizationId === 'string' && pData.organizationId.trim())
        ? pData.organizationId.trim()
        : ((typeof pData.orgId === 'string' && pData.orgId.trim())
            ? pData.orgId.trim()
            : null);
      const recOrgId = (typeof recording?.organizationId === 'string' && recording.organizationId.trim())
        ? recording.organizationId.trim()
        : ((typeof recording?.orgId === 'string' && recording.orgId.trim())
            ? recording.orgId.trim()
            : null);

      // Strict tenant boundary: project organization must strictly match recording organization
      if (pOrgId !== recOrgId) {
        continue;
      }

      const pAccess = await resolveProjectAccess(firestoreDb, caller, pid);

      // Caller only discovers details for projects they have access to
      if (pAccess.hasAccess || isPlatformAdmin || isOwner) {
        if (pAccess.hasAccess && (pAccess.role === 'owner' || pAccess.role === 'admin')) {
          canManageAssociations = true;
        }
        projectList.push({
          id: pid,
          name: pData.name || "Untitled Project",
          isPrimary: false, // updated below once primaryProjectId is resolved
          canManage: isOwner || isPlatformAdmin || pAccess.role === 'owner' || pAccess.role === 'admin',
          role: pAccess.role,
          description: pData.description || "",
          color: pData.color || null
        });
      }
    } catch {
      // Silently skip unresolvable project to prevent information leakage
    }
  }

  // Consistent, verified project IDs exposed to caller (excludes foreign and unverified IDs)
  const verifiedProjectIds = projectList.map((p) => p.id);

  // Ensure primaryProjectId cannot expose a foreign-tenant or filtered project ID
  const primaryProjectId = (
    recording?.projectId &&
    typeof recording.projectId === 'string' &&
    verifiedProjectIds.includes(recording.projectId.trim())
  )
    ? recording.projectId.trim()
    : (verifiedProjectIds.length > 0 ? verifiedProjectIds[0] : null);

  // Update isPrimary in the verified project list
  for (const p of projectList) {
    p.isPrimary = (p.id === primaryProjectId);
  }

  return {
    projects: projectList,
    primaryProjectId,
    projectIds: verifiedProjectIds,
    canManageAssociations
  };
}

export interface RecordingProjectListHandlerDeps {
  db: admin.firestore.Firestore;
  authorizeRecording?: (
    user: any,
    recordingId: string,
    options?: { allowDeleted?: boolean; requiredAction?: 'VIEW' | 'COMMENT' | 'EDIT_CONTENT' | 'DELETE' }
  ) => Promise<any>;
}

/**
 * Creates the production GET /api/recordings/:id/projects request handler.
 */
export function createRecordingProjectListHandler(
  depsOrDb: admin.firestore.Firestore | RecordingProjectListHandlerDeps
) {
  const db = ("collection" in depsOrDb && typeof (depsOrDb as any).collection === "function")
    ? (depsOrDb as admin.firestore.Firestore)
    : (depsOrDb as RecordingProjectListHandlerDeps).db;

  const deps: RecordingProjectListHandlerDeps =
    ("collection" in depsOrDb && typeof (depsOrDb as any).collection === "function")
      ? { db: depsOrDb as admin.firestore.Firestore }
      : (depsOrDb as RecordingProjectListHandlerDeps);

  const authorizeRecording = deps.authorizeRecording || (async (user: any, recId: string, opts?: any) => {
    return authorizeRecordingAccess(db, user, recId, opts);
  });

  return async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const recordingId = req.params.id;
      if (!recordingId) {
        return res.status(400).json({ error: "Bad Request", message: "Recording ID is required." });
      }

      const authResult = await authorizeRecording(req.user, recordingId, { requiredAction: 'VIEW' });
      if (!authResult.authorized) {
        return res.status(authResult.status).json({
          error: authResult.status === 404 ? "Not Found" : "Forbidden",
          message: authResult.message
        });
      }

      const record = authResult.record;
      const associated = await resolveAssociatedProjectsForCaller(db, req.user, record);

      return res.status(200).json({
        success: true,
        recordingId,
        primaryProjectId: associated.primaryProjectId,
        projectIds: associated.projectIds,
        projects: associated.projects,
        canManageAssociations: associated.canManageAssociations
      });
    } catch (err: any) {
      console.error("[Get Recording Projects Error]:", err?.message || err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to list associated projects." });
    }
  };
}

export interface RecordingProjectAssociationHandlerDeps {
  db: admin.firestore.Firestore;
  authorizeRecording?: (
    user: any,
    recordingId: string,
    options?: { allowDeleted?: boolean; requiredAction?: 'VIEW' | 'COMMENT' | 'EDIT_CONTENT' | 'DELETE' }
  ) => Promise<any>;
  recordAudit?: typeof recordAuthAuditEvent;
}

/**
 * Creates the production POST /api/recordings/:id/projects request handler.
 */
export function createRecordingProjectAssociationHandler(
  depsOrDb: admin.firestore.Firestore | RecordingProjectAssociationHandlerDeps
) {
  const db = ("collection" in depsOrDb && typeof (depsOrDb as any).collection === "function")
    ? (depsOrDb as admin.firestore.Firestore)
    : (depsOrDb as RecordingProjectAssociationHandlerDeps).db;

  const deps: RecordingProjectAssociationHandlerDeps =
    ("collection" in depsOrDb && typeof (depsOrDb as any).collection === "function")
      ? { db: depsOrDb as admin.firestore.Firestore }
      : (depsOrDb as RecordingProjectAssociationHandlerDeps);

  const recordAudit = deps.recordAudit || recordAuthAuditEvent;

  const authorizeRecording = deps.authorizeRecording || (async (user: any, recId: string, opts?: any) => {
    const result = await authorizeRecordingAccess(db, user, recId, opts);
    if (!result.authorized) {
      recordAudit(db, {
        eventType: result.status === 410 ? 'AUTH_DENIED_SOFT_DELETED' : (result.message?.includes('Tenant isolation') ? 'AUTH_DENIED_TENANT_ISOLATION' : 'AUTH_DENIED_INSUFFICIENT_ROLE'),
        action: `recording.${opts?.requiredAction?.toLowerCase() || 'access'}`,
        status: 'denied',
        severity: result.status === 403 && result.message?.includes('Tenant isolation') ? 'high' : 'medium',
        actorUserId: user?.uid,
        actorEmail: user?.email,
        resourceId: recId,
        resourceType: 'recording',
        requiredPermission: opts?.requiredAction || 'VIEW',
        callerRole: user?.role || user?.orgRole || 'unknown',
        reason: result.message
      }).catch(() => {});
    } else {
      recordAudit(db, {
        eventType: 'AUTH_PERMITTED',
        action: `recording.${opts?.requiredAction?.toLowerCase() || 'access'}`,
        status: 'allowed',
        severity: 'low',
        actorUserId: user?.uid,
        actorEmail: user?.email,
        organizationId: result.record?.orgId || result.record?.organizationId,
        projectId: result.record?.projectId,
        resourceId: recId,
        resourceType: 'recording',
        requiredPermission: opts?.requiredAction || 'VIEW',
        callerRole: result.role,
        reason: result.message
      }).catch(() => {});
    }
    return result;
  });

  return async (req: AuthenticatedRequest, res: express.Response) => {
    if (!req.user || !req.user.uid) {
      return res.status(401).json({ error: "Unauthorized", message: "Authentication required." });
    }

    const recordingId = req.params.id;
    const targetProjectId = req.body?.projectId?.trim();
    const callerUid = req.user.uid;
    const callerEmail = (req.user.email || "").toLowerCase().trim();

    try {
      if (!recordingId || !targetProjectId) {
        return res.status(400).json({ error: "Bad Request", message: "Both recording ID and target projectId are required." });
      }

      // 1. Authorize recording access
      const authResult = await authorizeRecording(req.user, recordingId, { requiredAction: 'EDIT_CONTENT' });
      if (!authResult.authorized) {
        return res.status(authResult.status).json({
          error: authResult.status === 404 ? "Not Found" : "Forbidden",
          message: authResult.message
        });
      }

      // 2. Authorize target project access
      const targetProjAccess = await resolveProjectAccess(db, req.user, targetProjectId, {
        requiredPermission: 'EDIT_CONTENT'
      });
      if (targetProjAccess.notFound) {
        return res.status(404).json({ error: "Not Found", message: "Target project not found." });
      }

      const targetProjectOrgId = targetProjAccess.organizationId ||
        targetProjAccess.project?.organizationId ||
        targetProjAccess.project?.orgId ||
        null;

      // S2.1.4 / Step 1.2.4: Preflight document reference capture for projectMembers and orgMembers
      const preflightPmDocId = await resolveProjectMemberDocId(db, callerUid, targetProjectId, callerEmail);
      const preflightOrgMemberDocId = targetProjectOrgId
        ? await resolveOrgMemberDocId(db, callerUid, targetProjectOrgId, callerEmail)
        : null;

      // Check target project access and MFA
      if (targetProjAccess.mfaRequired) {
        return res.status(403).json(createMfaForbiddenResponse(
          targetProjAccess.mfaRequirement || "MFA_REQUIRED",
          targetProjectOrgId || undefined,
          targetProjAccess.reason
        ));
      }

      if (!targetProjAccess.hasAccess || !targetProjAccess.permissions?.canEditContent) {
        return res.status(403).json({
          error: "Forbidden",
          message: targetProjAccess.reason || "You do not have permission to associate recordings with this target project."
        });
      }

      // Preflight evaluation of tenant isolation and association addition authorization
      const preflightAuth = evaluateRecordingAssociationAddAuth(
        req.user,
        authResult.record,
        targetProjAccess,
        callerEmail
      );
      if (!preflightAuth.authorized) {
        recordAudit(db, {
          eventType: preflightAuth.isTenantMismatch ? 'AUTH_DENIED_TENANT_ISOLATION' : 'AUTH_DENIED_INSUFFICIENT_ROLE',
          action: 'recording.association.add',
          status: 'denied',
          severity: preflightAuth.isTenantMismatch ? 'high' : 'medium',
          actorUserId: callerUid,
          actorEmail: callerEmail,
          projectId: targetProjectId,
          resourceId: recordingId,
          resourceType: 'recording',
          requiredPermission: 'EDIT_CONTENT',
          callerRole: req.user.role || req.user.orgRole || 'unknown',
          reason: preflightAuth.denialReason || "You do not have permission to associate recordings with this target project."
        }).catch(() => {});

        return res.status(403).json({
          error: "Forbidden",
          message: preflightAuth.denialReason || "You do not have permission to associate recordings with this target project."
        });
      }

      let targetProjectName = targetProjAccess.project?.name || "Project";
      const recRef = db.collection("recordings").doc(recordingId);
      const trnRef = db.collection("transcriptions").doc(recordingId);

      let updatedRecord: any = null;
      let effectiveCallerRole: string | null = null;
      let wasAlreadyAssociated = false;

      // 3. Atomically update associations within a Firestore Transaction with full revalidation
      await db.runTransaction(async (t) => {
        // Enforce Firestore invariant: All transaction reads MUST happen before any transaction writes
        const docSnap = await t.get(recRef);
        if (!docSnap.exists) {
          throw new Error("RECORDING_NOT_FOUND");
        }
        const data = docSnap.data() || {};
        const trnSnap = await t.get(trnRef);

        const projRef = db.collection("projects").doc(targetProjectId);
        const projDocSnap = await t.get(projRef);
        if (!projDocSnap.exists) {
          throw new Error("TARGET_PROJECT_NOT_FOUND");
        }

        const freshProjectData = projDocSnap.data() || {};
        const freshOrgId = (typeof freshProjectData.organizationId === 'string' && freshProjectData.organizationId.trim())
          ? freshProjectData.organizationId.trim()
          : ((typeof freshProjectData.orgId === 'string' && freshProjectData.orgId.trim())
              ? freshProjectData.orgId.trim()
              : null);

        const freshRecOrgId = (typeof data.organizationId === 'string' && data.organizationId.trim())
          ? data.organizationId.trim()
          : ((typeof data.orgId === 'string' && data.orgId.trim())
              ? data.orgId.trim()
              : null);

        const trnData = trnSnap.exists ? (trnSnap.data() || {}) : null;

        // Collect all distinct referenced project IDs from recording (data.projectId, data.projectIds)
        const recProjectIds: string[] = [];
        if (data.projectId && typeof data.projectId === 'string' && data.projectId.trim()) {
          const p = data.projectId.trim();
          if (!recProjectIds.includes(p)) {
            recProjectIds.push(p);
          }
        }
        if (Array.isArray(data.projectIds)) {
          for (const pid of data.projectIds) {
            if (typeof pid === 'string' && pid.trim()) {
              const p = pid.trim();
              if (!recProjectIds.includes(p)) {
                recProjectIds.push(p);
              }
            }
          }
        }

        // Collect all distinct referenced project IDs from transcription (trnData.projectId, trnData.projectIds)
        const trnProjectIds: string[] = [];
        if (trnData) {
          if (trnData.projectId && typeof trnData.projectId === 'string' && trnData.projectId.trim()) {
            const p = trnData.projectId.trim();
            if (!trnProjectIds.includes(p)) {
              trnProjectIds.push(p);
            }
          }
          if (Array.isArray(trnData.projectIds)) {
            for (const pid of trnData.projectIds) {
              if (typeof pid === 'string' && pid.trim()) {
                const p = pid.trim();
                if (!trnProjectIds.includes(p)) {
                  trnProjectIds.push(p);
                }
              }
            }
          }
        }

        // Combine all distinct project IDs needed for validation
        const allReferencedProjectIds = Array.from(new Set([...recProjectIds, ...trnProjectIds]));

        // Read all referenced project documents inside the Firestore transaction, before any transaction writes
        const referencedProjectDocSnaps = new Map<string, admin.firestore.DocumentSnapshot>();
        for (const pid of allReferencedProjectIds) {
          if (pid === targetProjectId) {
            referencedProjectDocSnaps.set(pid, projDocSnap);
          } else {
            const snap = await t.get(db.collection("projects").doc(pid));
            referencedProjectDocSnaps.set(pid, snap);
          }
        }

        const userRef = db.collection("users").doc(callerUid);
        const userDocSnap = await t.get(userRef);
        if (userDocSnap.exists) {
          const uData = userDocSnap.data() || {};
          if (uData.accountStatus === 'closed' || uData.disabled === true) {
            const accErr: any = new Error("CALLER_ACCOUNT_DISABLED");
            accErr.denialReason = "Caller account is disabled or closed.";
            throw accErr;
          }
        }

        let orgDocSnap: admin.firestore.DocumentSnapshot | null = null;
        let orgMemberDocSnap: admin.firestore.DocumentSnapshot | null = null;
        if (freshOrgId) {
          const orgRef = db.collection("organizations").doc(freshOrgId);
          orgDocSnap = await t.get(orgRef);
          if (freshOrgId === targetProjectOrgId && preflightOrgMemberDocId) {
            const orgMemberRef = db.collection("orgMembers").doc(preflightOrgMemberDocId);
            orgMemberDocSnap = await t.get(orgMemberRef);
          }
        }

        let pmDocSnap: admin.firestore.DocumentSnapshot | null = null;
        if (preflightPmDocId) {
          const pmRef = db.collection("projectMembers").doc(preflightPmDocId);
          pmDocSnap = await t.get(pmRef);
        }

        // Revalidate project access with fresh snapshots
        const currentProjAccess = revalidateProjectAccessTxn({
          user: req.user,
          targetProjectId,
          projectDocSnap: projDocSnap,
          userDocSnap,
          orgDocSnap,
          orgMemberDocSnap,
          projectMemberDocSnap: pmDocSnap,
          callerEmail
        });

        // Revalidate recording association addition authorization & tenant isolation
        const txnAuth = revalidateRecordingAssociationAddTxn(
          req.user,
          data,
          currentProjAccess,
          targetProjectId,
          callerEmail
        );

        if (!txnAuth.authorized) {
          const authErr: any = new Error(
            txnAuth.isTenantMismatch
              ? "TXN_TENANT_MISMATCH"
              : (txnAuth.mfaRequired ? "TXN_MFA_REQUIRED" : "TXN_AUTH_DENIED")
          );
          authErr.denialReason = txnAuth.denialReason;
          authErr.mfaRequired = txnAuth.mfaRequired;
          authErr.mfaRequirement = txnAuth.mfaRequirement;
          authErr.organizationId = freshOrgId;
          throw authErr;
        }

        // Check transcription tenant consistency: cannot silently remain inconsistent or conflict
        if (trnSnap.exists && trnData) {
          const trnOrgId = (typeof trnData.organizationId === 'string' && trnData.organizationId.trim())
            ? trnData.organizationId.trim()
            : ((typeof trnData.orgId === 'string' && trnData.orgId.trim())
                ? trnData.orgId.trim()
                : null);

          if (freshRecOrgId && trnOrgId && trnOrgId !== freshRecOrgId) {
            const err: any = new Error("TXN_TENANT_INCONSISTENCY");
            err.denialReason = `Tenant isolation: Recording organization (${freshRecOrgId}) and transcription organization (${trnOrgId}) are inconsistent.`;
            throw err;
          }
          if (!freshRecOrgId && freshOrgId && trnOrgId && trnOrgId !== freshOrgId) {
            const err: any = new Error("TXN_TENANT_INCONSISTENCY");
            err.denialReason = `Tenant isolation: Transcription belongs to organization '${trnOrgId}', which conflicts with target project organization '${freshOrgId}'.`;
            throw err;
          }
        }

        // Validate EVERY existing recording association transactionally (fail-closed)
        for (const existPid of recProjectIds) {
          const existProjSnap = referencedProjectDocSnaps.get(existPid);
          if (!existProjSnap || !existProjSnap.exists) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Existing associated project reference '${existPid}' cannot be resolved or verified.`;
            throw err;
          }

          const existData = existProjSnap.data() || {};
          const existOrgId = (typeof existData.organizationId === 'string' && existData.organizationId.trim())
            ? existData.organizationId.trim()
            : ((typeof existData.orgId === 'string' && existData.orgId.trim())
                ? existData.orgId.trim()
                : null);

          // 1. Conflict with recording's authoritative tenant
          if (freshRecOrgId && existOrgId !== freshRecOrgId) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Existing project '${existPid}' belongs to ${existOrgId ? `organization '${existOrgId}'` : 'a personal space'}, which conflicts with recording organization '${freshRecOrgId}'.`;
            throw err;
          }

          // 2. Conflict with target project's tenant
          if (freshOrgId && existOrgId !== freshOrgId) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Existing project '${existPid}' belongs to ${existOrgId ? `organization '${existOrgId}'` : 'a personal space'}, which conflicts with target organization '${freshOrgId}'.`;
            throw err;
          }

          // 3. Conflict in personal space (both recording and target project are personal)
          if (!freshRecOrgId && !freshOrgId && existOrgId !== null) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Existing project '${existPid}' belongs to organization '${existOrgId}', which conflicts with personal recording.`;
            throw err;
          }
        }

        // Validate EVERY existing transcription association transactionally (fail-closed)
        for (const trnPid of trnProjectIds) {
          const trnProjSnap = referencedProjectDocSnaps.get(trnPid);
          if (!trnProjSnap || !trnProjSnap.exists) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Transcription associated project reference '${trnPid}' cannot be resolved or verified.`;
            throw err;
          }

          const trnProjData = trnProjSnap.data() || {};
          const trnProjOrgId = (typeof trnProjData.organizationId === 'string' && trnProjData.organizationId.trim())
            ? trnProjData.organizationId.trim()
            : ((typeof trnProjData.orgId === 'string' && trnProjData.orgId.trim())
                ? trnProjData.orgId.trim()
                : null);

          // 1. Conflict with recording's authoritative tenant
          if (freshRecOrgId && trnProjOrgId !== freshRecOrgId) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Transcription project '${trnPid}' belongs to ${trnProjOrgId ? `organization '${trnProjOrgId}'` : 'a personal space'}, which conflicts with recording organization '${freshRecOrgId}'.`;
            throw err;
          }

          // 2. Conflict with target project's tenant
          if (freshOrgId && trnProjOrgId !== freshOrgId) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Transcription project '${trnPid}' belongs to ${trnProjOrgId ? `organization '${trnProjOrgId}'` : 'a personal space'}, which conflicts with target organization '${freshOrgId}'.`;
            throw err;
          }

          // 3. Conflict in personal space (both recording and target project are personal)
          if (!freshRecOrgId && !freshOrgId && trnProjOrgId !== null) {
            const err: any = new Error("TXN_TENANT_MISMATCH");
            err.denialReason = `Tenant isolation: Transcription project '${trnPid}' belongs to organization '${trnProjOrgId}', which conflicts with personal recording.`;
            throw err;
          }
        }

        // Step 1.2.4.4: Enforce reference-set consistency between recording and transcription
        // When a transcription exists, require the complete normalized reference sets (primary + secondary) to match exactly
        if (trnSnap.exists && trnData) {
          const recRefSet = new Set(recProjectIds);
          const trnRefSet = new Set(trnProjectIds);

          const setsMatch = recRefSet.size === trnRefSet.size &&
            recProjectIds.every((pid) => trnRefSet.has(pid));

          if (!setsMatch) {
            const err: any = new Error("TXN_REFERENCE_INCONSISTENCY");
            err.denialReason = `Reference consistency: Recording and transcription associated project reference sets do not match. Recording references: [${recProjectIds.join(', ')}]; transcription references: [${trnProjectIds.join(', ')}].`;
            throw err;
          }
        }

        effectiveCallerRole = currentProjAccess.role;
        targetProjectName = currentProjAccess.project?.name || targetProjectName;
        wasAlreadyAssociated = txnAuth.alreadyAssociated;

        // If target project association is already present, treat as idempotent no-op
        if (wasAlreadyAssociated) {
          updatedRecord = {
            ...data,
            id: recordingId
          };
          return;
        }

        let currentProjectIds: string[] = [];
        if (data.projectId && typeof data.projectId === 'string' && data.projectId.trim()) {
          currentProjectIds.push(data.projectId.trim());
        }
        if (Array.isArray(data.projectIds)) {
          for (const pid of data.projectIds) {
            if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
              currentProjectIds.push(pid.trim());
            }
          }
        }
        currentProjectIds.push(targetProjectId);

        const updates: any = {
          projectIds: currentProjectIds,
          updatedAt: FieldValue.serverTimestamp()
        };

        // If recording had no primary project or was in 'General', assign target as primary
        if (!data.projectId || data.group === 'General') {
          updates.projectId = targetProjectId;
          updates.group = targetProjectName;
        }

        // If recording had no organization and target project belongs to an organization,
        // stamp the authoritative organization on the adopted recording and transcript
        if (!freshRecOrgId && freshOrgId) {
          updates.organizationId = freshOrgId;
        }

        // 2. Transaction writes
        t.update(recRef, updates);

        // Synchronize transcriptions doc if present (WS2-01: only if document actually exists)
        if (trnSnap.exists) {
          t.update(trnRef, updates);
        }

        updatedRecord = {
          ...data,
          ...updates,
          id: recordingId
        };
      });

      // 4. Audit Logging (AH.190 & Step 1.2.4)
      if (!wasAlreadyAssociated) {
        recordAudit(db, {
          eventType: 'RECORDING_ASSOCIATION_ADDED',
          action: 'recording.association.add',
          status: 'allowed',
          severity: 'low',
          actorUserId: callerUid,
          actorEmail: callerEmail,
          organizationId: targetProjectOrgId || undefined,
          projectId: targetProjectId,
          resourceId: recordingId,
          resourceType: 'recording',
          requiredPermission: 'EDIT_CONTENT',
          callerRole: effectiveCallerRole || 'unknown',
          reason: `Recording successfully associated with project "${targetProjectName}".`
        }).catch(() => {});
      }

      const associated = await resolveAssociatedProjectsForCaller(db, req.user, updatedRecord);

      return res.status(200).json({
        success: true,
        recordingId,
        primaryProjectId: associated.primaryProjectId,
        projectIds: associated.projectIds,
        projects: associated.projects,
        message: `Recording successfully associated with project "${targetProjectName}".`
      });
    } catch (err: any) {
      if (err?.message === "RECORDING_NOT_FOUND") {
        return res.status(404).json({ error: "Not Found", message: "Recording not found." });
      }
      if (err?.message === "TARGET_PROJECT_NOT_FOUND") {
        return res.status(404).json({ error: "Not Found", message: "Target project not found." });
      }
      if (
        err?.message === "TXN_TENANT_MISMATCH" ||
        err?.message === "TXN_TENANT_INCONSISTENCY" ||
        err?.message === "TXN_REFERENCE_INCONSISTENCY"
      ) {
        return res.status(403).json({ error: "Forbidden", message: err.denialReason || "Tenant isolation: Cross-tenant project association denied." });
      }
      if (err?.mfaRequired || err?.message === "TXN_MFA_REQUIRED") {
        return res.status(403).json(createMfaForbiddenResponse(err.mfaRequirement || "MFA_REQUIRED", err.organizationId, err.denialReason));
      }
      if (err?.message === "CALLER_ACCOUNT_DISABLED" || err?.message === "TXN_AUTH_DENIED") {
        return res.status(403).json({ error: "Forbidden", message: err.denialReason || "You do not have permission to associate recordings with this target project." });
      }
      console.error("[Add Recording Project Error]:", err?.message || err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to associate recording with project." });
    }
  };
}
