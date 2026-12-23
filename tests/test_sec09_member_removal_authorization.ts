/**
 * EchoNote SEC-09 Step 2: Member Removal Authorization Alignment Regression Test Suite
 *
 * Verifies Policy Alignment across Frontend and Firestore Security Rules:
 *
 * 1. Firestore Rule Invariants:
 *    - Owner can delete non-owner membership (admin, commenter, viewer) [ALLOWED]
 *    - Admin can delete non-owner membership (admin, commenter, viewer) [ALLOWED]
 *    - Legacy editor retains admin-equivalent permission to delete non-owner membership [ALLOWED]
 *    - Admin/editor cannot delete owner membership [DENIED]
 *    - Project owner cannot delete owner membership [DENIED]
 *    - Supervisory admin cannot delete owner membership [DENIED]
 *    - Platform admin retains explicit override to delete owner membership [ALLOWED]
 *    - Non-owner self-removal remains permitted [ALLOWED]
 *    - Owner self-removal is denied [DENIED]
 *    - Viewer and commenter remain denied from deleting any other member [DENIED]
 *    - Cross-tenant and unrelated callers remain denied [DENIED]
 *    - Static AST / textual integrity of firestore.rules
 *
 * 2. Frontend Invariants (CollaborationDashboard.tsx):
 *    - Role guard: Owner and Admin can initiate removal [ALLOWED]
 *    - Role guard: Viewers and Commenters are blocked with error toast [DENIED]
 *    - Legacy editor role normalizes to admin via normalizeProjectRole()
 *    - Target owner protection: Removal blocked if target role is owner or creator [DENIED]
 *    - Remove button: Visible to owners and admins for non-owner rows [VISIBLE]
 *    - Remove button: Hidden for owner rows regardless of caller role [HIDDEN]
 *    - Remove button: Hidden entirely for viewers and commenters [HIDDEN]
 *    - Self-removal guard: Attempting to remove own account blocked with guidance [DENIED]
 *    - Static source integrity of CollaborationDashboard.tsx
 */

import fs from 'fs';
import path from 'path';
import { normalizeProjectRole, TargetProjectRole, LegacyProjectRole } from '../types.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${message}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${message}`);
  }
}

// ============================================================================
// PART 1: FIRESTORE SECURITY RULES IN-MEMORY EVALUATION ENGINE
// ============================================================================

interface RuleAuth {
  uid: string;
  email?: string;
  email_verified?: boolean;
  token?: Record<string, any>;
}

interface RuleContext {
  auth: RuleAuth | null;
  platformAdmin?: boolean;
}

interface ProjectDoc {
  id: string;
  userId: string;
  ownerEmail?: string;
  organizationId?: string | null;
}

interface ProjectMemberDoc {
  projectId: string;
  userId: string;
  email: string;
  role: string;
}

class Sec09FirestoreRuleEvaluator {
  private projects = new Map<string, ProjectDoc>();
  private projectMembers = new Map<string, ProjectMemberDoc>();
  private orgAdmins = new Set<string>(); // "uid_orgId"

  constructor() {
    this.seedDatabase();
  }

  private seedDatabase() {
    // Project 1 (Standard Org Project)
    this.projects.set('proj_alpha', {
      id: 'proj_alpha',
      userId: 'user_owner_alpha',
      ownerEmail: 'owner@alpha.com',
      organizationId: 'org_alpha'
    });

    // Members in proj_alpha
    this.projectMembers.set('user_owner_alpha_proj_alpha', {
      projectId: 'proj_alpha',
      userId: 'user_owner_alpha',
      email: 'owner@alpha.com',
      role: 'owner'
    });

    this.projectMembers.set('user_admin_alpha_proj_alpha', {
      projectId: 'proj_alpha',
      userId: 'user_admin_alpha',
      email: 'admin@alpha.com',
      role: 'admin'
    });

    this.projectMembers.set('user_legacy_editor_proj_alpha', {
      projectId: 'proj_alpha',
      userId: 'user_legacy_editor',
      email: 'editor@alpha.com',
      role: 'editor'
    });

    this.projectMembers.set('user_commenter_proj_alpha', {
      projectId: 'proj_alpha',
      userId: 'user_commenter',
      email: 'commenter@alpha.com',
      role: 'commenter'
    });

    this.projectMembers.set('user_viewer_proj_alpha', {
      projectId: 'proj_alpha',
      userId: 'user_viewer',
      email: 'viewer@alpha.com',
      role: 'viewer'
    });

    // Org Supervisory Admin
    this.orgAdmins.add('user_org_supervisor_org_alpha');
  }

  private isAuthenticated(ctx: RuleContext): boolean {
    return ctx.auth !== null && typeof ctx.auth.uid === 'string' && ctx.auth.uid.length > 0;
  }

  private isAdmin(ctx: RuleContext): boolean {
    return this.isAuthenticated(ctx) && ctx.platformAdmin === true;
  }

  private isProjectSupervisoryAdmin(ctx: RuleContext, projectId: string): boolean {
    if (!this.isAuthenticated(ctx)) return false;
    const project = this.projects.get(projectId);
    if (!project || !project.organizationId) return false;
    return this.orgAdmins.has(`${ctx.auth!.uid}_${project.organizationId}`);
  }

  private canEditProjectContent(ctx: RuleContext, projectId: string): boolean {
    if (!this.isAuthenticated(ctx)) return false;
    if (this.isAdmin(ctx)) return true;
    if (this.isProjectSupervisoryAdmin(ctx, projectId)) return true;

    const project = this.projects.get(projectId);
    if (!project) return false;

    // Check project owner by project.userId
    if (project.userId === ctx.auth!.uid) return true;

    // Check projectMembers document
    const memberDoc = this.projectMembers.get(`${ctx.auth!.uid}_${projectId}`);
    if (memberDoc && ['owner', 'admin', 'editor'].includes(memberDoc.role)) {
      return true;
    }

    return false;
  }

  private canManageProjectMembers(ctx: RuleContext, projectId: string): boolean {
    return this.canEditProjectContent(ctx, projectId);
  }

  /**
   * Evaluates the SEC-09 updated delete rule on /projectMembers/{memberId}:
   *
   * allow delete: if isAuthenticated() && (
   *   isAdmin() ||
   *   (
   *     canManageProjectMembers(resource.data.projectId) &&
   *     resource.data.role != 'owner'
   *   ) ||
   *   (resource.data.userId == request.auth.uid && resource.data.role != 'owner')
   * );
   */
  public evaluateDeleteProjectMember(
    ctx: RuleContext,
    targetMemberDoc: ProjectMemberDoc
  ): { allowed: boolean; reason: string } {
    if (!this.isAuthenticated(ctx)) {
      return { allowed: false, reason: "Unauthenticated callers are strictly denied." };
    }

    // Platform admin override
    if (this.isAdmin(ctx)) {
      return { allowed: true, reason: "Platform administrator override." };
    }

    const isTargetOwner = targetMemberDoc.role === 'owner';

    // Clause 2: Manager deletion (owner, admin, legacy editor, supervisory admin)
    const isManager = this.canManageProjectMembers(ctx, targetMemberDoc.projectId);
    if (isManager && !isTargetOwner) {
      return { allowed: true, reason: "Project manager deleted non-owner member." };
    }

    // Clause 3: Self-removal
    const isSelf = targetMemberDoc.userId === ctx.auth!.uid;
    if (isSelf && !isTargetOwner) {
      return { allowed: true, reason: "Non-owner member self-removal permitted." };
    }

    if (isTargetOwner) {
      return { allowed: false, reason: "Permission Denied: Target member has role 'owner' and cannot be deleted via client SDK." };
    }

    return { allowed: false, reason: "Permission Denied: Caller lacks member-management or self-removal authority." };
  }

  /**
   * Evaluates the SEC-07 updated update rule on /projectMembers/{memberId}:
   *
   * allow update: if isAuthenticated() &&
   *   isValidId(memberId) &&
   *   isValidProjectMember(request.resource.data) &&
   *   request.resource.data.userId == resource.data.userId &&
   *   request.resource.data.projectId == resource.data.projectId &&
   *   !request.resource.data.diff(resource.data).affectedKeys().hasAny(['userId', 'projectId', 'id', 'organizationId']) &&
   *   (
   *     // Case 1: Role/metadata updates by project authority (owner/admin/orgSupervisor/platformAdmin)
   *     (
   *       canManageProjectMembers(resource.data.projectId) &&
   *       (resource.data.userId != request.auth.uid || isAdmin()) &&
   *       (isAdmin() || resource.data.role != 'owner') &&
   *       request.resource.data.role != 'owner' &&
   *       request.resource.data.diff(resource.data).affectedKeys().hasOnly(['role', 'displayName', 'email', 'lastActive', 'joinedAt'])
   *     ) ||
   *     // Case 2: Self-update of non-role fields only (displayName, email, lastActive)
   *     (
   *       resource.data.userId == request.auth.uid &&
   *       request.resource.data.role == resource.data.role &&
   *       request.resource.data.diff(resource.data).affectedKeys().hasOnly(['displayName', 'email', 'lastActive'])
   *     )
   *   );
   */
  public evaluateUpdateProjectMember(
    ctx: RuleContext,
    targetMemberDoc: ProjectMemberDoc,
    incomingData: Partial<ProjectMemberDoc> & { [key: string]: any }
  ): { allowed: boolean; reason: string } {
    if (!this.isAuthenticated(ctx)) {
      return { allowed: false, reason: "Unauthenticated callers are strictly denied." };
    }

    const callerUid = ctx.auth!.uid;
    const isPlatformAdmin = this.isAdmin(ctx);

    // Validate immutable identifiers (userId, projectId, id, organizationId)
    if (incomingData.userId && incomingData.userId !== targetMemberDoc.userId) {
      return { allowed: false, reason: "Immutability violation: userId cannot be changed." };
    }
    if (incomingData.projectId && incomingData.projectId !== targetMemberDoc.projectId) {
      return { allowed: false, reason: "Immutability violation: projectId cannot be changed." };
    }
    if (incomingData.organizationId !== undefined) {
      return { allowed: false, reason: "Immutability violation: organizationId cannot be changed." };
    }

    // Determine affected keys
    const diffKeys: string[] = [];
    for (const key of Object.keys(incomingData)) {
      if (incomingData[key] !== (targetMemberDoc as any)[key]) {
        diffKeys.push(key);
      }
    }

    const isTargetOwner = targetMemberDoc.role === 'owner';
    const isSelf = targetMemberDoc.userId === callerUid;
    const isManager = this.canManageProjectMembers(ctx, targetMemberDoc.projectId);

    // Case 1: Privileged update branch (owner, admin, legacy editor, supervisory admin, platform admin)
    const canRunCase1 = isManager && (isSelf === false || isPlatformAdmin);
    if (canRunCase1) {
      // SEC-07: Project admins/editors cannot demote or modify an existing owner
      if (isTargetOwner && !isPlatformAdmin) {
        return { allowed: false, reason: "Permission Denied: Existing project owner cannot be demoted or modified through privileged branch." };
      }

      // Narrowed owner-promotion restriction (SEC-07 Step 1.3.1 / 1.3.2):
      // ((isAdmin() && request.resource.data.role == resource.data.role) || request.resource.data.role != 'owner')
      const targetRole = incomingData.role ?? targetMemberDoc.role;
      const allowsOwnerRole = (isPlatformAdmin && targetRole === targetMemberDoc.role) || targetRole !== 'owner';
      if (!allowsOwnerRole) {
        return { allowed: false, reason: "Permission Denied: Cannot grant 'owner' status via client update." };
      }

      // Check allowed fields: role, displayName, email, lastActive, joinedAt
      const allowedCase1Keys = ['role', 'displayName', 'email', 'lastActive', 'joinedAt'];
      const invalidCase1Keys = diffKeys.filter(k => !allowedCase1Keys.includes(k));
      if (invalidCase1Keys.length > 0) {
        return { allowed: false, reason: `Invalid fields in privileged update: ${invalidCase1Keys.join(', ')}` };
      }

      return { allowed: true, reason: "Authorized privileged member update." };
    }

    // Case 2: Self-update branch
    if (isSelf) {
      // Role must remain strictly unchanged
      if (incomingData.role && incomingData.role !== targetMemberDoc.role) {
        return { allowed: false, reason: "Permission Denied: Cannot self-modify role via self-update branch." };
      }

      // Check allowed fields: displayName, email, lastActive
      const allowedCase2Keys = ['displayName', 'email', 'lastActive'];
      const invalidCase2Keys = diffKeys.filter(k => !allowedCase2Keys.includes(k));
      if (invalidCase2Keys.length > 0) {
        return { allowed: false, reason: `Invalid fields in self-update: ${invalidCase2Keys.join(', ')}` };
      }

      return { allowed: true, reason: "Authorized self-update of profile metadata." };
    }

    return { allowed: false, reason: "Permission Denied: Caller lacks authority to update member." };
  }
}

// ============================================================================
// PART 2: FRONTEND LOGIC SIMULATOR
// ============================================================================

interface SimulatedMember {
  uid: string;
  email: string;
  role: string;
  displayName?: string;
}

interface SimulatedActiveProject {
  id: string;
  name: string;
  userId: string;
  ownerEmail?: string;
}

class Sec09FrontendSimulator {
  /**
   * Replicates handleRemoveMember from components/CollaborationDashboard.tsx
   */
  public static handleRemoveMember(
    userRole: string,
    currentUser: { uid: string; email: string },
    activeProject: SimulatedActiveProject,
    members: SimulatedMember[],
    targetUid: string,
    targetEmail: string,
    targetName: string
  ): { allowed: boolean; errorToast?: string; successToast?: string } {
    // 1. Role guard: only owner and admin permitted
    if (userRole !== 'owner' && userRole !== 'admin') {
      return { allowed: false, errorToast: "Only Project Owners and Admins can remove team members." };
    }

    // 2. Self-removal guard
    if (targetEmail.toLowerCase() === currentUser.email.toLowerCase()) {
      return { allowed: false, errorToast: "You cannot remove yourself. To leave, please manage subscriptions." };
    }

    // 3. Resolve target member and evaluate owner protection
    const targetMember = members.find(m => (m.uid && m.uid === targetUid) || (m.email && m.email.toLowerCase() === targetEmail.toLowerCase()));
    const isTargetOwner = 
      (targetMember?.role ? normalizeProjectRole(targetMember.role) : undefined) === 'owner' ||
      targetMember?.role === 'owner' ||
      (Boolean(activeProject?.userId) && targetUid === activeProject.userId) ||
      (Boolean(activeProject?.ownerEmail) && targetEmail.toLowerCase() === activeProject.ownerEmail.toLowerCase());

    if (isTargetOwner) {
      return { allowed: false, errorToast: "Project Owners cannot be removed." };
    }

    // Simulated successful deletion
    return { allowed: true, successToast: `${targetName || targetEmail} has been removed.` };
  }

  /**
   * Replicates remove button visibility condition:
   * (userRole === 'owner' || userRole === 'admin') && !isTargetOwner
   */
  public static isRemoveButtonVisible(
    userRole: string,
    activeProject: SimulatedActiveProject,
    member: SimulatedMember
  ): boolean {
    const isTargetOwner = 
      (member.role ? normalizeProjectRole(member.role) : undefined) === 'owner' ||
      member.role === 'owner' ||
      (Boolean(activeProject?.userId) && member.uid === activeProject.userId) ||
      (Boolean(activeProject?.ownerEmail) && member.email?.toLowerCase() === activeProject.ownerEmail.toLowerCase());

    return (userRole === 'owner' || userRole === 'admin') && !isTargetOwner;
  }
}

// ============================================================================
// MAIN TEST RUNNER
// ============================================================================

async function runSec09Tests() {
  console.log('🧪 Starting EchoNote SEC-09: Member Removal Authorization Test Suite...\n');

  const evaluator = new Sec09FirestoreRuleEvaluator();

  // Test Contexts
  const ctxOwner: RuleContext = { auth: { uid: 'user_owner_alpha', email: 'owner@alpha.com' } };
  const ctxAdmin: RuleContext = { auth: { uid: 'user_admin_alpha', email: 'admin@alpha.com' } };
  const ctxEditor: RuleContext = { auth: { uid: 'user_legacy_editor', email: 'editor@alpha.com' } };
  const ctxSupervisor: RuleContext = { auth: { uid: 'user_org_supervisor', email: 'supervisor@alpha.com' } };
  const ctxPlatformAdmin: RuleContext = { auth: { uid: 'user_platform_admin', email: 'admin@platform.com' }, platformAdmin: true };
  const ctxCommenter: RuleContext = { auth: { uid: 'user_commenter', email: 'commenter@alpha.com' } };
  const ctxViewer: RuleContext = { auth: { uid: 'user_viewer', email: 'viewer@alpha.com' } };
  const ctxCrossTenant: RuleContext = { auth: { uid: 'user_outsider', email: 'outsider@othercorp.com' } };
  const ctxAnon: RuleContext = { auth: null };

  // Target Members
  const targetOwner: ProjectMemberDoc = { projectId: 'proj_alpha', userId: 'user_owner_alpha', email: 'owner@alpha.com', role: 'owner' };
  const targetAdmin: ProjectMemberDoc = { projectId: 'proj_alpha', userId: 'user_admin_alpha', email: 'admin@alpha.com', role: 'admin' };
  const targetEditor: ProjectMemberDoc = { projectId: 'proj_alpha', userId: 'user_legacy_editor', email: 'editor@alpha.com', role: 'editor' };
  const targetCommenter: ProjectMemberDoc = { projectId: 'proj_alpha', userId: 'user_commenter', email: 'commenter@alpha.com', role: 'commenter' };
  const targetViewer: ProjectMemberDoc = { projectId: 'proj_alpha', userId: 'user_viewer', email: 'viewer@alpha.com', role: 'viewer' };

  console.log('--- GROUP 1: FIRESTORE SECURITY RULES EXECUTABLE INVARIANTS ---');

  // 1. Owner deleting non-owners
  {
    const rAdmin = evaluator.evaluateDeleteProjectMember(ctxOwner, targetAdmin);
    assert(rAdmin.allowed === true, 'Project Owner CAN delete Admin member');

    const rEditor = evaluator.evaluateDeleteProjectMember(ctxOwner, targetEditor);
    assert(rEditor.allowed === true, 'Project Owner CAN delete Legacy Editor member');

    const rViewer = evaluator.evaluateDeleteProjectMember(ctxOwner, targetViewer);
    assert(rViewer.allowed === true, 'Project Owner CAN delete Viewer member');
  }

  // 2. Admin deleting non-owners
  {
    const rAdmin = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetEditor);
    assert(rAdmin.allowed === true, 'Project Admin CAN delete Legacy Editor member');

    const rCommenter = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetCommenter);
    assert(rCommenter.allowed === true, 'Project Admin CAN delete Commenter member');

    const rViewer = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetViewer);
    assert(rViewer.allowed === true, 'Project Admin CAN delete Viewer member');
  }

  // 3. Legacy Editor deleting non-owners (retains admin-equivalent permission)
  {
    const rAdmin = evaluator.evaluateDeleteProjectMember(ctxEditor, targetAdmin);
    assert(rAdmin.allowed === true, 'Legacy Editor CAN delete Admin member (admin equivalence)');

    const rViewer = evaluator.evaluateDeleteProjectMember(ctxEditor, targetViewer);
    assert(rViewer.allowed === true, 'Legacy Editor CAN delete Viewer member (admin equivalence)');
  }

  // 4. Admin / Editor CANNOT delete Owner membership
  {
    const rAdmin = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetOwner);
    assert(rAdmin.allowed === false, 'Project Admin CANNOT delete Owner membership');

    const rEditor = evaluator.evaluateDeleteProjectMember(ctxEditor, targetOwner);
    assert(rEditor.allowed === false, 'Legacy Editor CANNOT delete Owner membership');
  }

  // 5. Project Owner CANNOT delete Owner membership directly via client SDK
  {
    const rOwner = evaluator.evaluateDeleteProjectMember(ctxOwner, targetOwner);
    assert(rOwner.allowed === false, 'Project Owner CANNOT delete Owner membership via client SDK');
  }

  // 6. Org Supervisory Admin CANNOT delete Owner membership via client SDK
  {
    const rSupervisor = evaluator.evaluateDeleteProjectMember(ctxSupervisor, targetOwner);
    assert(rSupervisor.allowed === false, 'Supervisory Admin CANNOT delete Owner membership via client SDK');
  }

  // 7. Platform Admin retains explicit override to delete Owner membership
  {
    const rPlatform = evaluator.evaluateDeleteProjectMember(ctxPlatformAdmin, targetOwner);
    assert(rPlatform.allowed === true, 'Platform Admin CAN delete Owner membership via isAdmin() override');
  }

  // 8. Self-removal invariants
  {
    // Non-owner self-removal permitted
    const rSelfAdmin = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetAdmin);
    assert(rSelfAdmin.allowed === true, 'Non-owner member (Admin) CAN remove self from project');

    const rSelfViewer = evaluator.evaluateDeleteProjectMember(ctxViewer, targetViewer);
    assert(rSelfViewer.allowed === true, 'Non-owner member (Viewer) CAN remove self from project');

    // Owner self-removal denied
    const rSelfOwner = evaluator.evaluateDeleteProjectMember(ctxOwner, targetOwner);
    assert(rSelfOwner.allowed === false, 'Owner member CANNOT self-remove from project');
  }

  // 9. Viewers and Commenters denied from deleting other members
  {
    const rViewerDelAdmin = evaluator.evaluateDeleteProjectMember(ctxViewer, targetAdmin);
    assert(rViewerDelAdmin.allowed === false, 'Viewer CANNOT delete Admin member');

    const rCommenterDelViewer = evaluator.evaluateDeleteProjectMember(ctxCommenter, targetViewer);
    assert(rCommenterDelViewer.allowed === false, 'Commenter CANNOT delete Viewer member');
  }

  // 10. Cross-tenant and unauthenticated callers denied
  {
    const rCross = evaluator.evaluateDeleteProjectMember(ctxCrossTenant, targetViewer);
    assert(rCross.allowed === false, 'Cross-tenant caller CANNOT delete member');

    const rAnon = evaluator.evaluateDeleteProjectMember(ctxAnon, targetViewer);
    assert(rAnon.allowed === false, 'Unauthenticated caller CANNOT delete member');
  }

  console.log('\n--- GROUP 1B: PROJECT OWNER DEMOTION & UPDATE PREVENTION (SEC-07) ---');

  // Scenario 1: A project admin cannot demote an existing owner to admin
  {
    const rAdminDemoteOwnerToAdmin = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetOwner, { role: 'admin' });
    assert(rAdminDemoteOwnerToAdmin.allowed === false, 'Project Admin CANNOT demote existing owner to admin');
  }

  // Scenario 2: A project admin cannot demote an existing owner to viewer or commenter
  {
    const rAdminDemoteOwnerToViewer = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetOwner, { role: 'viewer' });
    assert(rAdminDemoteOwnerToViewer.allowed === false, 'Project Admin CANNOT demote existing owner to viewer');

    const rAdminDemoteOwnerToCommenter = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetOwner, { role: 'commenter' });
    assert(rAdminDemoteOwnerToCommenter.allowed === false, 'Project Admin CANNOT demote existing owner to commenter');
  }

  // Scenario 3: A legacy editor cannot demote an existing owner
  {
    const rEditorDemoteOwnerToAdmin = evaluator.evaluateUpdateProjectMember(ctxEditor, targetOwner, { role: 'admin' });
    assert(rEditorDemoteOwnerToAdmin.allowed === false, 'Legacy Editor CANNOT demote existing owner to admin');

    const rEditorDemoteOwnerToViewer = evaluator.evaluateUpdateProjectMember(ctxEditor, targetOwner, { role: 'viewer' });
    assert(rEditorDemoteOwnerToViewer.allowed === false, 'Legacy Editor CANNOT demote existing owner to viewer');
  }

  // Scenario 4: A project admin cannot modify an existing owner's metadata through privileged branch
  {
    const rAdminModifyOwnerMeta = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetOwner, { displayName: 'Tampered Owner Name' });
    assert(rAdminModifyOwnerMeta.allowed === false, 'Project Admin CANNOT modify owner metadata through privileged branch');
  }

  // Scenario 5: The existing owner can still update permitted self-service metadata without changing role
  {
    const rOwnerSelfUpdateMeta = evaluator.evaluateUpdateProjectMember(ctxOwner, targetOwner, {
      displayName: 'Legitimate Owner Updated Name',
      lastActive: '2026-11-19T16:00:00Z'
    });
    assert(rOwnerSelfUpdateMeta.allowed === true, 'Existing Owner CAN update self-service metadata (displayName, lastActive)');
  }

  // Scenario 6: The owner cannot self-promote or self-demote through the self-update branch
  {
    const rOwnerSelfDemote = evaluator.evaluateUpdateProjectMember(ctxOwner, targetOwner, { role: 'viewer' });
    assert(rOwnerSelfDemote.allowed === false, 'Owner CANNOT self-demote role through self-update branch');

    const rOwnerSelfChangeRole = evaluator.evaluateUpdateProjectMember(ctxOwner, targetOwner, { role: 'admin' });
    assert(rOwnerSelfChangeRole.allowed === false, 'Owner CANNOT self-modify role to admin');
  }

  // Scenario 7: A platform admin retains the explicit override to demote or retain owner metadata, but cannot promote non-owner to owner
  {
    // 7.1 Platform admin can demote an existing owner to admin
    const rPlatformAdminDemote = evaluator.evaluateUpdateProjectMember(ctxPlatformAdmin, targetOwner, {
      role: 'admin',
      displayName: 'Platform Admin Demoted Owner'
    });
    assert(rPlatformAdminDemote.allowed === true, 'Platform Admin retains explicit override to demote owner');

    // 7.2 Platform admin can update permitted metadata on existing owner while retaining role owner
    const rPlatformAdminRetainOwner = evaluator.evaluateUpdateProjectMember(ctxPlatformAdmin, targetOwner, {
      role: 'owner',
      displayName: 'Platform Admin Managed Owner'
    });
    assert(rPlatformAdminRetainOwner.allowed === true, 'Platform Admin CAN update owner metadata while retaining owner role');

    // 7.3 Platform admin CANNOT promote a non-owner member to owner
    const rPlatformAdminPromoteNonOwner = evaluator.evaluateUpdateProjectMember(ctxPlatformAdmin, targetViewer, {
      role: 'owner'
    });
    assert(rPlatformAdminPromoteNonOwner.allowed === false, 'Platform Admin CANNOT promote non-owner member to owner');
  }

  // Scenario 8: Existing non-owner member role updates continue to work for authorized project administrators
  {
    const rAdminUpdateViewerToAdmin = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetViewer, { role: 'admin' });
    assert(rAdminUpdateViewerToAdmin.allowed === true, 'Project Admin CAN promote Viewer to Admin');

    const rAdminUpdateViewerToCommenter = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetViewer, { role: 'commenter' });
    assert(rAdminUpdateViewerToCommenter.allowed === true, 'Project Admin CAN update Viewer to Commenter');

    const rEditorUpdateViewerToCommenter = evaluator.evaluateUpdateProjectMember(ctxEditor, targetViewer, { role: 'commenter' });
    assert(rEditorUpdateViewerToCommenter.allowed === true, 'Legacy Editor CAN update Viewer to Commenter');
  }

  // Scenario 9: Unauthorized users remain denied
  {
    const rViewerUpdateAdmin = evaluator.evaluateUpdateProjectMember(ctxViewer, targetAdmin, { role: 'viewer' });
    assert(rViewerUpdateAdmin.allowed === false, 'Viewer CANNOT update Admin role');

    const rCommenterUpdateViewer = evaluator.evaluateUpdateProjectMember(ctxCommenter, targetViewer, { role: 'admin' });
    assert(rCommenterUpdateViewer.allowed === false, 'Commenter CANNOT update Viewer role');

    const rCrossTenantUpdate = evaluator.evaluateUpdateProjectMember(ctxCrossTenant, targetViewer, { role: 'admin' });
    assert(rCrossTenantUpdate.allowed === false, 'Cross-tenant caller CANNOT update member');

    const rAnonUpdate = evaluator.evaluateUpdateProjectMember(ctxAnon, targetViewer, { role: 'admin' });
    assert(rAnonUpdate.allowed === false, 'Unauthenticated caller CANNOT update member');
  }

  // Scenario 10: Existing project-member creation, update, and deletion protections continue to pass
  {
    // Admin cannot assign new role 'owner'
    const rAdminGrantOwner = evaluator.evaluateUpdateProjectMember(ctxAdmin, targetViewer, { role: 'owner' });
    assert(rAdminGrantOwner.allowed === false, 'Project Admin CANNOT grant new role "owner"');

    // Admin cannot delete owner member
    const rAdminDeleteOwner = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetOwner);
    assert(rAdminDeleteOwner.allowed === false, 'Project Admin CANNOT delete owner member');

    // Admin CAN delete viewer member
    const rAdminDeleteViewer = evaluator.evaluateDeleteProjectMember(ctxAdmin, targetViewer);
    assert(rAdminDeleteViewer.allowed === true, 'Project Admin CAN delete viewer member');
  }

  console.log('\n--- GROUP 2: FIRESTORE RULES STATIC SOURCE ASSERTIONS ---');

  const rulesContent = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');

  // Verify projectMembers delete rule contains the owner protection guard
  assert(
    rulesContent.includes("canManageProjectMembers(resource.data.projectId) &&"),
    "firestore.rules contains 'canManageProjectMembers(resource.data.projectId) &&'"
  );
  assert(
    rulesContent.includes("resource.data.role != 'owner'"),
    "firestore.rules contains 'resource.data.role != \\'owner\\'' guard on member deletion"
  );
  assert(
    rulesContent.includes("isAdmin()"),
    "firestore.rules preserves 'isAdmin()' operational override"
  );
  assert(
    rulesContent.includes("(resource.data.userId == request.auth.uid && resource.data.role != 'owner')"),
    "firestore.rules preserves non-owner self-removal guard"
  );

  // SEC-07: Verify projectMembers update rule contains owner protection guard against demotion
  assert(
    rulesContent.includes("(isAdmin() || resource.data.role != 'owner')"),
    "firestore.rules contains '(isAdmin() || resource.data.role != \\'owner\\')' guard on member update (SEC-07)"
  );
  assert(
    rulesContent.includes("request.resource.data.role != 'owner'"),
    "firestore.rules contains 'request.resource.data.role != \\'owner\\'' guard preventing promotion to owner"
  );

  console.log('\n--- GROUP 3: FRONTEND COLLABORATION DASHBOARD LOGIC INVARIANTS ---');

  const activeProject: SimulatedActiveProject = {
    id: 'proj_alpha',
    name: 'Alpha Project',
    userId: 'user_owner_alpha',
    ownerEmail: 'owner@alpha.com'
  };

  const membersList: SimulatedMember[] = [
    { uid: 'user_owner_alpha', email: 'owner@alpha.com', role: 'owner', displayName: 'Owner Alice' },
    { uid: 'user_admin_alpha', email: 'admin@alpha.com', role: 'admin', displayName: 'Admin Bob' },
    { uid: 'user_editor_alpha', email: 'editor@alpha.com', role: 'editor', displayName: 'Editor Charlie' },
    { uid: 'user_viewer_alpha', email: 'viewer@alpha.com', role: 'viewer', displayName: 'Viewer Dave' }
  ];

  // 1. Role Guard in handleRemoveMember
  {
    // Owner caller
    const resOwner = Sec09FrontendSimulator.handleRemoveMember(
      'owner',
      { uid: 'user_owner_alpha', email: 'owner@alpha.com' },
      activeProject,
      membersList,
      'user_admin_alpha',
      'admin@alpha.com',
      'Admin Bob'
    );
    assert(resOwner.allowed === true, 'UI Handler allows userRole == owner to remove member');

    // Admin caller
    const resAdmin = Sec09FrontendSimulator.handleRemoveMember(
      'admin',
      { uid: 'user_admin_alpha', email: 'admin@alpha.com' },
      activeProject,
      membersList,
      'user_viewer_alpha',
      'viewer@alpha.com',
      'Viewer Dave'
    );
    assert(resAdmin.allowed === true, 'UI Handler allows userRole == admin to remove member');

    // Viewer caller
    const resViewer = Sec09FrontendSimulator.handleRemoveMember(
      'viewer',
      { uid: 'user_viewer_alpha', email: 'viewer@alpha.com' },
      activeProject,
      membersList,
      'user_admin_alpha',
      'admin@alpha.com',
      'Admin Bob'
    );
    assert(
      resViewer.allowed === false && resViewer.errorToast === 'Only Project Owners and Admins can remove team members.',
      'UI Handler blocks viewer with appropriate error notification'
    );

    // Commenter caller
    const resCommenter = Sec09FrontendSimulator.handleRemoveMember(
      'commenter',
      { uid: 'user_commenter', email: 'commenter@alpha.com' },
      activeProject,
      membersList,
      'user_viewer_alpha',
      'viewer@alpha.com',
      'Viewer Dave'
    );
    assert(
      resCommenter.allowed === false && resCommenter.errorToast === 'Only Project Owners and Admins can remove team members.',
      'UI Handler blocks commenter with appropriate error notification'
    );
  }

  // 2. Legacy editor role normalization
  {
    assert(normalizeProjectRole('editor') === 'admin', "normalizeProjectRole('editor') resolves to 'admin'");
    assert(normalizeProjectRole('admin') === 'admin', "normalizeProjectRole('admin') resolves to 'admin'");
    assert(normalizeProjectRole('owner') === 'owner', "normalizeProjectRole('owner') resolves to 'owner'");
    assert(normalizeProjectRole('viewer') === 'viewer', "normalizeProjectRole('viewer') resolves to 'viewer'");
    assert(normalizeProjectRole('commenter') === 'commenter', "normalizeProjectRole('commenter') resolves to 'commenter'");
  }

  // 3. Target owner protection in handleRemoveMember
  {
    // Admin attempting to remove Project Owner
    const resAdminDelOwner = Sec09FrontendSimulator.handleRemoveMember(
      'admin',
      { uid: 'user_admin_alpha', email: 'admin@alpha.com' },
      activeProject,
      membersList,
      'user_owner_alpha',
      'owner@alpha.com',
      'Owner Alice'
    );
    assert(
      resAdminDelOwner.allowed === false && resAdminDelOwner.errorToast === 'Project Owners cannot be removed.',
      'UI Handler blocks admin attempting to remove Project Owner with error notification'
    );

    // Owner attempting to remove Project Owner
    const resOwnerDelOwner = Sec09FrontendSimulator.handleRemoveMember(
      'owner',
      { uid: 'user_other_owner', email: 'otherowner@alpha.com' },
      activeProject,
      membersList,
      'user_owner_alpha',
      'owner@alpha.com',
      'Owner Alice'
    );
    assert(
      resOwnerDelOwner.allowed === false && resOwnerDelOwner.errorToast === 'Project Owners cannot be removed.',
      'UI Handler blocks removal of project owner row even if caller has owner role'
    );

    // Admin attempting to remove project creator identified by activeProject.userId
    const resCreatorDel = Sec09FrontendSimulator.handleRemoveMember(
      'admin',
      { uid: 'user_admin_alpha', email: 'admin@alpha.com' },
      activeProject,
      membersList,
      activeProject.userId,
      'creator_different_email@alpha.com',
      'Creator User'
    );
    assert(
      resCreatorDel.allowed === false && resCreatorDel.errorToast === 'Project Owners cannot be removed.',
      'UI Handler identifies project creator by activeProject.userId and blocks removal'
    );
  }

  // 4. Self-removal guard preservation
  {
    const resSelf = Sec09FrontendSimulator.handleRemoveMember(
      'admin',
      { uid: 'user_admin_alpha', email: 'admin@alpha.com' },
      activeProject,
      membersList,
      'user_admin_alpha',
      'admin@alpha.com',
      'Admin Bob'
    );
    assert(
      resSelf.allowed === false && resSelf.errorToast === 'You cannot remove yourself. To leave, please manage subscriptions.',
      'UI Handler preserves self-removal protection guard'
    );
  }

  // 5. Remove button UI visibility
  {
    const ownerMember = membersList[0];
    const adminMember = membersList[1];
    const editorMember = membersList[2];
    const viewerMember = membersList[3];

    // For Owner caller:
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('owner', activeProject, adminMember) === true, 'Remove button visible to Owner for Admin row');
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('owner', activeProject, editorMember) === true, 'Remove button visible to Owner for Legacy Editor row');
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('owner', activeProject, viewerMember) === true, 'Remove button visible to Owner for Viewer row');
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('owner', activeProject, ownerMember) === false, 'Remove button HIDDEN to Owner for Owner row');

    // For Admin caller:
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('admin', activeProject, editorMember) === true, 'Remove button visible to Admin for Legacy Editor row');
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('admin', activeProject, viewerMember) === true, 'Remove button visible to Admin for Viewer row');
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('admin', activeProject, ownerMember) === false, 'Remove button HIDDEN to Admin for Owner row');

    // For Viewer / Commenter callers:
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('viewer', activeProject, viewerMember) === false, 'Remove button HIDDEN to Viewer on all rows');
    assert(Sec09FrontendSimulator.isRemoveButtonVisible('commenter', activeProject, viewerMember) === false, 'Remove button HIDDEN to Commenter on all rows');
  }

  console.log('\n--- GROUP 4: FRONTEND SOURCE STATIC INTEGRITY ASSERTIONS ---');

  const dashboardContent = fs.readFileSync(path.resolve('components/CollaborationDashboard.tsx'), 'utf8');

  assert(
    dashboardContent.includes("userRole !== 'owner' && userRole !== 'admin'"),
    "CollaborationDashboard.tsx checks 'userRole !== \\'owner\\' && userRole !== \\'admin\\'' in handleRemoveMember"
  );
  assert(
    dashboardContent.includes("Only Project Owners and Admins can remove team members."),
    "CollaborationDashboard.tsx displays 'Only Project Owners and Admins can remove team members.'"
  );
  assert(
    dashboardContent.includes("Project Owners cannot be removed."),
    "CollaborationDashboard.tsx displays 'Project Owners cannot be removed.'"
  );
  assert(
    dashboardContent.includes("You cannot remove yourself. To leave, please manage subscriptions."),
    "CollaborationDashboard.tsx preserves self-removal toast message"
  );
  assert(
    dashboardContent.includes("(userRole === 'owner' || userRole === 'admin') && !isTargetOwner"),
    "CollaborationDashboard.tsx JSX gates remove button with '(userRole === \\'owner\\' || userRole === \\'admin\\') && !isTargetOwner'"
  );

  console.log(`\n========================================`);
  console.log(`Total SEC-09 tests passed: ${passed}`);
  console.log(`Total SEC-09 tests failed: ${failed}`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runSec09Tests().catch((err) => {
  console.error('Unhandled test runner error in SEC-09 suite:', err);
  process.exit(1);
});

