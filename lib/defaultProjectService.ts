import crypto from 'node:crypto';

export interface ProjectOrgLike {
  organizationId?: unknown;
  orgId?: unknown;
}

/**
 * Normalizes a project's workspace organization identifier across canonical (`organizationId`)
 * and legacy (`orgId`) fields. Returns null for personal workspace projects.
 */
export function normalizeProjectOrgId(project: ProjectOrgLike | null | undefined): string | null {
  if (!project || typeof project !== 'object') return null;
  if (typeof project.organizationId === 'string' && project.organizationId.trim()) {
    return project.organizationId.trim();
  }
  if (typeof project.orgId === 'string' && project.orgId.trim()) {
    return project.orgId.trim();
  }
  return null;
}

/**
 * Deterministic workspace-scoped lock document ID for atomic default General project creation.
 */
export function buildDefaultProjectLockId(callerUid: string, destinationOrgId: string | null): string {
  const scope = destinationOrgId ? `org:${destinationOrgId}` : `user:${callerUid}`;
  return Buffer.from(scope, 'utf8').toString('base64url');
}

export interface CreateOrGetDefaultProjectParams {
  db: any;
  callerUid: string;
  callerEmail: string;
  creatorName: string;
  destinationOrgId: string | null;
  description?: string;
  startDate?: string;
  endDate?: string;
}

export interface CreateOrGetDefaultProjectResult {
  created: boolean;
  project: Record<string, any>;
}

/**
 * Atomically retrieves an existing default General project for the workspace (supporting both
 * canonical `organizationId` and legacy `orgId` fields) or creates one inside a single
 * Firestore transaction guarded by a deterministic workspace lock document (`defaultProjects/{lockId}`).
 */
export async function createOrGetDefaultGeneralProject(
  params: CreateOrGetDefaultProjectParams
): Promise<CreateOrGetDefaultProjectResult> {
  const {
    db,
    callerUid,
    callerEmail,
    creatorName,
    destinationOrgId,
    description = '',
    startDate,
    endDate,
  } = params;

  const lockId = buildDefaultProjectLockId(callerUid, destinationOrgId);
  const lockRef = db.collection('defaultProjects').doc(lockId);

  return db.runTransaction(async (tx: any) => {
    // 1. ALL READS FIRST (Firestore transaction requirement)
    const lockSnap = await tx.get(lockRef);
    const lockedProjectId =
      lockSnap.exists && typeof lockSnap.data()?.projectId === 'string'
        ? lockSnap.data()!.projectId.trim()
        : '';

    let lockedProjectSnap: any = null;
    if (lockedProjectId) {
      lockedProjectSnap = await tx.get(db.collection('projects').doc(lockedProjectId));
    }

    let orgCanonicalSnap: any = null;
    let orgLegacySnap: any = null;
    let personalSnap: any = null;

    if (destinationOrgId) {
      orgCanonicalSnap = await tx.get(
        db.collection('projects').where('organizationId', '==', destinationOrgId)
      );
      orgLegacySnap = await tx.get(
        db.collection('projects').where('orgId', '==', destinationOrgId)
      );
    } else {
      personalSnap = await tx.get(
        db.collection('projects').where('userId', '==', callerUid)
      );
    }

    // 2. Check locked project reference first if still valid for this workspace
    if (lockedProjectSnap && lockedProjectSnap.exists) {
      const lockedData = lockedProjectSnap.data();
      if (normalizeProjectOrgId(lockedData) === destinationOrgId) {
        return {
          created: false,
          project: { ...lockedData, id: lockedData.id || lockedProjectSnap.id },
        };
      }
    }

    // 3. Scan workspace-scoped query results (deduplicated by doc ID) without rewriting existing project docs
    const candidateDocs = new Map<string, any>();
    for (const snap of [orgCanonicalSnap, orgLegacySnap, personalSnap]) {
      if (!snap || !snap.docs) continue;
      for (const docSnap of snap.docs) {
        if (!candidateDocs.has(docSnap.id)) {
          candidateDocs.set(docSnap.id, docSnap);
        }
      }
    }

    let matchedByName: { id: string; data: Record<string, any> } | null = null;
    let matchedByDefaultFlag: { id: string; data: Record<string, any> } | null = null;

    for (const [docId, docSnap] of candidateDocs.entries()) {
      const data = docSnap.data();
      if (!data) continue;
      // Strict workspace isolation: legacy orgId projects must NEVER match personal workspace (null)
      if (normalizeProjectOrgId(data) !== destinationOrgId) continue;

      const docName = typeof data.name === 'string' ? data.name.trim().toLowerCase() : '';
      if (docName === 'general' && !matchedByName) {
        matchedByName = { id: data.id || docId, data };
      } else if (data.isDefault === true && !matchedByDefaultFlag) {
        matchedByDefaultFlag = { id: data.id || docId, data };
      }
    }

    const existing = matchedByName || matchedByDefaultFlag;
    const nowIso = new Date().toISOString();

    if (existing) {
      tx.set(
        lockRef,
        {
          projectId: existing.id,
          organizationId: destinationOrgId,
          userId: destinationOrgId ? null : callerUid,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      return {
        created: false,
        project: { ...existing.data, id: existing.id },
      };
    }

    // 4. Create new default General project atomically alongside lock & owner membership
    const newProjectId = `proj_${crypto.randomUUID()}`;
    const newProjectData: Record<string, any> = {
      id: newProjectId,
      name: 'General',
      description,
      userId: callerUid,
      createdBy: callerUid,
      ownerEmail: callerEmail,
      ownerName: creatorName,
      isDefault: true,
      organizationId: destinationOrgId,
      ...(typeof startDate === 'string' ? { startDate } : {}),
      ...(typeof endDate === 'string' ? { endDate } : {}),
      members: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const newMemberData = {
      id: `${callerUid}_${newProjectId}`,
      projectId: newProjectId,
      userId: callerUid,
      role: 'admin',
      email: callerEmail,
      displayName: creatorName,
      joinedAt: nowIso,
    };

    tx.set(db.collection('projects').doc(newProjectId), newProjectData);
    tx.set(db.collection('projectMembers').doc(newMemberData.id), newMemberData);
    tx.set(lockRef, {
      projectId: newProjectId,
      organizationId: destinationOrgId,
      userId: destinationOrgId ? null : callerUid,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      created: true,
      project: newProjectData,
    };
  });
}
