/**
 * lib/templateProjectRoutes.ts
 *
 * Production Route Handler for Template-Based Project Creation:
 * POST /api/templates/:templateId/create-project
 *
 * Security & Tenant Boundary Enforcement (Phase 1, Step 1.2.5.2):
 * 1. Fail-closed Caller Account Verification:
 *    - Rejects closed or disabled accounts with HTTP 403 before any operations.
 * 2. Server-Authoritative Destination Organization Authorization:
 *    - Validates organizationId format (prevents path traversal / malformed input).
 *    - Verifies destination organization document exists in Firestore.
 *    - Authoritatively checks active membership and role in destination organization.
 *    - Enforces organization project-creation role policy (denies viewers / non-members).
 *    - Authoritatively evaluates organization Multi-Factor Authentication (MFA) policy.
 * 3. Strict Template Scope Authorization & Cross-Tenant Boundary Enforcement:
 *    - Explicit Template Scope Allowlist: Supported non-starter scopes are 'organization' and 'project'.
 *      Malformed, missing, or unrecognized scopes are strictly rejected with HTTP 400 before any writes.
 *    - Public Starter Templates: Allowed for personal workspaces and authorized destination organizations.
 *    - Organization Templates: Requires active management role ('owner', 'org_admin', 'team_manager') in source org;
 *      enforces that source organization strictly matches destination organization (prevents cross-org bleeding
 *      and personal workspace exfiltration). Viewers and regular members cannot instantiate org templates.
 *    - Project Templates: Authoritatively resolves source project access via resolveProjectAccess('VIEW') for
 *      every linked project template without creator bypass; validates tenant consistency between source and destination.
 *      Unlinked personal templates are strictly restricted to their original creator.
 * 4. Authoritative Role Mapping Validation:
 *    - Organization Projects: Validates every mapped user against authoritative organization membership records.
 *      Rejects foreign, deactivated, or unresolvable users (HTTP 400).
 *    - Personal Projects: Only the verified creator may be assigned tasks during project creation. External or
 *      unverified third-party user assignments are strictly rejected to prevent identity spoofing (HTTP 400).
 * 5. Atomicity & Zero-Mutation Safety:
 *    - All authorization, tenancy, and integrity checks execute strictly before any Firestore writes.
 *    - Project creation, member assignment, and canonical task writes (tasks) commit atomically in a batch.
 *    - Project activity logging is performed post-commit as a non-fatal audit record and is not part of the batch.
 *    - Denied requests commit zero writes across projects, projectMembers, tasks, and activities.
 */

import type express from "express";
import type admin from "firebase-admin";
import crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import {
  checkOrgAccess,
  resolveProjectAccess,
  evaluateOrgMfaPolicy,
  isSessionMfaVerified,
  createMfaForbiddenResponse,
  AuthenticatedRequest,
  AuthoritativeOrgRole
} from "../middleware/auth.ts";
import { validateProjectScheduleDates } from "./projectScheduling.ts";

// ============================================================================
// Canonical Starter Templates
// ============================================================================

export const STARTER_TEMPLATES: any[] = [
  {
    id: "starter_meeting_followup",
    name: "Meeting Follow-up & Action Tracking",
    description: "Structured workflow to capture meeting outcomes, review recorded decisions, assign action items with deadlines, and track execution to completion.",
    category: "meeting_followup",
    scope: "public",
    visibility: "public",
    version: 1,
    isStarter: true,
    phases: ["Review & Extraction", "Assignment & Prioritization", "Execution & Wrap-up"],
    rolePlaceholders: ["Meeting Facilitator", "Action Item Owner", "Project Lead"],
    tasks: [
      {
        id: "mf_1",
        title: "Review Meeting Summary & Key Decisions",
        description: "Inspect the automated meeting transcript, summary, and recorded decisions for consensus and accuracy.",
        phase: "Review & Extraction",
        priority: "high",
        rolePlaceholder: "Meeting Facilitator",
        startOffsetDays: 0,
        dueOffsetDays: 1,
        acceptanceCriteria: [
          "All decision records verified against transcript",
          "Key points and summary approved"
        ],
        prerequisiteTemplateItemIds: []
      },
      {
        id: "mf_2",
        title: "Assign Extracted Action Items & Estimate Timelines",
        description: "Map recorded meeting action items to owners and set clear start and due dates.",
        phase: "Assignment & Prioritization",
        priority: "high",
        rolePlaceholder: "Project Lead",
        startOffsetDays: 1,
        dueOffsetDays: 2,
        acceptanceCriteria: [
          "Every action item has an eligible assignee",
          "Deadlines established without dependency conflicts"
        ],
        prerequisiteTemplateItemIds: ["mf_1"]
      },
      {
        id: "mf_3",
        title: "Execute Immediate Follow-up Tasks",
        description: "Carry out high-priority operational action items agreed upon during the session.",
        phase: "Execution & Wrap-up",
        priority: "medium",
        rolePlaceholder: "Action Item Owner",
        startOffsetDays: 2,
        dueOffsetDays: 5,
        acceptanceCriteria: [
          "Core deliverables completed and verified",
          "Task progress marked in project workspace"
        ],
        prerequisiteTemplateItemIds: ["mf_2"]
      },
      {
        id: "mf_4",
        title: "Confirm Completion & Publish Status Report",
        description: "Verify all meeting outcomes are closed and generate status summary report.",
        phase: "Execution & Wrap-up",
        priority: "medium",
        rolePlaceholder: "Meeting Facilitator",
        startOffsetDays: 5,
        dueOffsetDays: 7,
        acceptanceCriteria: [
          "Zero outstanding blocker items remaining",
          "Summary shared with project stakeholders"
        ],
        prerequisiteTemplateItemIds: ["mf_3"]
      }
    ]
  },
  {
    id: "starter_feature_launch",
    name: "Product & Feature Launch",
    description: "End-to-end framework defining scope, milestones, implementation tasks, QA validation, and release readiness.",
    category: "feature_launch",
    scope: "public",
    visibility: "public",
    version: 1,
    isStarter: true,
    phases: ["Discovery & Scope", "Implementation", "Testing & QA", "Launch & Monitoring"],
    rolePlaceholders: ["Product Manager", "Lead Engineer", "QA Engineer"],
    tasks: [
      {
        id: "fl_1",
        title: "Define Feature Scope & Acceptance Criteria",
        description: "Document feature requirements, edge cases, and verifiable acceptance criteria.",
        phase: "Discovery & Scope",
        priority: "urgent",
        rolePlaceholder: "Product Manager",
        startOffsetDays: 0,
        dueOffsetDays: 3,
        acceptanceCriteria: [
          "PRD approved by engineering and product leads",
          "Design specs finalized"
        ],
        prerequisiteTemplateItemIds: []
      },
      {
        id: "fl_2",
        title: "Build Core Implementation & Unit Tests",
        description: "Implement core backend services, APIs, and frontend user interfaces.",
        phase: "Implementation",
        priority: "high",
        rolePlaceholder: "Lead Engineer",
        startOffsetDays: 3,
        dueOffsetDays: 10,
        acceptanceCriteria: [
          "Features fully implemented according to PRD",
          "Unit and integration tests passing"
        ],
        prerequisiteTemplateItemIds: ["fl_1"]
      },
      {
        id: "fl_3",
        title: "Comprehensive QA & Regression Verification",
        description: "Execute end-to-end user journeys, cross-browser tests, and verify system stability.",
        phase: "Testing & QA",
        priority: "high",
        rolePlaceholder: "QA Engineer",
        startOffsetDays: 10,
        dueOffsetDays: 14,
        acceptanceCriteria: [
          "Zero critical or blocking defects",
          "Performance and regression checks pass"
        ],
        prerequisiteTemplateItemIds: ["fl_2"]
      },
      {
        id: "fl_4",
        title: "Deployment & Release Readiness Review",
        description: "Perform staging validation, update release notes, and conduct final launch sign-off.",
        phase: "Launch & Monitoring",
        priority: "urgent",
        rolePlaceholder: "Product Manager",
        startOffsetDays: 14,
        dueOffsetDays: 16,
        acceptanceCriteria: [
          "Release notes published to workspace",
          "Launch sign-off confirmed by all stakeholders"
        ],
        prerequisiteTemplateItemIds: ["fl_3"]
      }
    ]
  },
  {
    id: "starter_weekly_review",
    name: "Weekly Project Review & Alignment",
    description: "Structured cadence to review completed work, inspect overdue or blocked tasks, evaluate upcoming deadlines, and track follow-ups.",
    category: "weekly_review",
    scope: "public",
    visibility: "public",
    version: 1,
    isStarter: true,
    phases: ["Progress Audit", "Blocker Resolution", "Next Week Commitments"],
    rolePlaceholders: ["Project Lead", "Team Member"],
    tasks: [
      {
        id: "wr_1",
        title: "Audit Completed Tasks & Recent Activity",
        description: "Review tasks closed over the past cycle and check recording notes for decisions.",
        phase: "Progress Audit",
        priority: "medium",
        rolePlaceholder: "Project Lead",
        startOffsetDays: 0,
        dueOffsetDays: 1,
        acceptanceCriteria: [
          "Completed work verified against commitments",
          "Meeting notes linked to progress"
        ],
        prerequisiteTemplateItemIds: []
      },
      {
        id: "wr_2",
        title: "Identify & Address Overdue and Blocked Tasks",
        description: "Triage tasks behind schedule, assess dependency issues, and adjust assignments.",
        phase: "Blocker Resolution",
        priority: "high",
        rolePlaceholder: "Project Lead",
        startOffsetDays: 1,
        dueOffsetDays: 2,
        acceptanceCriteria: [
          "All blocked items have documented recovery plans",
          "Deadline shifts evaluated via propagation preview"
        ],
        prerequisiteTemplateItemIds: ["wr_1"]
      },
      {
        id: "wr_3",
        title: "Plan Next Cycle Commitments & Deadlines",
        description: "Establish priorities and deadlines for the upcoming week's sprints.",
        phase: "Next Week Commitments",
        priority: "medium",
        rolePlaceholder: "Team Member",
        startOffsetDays: 2,
        dueOffsetDays: 4,
        acceptanceCriteria: [
          "Next cycle task backlog prioritized",
          "Team capacity confirmed"
        ],
        prerequisiteTemplateItemIds: ["wr_2"]
      }
    ]
  },
  {
    id: "starter_research_project",
    name: "Research & Feasibility Study",
    description: "Systematic investigation workflow from hypothesis and literature gathering to evidence synthesis and final report deliverable.",
    category: "research",
    scope: "public",
    visibility: "public",
    version: 1,
    isStarter: true,
    phases: ["Problem Framing", "Evidence Gathering", "Synthesis & Review", "Deliverable"],
    rolePlaceholders: ["Principal Researcher", "Research Analyst"],
    tasks: [
      {
        id: "rp_1",
        title: "Define Research Questions & Hypotheses",
        description: "Clearly articulate core research objectives, boundaries, and evaluation metrics.",
        phase: "Problem Framing",
        priority: "high",
        rolePlaceholder: "Principal Researcher",
        startOffsetDays: 0,
        dueOffsetDays: 3,
        acceptanceCriteria: [
          "Research scope document created",
          "Key inquiry questions formulated"
        ],
        prerequisiteTemplateItemIds: []
      },
      {
        id: "rp_2",
        title: "Collect Data, Literature, and Experimental Evidence",
        description: "Gather primary data, interview notes, and domain benchmarks into the project repository.",
        phase: "Evidence Gathering",
        priority: "medium",
        rolePlaceholder: "Research Analyst",
        startOffsetDays: 3,
        dueOffsetDays: 8,
        acceptanceCriteria: [
          "Evidence repository populated",
          "Data validation checks completed"
        ],
        prerequisiteTemplateItemIds: ["rp_1"]
      },
      {
        id: "rp_3",
        title: "Synthesize Findings & Document Conclusions",
        description: "Analyze raw data, draw empirical conclusions, and document key trade-offs.",
        phase: "Synthesis & Review",
        priority: "high",
        rolePlaceholder: "Principal Researcher",
        startOffsetDays: 8,
        dueOffsetDays: 12,
        acceptanceCriteria: [
          "Conclusions cross-checked with experimental evidence",
          "Peer review comments incorporated"
        ],
        prerequisiteTemplateItemIds: ["rp_2"]
      },
      {
        id: "rp_4",
        title: "Compile Final Report & Executive Presentation",
        description: "Prepare publication-ready report and presentation slides summarizing findings.",
        phase: "Deliverable",
        priority: "urgent",
        rolePlaceholder: "Principal Researcher",
        startOffsetDays: 12,
        dueOffsetDays: 15,
        acceptanceCriteria: [
          "Report exported in PPTX / XLSX formats",
          "Final readout presented to stakeholders"
        ],
        prerequisiteTemplateItemIds: ["rp_3"]
      }
    ]
  }
];

// ============================================================================
// Helper Utilities
// ============================================================================

export function addDaysUtc(baseDateString: string, daysOffset: number): string {
  const [yearStr, monthStr, dayStr] = baseDateString.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10) - 1; // 0-indexed
  const day = parseInt(dayStr, 10);
  const date = new Date(Date.UTC(year, month, day));
  date.setUTCDate(date.getUTCDate() + daysOffset);
  return date.toISOString().split('T')[0];
}

export function validateOrganizationIdFormat(orgId: string): boolean {
  if (typeof orgId !== 'string') return false;
  const trimmed = orgId.trim();
  if (!trimmed || trimmed.length > 128) return false;
  // Alphanumeric, underscores, hyphens only - strictly reject path traversal characters
  return /^[a-zA-Z0-9_-]+$/.test(trimmed);
}

// ============================================================================
// Handler Factory Interface
// ============================================================================

export interface TemplateProjectCreationHandlerDeps {
  db: admin.firestore.Firestore | any;
  starterTemplates?: any[];
  checkOrg?: typeof checkOrgAccess;
  resolveProject?: typeof resolveProjectAccess;
  evaluateMfa?: typeof evaluateOrgMfaPolicy;
  isMfaVerified?: typeof isSessionMfaVerified;
}

/**
 * Creates the production route handler for POST /api/templates/:templateId/create-project.
 */
export function createTemplateProjectCreationHandler(
  deps: TemplateProjectCreationHandlerDeps
): express.RequestHandler {
  const db = deps.db;
  const starters = deps.starterTemplates || STARTER_TEMPLATES;
  const checkOrgFn = deps.checkOrg || checkOrgAccess;
  const resolveProjectFn = deps.resolveProject || resolveProjectAccess;

  return async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const callerUid = req.user?.uid;
      const callerEmail = (req.user?.email || "").toLowerCase().trim();
      const creatorName = req.user?.displayName || req.user?.name || (callerEmail ? callerEmail.split('@')[0] : 'User');

      // 1. Authenticated User Extraction
      if (!callerUid) {
        return res.status(401).json({ error: "Unauthorized", message: "Authentication required." });
      }

      // 2. Caller Account Status Verification (fail-closed)
      try {
        const userDoc = await db.collection("users").doc(callerUid).get();
        if (userDoc.exists) {
          const uData = userDoc.data() || {};
          if (uData.accountStatus === 'closed' || uData.disabled === true) {
            return res.status(403).json({
              error: "Forbidden",
              message: "Caller account is disabled or closed."
            });
          }
        }
      } catch (err: any) {
        console.error("Account verification lookup error:", err?.message || err);
        return res.status(500).json({ error: "Internal Server Error", message: "Failed to verify account status." });
      }

      // 3. Request Parameters Extraction & Validation
      const { templateId } = req.params;
      if (!templateId || typeof templateId !== 'string' || !templateId.trim()) {
        return res.status(400).json({ error: "Bad Request", message: "Template ID is required." });
      }

      const {
        projectName,
        projectDescription = '',
        anchorDate,
        startDate: rawProjectStartDate,
        endDate: rawProjectEndDate,
        organizationId: rawOrgId = null,
        roleMappings = {}
      } = req.body || {};

      const projectScheduleValidation = validateProjectScheduleDates({
        startDate: rawProjectStartDate,
        endDate: rawProjectEndDate
      });
      if (!projectScheduleValidation.valid) {
        return res.status(400).json({ error: "Bad Request", message: projectScheduleValidation.error });
      }

      if (!projectName || typeof projectName !== 'string' || !projectName.trim()) {
        return res.status(400).json({ error: "Bad Request", message: "Project name is required." });
      }
      if (projectName.trim().length > 200) {
        return res.status(400).json({ error: "Bad Request", message: "Project name cannot exceed 200 characters." });
      }

      // Validate destination organization ID format if provided
      let destinationOrgId: string | null = null;
      if (rawOrgId !== null && rawOrgId !== undefined && String(rawOrgId).trim() !== '') {
        const trimmedOrgId = String(rawOrgId).trim();
        if (!validateOrganizationIdFormat(trimmedOrgId)) {
          return res.status(400).json({
            error: "Bad Request",
            message: `Invalid organizationId format: "${trimmedOrgId}". Must be 1-128 alphanumeric characters, underscores, or hyphens.`
          });
        }
        destinationOrgId = trimmedOrgId;
      }

      // Validate anchor date (defaults to UTC today YYYY-MM-DD)
      let resolvedAnchorDate = new Date().toISOString().split('T')[0];
      if (anchorDate && typeof anchorDate === 'string' && anchorDate.trim()) {
        const trimmedDate = anchorDate.trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
          return res.status(400).json({ error: "Bad Request", message: `Invalid anchorDate format: "${trimmedDate}". Expected YYYY-MM-DD.` });
        }
        const parsed = Date.parse(`${trimmedDate}T00:00:00.000Z`);
        if (isNaN(parsed)) {
          return res.status(400).json({ error: "Bad Request", message: `Invalid anchorDate value: "${trimmedDate}".` });
        }
        resolvedAnchorDate = trimmedDate;
      }

      // 4. Server-Authoritative Destination Organization Authorization
      let destOrgData: any = null;
      if (destinationOrgId) {
        const orgDocSnap = await db.collection("organizations").doc(destinationOrgId).get();
        if (!orgDocSnap.exists) {
          return res.status(404).json({ error: "Not Found", message: `Destination organization "${destinationOrgId}" not found.` });
        }
        destOrgData = orgDocSnap.data() || {};

        // Authoritatively check caller membership & project creation roles
        // Project creation requires active membership with an actionable role: owner, org_admin, team_manager, or member
        const orgAccess = await checkOrgFn(
          db,
          callerEmail,
          destinationOrgId,
          ["owner", "org_admin", "team_manager", "member"],
          req.user
        );

        if (orgAccess.mfaRequired) {
          return res.status(403).json(createMfaForbiddenResponse(
            orgAccess.mfaRequirement || "MFA_REQUIRED",
            orgAccess.mfaViolationReason || "Multi-Factor Authentication is required by destination organization policy.",
            req.user,
            orgAccess.mfaEnrolled,
            { organizationId: destinationOrgId }
          ));
        }

        if (!orgAccess.hasAccess) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Tenant isolation: Caller is not authorized to create projects in the destination organization."
          });
        }
      }

      // 5. Template Retrieval & Scope Authorization
      // Correction 1 (Step 1.2.5.2.2): Authoritative starter classification based on trusted provenance.
      // A template is ONLY a trusted starter if it originates from the canonical built-in starter list.
      // Firestore documents cannot become trusted starters via isStarter, starter_ prefix, or public scope.
      const trustedStarter = starters.find((t: any) => t && t.id === templateId.trim());
      let template: any = null;
      let isStarter = false;

      if (trustedStarter) {
        template = trustedStarter;
        isStarter = true;
      } else {
        const tDoc = await db.collection("taskTemplates").doc(templateId.trim()).get();
        if (tDoc.exists) {
          template = { id: tDoc.id, ...tDoc.data() };
          isStarter = false;
        }
      }

      if (!template) {
        return res.status(404).json({ error: "Not Found", message: `Template "${templateId.trim()}" not found.` });
      }

      // Enforce Template Scope Permissions
      if (!isStarter) {
        // Non-starter templates must strictly have scope 'organization' or 'project'.
        // Public scope, missing scope, null, or malformed scope on a non-starter is strictly rejected with HTTP 400.
        if (!template.scope || typeof template.scope !== 'string' || !['organization', 'project'].includes(template.scope)) {
          return res.status(400).json({
            error: "Bad Request",
            message: `Unsupported or invalid template scope: "${template.scope}". Non-starter templates must have scope 'organization' or 'project'.`
          });
        }

        if (template.scope === 'organization') {
          // Organization-scoped template
          const templateOrgId = template.organizationId ? String(template.organizationId).trim() : null;
          if (!templateOrgId) {
            return res.status(400).json({ error: "Bad Request", message: "Corrupted template: Organization-scoped template is missing an organizationId." });
          }

          // Corrections 3 & 4: Prevent viewer & non-manager privilege escalation.
          // Instantiating an organization template requires an authorized management role:
          // 'owner', 'org_admin', or 'team_manager'. Viewers and regular members cannot instantiate org templates.
          const tplOrgAccess = await checkOrgFn(
            db,
            callerEmail,
            templateOrgId,
            ["owner", "org_admin", "team_manager"],
            req.user
          );

          if (tplOrgAccess.mfaRequired) {
            return res.status(403).json(createMfaForbiddenResponse(
              tplOrgAccess.mfaRequirement || "MFA_REQUIRED",
              tplOrgAccess.mfaViolationReason || "MFA required to access organization template.",
              req.user,
              tplOrgAccess.mfaEnrolled,
              { organizationId: templateOrgId }
            ));
          }

          if (!tplOrgAccess.hasAccess) {
            return res.status(403).json({
              error: "Forbidden",
              message: "Access denied: Instantiating an organization-scoped template requires an organization manager or administrator role ('owner', 'org_admin', or 'team_manager')."
            });
          }

          // Enforce Destination Organization Consistency (Prevent cross-org template bleeding)
          if (!destinationOrgId) {
            return res.status(403).json({
              error: "Forbidden",
              message: "Tenant isolation: Organization-scoped templates cannot be exported or instantiated into personal workspaces."
            });
          }

          if (destinationOrgId !== templateOrgId) {
            return res.status(403).json({
              error: "Forbidden",
              message: `Tenant isolation: Cannot instantiate template belonging to organization "${templateOrgId}" into organization "${destinationOrgId}".`
            });
          }
        } else if (template.scope === 'project') {
          // Correction 2: Enforce source-project access for every project template.
          // Historical creator status does NOT grant permanent authorization.
          if (template.projectId) {
            const projAccess = await resolveProjectFn(
              db,
              req.user,
              template.projectId,
              { requiredPermission: 'VIEW' }
            );

            if (!projAccess.hasAccess) {
              if (projAccess.notFound) {
                return res.status(404).json({
                  error: "Not Found",
                  message: `Source project "${template.projectId}" not found.`
                });
              }
              return res.status(403).json({
                error: "Forbidden",
                message: `Access denied to source project template: Caller lacks access to source project "${template.projectId}".`
              });
            }

            // Step 1.2.5.2.3: Linked Template Organization-Metadata Integrity
            // 1. Normalize template's declared organizationId consistently:
            // A missing, null, or empty association represents personal workspace (null).
            // Malformed values must be rejected rather than silently treated as null.
            let templateOrgId: string | null = null;
            if (template.organizationId !== null && template.organizationId !== undefined && template.organizationId !== '') {
              if (typeof template.organizationId !== 'string' || !validateOrganizationIdFormat(template.organizationId)) {
                return res.status(400).json({
                  error: "Bad Request",
                  message: `Invalid template organizationId format: "${template.organizationId}".`
                });
              }
              templateOrgId = template.organizationId.trim();
            }

            // 2. Validate and derive authoritative source organization ID from resolved source project (Step 1.2.5.2.4)
            // Inspect actual resolveProjectAccess return contract: projAccess.organizationId and projAccess.project?.organizationId
            const normalizeSourceOrgId = (raw: any, sourceName: string): { valid: boolean; orgId: string | null; error?: string } => {
              if (raw === null || raw === undefined) {
                return { valid: true, orgId: null };
              }
              if (typeof raw === 'string') {
                const trimmed = raw.trim();
                if (trimmed === '') {
                  return { valid: true, orgId: null };
                }
                if (!validateOrganizationIdFormat(trimmed)) {
                  return {
                    valid: false,
                    orgId: null,
                    error: `Invalid source project organizationId format in ${sourceName}: "${raw}".`
                  };
                }
                return { valid: true, orgId: trimmed };
              }
              return {
                valid: false,
                orgId: null,
                error: `Invalid source project organizationId type in ${sourceName}: expected string or null, received ${typeof raw}.`
              };
            };

            const accessOrgRes = normalizeSourceOrgId(projAccess.organizationId, "resolver result");
            if (!accessOrgRes.valid) {
              return res.status(400).json({ error: "Bad Request", message: accessOrgRes.error });
            }

            const projectDocOrgRes = normalizeSourceOrgId(projAccess.project?.organizationId, "project document");
            if (!projectDocOrgRes.valid) {
              return res.status(400).json({ error: "Bad Request", message: projectDocOrgRes.error });
            }

            // If both are available and non-null, reject conflicting values
            if (accessOrgRes.orgId !== null && projectDocOrgRes.orgId !== null && accessOrgRes.orgId !== projectDocOrgRes.orgId) {
              return res.status(400).json({
                error: "Bad Request",
                message: `Conflicting organization associations in source project resolution: resolver organizationId "${accessOrgRes.orgId}" does not match project document organizationId "${projectDocOrgRes.orgId}".`
              });
            }

            const sourceProjOrgId: string | null = accessOrgRes.orgId !== null ? accessOrgRes.orgId : projectDocOrgRes.orgId;

            // 3. Require template declared organization metadata to match source project authoritative organization
            if (templateOrgId !== sourceProjOrgId) {
              return res.status(403).json({
                error: "Forbidden",
                message: `Tenant isolation: Template declared organization "${templateOrgId || 'personal'}" does not match source project organization "${sourceProjOrgId || 'personal'}".`
              });
            }

            // 4. Preserve existing destination-tenant check
            if (destinationOrgId) {
              if (!sourceProjOrgId || sourceProjOrgId !== destinationOrgId) {
                return res.status(403).json({
                  error: "Forbidden",
                  message: `Tenant isolation: Source project belongs to organization "${sourceProjOrgId || 'personal'}", which conflicts with destination organization "${destinationOrgId}".`
                });
              }
            } else {
              // Creating in personal workspace: source project CANNOT belong to an enterprise organization
              if (sourceProjOrgId) {
                return res.status(403).json({
                  error: "Forbidden",
                  message: `Tenant isolation: Project-scoped templates from enterprise organization "${sourceProjOrgId}" cannot be exported or instantiated into personal workspaces.`
                });
              }
            }
          } else {
            // Unlinked project template (no projectId)
            // Correction 2 (Step 1.2.5.2.2): Enforce the relationship between project scope, source project, and organization.
            const templateOrgId = template.organizationId ? String(template.organizationId).trim() : null;

            if (templateOrgId) {
              // A project-scoped template with an organization association but no valid source project must fail closed.
              if (!destinationOrgId) {
                return res.status(403).json({
                  error: "Forbidden",
                  message: `Tenant isolation: Organization-associated template cannot be exported or instantiated into personal workspaces.`
                });
              }
              if (destinationOrgId !== templateOrgId) {
                return res.status(403).json({
                  error: "Forbidden",
                  message: `Tenant isolation: Cannot instantiate template belonging to organization "${templateOrgId}" into organization "${destinationOrgId}".`
                });
              }
              // Even within its own organization, an unlinked project-scoped template has no verifiable source project
              // and must fail closed.
              return res.status(403).json({
                error: "Forbidden",
                message: `Access denied: Project-scoped template associated with organization "${templateOrgId}" has no source project and cannot be verified.`
              });
            }

            // Unlinked personal template: must have no organization association and caller must be creator
            if (template.createdBy !== callerUid) {
              return res.status(403).json({
                error: "Forbidden",
                message: "Access denied to private template."
              });
            }
          }
        }
      }

      // Validate template tasks presence
      const templateTasks: any[] = Array.isArray(template.tasks) ? template.tasks : [];
      if (templateTasks.length === 0) {
        return res.status(400).json({ error: "Bad Request", message: "The selected template has no task definitions to instantiate." });
      }

      // Check atomic write boundary limit (<= 500 operations)
      // Writes: 1 project + 1 projectMember + numTasks (canonical tasks only)
      const FIRESTORE_MAX_BATCH_WRITES = 500;
      const MAX_ATOMIC_TEMPLATE_TASKS = FIRESTORE_MAX_BATCH_WRITES - 2;
      const totalWrites = 2 + templateTasks.length;
      if (totalWrites > FIRESTORE_MAX_BATCH_WRITES) {
        return res.status(400).json({
          error: "Bad Request",
          message: `Template exceeds atomic creation limit (contains ${templateTasks.length} tasks). Max allowed tasks is ${MAX_ATOMIC_TEMPLATE_TASKS}.`
        });
      }

      // 6. Role Mapping Validation (Authoritative membership verification)
      const validatedRoleMappings: Record<string, { email: string; name: string; userId: string }> = {};

      if (roleMappings && typeof roleMappings === 'object') {
        for (const [placeholder, mapping] of Object.entries(roleMappings)) {
          if (!mapping || typeof mapping !== 'object') continue;
          const mappedEmail = typeof (mapping as any).email === 'string' ? (mapping as any).email.trim().toLowerCase() : '';
          const mappedUserId = typeof (mapping as any).userId === 'string' ? (mapping as any).userId.trim() : '';

          if (!mappedEmail && !mappedUserId) continue;

          if (destinationOrgId) {
            // Mapped user MUST belong to the destination organization
            let isMemberValid = false;
            let authoritativeName = (mapping as any).name || (mappedEmail ? mappedEmail.split('@')[0] : 'Member');
            let authoritativeUserId = mappedUserId;
            let authoritativeEmail = mappedEmail;

            // Check if mapped user is the organization owner
            if (destOrgData) {
              if (
                (mappedUserId && destOrgData.ownerId === mappedUserId) ||
                (mappedEmail && destOrgData.ownerEmail && destOrgData.ownerEmail.toLowerCase() === mappedEmail)
              ) {
                isMemberValid = true;
                authoritativeName = destOrgData.ownerName || authoritativeName;
                authoritativeUserId = destOrgData.ownerId || authoritativeUserId;
                authoritativeEmail = destOrgData.ownerEmail || authoritativeEmail;
              }
            }

            // Check orgMembers collection for active membership
            if (!isMemberValid) {
              if (mappedUserId) {
                const uSnap = await db.collection("orgMembers")
                  .where("orgId", "==", destinationOrgId)
                  .where("userId", "==", mappedUserId)
                  .where("status", "==", "active")
                  .limit(1)
                  .get();
                if (!uSnap.empty) {
                  isMemberValid = true;
                  const mData = uSnap.docs[0].data();
                  authoritativeName = mData.displayName || mData.name || authoritativeName;
                  authoritativeEmail = mData.email || authoritativeEmail;
                  authoritativeUserId = mData.userId || authoritativeUserId;
                }
              }

              if (!isMemberValid && mappedEmail) {
                const eSnap = await db.collection("orgMembers")
                  .where("orgId", "==", destinationOrgId)
                  .where("email", "==", mappedEmail)
                  .where("status", "==", "active")
                  .limit(1)
                  .get();
                if (!eSnap.empty) {
                  isMemberValid = true;
                  const mData = eSnap.docs[0].data();
                  authoritativeName = mData.displayName || mData.name || authoritativeName;
                  authoritativeEmail = mData.email || authoritativeEmail;
                  authoritativeUserId = mData.userId || authoritativeUserId;
                }
              }
            }

            if (!isMemberValid) {
              return res.status(400).json({
                error: "Bad Request",
                message: `Role mapping error: User "${mappedEmail || mappedUserId}" is not an active member of organization "${destinationOrgId}".`
              });
            }

            validatedRoleMappings[placeholder] = {
              email: authoritativeEmail,
              name: authoritativeName,
              userId: authoritativeUserId
            };
          } else {
            // Correction 3 (Step 1.2.5.2.2): Personal-workspace role mapping policy
            // In personal workspaces, tasks can only be assigned to the project creator (the caller).
            // Contradictory, third-party, or unverified identity mappings must return HTTP 400 Bad Request.
            let isCreatorValid = false;

            if (mappedUserId && mappedEmail) {
              // Both supplied: BOTH must match the authenticated caller
              isCreatorValid = (mappedUserId === callerUid && mappedEmail === callerEmail);
            } else if (mappedUserId) {
              // Only UID supplied: must match the authenticated caller UID
              isCreatorValid = (mappedUserId === callerUid);
            } else if (mappedEmail) {
              // Only email supplied: must match the authenticated caller email
              isCreatorValid = (mappedEmail === callerEmail);
            }

            if (!isCreatorValid) {
              return res.status(400).json({
                error: "Bad Request",
                message: `Role mapping error: In personal workspaces, tasks can only be assigned to the project creator ("${callerEmail}"). Contradictory, third-party, or unverified identity ("${mappedEmail || mappedUserId}") is not permitted.`
              });
            }

            validatedRoleMappings[placeholder] = {
              email: callerEmail,
              name: creatorName,
              userId: callerUid
            };
          }
        }
      }

      // 7. Atomic Entity Generation
      const newProjectId = `proj_${crypto.randomUUID()}`;
      const nowIso = new Date().toISOString();

      const newProjectData: any = {
        id: newProjectId,
        name: projectName.trim(),
        description: typeof projectDescription === 'string' ? projectDescription.trim() : '',
        userId: callerUid,
        createdBy: callerUid,
        ownerEmail: req.user.email || '',
        ownerName: creatorName,
        isDefault: false,
        organizationId: destinationOrgId,
        ...(projectScheduleValidation.startDate ? { startDate: projectScheduleValidation.startDate } : {}),
        ...(projectScheduleValidation.endDate ? { endDate: projectScheduleValidation.endDate } : {}),
        templateId: template.id,
        templateName: template.name,
        members: [],
        createdAt: nowIso,
        updatedAt: nowIso
      };

      const newMemberData = {
        id: `${callerUid}_${newProjectId}`,
        projectId: newProjectId,
        userId: callerUid,
        role: 'admin',
        email: req.user.email || '',
        displayName: creatorName,
        joinedAt: nowIso
      };

      // Generate task ID map
      const idMap = new Map<string, string>();
      templateTasks.forEach(item => {
        idMap.set(item.id, `task_${crypto.randomUUID()}`);
      });

      const instantiatedTasks: any[] = [];

      for (const item of templateTasks) {
        const newTaskId = idMap.get(item.id)!;

        // Date calculation using UTC day offsets
        let startDate: string = '';
        let dueDate: string = '';

        if (typeof item.startOffsetDays === 'number') {
          startDate = addDaysUtc(resolvedAnchorDate, item.startOffsetDays);
        }
        if (typeof item.dueOffsetDays === 'number') {
          dueDate = addDaysUtc(resolvedAnchorDate, item.dueOffsetDays);
        }

        if (startDate && dueDate && startDate > dueDate) {
          return res.status(400).json({
            error: "Bad Request",
            message: `Template task "${item.title}" start date (${startDate}) cannot be after due date (${dueDate}).`
          });
        }

        // Map template prerequisite item IDs to newly generated task IDs
        const mappedPrereqs: string[] = (item.prerequisiteTemplateItemIds || [])
          .map((tplPrereqId: string) => idMap.get(tplPrereqId))
          .filter(Boolean) as string[];

        // Assignee mapping
        let assignedEmail = '';
        let assignedName = 'Unassigned';
        let assignedId = '';

        if (item.rolePlaceholder && validatedRoleMappings[item.rolePlaceholder]) {
          const mapping = validatedRoleMappings[item.rolePlaceholder];
          assignedEmail = mapping.email;
          assignedName = mapping.name;
          assignedId = mapping.userId;
        }

        const taskData: any = {
          id: newTaskId,
          projectId: newProjectId,
          organizationId: destinationOrgId ?? null,
          title: item.title.trim(),
          description: typeof item.description === 'string' ? item.description.trim() : '',
          phase: item.phase || null,
          rolePlaceholder: item.rolePlaceholder || null,
          acceptanceCriteria: Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [],
          assigneeEmail: assignedEmail,
          assigneeName: assignedName,
          assigneeId: assignedId,
          status: 'pending',
          priority: item.priority || 'medium',
          startDate,
          dueDate,
          prerequisiteTaskIds: mappedPrereqs,
          sourceType: 'manual',
          subTasks: [],
          activityHistory: [
            {
              id: crypto.randomUUID().substring(0, 8),
              action: 'task_created',
              performedBy: creatorName,
              timestamp: nowIso,
              details: `Created from project template "${template.name}"`
            }
          ],
          createdBy: callerUid,
          creatorEmail: req.user.email || '',
          createdAt: nowIso,
          updatedAt: nowIso
        };

        Object.keys(taskData).forEach(k => {
          if (taskData[k] === undefined) delete taskData[k];
        });

        instantiatedTasks.push(taskData);
      }

      // 8. Commit All Writes Atomically (Zero writes on previous error paths)
      // Note: The Firestore batch commits projects, projectMembers, and canonical tasks atomically.
      const batch = db.batch();

      batch.set(db.collection("projects").doc(newProjectId), newProjectData);
      batch.set(db.collection("projectMembers").doc(newMemberData.id), newMemberData);

      instantiatedTasks.forEach(t => {
        batch.set(db.collection("tasks").doc(t.id), t);
      });

      await batch.commit();

      // 9. Post-Commit Project Activity Logging (Best-effort audit record)
      // Note: Activity logging is intentionally performed following the atomic batch commit to ensure that any
      // non-critical telemetry failure does not roll back an otherwise valid, atomically created project and tasks.
      // Activity logging is NOT part of the atomic Firestore batch.
      try {
        await db.collection("projectActivities").add({
          projectId: newProjectId,
          organizationId: destinationOrgId,
          userId: callerUid,
          userEmail: req.user.email || '',
          userName: creatorName,
          actionType: 'project_created_from_template',
          description: `${creatorName} created project "${projectName.trim()}" from template "${template.name}" (${instantiatedTasks.length} tasks initialized)`,
          templateId: template.id,
          createdAt: FieldValue.serverTimestamp()
        });
      } catch (logErr) {
        console.warn("⚠️ Failed to write project activity:", logErr);
      }

      return res.status(201).json({
        success: true,
        message: `Project "${projectName.trim()}" successfully created from template "${template.name}".`,
        project: {
          id: newProjectId,
          name: projectName.trim(),
          description: newProjectData.description,
          organizationId: newProjectData.organizationId,
          ...(newProjectData.startDate ? { startDate: newProjectData.startDate } : {}),
          ...(newProjectData.endDate ? { endDate: newProjectData.endDate } : {}),
          templateId: template.id,
          templateName: template.name,
          createdAt: nowIso
        },
        createdTasksCount: instantiatedTasks.length,
        createdTaskIds: instantiatedTasks.map(t => t.id),
        tasks: instantiatedTasks
      });
    } catch (err: any) {
      console.error("[Create Project from Template Error]:", err?.message || err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to create project from template." });
    }
  };
}
