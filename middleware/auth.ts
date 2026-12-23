import { Request, Response, NextFunction } from "express";
import admin from "firebase-admin";
import crypto from "crypto";
import { getAdminFirestore, getFirebaseConfig, getFirestoreRestBaseUrl } from "../lib/firebaseAdmin.ts";
import { isProductionEnvironment } from "./billingFulfillment.ts";
import { verifyRecoveryTicket } from "../lib/recoveryCodes.ts";
import {
  AuthoritativeOrgRole,
  CustomClaims,
  OrgAuditEvent,
  TargetProjectRole,
  ProjectPermission,
  ProjectPermissions,
  ProjectAccessResolution,
  getProjectRolePermissions,
  normalizeProjectRole
} from "../types.ts";

export type { AuthoritativeOrgRole };

export function parseFirestoreRestFields(fields: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [key, val] of Object.entries(fields || {})) {
    if (!val || typeof val !== 'object') continue;
    if (val.stringValue !== undefined) result[key] = val.stringValue;
    else if (val.booleanValue !== undefined) result[key] = val.booleanValue;
    else if (val.integerValue !== undefined) result[key] = Number(val.integerValue);
    else if (val.doubleValue !== undefined) result[key] = Number(val.doubleValue);
    else if (val.timestampValue !== undefined) result[key] = val.timestampValue;
    else if (val.nullValue !== undefined) result[key] = null;
    else if (val.mapValue !== undefined) result[key] = parseFirestoreRestFields(val.mapValue.fields || {});
    else if (val.arrayValue !== undefined) {
      result[key] = (val.arrayValue.values || []).map((v: any) => {
        if (!v || typeof v !== 'object') return v;
        if (v.stringValue !== undefined) return v.stringValue;
        if (v.booleanValue !== undefined) return v.booleanValue;
        if (v.integerValue !== undefined) return Number(v.integerValue);
        if (v.mapValue !== undefined) return parseFirestoreRestFields(v.mapValue.fields || {});
        return Object.values(v)[0];
      });
    } else {
      result[key] = Object.values(val)[0];
    }
  }
  return result;
}

import type { AuthenticatedRequest } from '../types.ts';
export type { AuthenticatedRequest };

export const ROLE_HIERARCHY: Record<AuthoritativeOrgRole, number> = {
  owner: 5,
  org_admin: 4,
  team_manager: 3,
  member: 2,
  viewer: 1
};

export const PUBLIC_CONSUMER_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'ymail.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'zoho.com',
  'proton.me',
  'protonmail.com',
  'mail.com',
  'gmx.com'
]);

export function normalizeDomain(domain: string): string {
  if (!domain) return '';
  let d = domain.trim().toLowerCase();
  // Strip protocol if user pasted URL
  d = d.replace(/^https?:\/\//i, '');
  // Strip trailing slashes or paths
  d = d.split('/')[0];
  // Strip mailto:
  d = d.replace(/^mailto:/i, '');
  // If email passed, take domain portion
  if (d.includes('@')) {
    d = d.split('@')[1];
  }
  return d;
}

export function isValidDomain(domain: string): boolean {
  if (!domain || typeof domain !== 'string') return false;
  const d = normalizeDomain(domain);
  if (d.length < 3 || d.length > 253) return false;
  // Domain regex check
  const domainRegex = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
  return domainRegex.test(d);
}

export function normalizeOrgRole(role?: string): AuthoritativeOrgRole {
  if (!role) return 'viewer';
  const r = role.toLowerCase().trim();
  if (r === 'owner' || r === 'super_admin') return 'owner';
  if (r === 'org_admin' || r === 'admin') return 'org_admin';
  if (r === 'team_manager' || r === 'team_lead' || r === 'manager') return 'team_manager';
  if (r === 'member') return 'member';
  return 'viewer';
}

export type MfaRequirementPolicy = 'MFA_OPTIONAL' | 'MFA_REQUIRED_ADMINS' | 'MFA_ENFORCED_ALL';

/**
 * Authoritatively verifies whether the CURRENT authenticated session completed a genuine second factor challenge.
 *
 * Requirements (Step 3B.4.4):
 * - Checks decoded Firebase ID token claims: decodedToken.firebase?.sign_in_second_factor or decodedToken.sign_in_second_factor.
 * - Strictly ignores userRecord.multiFactor.enrolledFactors, Firestore mfaEnabled flag, and recovery tickets.
 * - None of these proves that the current Firebase session completed MFA.
 */
export function isSessionMfaVerified(user: any): boolean {
  if (!user || typeof user !== 'object') return false;

  // Genuine Identity Platform second factor claim from Firebase Auth token
  const factor =
    user?.firebase?.sign_in_second_factor ||
    user?.sign_in_second_factor ||
    user?.claims?.firebase?.sign_in_second_factor ||
    user?.claims?.sign_in_second_factor;
  return typeof factor === 'string' && factor.trim().length > 0;
}

/**
 * Evaluates an organization's authoritative MFA policy against a caller's role and session MFA status.
 * Supports:
 * - MFA_OPTIONAL: does not require MFA for ordinary organization access.
 * - MFA_REQUIRED_ADMINS: requires MFA for organization administrators (owner & org_admin).
 * - MFA_ENFORCED_ALL: requires MFA for all organization members.
 */
export function evaluateOrgMfaPolicy(
  policy: { mfaRequirement?: string; enforceMfa?: boolean; twoFactorRequired?: boolean } | null | undefined,
  userRole: AuthoritativeOrgRole | string,
  hasMfaActive: boolean
): { allowed: boolean; violationReason?: string; requirement: MfaRequirementPolicy } {
  const rawReq = policy?.mfaRequirement || (policy as any)?.mfaPolicy;
  let requirement: MfaRequirementPolicy = 'MFA_OPTIONAL';

  if (rawReq === 'MFA_ENFORCED_ALL' || rawReq === 'MFA_REQUIRED_ALL') {
    requirement = 'MFA_ENFORCED_ALL';
  } else if (rawReq === 'MFA_REQUIRED_ADMINS') {
    requirement = 'MFA_REQUIRED_ADMINS';
  } else if (policy?.enforceMfa || policy?.twoFactorRequired) {
    requirement = 'MFA_REQUIRED_ADMINS';
  } else {
    requirement = 'MFA_OPTIONAL';
  }

  // Policy A: Optional
  if (requirement === 'MFA_OPTIONAL') {
    return { allowed: true, requirement };
  }

  // Policy B: Required for Administrators (owner & org_admin)
  if (requirement === 'MFA_REQUIRED_ADMINS') {
    const isAdmin = userRole === 'owner' || userRole === 'org_admin';
    if (isAdmin && !hasMfaActive) {
      return {
        allowed: false,
        requirement,
        violationReason: `MFA is required for administrator role '${userRole}' by organization security policy.`
      };
    }
    return { allowed: true, requirement };
  }

  // Policy C: Enforced for All Members
  if (requirement === 'MFA_ENFORCED_ALL') {
    if (!hasMfaActive) {
      return {
        allowed: false,
        requirement,
        violationReason: "Two-factor authentication is mandatory for all members of this organization."
      };
    }
    return { allowed: true, requirement };
  }

  return { allowed: true, requirement: 'MFA_OPTIONAL' };
}

/**
 * Creates a standardized HTTP 403 Forbidden payload for organization MFA policy violations.
 * Accurately differentiates MFA_ENROLLMENT_REQUIRED (unenrolled) vs MFA_REQUIRED (enrolled but session lacks 2FA).
 */
export function createMfaForbiddenResponse(
  mfaRequirement: string = "MFA_REQUIRED",
  reason: string = "Two-factor authentication is required by organization security policy.",
  user?: any,
  isEnrolledHint?: boolean,
  extra: Record<string, any> = {}
) {
  const isEnrolled = Boolean(
    isEnrolledHint ?? (
      (user as any)?.mfaEnrolled === true ||
      ((user as any)?.multiFactor?.enrolledFactors?.length || 0) > 0 ||
      (user as any)?.mfaEnabled === true
    )
  );
  return {
    error: "Forbidden",
    code: isEnrolled ? "MFA_REQUIRED" : "MFA_ENROLLMENT_REQUIRED",
    message: reason,
    mfaRequirement,
    mfaEnrolled: isEnrolled,
    ...extra
  };
}

/**
 * Verifies whether the authenticated session user has a verified email claim.
 * Requires explicit boolean true; fails closed on missing, false, malformed, or non-boolean claims.
 */
export function isUserEmailVerified(user?: any): boolean {
  if (!user || typeof user !== 'object') {
    return false;
  }
  if (user.email_verified === true) {
    return true;
  }
  if (user.token && typeof user.token === 'object' && user.token.email_verified === true) {
    return true;
  }
  if (user.claims && typeof user.claims === 'object' && user.claims.email_verified === true) {
    return true;
  }
  return false;
}

/**
 * Normalizes email address for consistent, case-insensitive comparison.
 */
export function normalizeEmail(email?: any): string {
  if (typeof email !== 'string') {
    return '';
  }
  return email.trim().toLowerCase();
}

/**
 * Authoritative check for Organization Ownership.
 * Enforces:
 * 1. UID-based ownership (ownerId === authenticated UID) is authoritative.
 * 2. If UID is available on the organization doc and caller has a UID, but they do NOT match,
 *    do NOT fall back to email ownership ("Do not introduce an email-based fallback when the UID is available but does not match").
 * 3. If the organization doc specifies an ownerId, only that matching UID may establish ownership.
 * 4. Email-based ownership fallback is ONLY permitted when:
 *    - The organization document does NOT specify an ownerId (owner identified only by email),
 *    - The caller's authenticated Firebase token explicitly contains email_verified === true,
 *    - The caller's email matches orgData.ownerEmail (case-insensitively, trimmed).
 *    Fails closed on missing, false, malformed, or non-boolean email_verified claim.
 */
export function isVerifiedOrgOwner(
  orgData: any,
  sessionUser?: any,
  explicitUserEmail?: string
): boolean {
  if (!orgData || typeof orgData !== 'object') {
    return false;
  }

  const callerUid = typeof sessionUser?.uid === 'string' && sessionUser.uid.trim()
    ? sessionUser.uid.trim()
    : undefined;

  const orgOwnerId = typeof orgData.ownerId === 'string' && orgData.ownerId.trim()
    ? orgData.ownerId.trim()
    : undefined;

  // 1. Authoritative UID match
  if (callerUid && orgOwnerId) {
    if (callerUid === orgOwnerId) {
      return true;
    }
    // UID is available on both organization doc and caller session, but does not match.
    // Do not introduce an email-based fallback when the UID is available but does not match.
    return false;
  }

  // 2. If organization doc explicitly specifies an ownerId, ownership is bound to that UID.
  // A caller without a matching UID cannot claim ownership via email fallback.
  if (orgOwnerId) {
    return false;
  }

  // 3. Email-based ownership fallback (for organizations where owner is identified only by email)
  const normalizedOrgOwnerEmail = normalizeEmail(orgData.ownerEmail);
  const effectiveCallerEmail = normalizeEmail(
    explicitUserEmail || sessionUser?.email || sessionUser?.token?.email
  );

  if (!normalizedOrgOwnerEmail || !effectiveCallerEmail) {
    return false;
  }

  if (normalizedOrgOwnerEmail !== effectiveCallerEmail) {
    return false;
  }

  // Caller's email matches orgData.ownerEmail.
  // Authenticated token MUST explicitly contain email_verified === true.
  if (!isUserEmailVerified(sessionUser)) {
    return false;
  }

  return true;
}

/**
 * Authoritative check for Recording Ownership.
 * Enforces:
 * 1. UID-based ownership (record.userId === authenticated UID) is authoritative.
 * 2. If UID is available on the recording doc and caller has a UID, but they do NOT match,
 *    an email match is NOT allowed to override a present but non-matching recording owner UID.
 * 3. If the recording doc specifies an owner UID, only that matching UID may establish ownership.
 * 4. Legacy email-based ownership fallback is ONLY permitted when:
 *    - The recording has no authoritative owner UID (record.userId is absent, empty, or unusable).
 *    - The caller's email matches the recording's owner email (ownerEmail or userEmail) after safe normalization.
 *    - The authenticated Firebase token explicitly contains email_verified === true as a boolean.
 *    Fails closed on missing, false, malformed, or non-boolean email_verified claim.
 */
export function isVerifiedRecordingOwner(
  record: any,
  sessionUser?: any,
  explicitUserEmail?: string
): boolean {
  if (!record || typeof record !== 'object') {
    return false;
  }

  const callerUid = typeof sessionUser?.uid === 'string' && sessionUser.uid.trim()
    ? sessionUser.uid.trim()
    : undefined;

  const recordOwnerId = typeof record.userId === 'string' && record.userId.trim()
    ? record.userId.trim()
    : undefined;

  // 1. Authoritative UID match
  if (callerUid && recordOwnerId) {
    if (callerUid === recordOwnerId) {
      return true;
    }
    // UID is available on both the recording and caller session, but does not match.
    // Do not allow an email match to override a present but non-matching recording owner UID.
    return false;
  }

  // 2. If recording doc explicitly specifies an ownerId, ownership is bound to that UID.
  // A caller without a matching UID cannot claim ownership via email fallback.
  if (recordOwnerId) {
    return false;
  }

  // 3. Legacy email-only recording ownership fallback (when record has no usable userId):
  const rawRecordOwnerEmail = record.ownerEmail || record.userEmail;
  const normalizedRecordOwnerEmail = normalizeEmail(rawRecordOwnerEmail);
  const effectiveCallerEmail = normalizeEmail(
    explicitUserEmail || sessionUser?.email || sessionUser?.token?.email
  );

  if (!normalizedRecordOwnerEmail || !effectiveCallerEmail) {
    return false;
  }

  if (normalizedRecordOwnerEmail !== effectiveCallerEmail) {
    return false;
  }

  // Caller's email matches recording owner email.
  // Authenticated Firebase token MUST explicitly contain email_verified === true.
  if (!isUserEmailVerified(sessionUser)) {
    return false;
  }

  return true;
}

/**
 * Evaluates authorization for removing a recording association from a project
 * (DELETE /api/recordings/:id/projects/:projectId).
 *
 * Requirements:
 * - Platform administrator: authorized unconditionally.
 * - Target project administrator (role: owner/admin or canEditContent: true): authorized.
 * - Recording owner (verified UID or verified legacy email): authorized ONLY IF they are also a member of the target project.
 * - Otherwise denied.
 */
export function evaluateRecordingAssociationRemovalAuth(
  user: any,
  record: any,
  targetProjAccess: any,
  callerEmail?: string
): {
  authorized: boolean;
  isPlatformAdmin: boolean;
  isTargetProjAdmin: boolean;
  isOwner: boolean;
  isTargetProjMember: boolean;
  denialReason?: string;
} {
  const isPlatformAdmin = targetProjAccess && typeof targetProjAccess.isPlatformAdmin === 'boolean'
    ? targetProjAccess.isPlatformAdmin
    : Boolean(
        user?.platform_admin === true ||
        user?.role === 'admin' ||
        user?.claims?.platform_admin === true
      );

  const isTargetProjAdmin = Boolean(
    targetProjAccess?.hasAccess && (
      targetProjAccess.role === 'owner' ||
      targetProjAccess.role === 'admin' ||
      targetProjAccess.permissions?.canEditContent === true
    )
  );

  const isOwner = isVerifiedRecordingOwner(record, user, callerEmail);
  const isTargetProjMember = Boolean(targetProjAccess?.hasAccess);

  const authorized = isPlatformAdmin || isTargetProjAdmin || (isOwner && isTargetProjMember);

  const denialReason = authorized
    ? undefined
    : (isOwner && !isTargetProjMember
        ? "Recording owner must be a member of the target project to remove association."
        : "Only project administrators or project members who own the recording can remove this association.");

  return {
    authorized,
    isPlatformAdmin,
    isTargetProjAdmin,
    isOwner,
    isTargetProjMember,
    denialReason
  };
}

/**
 * Revalidates authorization facts against the current recording document snapshot
 * within a transaction or before mutation (S2.1.2).
 *
 * Checks:
 * 1. Recording existence.
 * 2. UID ownership precedence and non-override.
 * 3. Verified email fallback for legacy records without a usable owner UID.
 * 4. Target project admin and platform admin overrides.
 * 5. Target project association presence in current snapshot.
 *
 * Note on Concurrency Boundaries:
 * While recording ownership facts (userId, ownerEmail) and associations (projectId, projectIds)
 * are revalidated atomically within the transaction against the recording snapshot, the caller's
 * target project role and membership (targetProjAccess) are resolved prior to the transaction.
 * Full cross-collection transactional locking across projects/projectMembers is not performed
 * to maintain bounded transaction scope.
 */
export function revalidateRecordingAssociationRemovalTxn(
  user: any,
  currentRecordData: any,
  targetProjAccess: any,
  targetProjectId: string,
  callerEmail?: string
): {
  authorized: boolean;
  wasAssociated: boolean;
  denialReason?: string;
  isPlatformAdmin: boolean;
  isTargetProjAdmin: boolean;
  isOwner: boolean;
} {
  const removalAuth = evaluateRecordingAssociationRemovalAuth(
    user,
    currentRecordData,
    targetProjAccess,
    callerEmail
  );

  if (!removalAuth.authorized) {
    return {
      authorized: false,
      wasAssociated: false,
      denialReason: removalAuth.denialReason,
      isPlatformAdmin: removalAuth.isPlatformAdmin,
      isTargetProjAdmin: removalAuth.isTargetProjAdmin,
      isOwner: removalAuth.isOwner
    };
  }

  // Check if target project is actually associated in the current record snapshot
  let currentProjectIds: string[] = [];
  if (
    currentRecordData?.projectId &&
    typeof currentRecordData.projectId === 'string' &&
    currentRecordData.projectId.trim()
  ) {
    currentProjectIds.push(currentRecordData.projectId.trim());
  }
  if (Array.isArray(currentRecordData?.projectIds)) {
    for (const pid of currentRecordData.projectIds) {
      if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
        currentProjectIds.push(pid.trim());
      }
    }
  }

  const wasAssociated = currentProjectIds.includes(targetProjectId);

  return {
    authorized: true,
    wasAssociated,
    isPlatformAdmin: removalAuth.isPlatformAdmin,
    isTargetProjAdmin: removalAuth.isTargetProjAdmin,
    isOwner: removalAuth.isOwner
  };
}

/**
 * Evaluates authorization and tenant isolation for adding a recording to a project (Step 1.2.4).
 *
 * Enforces:
 * 1. Platform administrator operational override.
 * 2. Target project permission: caller must have EDIT_CONTENT permission on target project.
 * 3. Multi-Factor Authentication: target organization MFA requirements must be met.
 * 4. Tenant Isolation:
 *    - If recording belongs to an organization (organizationId / orgId non-null):
 *      The target project MUST belong to the exact same organization.
 *      Cross-organization associations and associations to personal projects are strictly forbidden.
 *    - If recording is personal/standalone (organizationId is null/undefined):
 *      Only the verified recording owner or platform administrator can associate it.
 *      If target project is personal, both remain in personal workspace.
 *      If target project belongs to an organization, recording can be adopted into that organization.
 */
export function evaluateRecordingAssociationAddAuth(
  user: any,
  record: any,
  targetProjAccess: any,
  callerEmail?: string
): {
  authorized: boolean;
  isPlatformAdmin: boolean;
  isTargetProjAdmin: boolean;
  isOwner: boolean;
  isTargetProjMember: boolean;
  isTenantMismatch?: boolean;
  mfaRequired?: boolean;
  mfaRequirement?: string;
  denialReason?: string;
} {
  const isPlatformAdmin = targetProjAccess && typeof targetProjAccess.isPlatformAdmin === 'boolean'
    ? targetProjAccess.isPlatformAdmin
    : Boolean(
        user?.platform_admin === true ||
        user?.role === 'admin' ||
        user?.claims?.platform_admin === true
      );

  const isTargetProjAdmin = Boolean(
    targetProjAccess?.hasAccess && (
      targetProjAccess.role === 'owner' ||
      targetProjAccess.role === 'admin' ||
      targetProjAccess.permissions?.canEditContent === true
    )
  );

  const isOwner = isVerifiedRecordingOwner(record, user, callerEmail);
  const isTargetProjMember = Boolean(targetProjAccess?.hasAccess);

  // 1. Check target project access and content edit permission
  if (!targetProjAccess?.hasAccess || !targetProjAccess?.permissions?.canEditContent) {
    if (targetProjAccess?.mfaRequired) {
      return {
        authorized: false,
        isPlatformAdmin,
        isTargetProjAdmin: false,
        isOwner,
        isTargetProjMember,
        mfaRequired: true,
        mfaRequirement: targetProjAccess.mfaRequirement || "MFA_REQUIRED",
        denialReason: targetProjAccess.reason || "MFA required by organization security policy"
      };
    }
    return {
      authorized: false,
      isPlatformAdmin,
      isTargetProjAdmin: false,
      isOwner,
      isTargetProjMember,
      denialReason: targetProjAccess?.reason || "You do not have permission to associate recordings with this target project."
    };
  }

  // 2. Extract authoritative organizations
  const recOrgId = (typeof record?.organizationId === 'string' && record.organizationId.trim())
    ? record.organizationId.trim()
    : ((typeof record?.orgId === 'string' && record.orgId.trim())
        ? record.orgId.trim()
        : null);

  const targetProjectOrgId = targetProjAccess?.organizationId ||
    targetProjAccess?.project?.organizationId ||
    targetProjAccess?.project?.orgId ||
    null;

  // 3. Tenant Boundary & Tenant Isolation Rules
  if (recOrgId) {
    // Enterprise organization recording:
    // Destination project MUST belong to the exact same organization
    if (targetProjectOrgId !== recOrgId) {
      return {
        authorized: false,
        isPlatformAdmin,
        isTargetProjAdmin,
        isOwner,
        isTargetProjMember,
        isTenantMismatch: true,
        denialReason: targetProjectOrgId
          ? `Tenant mismatch: Recording belongs to organization '${recOrgId}', but target project belongs to organization '${targetProjectOrgId}'.`
          : "Tenant mismatch: Organization recording cannot be associated with a personal project."
      };
    }
  } else {
    // Personal/standalone recording:
    // Only the verified recording owner (or platform admin) can associate a personal recording
    if (!isOwner && !isPlatformAdmin) {
      return {
        authorized: false,
        isPlatformAdmin,
        isTargetProjAdmin,
        isOwner,
        isTargetProjMember,
        denialReason: "Only the recording owner or platform administrator can associate a personal recording with a project."
      };
    }
  }

  return {
    authorized: true,
    isPlatformAdmin,
    isTargetProjAdmin,
    isOwner,
    isTargetProjMember
  };
}

/**
 * Revalidates recording association addition facts within a Firestore transaction (Step 1.2.4).
 */
export function revalidateRecordingAssociationAddTxn(
  user: any,
  currentRecordData: any,
  currentProjAccess: any,
  targetProjectId: string,
  callerEmail?: string
): {
  authorized: boolean;
  alreadyAssociated: boolean;
  denialReason?: string;
  isTenantMismatch?: boolean;
  mfaRequired?: boolean;
  mfaRequirement?: string;
  isPlatformAdmin: boolean;
  isTargetProjAdmin: boolean;
  isOwner: boolean;
} {
  const addAuth = evaluateRecordingAssociationAddAuth(
    user,
    currentRecordData,
    currentProjAccess,
    callerEmail
  );

  if (!addAuth.authorized) {
    return {
      authorized: false,
      alreadyAssociated: false,
      denialReason: addAuth.denialReason,
      isTenantMismatch: addAuth.isTenantMismatch,
      mfaRequired: addAuth.mfaRequired,
      mfaRequirement: addAuth.mfaRequirement,
      isPlatformAdmin: addAuth.isPlatformAdmin,
      isTargetProjAdmin: addAuth.isTargetProjAdmin,
      isOwner: addAuth.isOwner
    };
  }

  // Check if target project is already associated in current record snapshot
  let currentProjectIds: string[] = [];
  if (
    currentRecordData?.projectId &&
    typeof currentRecordData.projectId === 'string' &&
    currentRecordData.projectId.trim()
  ) {
    currentProjectIds.push(currentRecordData.projectId.trim());
  }
  if (Array.isArray(currentRecordData?.projectIds)) {
    for (const pid of currentRecordData.projectIds) {
      if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
        currentProjectIds.push(pid.trim());
      }
    }
  }

  const alreadyAssociated = currentProjectIds.includes(targetProjectId);

  return {
    authorized: true,
    alreadyAssociated,
    isPlatformAdmin: addAuth.isPlatformAdmin,
    isTargetProjAdmin: addAuth.isTargetProjAdmin,
    isOwner: addAuth.isOwner
  };
}

/**
 * Captures the exact projectMembers document ID for a caller on a target project (S2.1.4).
 * Used during preflight authorization to provide a concrete document reference
 * for transaction-time revalidation.
 *
 * Lookup order:
 * 1. Deterministic ${callerUid}_${projectId} document.
 * 2. Query by exact projectId and userId.
 * 3. Legacy email query, used only to locate a candidate document.
 *    For email candidates, prefers a document with matching UID or no UID.
 *    Never treats email matching as authorization.
 */
export async function resolveProjectMemberDocId(
  db: admin.firestore.Firestore,
  callerUid: string,
  projectId: string,
  callerEmail?: string
): Promise<string | null> {
  if (!callerUid || !projectId) {
    return null;
  }

  try {
    // 1. Deterministic ${callerUid}_${projectId} document
    const detRef = db.collection("projectMembers").doc(`${callerUid}_${projectId}`);
    const detSnap = await detRef.get();
    if (detSnap.exists) {
      return detSnap.id;
    }

    // 2. Query by exact projectId and userId
    const uidSnap = await db.collection("projectMembers")
      .where("projectId", "==", projectId)
      .where("userId", "==", callerUid)
      .limit(1)
      .get();
    if (!uidSnap.empty) {
      return uidSnap.docs[0].id;
    }

    // 3. Legacy email query, used ONLY to locate candidate document
    const normalizedCallerEmail = normalizeEmail(callerEmail);
    if (normalizedCallerEmail) {
      const emailSnap = await db.collection("projectMembers")
        .where("projectId", "==", projectId)
        .where("email", "==", normalizedCallerEmail)
        .limit(5)
        .get();

      if (!emailSnap.empty) {
        // Prefer matching UID or no UID
        const matchingUidDoc = emailSnap.docs.find(d => d.data()?.userId === callerUid);
        if (matchingUidDoc) return matchingUidDoc.id;

        const noUidDoc = emailSnap.docs.find(d => {
          const u = d.data()?.userId;
          return u === undefined || u === null || (typeof u === 'string' && u.trim() === '');
        });
        if (noUidDoc) return noUidDoc.id;

        return emailSnap.docs[0].id;
      }
    }

    return null;
  } catch (err: any) {
    console.warn("⚠️ resolveProjectMemberDocId failed:", err?.message || err);
    return null;
  }
}

/**
 * Independently captures the exact active orgMembers document ID for a caller (S2.1.4).
 * Captured during preflight even if the caller is currently an organization owner or supervisor.
 *
 * Requirements:
 * - Query by orgId, userId, and status === 'active'.
 * - If no UID match exists, query by orgId, normalized email, and status === 'active'.
 * - Email is only a locator; transaction-time validation remains authoritative.
 * - Do not capture or trust preflight roles as authorization.
 * - If a reference cannot be captured, returns null.
 */
export async function resolveOrgMemberDocId(
  db: admin.firestore.Firestore,
  callerUid: string,
  orgId: string,
  callerEmail?: string
): Promise<string | null> {
  if (!callerUid || !orgId) {
    return null;
  }

  try {
    // 1. Query by orgId, userId, and status === 'active'
    const uidSnap = await db.collection("orgMembers")
      .where("orgId", "==", orgId)
      .where("userId", "==", callerUid)
      .where("status", "==", "active")
      .limit(1)
      .get();

    if (!uidSnap.empty) {
      return uidSnap.docs[0].id;
    }

    // 2. Query by orgId, normalized email, and status === 'active'
    const normalizedCallerEmail = normalizeEmail(callerEmail);
    if (normalizedCallerEmail) {
      const emailSnap = await db.collection("orgMembers")
        .where("orgId", "==", orgId)
        .where("email", "==", normalizedCallerEmail)
        .where("status", "==", "active")
        .limit(5)
        .get();

      if (!emailSnap.empty) {
        const matchingUidDoc = emailSnap.docs.find(d => d.data()?.userId === callerUid);
        if (matchingUidDoc) return matchingUidDoc.id;

        const noUidDoc = emailSnap.docs.find(d => {
          const u = d.data()?.userId;
          return u === undefined || u === null || (typeof u === 'string' && u.trim() === '');
        });
        if (noUidDoc) return noUidDoc.id;

        return emailSnap.docs[0].id;
      }
    }

    return null;
  } catch (err: any) {
    console.warn("⚠️ resolveOrgMemberDocId failed:", err?.message || err);
    return null;
  }
}

/**
 * Shared identity validation for membership documents (S2.1.4).
 *
 * Rules:
 * - Present non-empty userId: exact match with caller UID required.
 * - Mismatched userId: immediate rejection, regardless of email.
 * - Missing/empty userId: allow legacy email-only validation only when decoded
 *   Firebase session has literal email_verified === true and normalized email matches.
 */
export function validateMembershipIdentity(
  memberData: any,
  callerUid: string,
  sessionUser?: any,
  callerEmail?: string
): { valid: boolean; reason?: string } {
  if (!memberData || typeof memberData !== 'object') {
    return { valid: false, reason: "Invalid membership data" };
  }

  const rawDocUid = memberData.userId;
  const docUid = typeof rawDocUid === 'string' && rawDocUid.trim() ? rawDocUid.trim() : undefined;

  // 1. Present non-empty userId: exact match required
  if (docUid !== undefined) {
    if (docUid === callerUid) {
      return { valid: true };
    }
    return { valid: false, reason: "Mismatched userId in membership document" };
  }

  // 2. Missing/empty userId: legacy email-only validation
  const normalizedDocEmail = normalizeEmail(memberData.email);
  const effectiveCallerEmail = normalizeEmail(
    callerEmail || (sessionUser?.email ?? sessionUser?.token?.email)
  );

  if (!normalizedDocEmail || !effectiveCallerEmail) {
    return { valid: false, reason: "Membership document has no userId and no usable email" };
  }

  if (normalizedDocEmail !== effectiveCallerEmail) {
    return { valid: false, reason: "Email does not match membership document" };
  }

  if (!isUserEmailVerified(sessionUser)) {
    return { valid: false, reason: "Legacy email membership requires verified email session (email_verified === true)" };
  }

  return { valid: true };
}

/**
 * Validates organization member status (S2.1.4).
 * Accept only status === 'active'.
 * Missing, null, empty, pending, suspended, or any other status is rejected.
 */
export function validateOrgMemberStatus(memberData: any): { valid: boolean; reason?: string } {
  if (memberData?.status === 'active') {
    return { valid: true };
  }
  return {
    valid: false,
    reason: `Organization member status must be 'active' (received: ${memberData?.status ?? 'missing'})`
  };
}

/**
 * Validates project member status (S2.1.4).
 * Accept: active, missing (undefined), null, empty string.
 * Reject: pending, invited, inactive, deactivated, revoked, removed, suspended,
 * and every other unknown non-empty status.
 */
export function validateProjectMemberStatus(memberData: any): { valid: boolean; reason?: string } {
  const rawStatus = memberData?.status;
  if (rawStatus === undefined || rawStatus === null) {
    return { valid: true };
  }
  if (typeof rawStatus === 'string') {
    const normalized = rawStatus.trim().toLowerCase();
    if (normalized === '' || normalized === 'active') {
      return { valid: true };
    }
  }
  return {
    valid: false,
    reason: `Project member status '${String(rawStatus)}' is not active`
  };
}

export interface RevalidateProjectAccessTxnParams {
  user: any;
  targetProjectId: string;
  projectDocSnap: admin.firestore.DocumentSnapshot;
  userDocSnap?: admin.firestore.DocumentSnapshot | null;
  orgDocSnap?: admin.firestore.DocumentSnapshot | null;
  orgMemberDocSnap?: admin.firestore.DocumentSnapshot | null;
  projectMemberDocSnap?: admin.firestore.DocumentSnapshot | null;
  callerEmail?: string;
}

/**
 * Revalidates project access authoritatively within a Firestore transaction (S2.1.4).
 *
 * Revalidates:
 * 1. Platform administrator operational override against current users/{callerUid} snapshot.
 * 2. Organization tenant boundary, active org membership, org supervisor role, and org MFA policy
 *    against current organizations/{orgId} and orgMembers/{orgMemberDocId} snapshots.
 * 3. Direct creator ownership and explicit project membership against current project and
 *    projectMembers/{pmDocId} snapshots.
 */
export function revalidateProjectAccessTxn(
  params: RevalidateProjectAccessTxnParams
): ProjectAccessResolution {
  const {
    user,
    targetProjectId,
    projectDocSnap,
    userDocSnap,
    orgDocSnap,
    orgMemberDocSnap,
    projectMemberDocSnap,
    callerEmail
  } = params;

  const callerUid = typeof user === 'string' ? user : user?.uid;
  const effectiveEmail = normalizeEmail(callerEmail || (typeof user === 'object' ? user?.email : undefined));

  const emptyResolution = (reason: string, notFound = false): ProjectAccessResolution => ({
    hasAccess: false,
    role: null,
    isOwner: false,
    isDirectCreator: false,
    isOrgAdmin: false,
    isPlatformAdmin: false,
    permissions: getProjectRolePermissions(null),
    reason,
    notFound
  });

  if (!callerUid || !targetProjectId) {
    return emptyResolution("Missing callerUid or targetProjectId");
  }

  // 1. Project document existence
  if (!projectDocSnap || !projectDocSnap.exists) {
    return emptyResolution("Target project not found", true);
  }

  const projectData = projectDocSnap.data() || {};
  const projectOrgId = projectData.organizationId || projectData.orgId || null;
  const isDirectCreator = projectData.userId === callerUid;

  // 2. Platform Administrator Operational Override
  // Two-part check: authenticated session claim AND fresh users/{callerUid} doc check
  const hasPlatformClaim = Boolean(
    typeof user === 'object' && user !== null && (
      user.platform_admin === true ||
      user.role === 'admin' ||
      user.claims?.platform_admin === true ||
      user.claims?.role === 'admin'
    )
  );

  let isPlatformAdmin = false;
  if (hasPlatformClaim && userDocSnap && userDocSnap.exists) {
    const uData = userDocSnap.data() || {};
    const isDocAdmin = (uData.role === 'admin' || uData.platform_admin === true) &&
      uData.accountStatus !== 'closed' &&
      uData.disabled !== true;
    if (isDocAdmin) {
      isPlatformAdmin = true;
    }
  }

  if (isPlatformAdmin) {
    return {
      hasAccess: true,
      role: 'owner',
      isOwner: true,
      isDirectCreator,
      isOrgAdmin: true,
      isPlatformAdmin: true,
      organizationId: projectOrgId,
      project: projectData,
      permissions: getProjectRolePermissions('owner'),
      reason: "Authorized as platform administrator"
    };
  }

  // 3. Organization Scoping & Supervisory Access Check (for organization-owned projects)
  let isOrgSupervisor = false;
  let isOrgOwner = false;
  let hasActiveOrgMembership = false;
  let effectiveOrgRole: AuthoritativeOrgRole | null = null;

  if (projectOrgId) {
    if (!orgDocSnap || !orgDocSnap.exists) {
      return emptyResolution("Tenant isolation: Target organization not found");
    }

    // S2.1.4.1 (Issue 1): Ensure organization snapshot belongs to the exact fresh project organization ID
    if (orgDocSnap.id !== projectOrgId) {
      return emptyResolution("Tenant isolation: Organization snapshot does not match project organization");
    }

    const orgData = orgDocSnap.data() || {};

    // Recompute current organization ownership from snapshot
    isOrgOwner = isVerifiedOrgOwner(orgData, user, effectiveEmail);

    // Recompute active organization membership from snapshot
    if (orgMemberDocSnap && orgMemberDocSnap.exists) {
      const omData = orgMemberDocSnap.data() || {};
      const idCheck = validateMembershipIdentity(omData, callerUid, user, effectiveEmail);
      const statusCheck = validateOrgMemberStatus(omData);
      const orgMatch = omData.orgId === projectOrgId;

      if (idCheck.valid && statusCheck.valid && orgMatch) {
        hasActiveOrgMembership = true;
        effectiveOrgRole = normalizeOrgRole(omData.role);
      }
    }

    // Critical tenant-boundary rule:
    // A caller who is not the current org owner and has no active org membership
    // must be denied access to an organization-owned project, even if they are the
    // direct project creator or retain a project-member document.
    if (!isOrgOwner && !hasActiveOrgMembership) {
      return emptyResolution("Tenant isolation: User does not belong to the organization owning this project");
    }

    // S2.1.4.1 & S2.1.4.2: Determine supervisor status and effective MFA role authoritatively
    // - Current verified organization owner: supervisor, role 'owner'
    // - Active org-member role normalizing to org_admin: supervisor, role 'org_admin'
    // - Active org-member role normalizing to owner, without authoritative org ownership: NOT supervisor, role 'member' for MFA
    // - Other active membership roles: preserve normalized role, NOT supervisor
    if (isOrgOwner) {
      effectiveOrgRole = 'owner';
      isOrgSupervisor = true;
    } else if (effectiveOrgRole === 'org_admin') {
      isOrgSupervisor = true;
    } else {
      isOrgSupervisor = false;
      if (effectiveOrgRole === 'owner') {
        effectiveOrgRole = 'member';
      }
    }

    // Evaluate current organization MFA policy
    const sessionMfaActive = isSessionMfaVerified(user);
    const mfaEval = evaluateOrgMfaPolicy(
      orgData.securitySettings,
      effectiveOrgRole || 'member',
      sessionMfaActive
    );

    if (!mfaEval.allowed) {
      const isEnrolled = Boolean(
        typeof user === 'object' && user !== null && (
          user.mfaEnrolled === true ||
          (user.multiFactor?.enrolledFactors?.length || 0) > 0 ||
          user.mfaEnabled === true
        )
      );
      return {
        hasAccess: false,
        role: null,
        isOwner: isOrgOwner,
        isDirectCreator: false,
        isOrgAdmin: isOrgSupervisor,
        isPlatformAdmin: false,
        organizationId: projectOrgId,
        project: projectData,
        permissions: getProjectRolePermissions(null),
        reason: mfaEval.violationReason || "MFA required by organization security policy",
        mfaRequired: true,
        mfaRequirement: mfaEval.requirement,
        mfaEnrolled: isEnrolled
      };
    }

    // If org owner / supervisor, grant supervisory project permissions
    if (isOrgSupervisor) {
      const supervisoryRole: TargetProjectRole = isDirectCreator ? 'owner' : 'admin';
      const supervisoryPermissions: ProjectPermissions = {
        canView: true,
        canComment: true,
        canEditContent: true,
        canManageProject: true,
        canManageMembers: true,
        canDeleteProject: true
      };

      return {
        hasAccess: true,
        role: supervisoryRole,
        isOwner: isDirectCreator,
        isDirectCreator,
        isOrgAdmin: true,
        isPlatformAdmin: false,
        organizationId: projectOrgId,
        project: projectData,
        permissions: supervisoryPermissions,
        reason: isOrgOwner
          ? "Authorized as organization owner"
          : "Authorized as organization administrator"
      };
    }
  }

  // 4. Direct Creator Ownership (within tenant boundary)
  if (isDirectCreator) {
    const creatorPermissions = getProjectRolePermissions('owner');
    return {
      hasAccess: true,
      role: 'owner',
      isOwner: true,
      isDirectCreator: true,
      isOrgAdmin: false,
      isPlatformAdmin: false,
      organizationId: projectOrgId,
      project: projectData,
      permissions: creatorPermissions,
      reason: "Authorized as project creator"
    };
  }

  // 5. Explicit Project Membership via projectMemberDocSnap
  if (projectMemberDocSnap && projectMemberDocSnap.exists) {
    const pmData = projectMemberDocSnap.data() || {};
    const idCheck = validateMembershipIdentity(pmData, callerUid, user, effectiveEmail);
    const statusCheck = validateProjectMemberStatus(pmData);
    const projMatch = pmData.projectId === targetProjectId;

    if (idCheck.valid && statusCheck.valid && projMatch) {
      const rawRole = pmData.role;
      const normalizedRole = normalizeProjectRole(rawRole);
      const permissions = getProjectRolePermissions(normalizedRole);

      return {
        hasAccess: true,
        role: normalizedRole,
        rawRole,
        isOwner: normalizedRole === 'owner',
        isDirectCreator: false,
        isOrgAdmin: false,
        isPlatformAdmin: false,
        organizationId: projectOrgId,
        project: projectData,
        permissions,
        reason: "Authorized via project membership"
      };
    }
  }

  // 6. User has neither supervisory access, nor direct creation, nor valid explicit project membership
  return emptyResolution("User is not a member of this project");
}

/**
 * Record a structured audit event to the organization's audit log collection
 */
export async function recordOrgAuditEvent(
  db: admin.firestore.Firestore,
  event: OrgAuditEvent
): Promise<void> {
  try {
    const logId = event.id || `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const logData = {
      id: logId,
      organizationId: event.organizationId,
      actorUserId: event.actorUserId,
      actorEmail: event.actorEmail,
      targetUserId: event.targetUserId || null,
      targetUserEmail: event.targetUserEmail || null,
      previousRole: event.previousRole || null,
      newRole: event.newRole || null,
      action: event.action,
      timestamp: event.timestamp || new Date().toISOString(),
      source: event.source || 'api',
      details: event.details || '',
      metadata: event.metadata || {}
    };

    // Store in subcollection /organizations/{orgId}/auditLogs/{logId}
    await db
      .collection("organizations")
      .doc(event.organizationId)
      .collection("auditLogs")
      .doc(logId)
      .set(logData);

    console.log(`📋 [AUDIT LOG] ${event.action} by ${event.actorEmail} on org ${event.organizationId}`);
  } catch (err: any) {
    console.error("⚠️ Failed to record organization audit log:", err.message);
  }
}

/**
 * Synchronize and issue authoritative Firebase Custom Claims for a user
 */
export async function syncUserCustomClaims(
  uid: string,
  db: admin.firestore.Firestore,
  explicitClaims?: Partial<CustomClaims>
): Promise<CustomClaims> {
  try {
    let targetOrgId: string | undefined = explicitClaims?.orgId;
    let targetOrgRole: AuthoritativeOrgRole | undefined = explicitClaims?.orgRole;
    let platformRole: 'admin' | 'user' | undefined = explicitClaims?.role;

    // 1. Fetch user profile from Firestore to check platform role & email
    const userDoc = await db.collection("users").doc(uid).get();
    const userData = userDoc.data() || {};
    const userEmail = (userData.email || "").toLowerCase();

    const isUserActiveAdmin = userData.role === 'admin' &&
      userData.accountStatus !== 'closed' &&
      userData.disabled !== true;
    if (isUserActiveAdmin) {
      platformRole = 'admin';
    }

    // 2. If org claims not explicitly provided, find active authoritative organization
    if (!targetOrgId || !targetOrgRole) {
      // Check if user is an Organization owner
      const ownedOrgSnap = await db
        .collection("organizations")
        .where("ownerId", "==", uid)
        .limit(1)
        .get();

      if (!ownedOrgSnap.empty) {
        targetOrgId = ownedOrgSnap.docs[0].id;
        targetOrgRole = 'owner';
      } else if (userEmail) {
        // Check by ownerEmail as fallback
        const ownedByEmailSnap = await db
          .collection("organizations")
          .where("ownerEmail", "==", userEmail)
          .limit(1)
          .get();

        if (!ownedByEmailSnap.empty) {
          targetOrgId = ownedByEmailSnap.docs[0].id;
          targetOrgRole = 'owner';
        }
      }

      // If not owner, check active orgMemberships
      if (!targetOrgId && userEmail) {
        const memberSnap = await db
          .collection("orgMembers")
          .where("email", "==", userEmail)
          .where("status", "==", "active")
          .limit(1)
          .get();

        if (!memberSnap.empty) {
          const memberData = memberSnap.docs[0].data();
          targetOrgId = memberData.orgId || memberData.organizationId;
          targetOrgRole = normalizeOrgRole(memberData.role);
        }
      }
    }

    const claims: CustomClaims = {
      orgId: targetOrgId || undefined,
      orgRole: targetOrgRole || undefined,
      role: platformRole,
      isOwner: targetOrgRole === 'owner'
    };

    // Firebase custom claims must stay lightweight (< 1000 bytes)
    try {
      await admin.auth().setCustomUserClaims(uid, claims);
      console.log(`🔐 Set Custom Claims for ${uid} (${userEmail}):`, claims);
    } catch (claimErr: any) {
      const isApiDisabled = claimErr?.message?.includes("Identity Toolkit API") ||
                            claimErr?.code === "auth/insufficient-permission" ||
                            claimErr?.code === 403;
      if (!isApiDisabled) {
        console.warn(`ℹ️ Firebase Admin setCustomUserClaims note for ${uid}:`, claimErr?.message || claimErr);
      }
    }
    return claims;
  } catch (error: any) {
    console.warn(`⚠️ syncUserCustomClaims fallback for user ${uid}:`, error?.message || error);
    return explicitClaims || {};
  }
}

let apiKeyAuthDbOverride: admin.firestore.Firestore | null = null;

export function setApiKeyAuthDb(db: admin.firestore.Firestore | null): void {
  apiKeyAuthDbOverride = db;
}

function mapApiKeyRoleToOrgRole(role: unknown): AuthoritativeOrgRole {
  const normalized = String(role || "").trim().toLowerCase();
  if (normalized === "admin" || normalized === "org_admin") return "org_admin";
  if (normalized === "contributor" || normalized === "member") return "member";
  return "viewer";
}

function timingSafeKeyEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function authenticateOrganizationApiKey(
  rawKey: string,
  dbOverride?: admin.firestore.Firestore | null
): Promise<Record<string, any> | null> {
  if (!rawKey || !rawKey.startsWith("en_live_")) return null;
  const db = dbOverride ?? apiKeyAuthDbOverride ?? getAdminFirestore();
  const keyHash = crypto.createHash("sha256").update(rawKey).digest("hex");

  // 1. Authoritative server-side keyHash lookup in organizations/{orgId}/apiKeys
  if (typeof (db as any).collectionGroup === "function") {
    const snap = await (db as any)
      .collectionGroup("apiKeys")
      .where("keyHash", "==", keyHash)
      .limit(1)
      .get();

    if (!snap.empty) {
      const docSnap = snap.docs[0];
      const data = docSnap.data() || {};
      if (data.status !== "active") {
        return null;
      }
      const orgId = docSnap.ref?.parent?.parent?.id || data.organizationId;
      if (!orgId) return null;
      const orgRole = mapApiKeyRoleToOrgRole(data.role);
      return {
        uid: `api_key:${docSnap.id}`,
        email: `api-key@${orgId}`,
        email_verified: true,
        orgId,
        orgRole,
        isApiKey: true,
        apiKeyId: docSnap.id,
        apiKeyRole: data.role
      };
    }
  }

  // 2. Legacy compatibility: check existing securitySettings.apiKeys without mutating/logging
  const orgsSnap = await db.collection("organizations").get();
  for (const orgDoc of orgsSnap.docs) {
    const legacyKeys: any[] = Array.isArray(orgDoc.data()?.securitySettings?.apiKeys)
      ? orgDoc.data()!.securitySettings.apiKeys
      : [];
    for (const k of legacyKeys) {
      if (!k || typeof k.key !== "string") continue;
      if (timingSafeKeyEqual(k.key, rawKey)) {
        if (k.status !== "active") return null;
        const orgRole = mapApiKeyRoleToOrgRole(k.role);
        return {
          uid: `api_key_legacy:${k.id || "unknown"}`,
          email: `api-key@${orgDoc.id}`,
          email_verified: true,
          orgId: orgDoc.id,
          orgRole,
          isApiKey: true,
          apiKeyId: k.id,
          apiKeyRole: k.role
        };
      }
    }
  }

  return null;
}

export interface ApiKeyRoutePolicy {
  method: string;
  pattern: RegExp;
  minRole: AuthoritativeOrgRole;
}

export const API_KEY_ALLOWED_ROUTE_POLICIES: readonly ApiKeyRoutePolicy[] = [
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/api-keys$/, minRole: "org_admin" },
  { method: "POST", pattern: /^\/api\/organizations\/([^/]+)\/api-keys$/, minRole: "org_admin" },
  { method: "POST", pattern: /^\/api\/organizations\/([^/]+)\/api-keys\/[^/]+\/revoke$/, minRole: "org_admin" },
  { method: "POST", pattern: /^\/api\/organizations\/([^/]+)\/audit-logs$/, minRole: "member" },
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/integrations$/, minRole: "member" },
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/integrations\/[^/]+$/, minRole: "member" },
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/security-health$/, minRole: "org_admin" },
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/security-policy$/, minRole: "org_admin" },
  { method: "PUT", pattern: /^\/api\/organizations\/([^/]+)\/security-settings$/, minRole: "org_admin" },
  { method: "POST", pattern: /^\/api\/organizations\/([^/]+)\/security-events\/[^/]+\/resolve$/, minRole: "org_admin" },
  { method: "POST", pattern: /^\/api\/organizations\/([^/]+)\/projects\/link$/, minRole: "org_admin" },
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/identity-mappings$/, minRole: "org_admin" },
  { method: "GET", pattern: /^\/api\/organizations\/([^/]+)\/sso$/, minRole: "org_admin" }
];

export function evaluateApiKeyRouteScope(
  method: string,
  rawPath: string,
  apiKeyUser: { orgId?: string; orgRole?: AuthoritativeOrgRole }
): { allowed: boolean; status: 200 | 403; message?: string } {
  const cleanMethod = String(method || "").toUpperCase();
  const cleanPath = String(rawPath || "").split("?")[0].replace(/\/+$/, "") || "/";

  for (const policy of API_KEY_ALLOWED_ROUTE_POLICIES) {
    if (policy.method !== cleanMethod) continue;
    const match = policy.pattern.exec(cleanPath);
    if (!match) continue;

    const targetOrgId = decodeURIComponent(match[1] || "");
    if (!apiKeyUser.orgId || targetOrgId !== apiKeyUser.orgId) {
      return {
        allowed: false,
        status: 403,
        message: "API key is not authorized for this organization."
      };
    }

    const callerRank = ROLE_HIERARCHY[normalizeOrgRole(apiKeyUser.orgRole)] || 0;
    const requiredRank = ROLE_HIERARCHY[policy.minRole] || 0;
    if (callerRank < requiredRank) {
      return {
        allowed: false,
        status: 403,
        message: `Insufficient API key role. Requires '${policy.minRole}', caller has '${normalizeOrgRole(apiKeyUser.orgRole)}'.`
      };
    }

    return { allowed: true, status: 200 };
  }

  return {
    allowed: false,
    status: 403,
    message: "API key authentication is not permitted for this endpoint."
  };
}

/**
 * Require valid Firebase ID Token or Organization API Key in Authorization / x-api-key header.
 * Rejects with 401 if missing, invalid, or expired; enforces explicit API-key endpoint allowlist (403).
 */
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const xApiKeyHeader = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split("Bearer ")[1]?.trim() || "" : "";

  const apiKeyCandidate = xApiKeyHeader || (bearerToken.startsWith("en_live_") ? bearerToken : "");
  if (apiKeyCandidate) {
    try {
      const apiKeyUser = await authenticateOrganizationApiKey(apiKeyCandidate);
      if (!apiKeyUser) {
        res.status(401).json({
          error: "Unauthorized",
          message: "Invalid or revoked API key.",
          code: "auth/invalid-api-key"
        });
        return;
      }

      const reqPath = (req.originalUrl || req.url || req.path || "/").split("?")[0];
      const scopeCheck = evaluateApiKeyRouteScope(req.method, reqPath, apiKeyUser as any);
      if (!scopeCheck.allowed) {
        res.status(403).json({
          error: "Forbidden",
          message: scopeCheck.message || "API key is not permitted for this endpoint.",
          code: "auth/api-key-scope-denied"
        });
        return;
      }

      req.user = apiKeyUser as any;
      next();
      return;
    } catch {
      res.status(401).json({
        error: "Unauthorized",
        message: "API key authentication failed.",
        code: "auth/api-key-error"
      });
      return;
    }
  }

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({
      error: "Unauthorized",
      message: "Missing or invalid Authorization header. Expected 'Bearer <token>'.",
    });
    return;
  }

  const token = bearerToken;

  if (!token) {
    res.status(401).json({
      error: "Unauthorized",
      message: "Authentication token missing from Authorization header.",
    });
    return;
  }

  try {
    const decodedToken = await admin.auth().verifyIdToken(token);

    // Normalize custom claims into request user object
    const userClaims: any = { ...decodedToken };
    userClaims.idToken = token;
    req.user = userClaims;

    // Enterprise Session Security Check:
    // If user's organization enforces session timeout, verify auth_time
    if (decodedToken.orgId && typeof decodedToken.auth_time === 'number') {
      // In fast-path, check if token auth_time exceeded standard threshold or org threshold
      const authTimeSeconds = decodedToken.auth_time;
      const nowSeconds = Math.floor(Date.now() / 1000);
      const sessionElapsedMinutes = (nowSeconds - authTimeSeconds) / 60;

      // Check if session exceeded 24 hours default max or org-configured timeout
      if (sessionElapsedMinutes > 1440) { // 24 hours absolute maximum
        res.status(401).json({
          error: "Unauthorized",
          code: "SESSION_TIMEOUT",
          message: "Enterprise authentication session has expired (exceeded 24 hours). Please sign in again."
        });
        return;
      }
    }

    next();
  } catch (error: any) {
    console.error("🔒 Auth Token Verification Failed:", error?.message || error);
    res.status(401).json({
      error: "Unauthorized",
      message: "Invalid, expired, or revoked authentication token.",
      code: error?.code || "auth/invalid-token",
    });
  }
}

/**
 * Optional authentication middleware.
 */
export async function optionalAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split("Bearer ")[1]?.trim();
    if (token) {
      try {
        const decodedToken = await admin.auth().verifyIdToken(token);
        const userClaims: any = { ...decodedToken };
        if (decodedToken.orgRole) {
          userClaims.orgRole = normalizeOrgRole(decodedToken.orgRole as string);
        }
        req.user = userClaims;
      } catch (error: any) {
        console.warn("⚠️ Optional auth token verification failed:", error?.message);
      }
    }
  }

  next();
}

/**
 * Dedicated Recovery Scope Authorization Middleware (Step 3B.4.4).
 *
 * Enforces strict, isolated authorization for explicit MFA recovery endpoints.
 * Requires:
 * 1. Valid authenticated primary identity (req.user from requireAuth).
 * 2. Present, unexpired, signed Recovery Ticket (X-MFA-Recovery-Ticket header).
 * 3. Exact matching bound UID (ticket.uid === req.user.uid).
 * 4. Valid purpose: 'mfa_recovery_reset'.
 * 5. Valid audience: 'echonote-mfa-recovery'.
 * 6. Required scope: 'mfa:reset-lost-factor'.
 *
 * CRITICAL: This middleware NEVER satisfies isSessionMfaVerified() for ordinary routes,
 * and CANNOT be used on projects, recordings, workspaces, org admin, or billing routes.
 */
export interface RecoveryScopedRequest extends AuthenticatedRequest {
  recoveryPayload?: import("../lib/recoveryCodes.ts").RecoveryTicketPayload;
}

export function requireRecoveryScope(requiredScope: string = "mfa:reset-lost-factor") {
  return (req: RecoveryScopedRequest, res: Response, next: NextFunction): void => {
    const user = req.user;
    if (!user || !user.uid) {
      res.status(401).json({
        error: "Unauthorized",
        message: "Primary authentication required before validating recovery ticket."
      });
      return;
    }

    const ticketHeader = req.headers["x-mfa-recovery-ticket"] || req.headers["x-recovery-ticket"];
    if (typeof ticketHeader !== "string" || ticketHeader.trim().length === 0) {
      res.status(403).json({
        error: "Forbidden",
        code: "RECOVERY_TICKET_REQUIRED",
        message: "Missing required MFA recovery ticket header (X-MFA-Recovery-Ticket)."
      });
      return;
    }

    const payload = verifyRecoveryTicket(ticketHeader.trim(), {
      expectedUid: user.uid,
      expectedPurpose: "mfa_recovery_reset",
      requiredScope
    });

    if (!payload) {
      res.status(403).json({
        error: "Forbidden",
        code: "INVALID_RECOVERY_TICKET",
        message: "Invalid, expired, tampered, or out-of-scope recovery ticket."
      });
      return;
    }

    req.recoveryPayload = payload;
    next();
  };
}

/**
 * Centralized Server-side Project Authorization Resolver.
 * Authoritatively determines effective project role, permissions, and tenant boundaries:
 * - Differentiates between owner, admin, commenter, and viewer
 * - Normalizes legacy 'editor' role to 'admin' using canonical normalizeProjectRole()
 * - Strictly prevents organization-wide access leakage: regular org members do NOT auto-inherit project access
 * - Preserves supervisory override for Org Owner / Org Admin on organization projects
 * - Preserves Platform Administrator operational override
 * - Enforces tenant isolation (users from Org A cannot access projects in Org B)
 */
export async function resolveProjectAccess(
  db: admin.firestore.Firestore,
  user: { uid: string; email?: string; platform_admin?: boolean; role?: string; idToken?: string; [key: string]: any } | string,
  projectId: string,
  options?: {
    requiredPermission?: ProjectPermission;
    requiredRoles?: string[];
    callerClaimedOwnerId?: string;
    transaction?: admin.firestore.Transaction;
  }
): Promise<ProjectAccessResolution> {
  const tx = options?.transaction;
  const runGet = (refOrQuery: any) => (tx ? tx.get(refOrQuery) : refOrQuery.get());
  const userId = typeof user === 'string' ? user : user?.uid;
  let userEmail = typeof user === 'object' && user?.email ? user.email.toLowerCase().trim() : '';
  const isPlatformAdmin = typeof user === 'object' && Boolean(
    user?.platform_admin === true ||
    user?.role === 'admin' ||
    (user as any)?.claims?.platform_admin === true
  );

  const emptyResolution = (reason: string, notFound = false): ProjectAccessResolution => ({
    hasAccess: false,
    role: null,
    isOwner: false,
    isDirectCreator: false,
    isOrgAdmin: false,
    isPlatformAdmin: false,
    permissions: getProjectRolePermissions(null),
    reason,
    notFound
  });

  if (!userId || !projectId) {
    return emptyResolution("Missing userId or projectId");
  }

  try {
    // 1. Fetch project document
    let projectData: any = null;

    try {
      const projectDoc = await runGet(db.collection("projects").doc(projectId));
      if (!projectDoc.exists) {
        return emptyResolution("Project not found", true);
      }
      projectData = projectDoc.data() || {};
      projectData.id = projectDoc.id;
    } catch (docErr: any) {
      if (tx) {
        throw docErr;
      }
      const isPermissionDenied = docErr?.code === 7 || (docErr?.message && docErr.message.includes("PERMISSION_DENIED"));
      if (isPermissionDenied) {
        // Attempt REST API fetch using caller's verified ID token if available
        const idToken = typeof user === 'object' ? user?.idToken : undefined;
        if (idToken) {
          try {
            const restBase = getFirestoreRestBaseUrl();
            if (restBase) {
              const config = getFirebaseConfig();
              const restUrl = `${restBase}/projects/${config.projectId}/databases/${config.firestoreDatabaseId}/documents/projects/${projectId}`;
              const restResp = await fetch(restUrl, {
                headers: { Authorization: `Bearer ${idToken}` }
              });
              if (restResp.ok) {
                const restJson: any = await restResp.json();
                projectData = parseFirestoreRestFields(restJson.fields || {});
                projectData.id = projectId;
              } else if (restResp.status === 404) {
                return emptyResolution("Project not found", true);
              }
            }
          } catch (restErr) {
            console.warn("⚠️ REST fallback query failed:", restErr);
          }
        }

        // If still no projectData and we are in non-production, check callerClaimedOwnerId
        if (!projectData && !isProductionEnvironment()) {
          if (options?.callerClaimedOwnerId === userId) {
            projectData = { id: projectId, userId, name: "Workspace Project" };
          }
        }
      }

      if (!projectData) {
        throw docErr;
      }
    }

    const projectOrgId = projectData.organizationId || projectData.orgId || null;
    const isDirectCreator = projectData.userId === userId;

    // 2. Platform Administrator Operational Override
    if (isPlatformAdmin) {
      try {
        const uDoc = await runGet(db.collection("users").doc(userId));
        if (uDoc.exists) {
          const uData = uDoc.data() || {};
          const isDocAdmin = (uData.role === 'admin' || uData.platform_admin === true) &&
            uData.accountStatus !== 'closed' &&
            uData.disabled !== true;
          if (isDocAdmin) {
            return {
              hasAccess: true,
              role: 'owner',
              isOwner: true,
              isDirectCreator,
              isOrgAdmin: true,
              isPlatformAdmin: true,
              organizationId: projectOrgId,
              project: projectData,
              permissions: getProjectRolePermissions('owner'),
              reason: "Authorized as platform administrator"
            };
          }
        }
      } catch (e) {
        // Fallback to normal role checks if lookup fails
      }
    }

    // Attempt to load userEmail if not provided in user object
    if (!userEmail) {
      try {
        const uDoc = await runGet(db.collection("users").doc(userId));
        if (uDoc.exists) {
          userEmail = (uDoc.data()?.email || "").toLowerCase().trim();
        }
      } catch (e) {
        // Fallback gracefully
      }
    }

    // 3. Organization Scoping & Supervisory Access Check
    let isOrgSupervisor = false;
    let isOrgMember = false;

    if (projectOrgId) {
      let oData: any = {};
      let orgAccessRole: AuthoritativeOrgRole | null = null;

      if (userEmail) {
        // Check organization owner in Firestore
        try {
          const orgDoc = await runGet(db.collection("organizations").doc(projectOrgId));
          if (orgDoc.exists) {
            oData = orgDoc.data() || {};
            if (isVerifiedOrgOwner(oData, user, userEmail)) {
              isOrgSupervisor = true;
              isOrgMember = true;
            }
          }
        } catch (e) {
          if (tx) throw e;
          console.warn("⚠️ Could not fetch organization doc:", e);
        }


        // Check organization membership & role
        if (!isOrgSupervisor) {
          const orgAccess = await checkOrgAccess(
            db,
            userEmail,
            projectOrgId,
            ["owner", "org_admin", "team_manager", "member", "viewer"],
            user,
            tx
          );

          // Preserve explicit MFA denials from the authoritative org check.
          if (!orgAccess.hasAccess && orgAccess.mfaRequired) {
            return {
              hasAccess: false,
              role: null,
              isOwner: orgAccess.isOwner,
              isDirectCreator: false,
              isOrgAdmin: orgAccess.role === 'org_admin',
              isPlatformAdmin: false,
              organizationId: projectOrgId,
              project: projectData,
              permissions: getProjectRolePermissions(null),
              reason: orgAccess.mfaViolationReason ||
                "MFA required by organization security policy",
              mfaRequired: true,
              mfaRequirement: orgAccess.mfaRequirement,
              mfaEnrolled: orgAccess.mfaEnrolled
            };
          }

          if (orgAccess.hasAccess) {
            isOrgMember = true;
            orgAccessRole = orgAccess.role || 'member';

            if (
              orgAccess.role === 'owner' ||
              orgAccess.role === 'org_admin'
            ) {
              isOrgSupervisor = true;
            }
          }
        }
      }

      // Tenant boundary enforcement: If a project belongs to an organization,
      // the user MUST belong to that organization to access it (even as creator or collaborator)
      if (!isOrgMember) {
        return emptyResolution("Tenant isolation: User does not belong to the organization owning this project");
      }

      // MFA Policy Enforcement for Organization Workspace Access
      const effectiveOrgRole: AuthoritativeOrgRole = isOrgSupervisor
        ? (isVerifiedOrgOwner(oData, user, userEmail) ? 'owner' : 'org_admin')
        : (orgAccessRole || 'member');
      const sessionMfaActive = isSessionMfaVerified(user);
      const mfaEval = evaluateOrgMfaPolicy(oData.securitySettings, effectiveOrgRole, sessionMfaActive);
      if (!mfaEval.allowed) {
        const isEnrolled = Boolean(
          typeof user === 'object' && user !== null && (
            (user as any).mfaEnrolled === true ||
            ((user as any).multiFactor?.enrolledFactors?.length || 0) > 0 ||
            (user as any).mfaEnabled === true
          )
        );
        return {
          hasAccess: false,
          role: null,
          isOwner: false,
          isDirectCreator: false,
          isOrgAdmin: isOrgSupervisor,
          isPlatformAdmin: false,
          organizationId: projectOrgId,
          project: projectData,
          permissions: getProjectRolePermissions(null),
          reason: mfaEval.violationReason || "MFA required by organization security policy",
          mfaRequired: true,
          mfaRequirement: mfaEval.requirement,
          mfaEnrolled: isEnrolled
        };
      }

      // Org Owner / Org Admin retain supervisory access to all organization projects
      if (isOrgSupervisor) {
        const supervisoryRole: TargetProjectRole = isDirectCreator ? 'owner' : 'admin';
        const supervisoryPermissions: ProjectPermissions = {
          canView: true,
          canComment: true,
          canEditContent: true,
          canManageProject: true,
          canManageMembers: true,
          canDeleteProject: true
        };

        // Validate required permission if specified
        if (options?.requiredPermission && !supervisoryPermissions[getPermissionField(options.requiredPermission)]) {
          return {
            hasAccess: false,
            role: supervisoryRole,
            isOwner: isDirectCreator,
            isDirectCreator,
            isOrgAdmin: true,
            isPlatformAdmin: false,
            organizationId: projectOrgId,
            project: projectData,
            permissions: supervisoryPermissions,
            reason: `Required permission ${options.requiredPermission} denied`
          };
        }

        return {
          hasAccess: true,
          role: supervisoryRole,
          isOwner: isDirectCreator,
          isDirectCreator,
          isOrgAdmin: true,
          isPlatformAdmin: false,
          organizationId: projectOrgId,
          project: projectData,
          permissions: supervisoryPermissions,
          reason: "Authorized as organization administrator"
        };
      }
    }

    // 4. Direct Creator Ownership (within tenant boundary)
    if (isDirectCreator) {
      const creatorPermissions = getProjectRolePermissions('owner');
      return {
        hasAccess: true,
        role: 'owner',
        isOwner: true,
        isDirectCreator: true,
        isOrgAdmin: false,
        isPlatformAdmin: false,
        organizationId: projectOrgId,
        project: projectData,
        permissions: creatorPermissions,
        reason: "Authorized as project creator"
      };
    }

    // 5. Explicit Project Membership via projectMembers
    let memberDoc: any = null;
    try {
      memberDoc = await runGet(db.collection("projectMembers").doc(`${userId}_${projectId}`));
      if (!memberDoc.exists) {
        // Fallback query by userId and projectId
        const qSnap = await runGet(
          db.collection("projectMembers")
            .where("projectId", "==", projectId)
            .where("userId", "==", userId)
            .limit(1)
        );
        if (!qSnap.empty) {
          memberDoc = qSnap.docs[0];
        } else if (userEmail) {
          // Fallback query by email and projectId
          const eSnap = await runGet(
            db.collection("projectMembers")
              .where("projectId", "==", projectId)
              .where("email", "==", userEmail)
              .limit(1)
          );
          if (!eSnap.empty) {
            memberDoc = eSnap.docs[0];
          }
        }
      }
    } catch (pmErr: any) {
      if (tx) throw pmErr;
      console.warn("⚠️ projectMembers Firestore query failed:", pmErr?.message || pmErr);
    }

    if (memberDoc && memberDoc.exists) {
      const memberData = memberDoc.data() || {};
      const statusCheck = validateProjectMemberStatus(memberData);
      if (!statusCheck.valid) {
        return emptyResolution(statusCheck.reason || "Project membership is not active");
      }
      const rawRole = memberData.role;
      // Canonical normalization (e.g. editor -> admin, unknown -> viewer)
      const normalizedRole = normalizeProjectRole(rawRole);
      const permissions = getProjectRolePermissions(normalizedRole);

      // Verify required permission if specified
      if (options?.requiredPermission) {
        const field = getPermissionField(options.requiredPermission);
        if (!permissions[field]) {
          return {
            hasAccess: false,
            role: normalizedRole,
            rawRole,
            isOwner: normalizedRole === 'owner',
            isDirectCreator: false,
            isOrgAdmin: false,
            isPlatformAdmin: false,
            organizationId: projectOrgId,
            project: projectData,
            permissions,
            reason: `Role ${normalizedRole} lacks required permission ${options.requiredPermission}`
          };
        }
      }

      // Verify required roles if specified
      if (options?.requiredRoles && options.requiredRoles.length > 0) {
        const allowed = options.requiredRoles.map(r => normalizeProjectRole(r));
        if (!allowed.includes(normalizedRole)) {
          return {
            hasAccess: false,
            role: normalizedRole,
            rawRole,
            isOwner: normalizedRole === 'owner',
            isDirectCreator: false,
            isOrgAdmin: false,
            isPlatformAdmin: false,
            organizationId: projectOrgId,
            project: projectData,
            permissions,
            reason: `Role ${normalizedRole} not in required roles list`
          };
        }
      }

      return {
        hasAccess: true,
        role: normalizedRole,
        rawRole,
        isOwner: normalizedRole === 'owner',
        isDirectCreator: false,
        isOrgAdmin: false,
        isPlatformAdmin: false,
        organizationId: projectOrgId,
        project: projectData,
        permissions,
        reason: "Authorized via project membership"
      };
    }

    // 6. User has neither direct creation, nor supervisory override, nor explicit project membership
    return emptyResolution("User is not a member of this project");

  } catch (error: any) {
    console.error(`⚠️ resolveProjectAccess error for user ${userId} on project ${projectId}:`, error?.message);
    return emptyResolution(`Error evaluating project access: ${error?.message}`);
  }
}

function getPermissionField(permission: ProjectPermission): keyof ProjectPermissions {
  switch (permission) {
    case 'VIEW': return 'canView';
    case 'COMMENT': return 'canComment';
    case 'EDIT_CONTENT': return 'canEditContent';
    case 'MANAGE_PROJECT': return 'canManageProject';
    case 'MANAGE_MEMBERS': return 'canManageMembers';
    case 'DELETE_PROJECT': return 'canDeleteProject';
  }
}

/**
 * Server-side Project Authorization Helper.
 * Backward-compatible wrapper around resolveProjectAccess.
 */
export async function checkProjectAccess(
  db: admin.firestore.Firestore,
  userId: string,
  projectId: string,
  requiredRoles: string[] = ["owner", "admin", "member", "viewer"]
): Promise<{
  hasAccess: boolean;
  isOwner: boolean;
  role?: string;
  permissions?: ProjectPermissions;
  resolution?: ProjectAccessResolution;
}> {
  if (!userId || !projectId) {
    return { hasAccess: false, isOwner: false };
  }

  const resolution = await resolveProjectAccess(db, userId, projectId, { requiredRoles });
  return {
    hasAccess: resolution.hasAccess,
    isOwner: resolution.isOwner,
    role: resolution.role || undefined,
    permissions: resolution.permissions,
    resolution
  };
}

/**
 * Server-side Organization Authorization Helper.
 * Checks authoritative organization access using verified Custom Claims first,
 * with secure Firestore database fallback.
 */
export async function checkOrgAccess(
  db: admin.firestore.Firestore,
  userEmail: string,
  orgId: string,
  requiredRoles: string[] = ["owner", "org_admin", "team_manager", "member"],
  sessionUser?: any,
  transaction?: any
): Promise<{ hasAccess: boolean; isOwner: boolean; role?: AuthoritativeOrgRole; mfaRequired?: boolean; mfaViolationReason?: string; mfaRequirement?: string; mfaEnrolled?: boolean }> {
  if (!userEmail || !orgId) {
    return { hasAccess: false, isOwner: false };
  }

  const runGet = (refOrQuery: any) => (transaction ? transaction.get(refOrQuery) : refOrQuery.get());

  try {
    let orgData: any = {};
    // 1. Check if user is Organization Owner in Firestore
    const orgDoc = await runGet(db.collection("organizations").doc(orgId));
    if (orgDoc.exists) {
      orgData = orgDoc.data() || {};
      const isOwner = isVerifiedOrgOwner(orgData, sessionUser, userEmail);
      if (isOwner) {
        if (sessionUser !== undefined) {
          const mfaEval = evaluateOrgMfaPolicy(orgData.securitySettings, "owner", isSessionMfaVerified(sessionUser));
          if (!mfaEval.allowed) {
            const isEnrolled = Boolean(
              sessionUser?.mfaEnrolled === true ||
              (sessionUser?.multiFactor?.enrolledFactors?.length || 0) > 0 ||
              sessionUser?.mfaEnabled === true
            );
            return {
              hasAccess: false,
              isOwner: true,
              role: "owner",
              mfaRequired: true,
              mfaViolationReason: mfaEval.violationReason,
              mfaRequirement: mfaEval.requirement,
              mfaEnrolled: isEnrolled
            };
          }
        }
        return { hasAccess: true, isOwner: true, role: "owner" };
      }
    }

    // 2. Query orgMembers by email & orgId for active status
    let membersSnapshot = await runGet(
      db
        .collection("orgMembers")
        .where("orgId", "==", orgId)
        .where("email", "==", userEmail.toLowerCase())
        .where("status", "==", "active")
        .limit(1)
    );

    // Authoritative fallback check by userId if email lookup yielded no active member
    if (membersSnapshot.empty && sessionUser?.uid) {
      membersSnapshot = await runGet(
        db
          .collection("orgMembers")
          .where("orgId", "==", orgId)
          .where("userId", "==", sessionUser.uid)
          .where("status", "==", "active")
          .limit(1)
      );
    }

    if (!membersSnapshot.empty) {
      const memberData = membersSnapshot.docs[0].data();
      const normalizedRole = normalizeOrgRole(memberData.role);
      const reqNormalized = requiredRoles.map(r => normalizeOrgRole(r));
      if (reqNormalized.includes(normalizedRole)) {
        if (sessionUser !== undefined) {
          const mfaEval = evaluateOrgMfaPolicy(orgData?.securitySettings, normalizedRole, isSessionMfaVerified(sessionUser));
          if (!mfaEval.allowed) {
            const isEnrolled = Boolean(
              sessionUser?.mfaEnrolled === true ||
              (sessionUser?.multiFactor?.enrolledFactors?.length || 0) > 0 ||
              sessionUser?.mfaEnabled === true
            );
            return {
              hasAccess: false,
              isOwner: normalizedRole === 'owner',
              role: normalizedRole,
              mfaRequired: true,
              mfaViolationReason: mfaEval.violationReason,
              mfaRequirement: mfaEval.requirement,
              mfaEnrolled: isEnrolled
            };
          }
        }
        return { hasAccess: true, isOwner: normalizedRole === 'owner', role: normalizedRole };
      }
    }

    return { hasAccess: false, isOwner: false };
  } catch (error: any) {
    console.error(`⚠️ checkOrgAccess error for email ${userEmail} on org ${orgId}:`, error?.message);
    return { hasAccess: false, isOwner: false };
  }
}

/**
 * Authoritative Organization Permission Middleware Generator.
 * Enforces that caller is authenticated, holds at least `minRole` in `req.params.organizationId` or `req.params.orgId`,
 * and satisfies the organization's mandatory MFA policy if configured.
 */
export function requireOrgRole(
  db: admin.firestore.Firestore,
  minRole: AuthoritativeOrgRole
) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const orgId = req.params.organizationId || req.params.orgId || req.body.orgId || req.query.orgId as string;
    if (!orgId) {
      res.status(400).json({ error: "Bad Request", message: "organizationId is required" });
      return;
    }

    if (!req.user) {
      res.status(401).json({ error: "Unauthorized", message: "User not authenticated" });
      return;
    }

    const userUid = req.user.uid;
    const userEmail = (req.user.email || "").toLowerCase();
    const tokenOrgId = req.user.orgId;
    const tokenOrgRole = req.user.orgRole;

    const minRank = ROLE_HIERARCHY[minRole] || 1;

    try {
      const orgDoc = await db.collection("organizations").doc(orgId).get();
      if (!orgDoc.exists) {
        res.status(404).json({ error: "Not Found", message: "Organization not found" });
        return;
      }
      const orgData = orgDoc.data() || {};
      let userRole: AuthoritativeOrgRole | null = null;

      // Platform administrator operational override
      const isPlatformAdmin = Boolean(
        req.user?.platform_admin === true ||
        req.user?.role === "admin" ||
        (req.user as any)?.claims?.platform_admin === true
      );

      // 0. Authoritative API Key isolation & role enforcement
      if ((req.user as any)?.isApiKey) {
        if (tokenOrgId !== orgId) {
          res.status(403).json({
            error: "Forbidden",
            message: "API key is not authorized for this organization."
          });
          return;
        }
        userRole = normalizeOrgRole(tokenOrgRole);
      } else if (isPlatformAdmin) {
        userRole = 'owner';
      } else if (isVerifiedOrgOwner(orgData, req.user, userEmail)) {
        userRole = 'owner';
      } else {
        // 2. Authoritative check for active membership in Firestore orgMembers.
        // Never rely blindly on tokenOrgId/tokenOrgRole claims: verify the membership is active in the database.
        let memberSnap = await db
          .collection("orgMembers")
          .where("orgId", "==", orgId)
          .where("email", "==", userEmail)
          .where("status", "==", "active")
          .limit(1)
          .get();

        if (memberSnap.empty && userUid) {
          memberSnap = await db
            .collection("orgMembers")
            .where("orgId", "==", orgId)
            .where("userId", "==", userUid)
            .where("status", "==", "active")
            .limit(1)
            .get();
        }

        if (!memberSnap.empty) {
          userRole = normalizeOrgRole(memberSnap.docs[0].data().role);
        }
      }

      if (!userRole) {
        res.status(403).json({
          error: "Forbidden",
          message: "You are not an active member of this organization."
        });
        return;
      }

      const userRank = ROLE_HIERARCHY[userRole] || 0;
      if (userRank < minRank) {
        res.status(403).json({
          error: "Forbidden",
          message: `Insufficient permissions. Requires '${minRole}', caller has '${userRole}'.`
        });
        return;
      }

      // Enforce organization MFA policy
      const mfaEval = evaluateOrgMfaPolicy(orgData.securitySettings, userRole, isSessionMfaVerified(req.user));
      if (!mfaEval.allowed) {
        let isEnrolled = Boolean(
          (req.user as any)?.mfaEnrolled === true ||
          ((req.user as any)?.multiFactor?.enrolledFactors?.length || 0) > 0 ||
          (req.user as any)?.mfaEnabled === true
        );
        if (!isEnrolled && userUid) {
          try {
            const userDoc = await db.collection("users").doc(userUid).get();
            if (userDoc.exists && userDoc.data()?.mfaEnabled) {
              isEnrolled = true;
            }
          } catch {}
        }
        const errorCode = isEnrolled ? "MFA_REQUIRED" : "MFA_ENROLLMENT_REQUIRED";
        res.status(403).json({
          error: "Forbidden",
          code: errorCode,
          message: mfaEval.violationReason,
          mfaRequirement: mfaEval.requirement,
          organizationId: orgId,
          role: userRole,
          mfaEnrolled: isEnrolled
        });
        return;
      }

      if (!(tokenOrgId === orgId && tokenOrgRole)) {
        // Sync claims for future requests in the background
        syncUserCustomClaims(userUid, db, { orgId, orgRole: userRole }).catch(err => {
          console.warn("Background claim sync note:", err.message);
        });
      }

      next();
    } catch (err: any) {
      console.error("⚠️ requireOrgRole verification failed:", err.message);
      res.status(500).json({ error: "Internal Server Error", message: "Authorization check failed" });
    }
  };
}

/**
 * Authoritative Platform Administrator Middleware Generator.
 * Enforces that caller is authenticated and possesses the platform 'admin' role.
 * Distinguishes platform administrators from tenant/organization roles (owner, org_admin, etc.).
 * Verifies via trusted Firebase ID Token custom claims first, with authoritative Firestore database fallback.
 */
export function requireAdmin(db: admin.firestore.Firestore) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user || !req.user.uid) {
      res.status(401).json({
        error: "Unauthorized",
        message: "Authentication required."
      });
      return;
    }

    const userUid = req.user.uid;

    // Authoritative Database verification in Firestore /users/{uid}
    // Verifies active status, non-closed, and non-disabled to prevent stale claim exploitation
    try {
      const userDoc = await db.collection("users").doc(userUid).get();
      if (userDoc.exists) {
        const userData = userDoc.data() || {};
        const isAuthoritativeAdmin = (userData.role === 'admin' || userData.platform_admin === true) &&
          userData.accountStatus !== 'closed' &&
          userData.disabled !== true;

        if (isAuthoritativeAdmin) {
          req.user.role = 'admin';
          req.user.platform_admin = true;
          next();
          return;
        }
      }

      // User is authenticated but is not an active platform administrator
      console.warn(`🔒 [requireAdmin] Unauthorized access attempt to ${req.originalUrl || req.path} by user ${userUid} (email: ${req.user?.email || 'unknown'})`);
      res.status(403).json({
        error: "Forbidden",
        message: "Access denied. Platform administrator privileges required."
      });
      return;
    } catch (err: any) {
      console.error("⚠️ requireAdmin verification error:", err?.message || err);
      res.status(403).json({
        error: "Forbidden",
        message: "Access denied."
      });
      return;
    }
  };
}

/**
 * Authoritative Platform Administrator Middleware.
 * Validates the Firebase ID token and verifies that the caller has:
 * Authoritative role 'admin' in Firestore /users/{uid} document with active, non-closed, and non-disabled status.
 *
 * Tenant-scoped roles (owner, org_admin, etc.) and hardcoded emails DO NOT grant platform admin access.
 */
export async function requirePlatformAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  // 1. Validate Firebase Token if not already decoded
  if (!req.user) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({
        error: "Unauthorized",
        message: "Missing or invalid Authorization header. Expected 'Bearer <token>'."
      });
      return;
    }

    const token = authHeader.split("Bearer ")[1]?.trim();
    if (!token) {
      res.status(401).json({
        error: "Unauthorized",
        message: "Authentication token missing from Authorization header."
      });
      return;
    }

    try {
      const decodedToken = await admin.auth().verifyIdToken(token);
      const userClaims: any = { ...decodedToken };
      if (decodedToken.orgRole) {
        userClaims.orgRole = normalizeOrgRole(decodedToken.orgRole as string);
      }
      req.user = userClaims;
    } catch (error: any) {
      console.error("🔒 [requirePlatformAdmin] Token verification failed:", error?.message || error);
      res.status(401).json({
        error: "Unauthorized",
        message: "Invalid, expired, or revoked authentication token.",
        code: error?.code || "auth/invalid-token"
      });
      return;
    }
  }

  // 2. Authoritative Database verification in Firestore /users/{uid}
  // Enforces that user is not closed or disabled and role remains admin in authoritative Firestore record
  try {
    const db = getAdminFirestore();
    const userDoc = await db.collection("users").doc(req.user.uid).get();
    if (userDoc.exists) {
      const userData = userDoc.data() || {};
      const isAuthoritativeAdmin = (userData.role === "admin" || userData.platform_admin === true) &&
        userData.accountStatus !== 'closed' &&
        userData.disabled !== true;

      if (isAuthoritativeAdmin) {
        req.user.role = "admin";
        req.user.platform_admin = true;
        next();
        return;
      }
    }
  } catch (dbErr: any) {
    console.warn("🔒 [requirePlatformAdmin] Firestore lookup error:", dbErr?.message);
  }

  // 3. Unauthorized
  console.warn(`🔒 [requirePlatformAdmin] Unauthorized platform admin attempt by ${req.user.uid} (${req.user.email || 'unknown'}) on ${req.originalUrl || req.path}`);
  res.status(403).json({
    error: "Forbidden",
    message: "Access denied. Platform administrator privileges required."
  });
}

/**
 * Sanitizes incoming client claims to prevent privilege escalation in enterprise SSO & JIT flows.
 */
export function sanitizeSsoClaims(claims: any): Record<string, any> {
  if (!claims || typeof claims !== 'object') return {};
  const sanitized: Record<string, any> = {};
  const blockedKeys = new Set([
    'role', 'orgrole', 'platform_admin', 'admin', 'owner', 'isowner',
    'org_admin', 'super_admin', 'superadmin', 'is_owner', 'ownership',
    'project_admin', 'project_role', 'permissions', 'subscription', 'plan',
    'security_policy', 'mfaenabled', 'mfa_enabled'
  ]);
  for (const [k, v] of Object.entries(claims)) {
    if (!blockedKeys.has(k.toLowerCase().trim())) {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

/**
 * Authorizes recording access for an authenticated user.
 */
export async function authorizeRecordingAccess(
  db: admin.firestore.Firestore,
  user: { uid: string; email?: string; platform_admin?: boolean; role?: string; orgRole?: string; [key: string]: any },
  recordingId: string,
  options?: {
    allowDeleted?: boolean;
    requiredAction?: 'VIEW' | 'COMMENT' | 'EDIT_CONTENT' | 'DELETE';
  }
): Promise<{
  authorized: boolean;
  record?: any;
  status: number;
  message: string;
  role?: TargetProjectRole | null;
  isOwner?: boolean;
  isPlatformAdmin?: boolean;
  isOrgAdmin?: boolean;
  permissions?: {
    canView: boolean;
    canComment: boolean;
    canEditContent: boolean;
    canDelete: boolean;
  };
}> {
  if (!user || !user.uid) {
    return { authorized: false, status: 401, message: "Authentication required" };
  }

  const isPlatformAdmin = Boolean(
    user.platform_admin === true ||
    user.role === 'admin' ||
    (user as any)?.claims?.platform_admin === true
  );

  // 1. Fetch record from 'recordings' or fallback to 'transcriptions'
  let recordDoc = await db.collection("recordings").doc(recordingId).get();
  if (!recordDoc.exists) {
    recordDoc = await db.collection("transcriptions").doc(recordingId).get();
  }

  if (!recordDoc.exists) {
    return { authorized: false, status: 404, message: "Recording not found" };
  }

  const record = recordDoc.data() || {};
  record.id = recordDoc.id;

  // Block access to soft-deleted recordings unless explicitly allowed
  if (record.deletedAt && !options?.allowDeleted) {
    return { authorized: false, status: 410, message: "Recording has been deleted and cannot be accessed." };
  }

  // Platform administrator operational override
  if (isPlatformAdmin) {
    return {
      authorized: true,
      record,
      status: 200,
      message: "Authorized as platform admin",
      role: 'owner',
      isOwner: true,
      isPlatformAdmin: true,
      permissions: { canView: true, canComment: true, canEditContent: true, canDelete: true }
    };
  }

  const userEmail = (user.email || "").toLowerCase().trim();
  const recordOrgId = record.orgId || record.organizationId;
  let isOrgSupervisor = false;

  // 2. Organization Scoping & Tenant Boundary Check
  if (recordOrgId) {
    if (userEmail) {
      const orgAccess = await checkOrgAccess(
        db,
        userEmail,
        recordOrgId,
        ["owner", "org_admin", "team_manager", "member", "viewer"],
        user
      );
      if (!orgAccess.hasAccess) {
        // Tenant isolation or MFA evaluation failure: caller does not have permitted access to organization recording!
        return {
          authorized: false,
          status: 403,
          message: orgAccess.mfaViolationReason || "Tenant isolation: Access denied to organization recording."
        };
      }
      if (orgAccess.role === 'owner' || orgAccess.role === 'org_admin') {
        isOrgSupervisor = true;
      }
    } else {
      return { authorized: false, status: 403, message: "Tenant isolation: Missing verified email for organization verification." };
    }

    // Org Owner / Org Admin retain supervisory access to all organization recordings
    if (isOrgSupervisor) {
      return {
        authorized: true,
        record,
        status: 200,
        message: "Authorized via organization administrative supervisor",
        role: 'admin',
        isOwner: record.userId === user.uid,
        isOrgAdmin: true,
        permissions: { canView: true, canComment: true, canEditContent: true, canDelete: true }
      };
    }
  }

  // 3. Project-level membership resolution (AH.183: supports primary projectId and multi-project associations in projectIds)
  const candidateProjectIds: string[] = [];
  if (record.projectId && typeof record.projectId === 'string') {
    candidateProjectIds.push(record.projectId.trim());
  }
  if (Array.isArray(record.projectIds)) {
    for (const pid of record.projectIds) {
      if (typeof pid === 'string' && pid.trim() && !candidateProjectIds.includes(pid.trim())) {
        candidateProjectIds.push(pid.trim());
      }
    }
  }

  if (candidateProjectIds.length > 0) {
    let bestProjAccess: any = null;
    for (const projId of candidateProjectIds) {
      const projAccess = await resolveProjectAccess(db, user, projId);
      if (projAccess.hasAccess) {
        // Prefer owner/admin role over member/viewer
        if (!bestProjAccess || projAccess.role === 'owner' || projAccess.role === 'admin') {
          bestProjAccess = { ...projAccess, matchedProjectId: projId };
          if (projAccess.role === 'owner') break;
        }
      }
    }

    if (bestProjAccess && bestProjAccess.hasAccess) {
      const pRole = bestProjAccess.role;
      const isRecOwner = record.userId === user.uid;
      const isProjOwner = bestProjAccess.isOwner || bestProjAccess.isDirectCreator;

      const canView = true;
      const canComment = pRole === 'owner' || pRole === 'admin' || pRole === 'commenter';
      const canEditContent = pRole === 'owner' || pRole === 'admin' || isRecOwner;
      const canDelete = isRecOwner || isProjOwner || bestProjAccess.isOrgAdmin;

      if (options?.requiredAction === 'DELETE' && !canDelete) {
        return { authorized: false, status: 403, message: "Permission denied: Only the recording owner or project administrator can delete this recording." };
      }
      if (options?.requiredAction === 'EDIT_CONTENT' && !canEditContent) {
        return { authorized: false, status: 403, message: "Permission denied: Your role does not allow editing or mutating this recording." };
      }
      if (options?.requiredAction === 'COMMENT' && !canComment) {
        return { authorized: false, status: 403, message: "Permission denied: Your role does not allow commenting on this recording." };
      }

      return {
        authorized: true,
        record,
        status: 200,
        message: `Authorized via project ${pRole} role`,
        role: pRole,
        isOwner: isRecOwner || isProjOwner,
        permissions: { canView, canComment, canEditContent, canDelete }
      };
    }
  }

  // 4. Direct ownership of the recording
  if (record.userId === user.uid) {
    return {
      authorized: true,
      record,
      status: 200,
      message: "Authorized as recording owner",
      role: 'owner',
      isOwner: true,
      permissions: { canView: true, canComment: true, canEditContent: true, canDelete: true }
    };
  }

  // 5. Explicit collaborators list (read/comment only; no edit content or deletion)
  if (Array.isArray(record.collaborators)) {
    const isCollaborator = record.collaborators.some((c: any) =>
      c === user.uid ||
      c?.userId === user.uid ||
      (c?.email && userEmail && c.email.toLowerCase() === userEmail)
    );
    if (isCollaborator) {
      if (options?.requiredAction === 'DELETE' || options?.requiredAction === 'EDIT_CONTENT') {
        return { authorized: false, status: 403, message: "Collaborators have view and comment access only." };
      }
      return {
        authorized: true,
        record,
        status: 200,
        message: "Authorized as collaborator",
        role: 'commenter',
        isOwner: false,
        permissions: { canView: true, canComment: true, canEditContent: false, canDelete: false }
      };
    }
  }

  return { authorized: false, status: 403, message: "Access denied. You do not have permission to access this recording." };
}

/**
 * Unified resource access verification for AI inference and media conversion pipelines.
 */
export async function verifyAiResourceAccess(
  db: admin.firestore.Firestore,
  user: any,
  options: {
    recordingId?: string | null;
    projectId?: string | null;
    meetingSessionId?: string | null;
    transcriptId?: string | null;
    organizationId?: string | null;
    operationType: 'read' | 'write';
  }
): Promise<{
  allowed: boolean;
  status: number;
  message: string;
  record?: any;
  project?: any;
  session?: any;
  role?: TargetProjectRole | null;
}> {
  if (!user || !user.uid) {
    return { allowed: false, status: 401, message: "Authentication required" };
  }

  let resolvedRecord: any = null;
  let resolvedProject: any = null;
  let resolvedSession: any = null;
  let effectiveRole: TargetProjectRole | null = null;

  // 1. Verify recording if supplied
  if (options.recordingId && typeof options.recordingId === 'string' && options.recordingId.trim() !== '' && options.recordingId !== 'none') {
    const recAuth = await authorizeRecordingAccess(db, user, options.recordingId.trim(), {
      requiredAction: options.operationType === 'write' ? 'EDIT_CONTENT' : 'VIEW'
    });
    if (!recAuth.authorized) {
      return { allowed: false, status: recAuth.status, message: recAuth.message };
    }
    resolvedRecord = recAuth.record;
    effectiveRole = recAuth.role || null;
  }

  // 2. Verify project if supplied
  if (options.projectId && typeof options.projectId === 'string' && options.projectId.trim() !== '' && options.projectId !== 'none') {
    const projAuth = await resolveProjectAccess(db, user, options.projectId.trim(), {
      requiredPermission: options.operationType === 'write' ? 'EDIT_CONTENT' : 'VIEW'
    });
    if (!projAuth.hasAccess) {
      return {
        allowed: false,
        status: projAuth.notFound ? 404 : 403,
        message: projAuth.reason || "Access denied to requested project."
      };
    }
    resolvedProject = projAuth.project;
    if (!effectiveRole) {
      effectiveRole = projAuth.role;
    }
  }

  // 3. Verify cross-resource match if both recordingId and projectId were supplied
  if (resolvedRecord && options.projectId && typeof options.projectId === 'string' && options.projectId.trim() !== '' && options.projectId !== 'none') {
    const recProjId = resolvedRecord.projectId;
    if (recProjId && recProjId !== options.projectId.trim()) {
      return {
        allowed: false,
        status: 400,
        message: "Resource mismatch: Specified recording does not belong to the specified project."
      };
    }
  }

  // 4. Verify meeting session if supplied
  if (options.meetingSessionId && typeof options.meetingSessionId === 'string' && options.meetingSessionId.trim() !== '' && options.meetingSessionId !== 'none') {
    const rawSessionId = options.meetingSessionId.trim();
    if (!/^[a-zA-Z0-9_\-]+$/.test(rawSessionId) || rawSessionId.length > 128) {
      return {
        allowed: false,
        status: 400,
        message: "Invalid meeting session identifier format."
      };
    }

    try {
      const sessionDoc = await db.collection("meetingSessions").doc(rawSessionId).get();
      if (!sessionDoc.exists) {
        return {
          allowed: false,
          status: 404,
          message: "Meeting session not found or inaccessible."
        };
      }
      resolvedSession = sessionDoc.data() || {};
      resolvedSession.id = sessionDoc.id;
    } catch (err: any) {
      return {
        allowed: false,
        status: 500,
        message: "Failed to resolve meeting session."
      };
    }

    const isPlatformAdmin = Boolean(
      user.platform_admin === true ||
      user.role === 'admin' ||
      user.claims?.platform_admin === true
    );

    // Authorize caller access to session:
    if (resolvedSession.projectId && typeof resolvedSession.projectId === 'string' && resolvedSession.projectId.trim() !== '') {
      const sessionProjAuth = await resolveProjectAccess(db, user, resolvedSession.projectId.trim(), {
        requiredPermission: options.operationType === 'write' ? 'EDIT_CONTENT' : 'VIEW'
      });
      if (!sessionProjAuth.hasAccess) {
        return {
          allowed: false,
          status: sessionProjAuth.notFound ? 404 : 403,
          message: sessionProjAuth.notFound ? "Meeting session not found or inaccessible." : "Access denied to requested meeting session."
        };
      }
      if (!resolvedProject) {
        resolvedProject = sessionProjAuth.project;
      }
      if (!effectiveRole) {
        effectiveRole = sessionProjAuth.role;
      }
    } else {
      // Personal session: caller must be creator or platform admin
      if (resolvedSession.userId !== user.uid && !isPlatformAdmin) {
        return {
          allowed: false,
          status: 403,
          message: "Access denied to requested meeting session."
        };
      }
      // Tenant boundary: personal session tagged with organizationId
      if (resolvedSession.organizationId && user.orgId && resolvedSession.organizationId !== user.orgId && !isPlatformAdmin) {
        return {
          allowed: false,
          status: 403,
          message: "Access denied: Meeting session belongs to a different organization."
        };
      }
    }

    // Verify consistency with supplied projectId
    if (options.projectId && typeof options.projectId === 'string' && options.projectId.trim() !== '' && options.projectId !== 'none') {
      const trimmedProjId = options.projectId.trim();
      if (!resolvedSession.projectId) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Specified meeting session is not associated with a project."
        };
      }
      if (resolvedSession.projectId !== trimmedProjId) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Specified meeting session does not belong to the specified project."
        };
      }
    }

    // Verify consistency with supplied recordingId or resolvedRecord
    if (resolvedRecord) {
      if (resolvedSession.recordingId && resolvedSession.recordingId !== resolvedRecord.id) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Specified meeting session does not match the specified recording."
        };
      }
      if (resolvedRecord.projectId && resolvedSession.projectId && resolvedRecord.projectId !== resolvedSession.projectId) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Recording project does not match meeting session project."
        };
      }
    } else if (options.recordingId && typeof options.recordingId === 'string' && options.recordingId.trim() !== '' && options.recordingId !== 'none') {
      if (resolvedSession.recordingId && resolvedSession.recordingId !== options.recordingId.trim()) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Specified meeting session does not match the specified recording."
        };
      }
    }

    // Verify consistency with transcriptId if supplied
    if (options.transcriptId && typeof options.transcriptId === 'string' && options.transcriptId.trim() !== '') {
      if (resolvedSession.transcriptId && resolvedSession.transcriptId !== options.transcriptId.trim()) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Specified transcript does not match the meeting session."
        };
      }
    }

    // Verify consistency with organizationId if supplied
    if (options.organizationId && typeof options.organizationId === 'string' && options.organizationId.trim() !== '') {
      if (resolvedSession.organizationId && resolvedSession.organizationId !== options.organizationId.trim()) {
        return {
          allowed: false,
          status: 400,
          message: "Resource mismatch: Organization boundary mismatch for meeting session."
        };
      }
    }
  }

  return {
    allowed: true,
    status: 200,
    message: "Authorized",
    record: resolvedRecord,
    project: resolvedProject,
    session: resolvedSession,
    role: effectiveRole
  };
}

/**
 * Hardens member deactivation authentication and claims lifecycle (SEC-01).
 * 1. Checks if the member belongs to other active organizations (as owner or active member).
 * 2. If the user has other active memberships, switches custom claims to another active organization
 *    and preserves refresh tokens (so as not to break other memberships).
 * 3. If the user has NO other active memberships, clears organization custom claims ({ orgId: null, orgRole: null })
 *    while preserving unrelated claims (like platform roles), and revokes refresh tokens via Firebase Admin SDK.
 * 4. Explicitly throws on security operation failures so caller can handle partial failure.
 */
export async function handleMemberDeactivationAuth(
  db: admin.firestore.Firestore,
  userId: string | undefined,
  userEmail: string | undefined,
  deactivatedOrgId: string
): Promise<{ success: boolean; otherActiveOrgId?: string; tokensRevoked?: boolean }> {
  if (!userId) {
    return { success: true };
  }

  let otherActiveOrg: { orgId: string; role: AuthoritativeOrgRole } | null = null;
  const normalizedEmail = (userEmail || "").toLowerCase().trim();

  // A. Owned organizations other than deactivatedOrgId
  try {
    const ownedOrgSnap = await db
      .collection("organizations")
      .where("ownerId", "==", userId)
      .limit(5)
      .get();

    for (const doc of ownedOrgSnap.docs) {
      if (doc.id !== deactivatedOrgId) {
        otherActiveOrg = { orgId: doc.id, role: 'owner' };
        break;
      }
    }

    if (!otherActiveOrg && normalizedEmail) {
      const ownedByEmailSnap = await db
        .collection("organizations")
        .where("ownerEmail", "==", normalizedEmail)
        .limit(5)
        .get();

      for (const doc of ownedByEmailSnap.docs) {
        if (doc.id !== deactivatedOrgId) {
          otherActiveOrg = { orgId: doc.id, role: 'owner' };
          break;
        }
      }
    }
  } catch (err: any) {
    console.warn("⚠️ Error checking other owned organizations during deactivation:", err?.message);
  }

  // B. Active memberships in orgMembers other than deactivatedOrgId
  if (!otherActiveOrg) {
    try {
      const memberSnap = await db
        .collection("orgMembers")
        .where("userId", "==", userId)
        .where("status", "==", "active")
        .limit(5)
        .get();

      for (const doc of memberSnap.docs) {
        const d = doc.data();
        if (d.orgId !== deactivatedOrgId) {
          otherActiveOrg = { orgId: d.orgId, role: normalizeOrgRole(d.role) };
          break;
        }
      }

      if (!otherActiveOrg && normalizedEmail) {
        const memberByEmailSnap = await db
          .collection("orgMembers")
          .where("email", "==", normalizedEmail)
          .where("status", "==", "active")
          .limit(5)
          .get();

        for (const doc of memberByEmailSnap.docs) {
          const d = doc.data();
          if (d.orgId !== deactivatedOrgId) {
            otherActiveOrg = { orgId: d.orgId, role: normalizeOrgRole(d.role) };
            break;
          }
        }
      }
    } catch (err: any) {
      console.warn("⚠️ Error checking other active memberships during deactivation:", err?.message);
    }
  }

  // 2. Fetch current custom claims to preserve unrelated claims
  let existingClaims: Record<string, any> = {};
  try {
    if (typeof admin.auth().getUser === 'function') {
      const userRecord = await admin.auth().getUser(userId);
      existingClaims = userRecord.customClaims || {};
    }
  } catch (err: any) {
    // Graceful fallback for mock environments or missing user in Auth
  }

  // 3. Compute updated claims
  const updatedClaims: Record<string, any> = { ...existingClaims };
  let tokensRevoked = false;

  if (otherActiveOrg) {
    // If claims were bound to the deactivated org or unset, switch to other active org
    if (updatedClaims.orgId === deactivatedOrgId || !updatedClaims.orgId) {
      updatedClaims.orgId = otherActiveOrg.orgId;
      updatedClaims.orgRole = otherActiveOrg.role;
      updatedClaims.isOwner = otherActiveOrg.role === 'owner';
    }
    // Do not revoke refresh tokens: preserves valid active session in other org
  } else {
    // No other active organizations: clear organization-scoped claims
    updatedClaims.orgId = null;
    updatedClaims.orgRole = null;
    updatedClaims.isOwner = false;

    // Revoke refresh tokens to invalidate current session
    if (typeof admin.auth().revokeRefreshTokens === 'function') {
      try {
        await admin.auth().revokeRefreshTokens(userId);
        tokensRevoked = true;
      } catch (revErr: any) {
        console.warn("⚠️ Error revoking refresh tokens:", revErr?.message);
        throw revErr;
      }
    }
  }

  // 4. Update custom claims via Firebase Admin SDK
  if (typeof admin.auth().setCustomUserClaims === 'function') {
    await admin.auth().setCustomUserClaims(userId, updatedClaims);
  }

  return { success: true, otherActiveOrgId: otherActiveOrg?.orgId, tokensRevoked };
}


