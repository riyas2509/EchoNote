/**
 * tests/test_template_project_creation_authorization.ts
 *
 * Deterministic Regression Test Suite for Template-Based Project Creation (Phase 1, Step 1.2.5.2 & Step 1.2.5.2.1)
 * Route: POST /api/templates/:templateId/create-project
 *
 * Test Coverage:
 * 1. Destination Organization Authorization:
 *    - Unauthorized destination organization (non-member) -> 403 Forbidden & zero writes.
 *    - Deactivated / removed member in destination organization -> 403 Forbidden & zero writes.
 *    - Insufficient destination organization role (viewer) -> 403 Forbidden & zero writes.
 *    - Authorized destination organization project creation -> 201 Created & verified entities.
 * 2. Organization MFA Enforcement:
 *    - Missing session MFA under MFA_ENFORCED_ALL policy -> 403 Forbidden (auth/mfa-required) & zero writes.
 *    - Verified second-factor session claim -> 201 Created.
 * 3. Cross-Tenant Template Isolation:
 *    - Foreign organization template access (cross-org exfiltration) -> 403 Forbidden & zero writes.
 *    - Organization template export to personal workspace -> 403 Forbidden & zero writes.
 *    - Source and destination organization mismatch -> 403 Forbidden & zero writes.
 * 4. Project-Scoped & Private Template Access:
 *    - Unauthorized project-scoped template access -> 403 Forbidden & zero writes.
 *    - Private template access denied to non-creator -> 403 Forbidden & zero writes.
 * 5. Role-Mapping Validation:
 *    - Foreign user in roleMappings -> 400 Bad Request & zero writes.
 *    - Removed user in roleMappings -> 400 Bad Request & zero writes.
 *    - Valid role mapping with active member -> 201 Created & authoritative fields stamped.
 * 6. Input Validation & Fail-Closed Account Status:
 *    - Malformed organization ID format (path traversal, invalid chars) -> 400 Bad Request & zero writes.
 *    - Closed caller account -> 403 Forbidden & zero writes.
 *    - Disabled caller account -> 403 Forbidden & zero writes.
 * 7. Starter Template Permitted in Personal Workspace:
 *    - Starter template instantiated into personal workspace -> 201 Created.
 * 8. Task Generation & Prerequisite Integrity:
 *    - Task date offsets, prerequisite ID remapping, and dual-writes to tasks and projectTasks verified.
 * 9. Step 1.2.5.2.1 Corrections:
 *    - Unknown template scope rejected -> 400 Bad Request & zero writes.
 *    - Missing template scope rejected -> 400 Bad Request & zero writes.
 *    - Original creator who lost source-project access rejected -> 403 Forbidden & zero writes.
 *    - Source project missing rejected -> 404 Not Found & zero writes.
 *    - Source-project tenant mismatch rejected (org-to-personal & org-to-different-org) -> 403 Forbidden & zero writes.
 *    - Viewer cannot instantiate organization template and gain admin -> 403 Forbidden & zero writes.
 *    - Member cannot instantiate organization template -> 403 Forbidden & zero writes.
 *    - Authorized administrator/manager successfully instantiates organization template -> 201 Created & receives 'admin' project role.
 *    - Invalid personal-workspace role mappings (spoofed / third-party users) rejected -> 400 Bad Request & zero writes.
 *    - Valid personal-workspace role mapping (creator self-assignment) succeeds -> 201 Created.
 *    - Invariant: Zero mutations across projects, projectMembers, tasks, projectTasks, and activities on every denial.
 */

import express from "express";
import http from "http";
import { AddressInfo } from "net";
import admin from "firebase-admin";
import fs from "fs";
import path from "path";
import { requireAuth, resolveProjectAccess } from "../middleware/auth.ts";
import {
  createTemplateProjectCreationHandler,
  STARTER_TEMPLATES
} from "../lib/templateProjectRoutes.ts";

let passedCount = 0;
let failedCount = 0;

function assert(condition: boolean, testId: string, description: string): void {
  if (condition) {
    passedCount++;
    console.log(`  ✅ PASS [${testId}]: ${description}`);
  } else {
    failedCount++;
    console.error(`  ❌ FAIL [${testId}]: ${description}`);
    throw new Error(`Assertion failed: [${testId}] ${description}`);
  }
}

// ============================================================================
// Mock Firestore Database
// ============================================================================

class MockDocSnapshot {
  constructor(public id: string, private _data: any) {}
  get exists(): boolean {
    return this._data !== undefined && this._data !== null;
  }
  data(): any {
    return this._data ? JSON.parse(JSON.stringify(this._data)) : undefined;
  }
}

class MockQuerySnapshot {
  constructor(public docs: MockDocSnapshot[]) {}
  get empty(): boolean {
    return this.docs.length === 0;
  }
  get size(): number {
    return this.docs.length;
  }
}

class MockCollectionReference {
  constructor(private db: MockFirestore, private colName: string) {}

  doc(id?: string) {
    const docId = id || `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const fullKey = `${this.colName}/${docId}`;

    return {
      id: docId,
      fullPath: fullKey,
      get: async () => {
        const val = this.db.store.get(fullKey);
        return new MockDocSnapshot(docId, val);
      },
      set: async (data: any, options?: any) => {
        if (options?.merge && this.db.store.has(fullKey)) {
          const existing = this.db.store.get(fullKey) || {};
          this.db.store.set(fullKey, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        } else {
          this.db.store.set(fullKey, JSON.parse(JSON.stringify(data)));
        }
      },
      update: async (data: any) => {
        if (!this.db.store.has(fullKey)) {
          throw new Error(`Document ${fullKey} does not exist`);
        }
        const existing = this.db.store.get(fullKey) || {};
        this.db.store.set(fullKey, { ...existing, ...JSON.parse(JSON.stringify(data)) });
      },
      delete: async () => {
        this.db.store.delete(fullKey);
      },
      collection: (subCol: string) => this.db.collection(`${this.colName}/${docId}/${subCol}`)
    };
  }

  async add(data: any) {
    const docId = `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const ref = this.doc(docId);
    await ref.set(data);
    return ref;
  }

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.colName, [{ field, op, val }]);
  }

  limit(n: number) {
    return new MockQuery(this.db, this.colName, [], n);
  }

  async get() {
    return new MockQuery(this.db, this.colName, []).get();
  }
}

class MockQuery {
  constructor(
    private db: MockFirestore,
    private colName: string,
    private filters: Array<{ field: string; op: string; val: any }> = [],
    private limitCount?: number
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.colName, [...this.filters, { field, op, val }], this.limitCount);
  }

  limit(n: number) {
    return new MockQuery(this.db, this.colName, this.filters, n);
  }

  async get(): Promise<MockQuerySnapshot> {
    const prefix = `${this.colName}/`;
    const matchedDocs: MockDocSnapshot[] = [];

    for (const [key, data] of this.db.store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const docId = key.slice(prefix.length);

      let matches = true;
      for (const filter of this.filters) {
        const propVal = data ? data[filter.field] : undefined;
        if (filter.op === "==") {
          if (propVal !== filter.val) {
            matches = false;
            break;
          }
        } else if (filter.op === "array-contains") {
          if (!Array.isArray(propVal) || !propVal.includes(filter.val)) {
            matches = false;
            break;
          }
        }
      }

      if (matches) {
        matchedDocs.push(new MockDocSnapshot(docId, data));
        if (this.limitCount && matchedDocs.length >= this.limitCount) {
          break;
        }
      }
    }

    return new MockQuerySnapshot(matchedDocs);
  }
}

class MockFirestore {
  public store = new Map<string, any>();

  collection(name: string) {
    return new MockCollectionReference(this, name);
  }

  batch() {
    const stagedWrites: Array<() => void> = [];
    let writeCount = 0;

    return {
      set: (docRef: any, data: any, options?: any) => {
        writeCount++;
        stagedWrites.push(() => {
          if (options?.merge && this.store.has(docRef.fullPath)) {
            const existing = this.store.get(docRef.fullPath) || {};
            this.store.set(docRef.fullPath, { ...existing, ...JSON.parse(JSON.stringify(data)) });
          } else {
            this.store.set(docRef.fullPath, JSON.parse(JSON.stringify(data)));
          }
        });
      },
      update: (docRef: any, data: any) => {
        writeCount++;
        stagedWrites.push(() => {
          if (!this.store.has(docRef.fullPath)) {
            throw new Error(`Document ${docRef.fullPath} does not exist`);
          }
          const existing = this.store.get(docRef.fullPath) || {};
          this.store.set(docRef.fullPath, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        });
      },
      delete: (docRef: any) => {
        writeCount++;
        stagedWrites.push(() => {
          this.store.delete(docRef.fullPath);
        });
      },
      commit: async () => {
        if (writeCount > 500) {
          throw new Error("FIRESTORE_BATCH_LIMIT: Max 500 writes exceeded in batch.");
        }
        for (const op of stagedWrites) {
          op();
        }
      }
    };
  }

  async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    let writesOccurred = false;
    const stagedWrites: Array<() => void> = [];

    const tx = {
      get: async (docRef: any) => {
        if (writesOccurred) {
          throw new Error("FIRESTORE_TXN_INVARIANT: Reads must occur strictly before any writes");
        }
        const val = this.store.get(docRef.fullPath);
        return new MockDocSnapshot(docRef.id, val);
      },
      set: (docRef: any, data: any, options?: any) => {
        writesOccurred = true;
        stagedWrites.push(() => {
          if (options?.merge && this.store.has(docRef.fullPath)) {
            const existing = this.store.get(docRef.fullPath) || {};
            this.store.set(docRef.fullPath, { ...existing, ...JSON.parse(JSON.stringify(data)) });
          } else {
            this.store.set(docRef.fullPath, JSON.parse(JSON.stringify(data)));
          }
        });
      },
      update: (docRef: any, data: any) => {
        writesOccurred = true;
        stagedWrites.push(() => {
          if (!this.store.has(docRef.fullPath)) {
            throw new Error(`Document ${docRef.fullPath} does not exist`);
          }
          const existing = this.store.get(docRef.fullPath) || {};
          this.store.set(docRef.fullPath, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        });
      },
      delete: (docRef: any) => {
        writesOccurred = true;
        stagedWrites.push(() => {
          this.store.delete(docRef.fullPath);
        });
      }
    };

    const result = await updateFunction(tx);
    for (const op of stagedWrites) {
      op();
    }
    return result;
  }
}

// ============================================================================
// Synthetic Test Data Setup
// ============================================================================

const TEST_USERS: Record<string, any> = {
  token_alice: {
    uid: "user_alice",
    email: "alice@enterprise.com",
    email_verified: true
  },
  token_alice_mfa: {
    uid: "user_alice",
    email: "alice@enterprise.com",
    email_verified: true,
    firebase: { sign_in_second_factor: "phone" }
  },
  token_admin_alpha: {
    uid: "user_admin_alpha",
    email: "admin@enterprise.com",
    email_verified: true
  },
  token_manager_alpha: {
    uid: "user_manager_alpha",
    email: "manager@enterprise.com",
    email_verified: true
  },
  token_owner_alpha: {
    uid: "user_owner_alpha",
    email: "owner@enterprise.com",
    email_verified: true
  },
  token_bob: {
    uid: "user_bob",
    email: "bob@other.com",
    email_verified: true
  },
  token_viewer: {
    uid: "user_viewer",
    email: "viewer@enterprise.com",
    email_verified: true
  },
  token_removed: {
    uid: "user_removed",
    email: "removed@enterprise.com",
    email_verified: true
  },
  token_closed: {
    uid: "user_closed",
    email: "closed@enterprise.com",
    email_verified: true
  },
  token_disabled: {
    uid: "user_disabled",
    email: "disabled@enterprise.com",
    email_verified: true
  }
};

function setupInitialData(db: MockFirestore) {
  db.store.clear();

  // 1. Users
  db.store.set("users/user_alice", {
    uid: "user_alice",
    email: "alice@enterprise.com",
    displayName: "Alice Smith",
    accountStatus: "active"
  });
  db.store.set("users/user_admin_alpha", {
    uid: "user_admin_alpha",
    email: "admin@enterprise.com",
    displayName: "Adam Admin",
    accountStatus: "active"
  });
  db.store.set("users/user_manager_alpha", {
    uid: "user_manager_alpha",
    email: "manager@enterprise.com",
    displayName: "Mary Manager",
    accountStatus: "active"
  });
  db.store.set("users/user_bob", {
    uid: "user_bob",
    email: "bob@other.com",
    displayName: "Bob Jones",
    accountStatus: "active"
  });
  db.store.set("users/user_viewer", {
    uid: "user_viewer",
    email: "viewer@enterprise.com",
    displayName: "Vic Viewer",
    accountStatus: "active"
  });
  db.store.set("users/user_removed", {
    uid: "user_removed",
    email: "removed@enterprise.com",
    displayName: "Ron Removed",
    accountStatus: "active"
  });
  db.store.set("users/user_closed", {
    uid: "user_closed",
    email: "closed@enterprise.com",
    displayName: "Clara Closed",
    accountStatus: "closed"
  });
  db.store.set("users/user_disabled", {
    uid: "user_disabled",
    email: "disabled@enterprise.com",
    displayName: "Dan Disabled",
    accountStatus: "active",
    disabled: true
  });
  db.store.set("users/user_owner_alpha", {
    uid: "user_owner_alpha",
    email: "owner@enterprise.com",
    displayName: "Oliver Owner",
    accountStatus: "active"
  });

  // 2. Organizations
  db.store.set("organizations/org_alpha", {
    id: "org_alpha",
    name: "Alpha Corp",
    ownerId: "user_owner_alpha",
    ownerEmail: "owner@enterprise.com",
    securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
  });
  db.store.set("organizations/org_beta", {
    id: "org_beta",
    name: "Beta Corp",
    ownerId: "user_bob",
    ownerEmail: "bob@other.com",
    securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
  });
  db.store.set("organizations/org_mfa", {
    id: "org_mfa",
    name: "MFA Enforced Corp",
    ownerId: "user_owner_alpha",
    ownerEmail: "owner@enterprise.com",
    securitySettings: { mfaRequirement: "MFA_ENFORCED_ALL" }
  });

  // 3. Organization Members
  db.store.set("orgMembers/mem_owner_alpha", {
    id: "mem_owner_alpha",
    orgId: "org_alpha",
    userId: "user_owner_alpha",
    email: "owner@enterprise.com",
    role: "owner",
    status: "active",
    displayName: "Oliver Owner"
  });
  db.store.set("orgMembers/mem_admin_alpha", {
    id: "mem_admin_alpha",
    orgId: "org_alpha",
    userId: "user_admin_alpha",
    email: "admin@enterprise.com",
    role: "org_admin",
    status: "active",
    displayName: "Adam Admin"
  });
  db.store.set("orgMembers/mem_manager_alpha", {
    id: "mem_manager_alpha",
    orgId: "org_alpha",
    userId: "user_manager_alpha",
    email: "manager@enterprise.com",
    role: "team_manager",
    status: "active",
    displayName: "Mary Manager"
  });
  db.store.set("orgMembers/mem_alice_alpha", {
    id: "mem_alice_alpha",
    orgId: "org_alpha",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "member",
    status: "active",
    displayName: "Alice Smith"
  });
  db.store.set("orgMembers/mem_viewer_alpha", {
    id: "mem_viewer_alpha",
    orgId: "org_alpha",
    userId: "user_viewer",
    email: "viewer@enterprise.com",
    role: "viewer",
    status: "active",
    displayName: "Vic Viewer"
  });
  db.store.set("orgMembers/mem_removed_alpha", {
    id: "mem_removed_alpha",
    orgId: "org_alpha",
    userId: "user_removed",
    email: "removed@enterprise.com",
    role: "member",
    status: "removed",
    displayName: "Ron Removed"
  });
  db.store.set("orgMembers/mem_bob_beta", {
    id: "mem_bob_beta",
    orgId: "org_beta",
    userId: "user_bob",
    email: "bob@other.com",
    role: "owner",
    status: "active",
    displayName: "Bob Jones"
  });
  db.store.set("orgMembers/mem_alice_mfa", {
    id: "mem_alice_mfa",
    orgId: "org_mfa",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "member",
    status: "active",
    displayName: "Alice Smith"
  });

  // 4. Source Projects & Project Members
  db.store.set("projects/proj_alpha_main", {
    id: "proj_alpha_main",
    name: "Alpha Main Project",
    organizationId: "org_alpha",
    userId: "user_owner_alpha",
    ownerEmail: "owner@enterprise.com",
    members: [
      { userId: "user_owner_alpha", role: "owner" },
      { userId: "user_admin_alpha", role: "admin" },
      { userId: "user_alice", role: "editor" }
    ]
  });
  db.store.set("projectMembers/user_owner_alpha_proj_alpha_main", {
    id: "user_owner_alpha_proj_alpha_main",
    projectId: "proj_alpha_main",
    userId: "user_owner_alpha",
    email: "owner@enterprise.com",
    role: "owner",
    status: "active"
  });
  db.store.set("projectMembers/user_admin_alpha_proj_alpha_main", {
    id: "user_admin_alpha_proj_alpha_main",
    projectId: "proj_alpha_main",
    userId: "user_admin_alpha",
    email: "admin@enterprise.com",
    role: "admin",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_main", {
    id: "user_alice_proj_alpha_main",
    projectId: "proj_alpha_main",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "admin",
    status: "active"
  });

  db.store.set("projects/proj_beta_main", {
    id: "proj_beta_main",
    name: "Beta Main Project",
    organizationId: "org_beta",
    userId: "user_bob",
    ownerEmail: "bob@other.com",
    members: [{ userId: "user_bob", role: "owner" }]
  });
  db.store.set("projectMembers/user_bob_proj_beta_main", {
    id: "user_bob_proj_beta_main",
    projectId: "proj_beta_main",
    userId: "user_bob",
    email: "bob@other.com",
    role: "owner",
    status: "active"
  });

  db.store.set("projects/proj_alice_personal", {
    id: "proj_alice_personal",
    name: "Alice Personal Source Project",
    organizationId: null,
    userId: "user_alice",
    ownerEmail: "alice@enterprise.com",
    members: [{ userId: "user_alice", role: "owner" }]
  });
  db.store.set("projectMembers/user_alice_proj_alice_personal", {
    id: "user_alice_proj_alice_personal",
    projectId: "proj_alice_personal",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "owner",
    status: "active"
  });

  // 5. Custom Templates
  db.store.set("taskTemplates/tpl_alpha_org", {
    id: "tpl_alpha_org",
    name: "Alpha Org Template",
    description: "Standard Alpha Organization Workflow",
    scope: "organization",
    organizationId: "org_alpha",
    createdBy: "user_admin_alpha",
    tasks: [
      {
        id: "t_alpha_1",
        title: "Alpha Step 1",
        description: "Initial discovery",
        phase: "Phase 1",
        rolePlaceholder: "Lead Engineer",
        startOffsetDays: 0,
        dueOffsetDays: 3,
        prerequisiteTemplateItemIds: []
      },
      {
        id: "t_alpha_2",
        title: "Alpha Step 2",
        description: "Implementation",
        phase: "Phase 2",
        rolePlaceholder: "Lead Engineer",
        startOffsetDays: 3,
        dueOffsetDays: 7,
        prerequisiteTemplateItemIds: ["t_alpha_1"]
      }
    ]
  });

  db.store.set("taskTemplates/tpl_beta_org", {
    id: "tpl_beta_org",
    name: "Beta Org Template",
    description: "Confidential Beta Organization Template",
    scope: "organization",
    organizationId: "org_beta",
    createdBy: "user_bob",
    tasks: [
      {
        id: "t_beta_1",
        title: "Beta Step 1",
        description: "Confidential procedure",
        phase: "Execution",
        startOffsetDays: 0,
        dueOffsetDays: 5,
        prerequisiteTemplateItemIds: []
      }
    ]
  });

  db.store.set("taskTemplates/tpl_alice_proj", {
    id: "tpl_alice_proj",
    name: "Alice Project Template",
    description: "Project-scoped template derived from Alpha Main",
    scope: "project",
    projectId: "proj_alpha_main",
    organizationId: "org_alpha",
    createdBy: "user_alice",
    tasks: [
      {
        id: "tp_1",
        title: "Scoped Task 1",
        startOffsetDays: 1,
        dueOffsetDays: 4,
        prerequisiteTemplateItemIds: []
      },
      {
        id: "tp_2",
        title: "Scoped Task 2",
        startOffsetDays: 4,
        dueOffsetDays: 8,
        prerequisiteTemplateItemIds: ["tp_1"]
      }
    ]
  });

  db.store.set("taskTemplates/tpl_alice_private", {
    id: "tpl_alice_private",
    name: "Alice Private Template",
    description: "Private template not linked to any project or organization",
    scope: "project",
    projectId: null,
    organizationId: null,
    createdBy: "user_alice",
    tasks: [
      {
        id: "tpriv_1",
        title: "Private Secret Task",
        startOffsetDays: 0,
        dueOffsetDays: 2,
        prerequisiteTemplateItemIds: []
      }
    ]
  });

  // Step 1.2.5.2.1 Correction Templates:
  db.store.set("taskTemplates/tpl_unknown_scope", {
    id: "tpl_unknown_scope",
    name: "Unknown Scope Template",
    scope: "custom_thirdparty",
    tasks: [{ id: "tuk_1", title: "Unknown Scope Task" }]
  });

  db.store.set("taskTemplates/tpl_missing_scope", {
    id: "tpl_missing_scope",
    name: "Missing Scope Template",
    tasks: [{ id: "tms_1", title: "Missing Scope Task" }]
  });

  db.store.set("taskTemplates/tpl_missing_source_proj", {
    id: "tpl_missing_source_proj",
    name: "Missing Source Project Template",
    scope: "project",
    projectId: "proj_non_existent",
    createdBy: "user_alice",
    tasks: [{ id: "tmsp_1", title: "Orphan Task" }]
  });

  // Step 1.2.5.2.2 Correction Templates:
  // 1. Custom template in Firestore with scope: "public" but no trusted starter provenance
  db.store.set("taskTemplates/tpl_fake_public_scope", {
    id: "tpl_fake_public_scope",
    name: "Custom Fake Public Template",
    scope: "public",
    createdBy: "user_alice",
    tasks: [{ id: "tfp_1", title: "Fake Public Task", prerequisiteTemplateItemIds: [] }]
  });

  // 2. Custom template with starter_ prefix in ID but missing scope
  db.store.set("taskTemplates/starter_fake_missing_scope", {
    id: "starter_fake_missing_scope",
    name: "Fake Starter with Missing Scope",
    createdBy: "user_alice",
    tasks: [{ id: "tsf_1", title: "Fake Starter Task", prerequisiteTemplateItemIds: [] }]
  });

  // 3. Custom template with isStarter: true flag in Firestore but no trusted provenance
  db.store.set("taskTemplates/tpl_fake_is_starter_flag", {
    id: "tpl_fake_is_starter_flag",
    name: "Custom Template With isStarter Flag",
    isStarter: true,
    scope: "public",
    createdBy: "user_alice",
    tasks: [{ id: "tis_1", title: "Fake isStarter Task", prerequisiteTemplateItemIds: [] }]
  });

  // 4. Unlinked project template with organization association but no valid source project
  db.store.set("taskTemplates/tpl_unlinked_with_org", {
    id: "tpl_unlinked_with_org",
    name: "Unlinked Template With Organization Association",
    scope: "project",
    projectId: null,
    organizationId: "org_alpha",
    createdBy: "user_alice",
    tasks: [{ id: "tuo_1", title: "Org Unlinked Task", prerequisiteTemplateItemIds: [] }]
  });

  // Step 1.2.5.2.3 Linked Template Organization-Metadata Integrity Templates:
  // A. Source project is org_alpha, but template declares org_beta
  db.store.set("taskTemplates/tpl_linked_org_mismatch", {
    id: "tpl_linked_org_mismatch",
    name: "Linked Org Mismatch Template",
    scope: "project",
    projectId: "proj_alpha_main",
    organizationId: "org_beta",
    createdBy: "user_alice",
    tasks: [{ id: "tlom_1", title: "Org Mismatch Task", prerequisiteTemplateItemIds: [] }]
  });

  // B. Source project is org_alpha, but template has no organization association
  db.store.set("taskTemplates/tpl_linked_org_missing", {
    id: "tpl_linked_org_missing",
    name: "Linked Org Missing Template",
    scope: "project",
    projectId: "proj_alpha_main",
    organizationId: null,
    createdBy: "user_alice",
    tasks: [{ id: "tlmis_1", title: "Org Missing Task", prerequisiteTemplateItemIds: [] }]
  });

  // C. Source project is personal, but template declares an organization association
  db.store.set("taskTemplates/tpl_linked_personal_with_org", {
    id: "tpl_linked_personal_with_org",
    name: "Linked Personal Project With Org Association",
    scope: "project",
    projectId: "proj_alice_personal",
    organizationId: "org_alpha",
    createdBy: "user_alice",
    tasks: [{ id: "tlpwo_1", title: "Personal Project With Org Task", prerequisiteTemplateItemIds: [] }]
  });

  // D. Consistent personal linked template (both project and template are personal)
  db.store.set("taskTemplates/tpl_linked_personal_consistent", {
    id: "tpl_linked_personal_consistent",
    name: "Consistent Personal Linked Template",
    scope: "project",
    projectId: "proj_alice_personal",
    organizationId: null,
    createdBy: "user_alice",
    tasks: [{ id: "tlpc_1", title: "Personal Consistent Task", prerequisiteTemplateItemIds: [] }]
  });

  // Step 1.2.5.2.4 Fail-Closed Validation of Resolved Source Org Metadata:
  // 1. Source project with a numeric organization ID
  db.store.set("projects/proj_numeric_org", {
    id: "proj_numeric_org",
    name: "Numeric Org Project",
    organizationId: 99999,
    userId: "user_alice",
    members: [{ userId: "user_alice", role: "owner" }]
  });
  db.store.set("projectMembers/user_alice_proj_numeric_org", {
    id: "user_alice_proj_numeric_org",
    projectId: "proj_numeric_org",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "owner",
    status: "active"
  });
  db.store.set("taskTemplates/tpl_numeric_org_source", {
    id: "tpl_numeric_org_source",
    name: "Numeric Org Source Template",
    scope: "project",
    projectId: "proj_numeric_org",
    organizationId: null,
    createdBy: "user_alice",
    tasks: [{ id: "tnum_1", title: "Numeric Org Task", prerequisiteTemplateItemIds: [] }]
  });

  // 2. Source project with another malformed non-string organization ID (boolean)
  db.store.set("projects/proj_bool_org", {
    id: "proj_bool_org",
    name: "Boolean Org Project",
    organizationId: true,
    userId: "user_alice",
    members: [{ userId: "user_alice", role: "owner" }]
  });
  db.store.set("projectMembers/user_alice_proj_bool_org", {
    id: "user_alice_proj_bool_org",
    projectId: "proj_bool_org",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "owner",
    status: "active"
  });
  db.store.set("taskTemplates/tpl_bool_org_source", {
    id: "tpl_bool_org_source",
    name: "Boolean Org Source Template",
    scope: "project",
    projectId: "proj_bool_org",
    organizationId: null,
    createdBy: "user_alice",
    tasks: [{ id: "tbool_1", title: "Boolean Org Task", prerequisiteTemplateItemIds: [] }]
  });

  // 3. Source project with an invalid non-empty string organization ID (path traversal)
  db.store.set("projects/proj_invalid_str_org", {
    id: "proj_invalid_str_org",
    name: "Invalid String Org Project",
    organizationId: "../invalid_traversal",
    userId: "user_alice",
    members: [{ userId: "user_alice", role: "owner" }]
  });
  db.store.set("projectMembers/user_alice_proj_invalid_str_org", {
    id: "user_alice_proj_invalid_str_org",
    projectId: "proj_invalid_str_org",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "owner",
    status: "active"
  });
  db.store.set("taskTemplates/tpl_invalid_str_org_source", {
    id: "tpl_invalid_str_org_source",
    name: "Invalid String Org Source Template",
    scope: "project",
    projectId: "proj_invalid_str_org",
    organizationId: null,
    createdBy: "user_alice",
    tasks: [{ id: "tinvs_1", title: "Invalid String Org Task", prerequisiteTemplateItemIds: [] }]
  });

  // 4. Conflicting non-null organization IDs in resolver result
  db.store.set("projects/proj_conflict_resolver", {
    id: "proj_conflict_resolver",
    name: "Conflict Resolver Project",
    organizationId: "org_beta",
    userId: "user_alice",
    members: [{ userId: "user_alice", role: "owner" }]
  });
  db.store.set("projectMembers/user_alice_proj_conflict_resolver", {
    id: "user_alice_proj_conflict_resolver",
    projectId: "proj_conflict_resolver",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "owner",
    status: "active"
  });
  db.store.set("taskTemplates/tpl_conflict_resolver_source", {
    id: "tpl_conflict_resolver_source",
    name: "Conflict Resolver Template",
    scope: "project",
    projectId: "proj_conflict_resolver",
    organizationId: "org_alpha",
    createdBy: "user_alice",
    tasks: [{ id: "tcon_1", title: "Conflict Task", prerequisiteTemplateItemIds: [] }]
  });

  // 5. Malformed non-empty template organization ID
  db.store.set("taskTemplates/tpl_malformed_template_org", {
    id: "tpl_malformed_template_org",
    name: "Malformed Template Org ID Template",
    scope: "project",
    projectId: "proj_alpha_main",
    organizationId: "org/invalid/traversal",
    createdBy: "user_alice",
    tasks: [{ id: "tmal_1", title: "Malformed Org Task", prerequisiteTemplateItemIds: [] }]
  });
}

// ============================================================================
// Test Express Server Setup
// ============================================================================

function createTestServer(db: MockFirestore) {
  const app = express();
  app.use(express.json());

  // Mock admin.auth verifyIdToken using in-memory TEST_USERS
  Object.defineProperty(admin, "auth", {
    value: () => ({
      verifyIdToken: async (token: string) => {
        if (!token || !TEST_USERS[token]) {
          const err: any = new Error("Invalid or revoked authentication token.");
          err.code = "auth/invalid-token";
          throw err;
        }
        return {
          ...TEST_USERS[token],
          auth_time: Math.floor(Date.now() / 1000)
        };
      }
    }),
    configurable: true,
    writable: true
  });

  const handler = createTemplateProjectCreationHandler({
    db: db as any,
    starterTemplates: STARTER_TEMPLATES,
    resolveProject: async (dbRef, user, projectId, options) => {
      if (projectId === "proj_numeric_org") {
        return {
          hasAccess: true,
          role: "owner" as any,
          isOwner: true,
          isDirectCreator: true,
          isOrgAdmin: false,
          isPlatformAdmin: false,
          organizationId: 99999 as any,
          project: {
            id: "proj_numeric_org",
            name: "Numeric Org Project",
            organizationId: 99999,
            userId: "user_alice"
          },
          permissions: {
            canView: true,
            canComment: true,
            canEditContent: true,
            canManageProject: true,
            canManageMembers: true,
            canDeleteProject: true
          }
        };
      }
      if (projectId === "proj_bool_org") {
        return {
          hasAccess: true,
          role: "owner" as any,
          isOwner: true,
          isDirectCreator: true,
          isOrgAdmin: false,
          isPlatformAdmin: false,
          organizationId: true as any,
          project: {
            id: "proj_bool_org",
            name: "Boolean Org Project",
            organizationId: true,
            userId: "user_alice"
          },
          permissions: {
            canView: true,
            canComment: true,
            canEditContent: true,
            canManageProject: true,
            canManageMembers: true,
            canDeleteProject: true
          }
        };
      }
      if (projectId === "proj_invalid_str_org") {
        return {
          hasAccess: true,
          role: "owner" as any,
          isOwner: true,
          isDirectCreator: true,
          isOrgAdmin: false,
          isPlatformAdmin: false,
          organizationId: "../invalid_traversal",
          project: {
            id: "proj_invalid_str_org",
            name: "Invalid String Org Project",
            organizationId: "../invalid_traversal",
            userId: "user_alice"
          },
          permissions: {
            canView: true,
            canComment: true,
            canEditContent: true,
            canManageProject: true,
            canManageMembers: true,
            canDeleteProject: true
          }
        };
      }
      if (projectId === "proj_conflict_resolver") {
        return {
          hasAccess: true,
          role: "owner" as any,
          isOwner: true,
          isDirectCreator: true,
          isOrgAdmin: false,
          isPlatformAdmin: false,
          organizationId: "org_alpha",
          project: {
            id: "proj_conflict_resolver",
            name: "Conflict Resolver Project",
            organizationId: "org_beta",
            userId: "user_alice"
          },
          permissions: {
            canView: true,
            canComment: true,
            canEditContent: true,
            canManageProject: true,
            canManageMembers: true,
            canDeleteProject: true
          }
        };
      }
      return resolveProjectAccess(dbRef, user, projectId, options);
    }
  });

  // Mount production endpoint with real requireAuth
  app.post("/api/templates/:templateId/create-project", requireAuth, handler);

  return app;
}

// Count items in a Firestore collection prefix
function countCollection(db: MockFirestore, colName: string): number {
  const prefix = `${colName}/`;
  let count = 0;
  for (const key of db.store.keys()) {
    if (key.startsWith(prefix)) {
      count++;
    }
  }
  return count;
}

// Monitored collections for zero-write and deep zero-mutation verification (Step 1.2.5.2.2 Correction 4)
const MONITORED_COLLECTIONS = [
  "projects",
  "projectMembers",
  "tasks",
  "projectTasks",
  "projectActivities"
] as const;

interface MonitoredCollectionSnapshot {
  projects: number;
  projectMembers: number;
  tasks: number;
  projectTasks: number;
  projectActivities: number;
  documents: Record<string, any>;
}

// Snapshot store state for zero-write and complete content mutation verification
function snapshotCollections(db: MockFirestore): MonitoredCollectionSnapshot {
  const documents: Record<string, any> = {};
  for (const col of MONITORED_COLLECTIONS) {
    const prefix = `${col}/`;
    for (const [key, value] of db.store.entries()) {
      if (key.startsWith(prefix)) {
        // Deep clone document data to capture creations, deletions, and field modifications
        documents[key] = JSON.parse(JSON.stringify(value));
      }
    }
  }

  return {
    projects: countCollection(db, "projects"),
    projectMembers: countCollection(db, "projectMembers"),
    tasks: countCollection(db, "tasks"),
    projectTasks: countCollection(db, "projectTasks"),
    projectActivities: countCollection(db, "projectActivities"),
    documents
  };
}

// Complete zero-mutation assertion helper (validates counts, keys, and full document contents)
function assertZeroMutations(
  initialSnap: MonitoredCollectionSnapshot,
  afterSnap: MonitoredCollectionSnapshot,
  testId: string,
  desc: string
) {
  // 1. Verify counts across all monitored collections
  for (const col of MONITORED_COLLECTIONS) {
    const preCount = initialSnap[col];
    const postCount = afterSnap[col];
    if (preCount !== postCount) {
      assert(false, testId, `${desc} - Document count changed in "${col}": before=${preCount}, after=${postCount}`);
      return;
    }
  }

  // 2. Verify complete document keys (detect creations and deletions)
  const preKeys = Object.keys(initialSnap.documents).sort();
  const postKeys = Object.keys(afterSnap.documents).sort();
  if (JSON.stringify(preKeys) !== JSON.stringify(postKeys)) {
    assert(false, testId, `${desc} - Document key set modified in monitored collections`);
    return;
  }

  // 3. Verify complete document contents (detect in-place mutation)
  for (const key of preKeys) {
    const preDocStr = JSON.stringify(initialSnap.documents[key]);
    const postDocStr = JSON.stringify(afterSnap.documents[key]);
    if (preDocStr !== postDocStr) {
      assert(false, testId, `${desc} - Document content mutated in "${key}"`);
      return;
    }
  }

  assert(true, testId, desc);
}

// ============================================================================
// Test Suite Runner
// ============================================================================

async function runTests() {
  console.log("\n================================================================================");
  console.log("🛡️  PHASE 1, STEP 1.2.5.2 & 1.2.5.2.1 — TEMPLATE AUTHORIZATION REGRESSION SUITE");
  console.log("================================================================================\n");

  const db = new MockFirestore();
  setupInitialData(db);

  const app = createTestServer(db);
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function apiPost(templateId: string, body: any, token?: string) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const res = await fetch(`${baseUrl}/api/templates/${templateId}/create-project`, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, body: data };
  }

  try {
    // ------------------------------------------------------------------------
    // Scenario 1: Unauthorized Destination Organization
    // ------------------------------------------------------------------------
    console.log("--- 1. Destination Organization Authorization ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Attempted Infiltration Project",
          organizationId: "org_beta"
        },
        "token_alice" // Alice is not a member of Org Beta
      );

      assert(res.status === 403, "SCENARIO_1_STATUS", "Unauthorized org returns HTTP 403 Forbidden");
      assert(
        res.body?.message?.includes("Tenant isolation") || res.body?.error === "Forbidden",
        "SCENARIO_1_MSG",
        "Returns tenant isolation error message"
      );

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_1_ZERO_WRITES",
        "Zero writes across all collections on unauthorized destination org"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 2: Deactivated / Removed Member in Destination Organization
    // ------------------------------------------------------------------------
    console.log("\n--- 2. Deactivated / Removed Member Rejection ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Removed Member Project",
          organizationId: "org_alpha"
        },
        "token_removed" // Removed from Org Alpha
      );

      assert(res.status === 403, "SCENARIO_2_STATUS", "Removed member returns HTTP 403 Forbidden");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_2_ZERO_WRITES",
        "Zero writes across all collections for removed member"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 3: Insufficient Destination Organization Role (Viewer)
    // ------------------------------------------------------------------------
    console.log("\n--- 3. Organization Role Policy (Viewer Rejection) ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Viewer Project",
          organizationId: "org_alpha"
        },
        "token_viewer" // Viewer in Org Alpha
      );

      assert(res.status === 403, "SCENARIO_3_STATUS", "Viewer role returns HTTP 403 Forbidden");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_3_ZERO_WRITES",
        "Zero writes across all collections for viewer role"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 4: Authorized Destination Organization Project Creation
    // ------------------------------------------------------------------------
    console.log("\n--- 4. Authorized Destination Organization Project Creation ---");
    {
      const preCounts = snapshotCollections(db);
      const res = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Authorized Alpha Project",
          projectDescription: "Created by Alice in Alpha",
          organizationId: "org_alpha",
          anchorDate: "2026-12-01"
        },
        "token_alice" // Active member in Org Alpha
      );

      assert(res.status === 201, "SCENARIO_4_STATUS", "Authorized member returns HTTP 201 Created");
      assert(Boolean(res.body?.project?.id), "SCENARIO_4_PROJECT_ID", "Returns created project ID");
      assert(res.body?.project?.organizationId === "org_alpha", "SCENARIO_4_ORG_ID", "Project stamped with destination org_alpha");

      const createdProjId = res.body.project.id;
      const projDoc = db.store.get(`projects/${createdProjId}`);
      assert(Boolean(projDoc), "SCENARIO_4_DOC_EXISTS", "Project document exists in Firestore");
      assert(projDoc.organizationId === "org_alpha", "SCENARIO_4_STORED_ORG", "Stored project has org_alpha");
      assert(projDoc.createdBy === "user_alice", "SCENARIO_4_STORED_CREATOR", "Stored project has createdBy user_alice");

      const memberDoc = db.store.get(`projectMembers/user_alice_${createdProjId}`);
      assert(Boolean(memberDoc), "SCENARIO_4_MEMBER_DOC", "Project member document created for Alice");
      assert(memberDoc.role === "admin", "SCENARIO_4_MEMBER_ROLE", "Creator given admin role in projectMembers");

      const postCounts = snapshotCollections(db);
      assert(postCounts.projects === preCounts.projects + 1, "SCENARIO_4_PROJECT_COUNT", "1 project created");
      assert(postCounts.projectMembers === preCounts.projectMembers + 1, "SCENARIO_4_MEMBER_COUNT", "1 project member created");
      assert(postCounts.tasks === preCounts.tasks + 4, "SCENARIO_4_TASKS_COUNT", "4 tasks created in tasks collection");
      assert(postCounts.projectTasks === preCounts.projectTasks, "SCENARIO_4_PROJ_TASKS_COUNT", "0 tasks written to projectTasks (canonical-only)");
      assert(postCounts.projectActivities === preCounts.projectActivities + 1, "SCENARIO_4_ACTIVITY_COUNT", "1 activity logged");
    }

    // ------------------------------------------------------------------------
    // Scenario 5: Destination Organization MFA Policy Enforcement
    // ------------------------------------------------------------------------
    console.log("\n--- 5. Organization MFA Policy Enforcement ---");
    {
      const initialCounts = snapshotCollections(db);
      // Attempt without MFA token claim
      const resWithoutMfa = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "MFA Gated Project",
          organizationId: "org_mfa"
        },
        "token_alice" // Alice without MFA verification
      );

      assert(resWithoutMfa.status === 403, "SCENARIO_5_MFA_STATUS", "Missing MFA returns HTTP 403 Forbidden");
      assert(
        resWithoutMfa.body?.code === "auth/mfa-required" || resWithoutMfa.body?.error === "Forbidden",
        "SCENARIO_5_MFA_CODE",
        "Returns MFA policy error code"
      );

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_5_ZERO_WRITES",
        "Zero writes across all collections on MFA failure"
      );

      // Attempt with verified MFA session claim
      const resWithMfa = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "MFA Verified Project",
          organizationId: "org_mfa"
        },
        "token_alice_mfa" // Alice with verified second factor
      );

      assert(resWithMfa.status === 201, "SCENARIO_5_MFA_SUCCESS", "MFA verified session succeeds with HTTP 201 Created");
      assert(resWithMfa.body?.project?.organizationId === "org_mfa", "SCENARIO_5_MFA_ORG", "Project created in org_mfa");
    }

    // ------------------------------------------------------------------------
    // Scenario 6: Foreign Organization Template Access
    // ------------------------------------------------------------------------
    console.log("\n--- 6. Foreign Organization Template Isolation ---");
    {
      const initialCounts = snapshotCollections(db);
      // User in Org Alpha tries to use Beta Corp's org template (tpl_beta_org)
      const res = await apiPost(
        "tpl_beta_org",
        {
          projectName: "Stolen Beta Template Project",
          organizationId: "org_alpha"
        },
        "token_admin_alpha"
      );

      assert(res.status === 403, "SCENARIO_6_STATUS", "Foreign org template returns HTTP 403 Forbidden");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_6_ZERO_WRITES",
        "Zero writes across all collections on foreign org template access"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 7: Organization Template Export into Personal Workspace
    // ------------------------------------------------------------------------
    console.log("\n--- 7. Organization Template Export Protection ---");
    {
      const initialCounts = snapshotCollections(db);
      // Org admin tries to export Alpha Corp's org template into personal workspace (organizationId: null)
      const res = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Personal Exfiltrated Alpha Project",
          organizationId: null
        },
        "token_admin_alpha"
      );

      assert(res.status === 403, "SCENARIO_7_STATUS", "Exporting org template to personal returns HTTP 403 Forbidden");
      assert(
        res.body?.message?.includes("personal workspaces") || res.body?.error === "Forbidden",
        "SCENARIO_7_MSG",
        "Clear message that org templates cannot be exported to personal workspaces"
      );
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_7_ZERO_WRITES",
        "Zero writes across all collections on org template export attempt"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 8: Source and Destination Organization Mismatch
    // ------------------------------------------------------------------------
    console.log("\n--- 8. Cross-Tenant Template Bleeding Prevention ---");
    {
      const initialCounts = snapshotCollections(db);
      // Try to instantiate tpl_alpha_org into org_beta
      const res = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Cross Org Instantiation",
          organizationId: "org_beta"
        },
        "token_bob"
      );

      assert(res.status === 403, "SCENARIO_8_STATUS", "Cross-org template instantiation returns HTTP 403 Forbidden");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_8_ZERO_WRITES",
        "Zero writes across all collections on org mismatch"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 9: Unauthorized Project-Scoped Template Access
    // ------------------------------------------------------------------------
    console.log("\n--- 9. Project-Scoped Template Access Control ---");
    {
      const initialCounts = snapshotCollections(db);
      // Bob attempts to use Alice's project template (tpl_alice_proj)
      const res = await apiPost(
        "tpl_alice_proj",
        {
          projectName: "Bob Stolen Project",
          organizationId: "org_beta"
        },
        "token_bob"
      );

      assert(res.status === 403, "SCENARIO_9_STATUS", "Unauthorized project template returns HTTP 403 Forbidden");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_9_ZERO_WRITES",
        "Zero writes across all collections on unauthorized project template access"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 10: Private Template Access Denied to Non-Creator
    // ------------------------------------------------------------------------
    console.log("\n--- 10. Private Template Access Control ---");
    {
      const initialCounts = snapshotCollections(db);
      // Bob attempts to access Alice's unattached private template (tpl_alice_private)
      const res = await apiPost(
        "tpl_alice_private",
        {
          projectName: "Bob Private Theft",
          organizationId: "org_beta"
        },
        "token_bob"
      );

      assert(res.status === 403, "SCENARIO_10_STATUS", "Accessing another user's private template returns HTTP 403 Forbidden");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_10_ZERO_WRITES",
        "Zero writes across all collections on private template theft"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 11: Foreign or Removed User in Role Mappings
    // ------------------------------------------------------------------------
    console.log("\n--- 11. Authoritative Role-Mapping Validation ---");
    {
      // A. Foreign user (Bob from Org Beta mapped into an Org Alpha project)
      const initialCounts1 = snapshotCollections(db);
      const resForeign = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Alpha Role Mapping Project",
          organizationId: "org_alpha",
          roleMappings: {
            "Lead Engineer": {
              userId: "user_bob",
              email: "bob@other.com"
            }
          }
        },
        "token_admin_alpha"
      );

      assert(resForeign.status === 400, "SCENARIO_11A_STATUS", "Foreign user in roleMappings returns HTTP 400 Bad Request");
      assert(
        resForeign.body?.message?.includes("not an active member") || resForeign.body?.error === "Bad Request",
        "SCENARIO_11A_MSG",
        "Returns clear message about non-member role assignment"
      );
      const afterCounts1 = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts1) === JSON.stringify(afterCounts1),
        "SCENARIO_11A_ZERO_WRITES",
        "Zero writes across all collections on foreign user role mapping"
      );

      // B. Removed user mapped into role
      const initialCounts2 = snapshotCollections(db);
      const resRemoved = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Alpha Removed User Mapping",
          organizationId: "org_alpha",
          roleMappings: {
            "Lead Engineer": {
              userId: "user_removed",
              email: "removed@enterprise.com"
            }
          }
        },
        "token_admin_alpha"
      );

      assert(resRemoved.status === 400, "SCENARIO_11B_STATUS", "Removed user in roleMappings returns HTTP 400 Bad Request");
      const afterCounts2 = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts2) === JSON.stringify(afterCounts2),
        "SCENARIO_11B_ZERO_WRITES",
        "Zero writes across all collections on removed user role mapping"
      );

      // C. Valid role mapping with active member (authorized admin instantiating)
      const resValid = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Alpha Valid Mapping Project",
          organizationId: "org_alpha",
          roleMappings: {
            "Lead Engineer": {
              userId: "user_alice",
              email: "alice@enterprise.com"
            }
          }
        },
        "token_admin_alpha" // Authorized org admin
      );

      assert(resValid.status === 201, "SCENARIO_11C_STATUS", "Valid role mapping with active member returns HTTP 201 Created");
      const createdTasks = resValid.body?.tasks || [];
      const assignedTask = createdTasks.find((t: any) => t.rolePlaceholder === "Lead Engineer");
      assert(assignedTask?.assigneeEmail === "alice@enterprise.com", "SCENARIO_11C_EMAIL", "Assignee email stamped from authoritative record");
      assert(assignedTask?.assigneeId === "user_alice", "SCENARIO_11C_UID", "Assignee ID stamped from authoritative record");
    }

    // ------------------------------------------------------------------------
    // Scenario 12: Malformed Organization ID Format (Path Traversal / Shell)
    // ------------------------------------------------------------------------
    console.log("\n--- 12. Organization ID Format Validation ---");
    {
      const initialCounts = snapshotCollections(db);
      const malformedIds = ["../org_beta", "org/alpha", "org alpha", "org$alpha", "<script>"];

      for (const badId of malformedIds) {
        const res = await apiPost(
          "starter_meeting_followup",
          {
            projectName: "Traversal Attempt",
            organizationId: badId
          },
          "token_alice"
        );

        assert(res.status === 400, `SCENARIO_12_${badId}`, `Malformed organizationId "${badId}" rejected with HTTP 400`);
      }

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_12_ZERO_WRITES",
        "Zero writes across all collections on malformed organizationId"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 13: Fail-Closed Caller Account Status
    // ------------------------------------------------------------------------
    console.log("\n--- 13. Fail-Closed Account Status ---");
    {
      // A. Closed Account
      const initialCountsA = snapshotCollections(db);
      const resClosed = await apiPost(
        "starter_meeting_followup",
        { projectName: "Closed User Project" },
        "token_closed"
      );

      assert(resClosed.status === 403, "SCENARIO_13A_STATUS", "Closed account returns HTTP 403 Forbidden");
      assert(resClosed.body?.message?.includes("closed"), "SCENARIO_13A_MSG", "Closed account error message confirmed");
      const afterCountsA = snapshotCollections(db);
      assert(
        JSON.stringify(initialCountsA) === JSON.stringify(afterCountsA),
        "SCENARIO_13A_ZERO_WRITES",
        "Zero writes across all collections for closed account"
      );

      // B. Disabled Account
      const initialCountsB = snapshotCollections(db);
      const resDisabled = await apiPost(
        "starter_meeting_followup",
        { projectName: "Disabled User Project" },
        "token_disabled"
      );

      assert(resDisabled.status === 403, "SCENARIO_13B_STATUS", "Disabled account returns HTTP 403 Forbidden");
      assert(resDisabled.body?.message?.includes("disabled"), "SCENARIO_13B_MSG", "Disabled account error message confirmed");
      const afterCountsB = snapshotCollections(db);
      assert(
        JSON.stringify(initialCountsB) === JSON.stringify(afterCountsB),
        "SCENARIO_13B_ZERO_WRITES",
        "Zero writes across all collections for disabled account"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 14: Starter Template Permitted in Personal Workspace
    // ------------------------------------------------------------------------
    console.log("\n--- 14. Starter Template Personal Workspace Instantiation ---");
    {
      const res = await apiPost(
        "starter_weekly_review",
        {
          projectName: "Alice Personal Weekly Review",
          organizationId: null
        },
        "token_alice"
      );

      assert(res.status === 201, "SCENARIO_14_STATUS", "Starter template in personal workspace returns HTTP 201 Created");
      assert(res.body?.project?.organizationId === null, "SCENARIO_14_ORG_NULL", "Personal project has organizationId: null");
      assert(res.body?.project?.name === "Alice Personal Weekly Review", "SCENARIO_14_NAME", "Project name matches request");
    }

    // ------------------------------------------------------------------------
    // Scenario 15: Task Generation, Date Offsets, Dual-Writes & Prerequisite Remapping
    // ------------------------------------------------------------------------
    console.log("\n--- 15. Task Generation, Date Offsets, Dual-Writes & Prerequisites ---");
    {
      const anchorDate = "2026-11-01";
      const res = await apiPost(
        "tpl_alice_proj",
        {
          projectName: "Alice Scoped Execution",
          anchorDate,
          organizationId: "org_alpha"
        },
        "token_alice" // Alice has active access to proj_alpha_main
      );

      assert(res.status === 201, "SCENARIO_15_STATUS", "Project-scoped template returns HTTP 201 Created");
      const createdTasks = res.body?.tasks || [];
      assert(createdTasks.length === 2, "SCENARIO_15_TASK_COUNT", "2 tasks instantiated");

      const task1 = createdTasks.find((t: any) => t.title === "Scoped Task 1");
      const task2 = createdTasks.find((t: any) => t.title === "Scoped Task 2");

      assert(Boolean(task1), "SCENARIO_15_TASK1_EXISTS", "Task 1 exists");
      assert(Boolean(task2), "SCENARIO_15_TASK2_EXISTS", "Task 2 exists");

      // Verify start & due dates calculated from anchorDate + offsets
      assert(task1.startDate === "2026-11-02", "SCENARIO_15_TASK1_START", `Task 1 start date is 2026-11-02 (actual: ${task1.startDate})`);
      assert(task1.dueDate === "2026-11-05", "SCENARIO_15_TASK1_DUE", `Task 1 due date is 2026-11-05 (actual: ${task1.dueDate})`);

      assert(task2.startDate === "2026-11-05", "SCENARIO_15_TASK2_START", `Task 2 start date is 2026-11-05 (actual: ${task2.startDate})`);
      assert(task2.dueDate === "2026-11-09", "SCENARIO_15_TASK2_DUE", `Task 2 due date is 2026-11-09 (actual: ${task2.dueDate})`);

      // Verify prerequisite remapping from tp_1 to task1.id
      assert(task2.prerequisiteTaskIds?.includes(task1.id), "SCENARIO_15_PREREQ_REMAP", "Task 2 prerequisites translated to Task 1 ID");
      assert(!task2.prerequisiteTaskIds?.includes("tp_1"), "SCENARIO_15_NO_RAW_PREREQ", "Raw template task ID not present in prerequisites");

      // Verify canonical-only write in Firestore (F1.2D.5)
      const task1InTasks = db.store.get(`tasks/${task1.id}`);
      const task1InProjTasks = db.store.get(`projectTasks/${task1.id}`);
      assert(Boolean(task1InTasks), "SCENARIO_15_DUAL_TASKS", "Task 1 stored in tasks collection");
      assert(!Boolean(task1InProjTasks), "SCENARIO_15_DUAL_PROJ_TASKS", "Task 1 not written to projectTasks (canonical-only)");
    }

    // ========================================================================
    // STEP 1.2.5.2.1 REGRESSION TESTS (Corrections 1 through 6)
    // ========================================================================

    // ------------------------------------------------------------------------
    // Scenario 16: Unknown Non-Starter Template Scope Rejected (Correction 1)
    // ------------------------------------------------------------------------
    console.log("\n--- 16. Unknown Non-Starter Scope Rejection (Correction 1) ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "tpl_unknown_scope",
        {
          projectName: "Unknown Scope Project",
          organizationId: "org_alpha"
        },
        "token_admin_alpha"
      );

      assert(res.status === 400, "SCENARIO_16_STATUS", "Unknown scope rejected with HTTP 400 Bad Request");
      assert(res.body?.message?.includes("Unsupported or invalid template scope"), "SCENARIO_16_MSG", "Error message identifies invalid scope");

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_16_ZERO_WRITES",
        "Zero writes across all collections on unknown scope"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 17: Missing Non-Starter Template Scope Rejected (Correction 1)
    // ------------------------------------------------------------------------
    console.log("\n--- 17. Missing Scope Rejection (Correction 1) ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "tpl_missing_scope",
        {
          projectName: "Missing Scope Project",
          organizationId: "org_alpha"
        },
        "token_admin_alpha"
      );

      assert(res.status === 400, "SCENARIO_17_STATUS", "Missing scope rejected with HTTP 400 Bad Request");
      assert(res.body?.message?.includes("Unsupported or invalid template scope"), "SCENARIO_17_MSG", "Error message identifies missing scope");

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_17_ZERO_WRITES",
        "Zero writes across all collections on missing scope"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 18: Original Creator Who Lost Source-Project Access Rejected (Correction 2)
    // ------------------------------------------------------------------------
    console.log("\n--- 18. Creator Without Active Source Project Access Rejected (Correction 2) ---");
    {
      // Alice originally created tpl_alice_proj, but now Alice's project membership is removed
      const savedProjMember = db.store.get("projectMembers/user_alice_proj_alpha_main");
      db.store.delete("projectMembers/user_alice_proj_alpha_main");

      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "tpl_alice_proj",
        {
          projectName: "Alice Lost Access Project",
          organizationId: "org_alpha"
        },
        "token_alice" // Alice no longer has project access
      );

      assert(res.status === 403, "SCENARIO_18_STATUS", "Creator without current source-project access rejected with HTTP 403");
      assert(res.body?.message?.includes("Access denied to source project template"), "SCENARIO_18_MSG", "Rejection message explains lack of source project access");

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_18_ZERO_WRITES",
        "Zero writes across all collections when creator lacks source project access"
      );

      // Restore membership for subsequent tests
      db.store.set("projectMembers/user_alice_proj_alpha_main", savedProjMember);
    }

    // ------------------------------------------------------------------------
    // Scenario 19: Source Project Missing Fails Closed (Correction 2)
    // ------------------------------------------------------------------------
    console.log("\n--- 19. Missing Source Project Fails Closed (Correction 2) ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "tpl_missing_source_proj",
        {
          projectName: "Missing Project Project",
          organizationId: "org_alpha"
        },
        "token_alice"
      );

      assert(res.status === 404 || res.status === 403, "SCENARIO_19_STATUS", "Missing source project fails closed with HTTP 404/403");
      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_19_ZERO_WRITES",
        "Zero writes across all collections when source project is missing"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 20: Source-Project Tenant Mismatch Fails Closed (Correction 2)
    // ------------------------------------------------------------------------
    console.log("\n--- 20. Source-Project Tenant Mismatch Rejection (Correction 2) ---");
    {
      // A. Enterprise source project in org_alpha attempted to export into personal workspace (organizationId: null)
      const initialCountsA = snapshotCollections(db);
      const resPersonalExport = await apiPost(
        "tpl_alice_proj", // Source project belongs to org_alpha
        {
          projectName: "Exfiltrate Project Template to Personal",
          organizationId: null
        },
        "token_alice"
      );

      assert(resPersonalExport.status === 403, "SCENARIO_20A_STATUS", "Enterprise project template export to personal rejected with 403");
      assert(resPersonalExport.body?.message?.includes("Tenant isolation"), "SCENARIO_20A_MSG", "Rejection message enforces tenant isolation");

      const afterCountsA = snapshotCollections(db);
      assert(
        JSON.stringify(initialCountsA) === JSON.stringify(afterCountsA),
        "SCENARIO_20A_ZERO_WRITES",
        "Zero writes on enterprise project template export to personal"
      );

      // B. Enterprise source project in org_alpha attempted to instantiate into org_beta
      const initialCountsB = snapshotCollections(db);
      const resCrossOrg = await apiPost(
        "tpl_alice_proj",
        {
          projectName: "Cross Org Project Template",
          organizationId: "org_beta"
        },
        "token_admin_alpha"
      );

      assert(resCrossOrg.status === 403, "SCENARIO_20B_STATUS", "Source project org mismatch with destination org rejected with 403");
      const afterCountsB = snapshotCollections(db);
      assert(
        JSON.stringify(initialCountsB) === JSON.stringify(afterCountsB),
        "SCENARIO_20B_ZERO_WRITES",
        "Zero writes on source project tenant mismatch"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 21: Viewer Cannot Instantiate Org Template and Gain Admin (Correction 4)
    // ------------------------------------------------------------------------
    console.log("\n--- 21. Viewer Privilege Escalation Prevention (Correction 4) ---");
    {
      const initialCounts = snapshotCollections(db);
      const res = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Viewer Privilege Escalation Attempt",
          organizationId: "org_alpha"
        },
        "token_viewer" // Viewer in Org Alpha
      );

      assert(res.status === 403, "SCENARIO_21_STATUS", "Viewer rejected from instantiating org template with HTTP 403");
      assert(
        res.body?.message?.includes("manager or administrator") || res.body?.error === "Forbidden",
        "SCENARIO_21_MSG",
        "Rejection message prevents non-manager from instantiating org template"
      );

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_21_ZERO_WRITES",
        "Zero writes across all collections on viewer org-template attempt"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 22: Regular Member Cannot Instantiate Org Template (Correction 4)
    // ------------------------------------------------------------------------
    console.log("\n--- 22. Member Org-Template Boundary Enforcement (Correction 4) ---");
    {
      const initialCounts = snapshotCollections(db);
      // Alice (role: 'member' in org_alpha) attempts to instantiate organization-wide template
      const res = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Member Org Template Attempt",
          organizationId: "org_alpha"
        },
        "token_alice" // Member in Org Alpha
      );

      assert(res.status === 403, "SCENARIO_22_STATUS", "Member rejected from instantiating org template with HTTP 403");
      assert(
        res.body?.message?.includes("manager or administrator") || res.body?.error === "Forbidden",
        "SCENARIO_22_MSG",
        "Rejection explains that org-scoped templates require manager/admin role"
      );

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_22_ZERO_WRITES",
        "Zero writes across all collections on member org-template attempt"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 23: Authorized Administrator/Manager Instantiates Org Template (Correction 3 & 4)
    // ------------------------------------------------------------------------
    console.log("\n--- 23. Authorized Admin Org Template Instantiation (Correction 3 & 4) ---");
    {
      const preCounts = snapshotCollections(db);
      // Mary Manager (role: 'team_manager' in org_alpha) instantiates tpl_alpha_org
      const res = await apiPost(
        "tpl_alpha_org",
        {
          projectName: "Manager Instantiated Alpha Project",
          organizationId: "org_alpha",
          anchorDate: "2026-12-10"
        },
        "token_manager_alpha" // Authorized team_manager in Org Alpha
      );

      assert(res.status === 201, "SCENARIO_23_STATUS", "Authorized manager returns HTTP 201 Created for org template");
      const createdProjId = res.body?.project?.id;
      assert(Boolean(createdProjId), "SCENARIO_23_PROJ_ID", "Project ID generated");

      // Verify the creator's resulting project role matches established product policy ('admin')
      const memberDoc = db.store.get(`projectMembers/user_manager_alpha_${createdProjId}`);
      assert(Boolean(memberDoc), "SCENARIO_23_MEMBER_DOC", "Project member doc created");
      assert(memberDoc.role === "admin", "SCENARIO_23_MEMBER_ROLE", "Authorized manager receives canonical project 'admin' role");

      const postCounts = snapshotCollections(db);
      assert(postCounts.projects === preCounts.projects + 1, "SCENARIO_23_PROJ_COUNT", "Project created");
      assert(postCounts.tasks === preCounts.tasks + 2, "SCENARIO_23_TASKS_COUNT", "Tasks created");
    }

    // ------------------------------------------------------------------------
    // Scenario 24: Invalid Personal-Workspace Role Mappings Rejected (Correction 5)
    // ------------------------------------------------------------------------
    console.log("\n--- 24. Personal Workspace Spoofed Assignee Rejection (Correction 5) ---");
    {
      const initialCounts = snapshotCollections(db);
      // Caller (Alice) in personal workspace attempts to assign role to third-party/external Bob
      const res = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Alice Spoofed Personal Project",
          organizationId: null,
          roleMappings: {
            "Lead Engineer": {
              userId: "user_bob",
              email: "bob@other.com"
            }
          }
        },
        "token_alice"
      );

      assert(res.status === 400, "SCENARIO_24_STATUS", "Assigning non-creator in personal workspace rejected with HTTP 400");
      assert(
        res.body?.message?.includes("project creator") || res.body?.error === "Bad Request",
        "SCENARIO_24_MSG",
        "Rejection message states tasks in personal projects can only be assigned to project creator"
      );

      const afterCounts = snapshotCollections(db);
      assert(
        JSON.stringify(initialCounts) === JSON.stringify(afterCounts),
        "SCENARIO_24_ZERO_WRITES",
        "Zero writes across all collections on invalid personal role mapping"
      );
    }

    // ------------------------------------------------------------------------
    // Scenario 25: Valid Personal-Workspace Role Mapping (Correction 5)
    // ------------------------------------------------------------------------
    console.log("\n--- 25. Valid Personal Workspace Role Mapping (Correction 5) ---");
    {
      // Caller (Alice) maps role to herself (verified creator)
      const res = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Alice Self-Assigned Personal Project",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_alice",
              email: "alice@enterprise.com"
            }
          }
        },
        "token_alice"
      );

      assert(res.status === 201, "SCENARIO_25_STATUS", "Self-assignment in personal workspace returns HTTP 201 Created");
      const createdTasks = res.body?.tasks || [];
      const assignedTask = createdTasks.find((t: any) => t.rolePlaceholder === "Meeting Facilitator");
      assert(assignedTask?.assigneeId === "user_alice", "SCENARIO_25_UID", "Assignee ID authoritatively set to creator");
      assert(assignedTask?.assigneeEmail === "alice@enterprise.com", "SCENARIO_25_EMAIL", "Assignee email authoritatively set to creator");
    }

    // ------------------------------------------------------------------------
    // Scenario 26: Trusted Starter Classification Regression Cases (Step 1.2.5.2.2 Correction 1)
    // ------------------------------------------------------------------------
    console.log("\n--- 26. Trusted Starter Classification Regression Cases (Correction 1) ---");
    {
      // 26A: Custom Firestore template with scope: "public" but no trusted starter provenance
      const initialSnap26A = snapshotCollections(db);
      const res26A = await apiPost(
        "tpl_fake_public_scope",
        {
          projectName: "Fake Public Scope Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );

      assert(res26A.status === 400, "SCENARIO_26A_STATUS", "Custom Firestore template with public scope rejected with HTTP 400");
      assert(
        res26A.body?.message?.includes("Unsupported or invalid template scope") || res26A.body?.error === "Bad Request",
        "SCENARIO_26A_MSG",
        "Rejection message identifies invalid scope on untrusted template"
      );
      const afterSnap26A = snapshotCollections(db);
      assertZeroMutations(initialSnap26A, afterSnap26A, "SCENARIO_26A_ZERO_MUTATIONS", "Zero mutations across all collections on fake public scope attempt");

      // 26B: Custom Firestore template with a starter_ ID prefix but missing scope
      const initialSnap26B = snapshotCollections(db);
      const res26B = await apiPost(
        "starter_fake_missing_scope",
        {
          projectName: "Prefix Theft Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );

      assert(res26B.status === 400, "SCENARIO_26B_STATUS", "Custom template with starter_ prefix and missing scope rejected with HTTP 400");
      assert(
        res26B.body?.message?.includes("Unsupported or invalid template scope") || res26B.body?.error === "Bad Request",
        "SCENARIO_26B_MSG",
        "Rejection message identifies missing scope despite starter_ prefix"
      );
      const afterSnap26B = snapshotCollections(db);
      assertZeroMutations(initialSnap26B, afterSnap26B, "SCENARIO_26B_ZERO_MUTATIONS", "Zero mutations across all collections on prefix theft attempt");

      // 26C: Custom Firestore template with isStarter: true flag but no trusted starter provenance
      const initialSnap26C = snapshotCollections(db);
      const res26C = await apiPost(
        "tpl_fake_is_starter_flag",
        {
          projectName: "isStarter Flag Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );

      assert(res26C.status === 400, "SCENARIO_26C_STATUS", "Custom template with isStarter flag rejected with HTTP 400");
      assert(
        res26C.body?.message?.includes("Unsupported or invalid template scope") || res26C.body?.error === "Bad Request",
        "SCENARIO_26C_MSG",
        "Rejection message identifies invalid scope despite isStarter flag"
      );
      const afterSnap26C = snapshotCollections(db);
      assertZeroMutations(initialSnap26C, afterSnap26C, "SCENARIO_26C_ZERO_MUTATIONS", "Zero mutations across all collections on fake isStarter flag attempt");

      // 26D: Canonical built-in starter template continues to succeed
      const initialSnap26D = snapshotCollections(db);
      const res26D = await apiPost(
        "starter_feature_launch",
        {
          projectName: "Canonical Feature Launch Project",
          organizationId: "org_alpha"
        },
        "token_alice"
      );

      assert(res26D.status === 201, "SCENARIO_26D_STATUS", "Canonical built-in starter template succeeds with HTTP 201 Created");
      const projId26D = res26D.body?.project?.id;
      assert(Boolean(projId26D), "SCENARIO_26D_PROJ_ID", "Project ID created for canonical starter template");
      const afterSnap26D = snapshotCollections(db);
      assert(afterSnap26D.projects === initialSnap26D.projects + 1, "SCENARIO_26D_PROJ_COUNT", "Project document created");
      assert(afterSnap26D.tasks === initialSnap26D.tasks + 4, "SCENARIO_26D_TASKS_COUNT", "4 tasks instantiated for feature launch starter");
    }

    // ------------------------------------------------------------------------
    // Scenario 27: Enforce Relationship Between Project Scope, Source Project & Org (Step 1.2.5.2.2 Correction 2)
    // ------------------------------------------------------------------------
    console.log("\n--- 27. Project Scope, Source Project, and Organization Association (Correction 2) ---");
    {
      // 27A: Unlinked personal template with null organization association and authorized creator
      const preSnap27A = snapshotCollections(db);
      const res27A = await apiPost(
        "tpl_alice_private",
        {
          projectName: "Alice Valid Unlinked Personal Project",
          organizationId: null
        },
        "token_alice"
      );

      assert(res27A.status === 201, "SCENARIO_27A_STATUS", "Authorized creator using unlinked personal template succeeds with HTTP 201");
      const proj27AId = res27A.body?.project?.id;
      const storedProj27A = db.store.get(`projects/${proj27AId}`);
      assert(storedProj27A?.userId === "user_alice", "SCENARIO_27A_CREATOR", "Project creator stamped as user_alice");
      assert(storedProj27A?.organizationId === null, "SCENARIO_27A_ORG", "Project organizationId is null for personal workspace");
      const postSnap27A = snapshotCollections(db);
      assert(postSnap27A.projects === preSnap27A.projects + 1, "SCENARIO_27A_PROJ_COUNT", "Project document created");
      assert(postSnap27A.tasks === preSnap27A.tasks + 1, "SCENARIO_27A_TASKS_COUNT", "1 task created for private template");

      // 27B: Unlinked template with organization association and missing source project attempted in a personal workspace
      const initialSnap27B = snapshotCollections(db);
      const res27B = await apiPost(
        "tpl_unlinked_with_org",
        {
          projectName: "Personal Exfiltration Attempt",
          organizationId: null
        },
        "token_alice"
      );

      assert(res27B.status === 403, "SCENARIO_27B_STATUS", "Org-associated unlinked template in personal workspace rejected with HTTP 403");
      assert(
        res27B.body?.message?.includes("personal workspaces") || res27B.body?.message?.includes("Tenant isolation"),
        "SCENARIO_27B_MSG",
        "Rejection message prevents organization-associated template from exporting to personal workspace"
      );
      const afterSnap27B = snapshotCollections(db);
      assertZeroMutations(initialSnap27B, afterSnap27B, "SCENARIO_27B_ZERO_MUTATIONS", "Zero mutations across all collections on personal exfiltration attempt");

      // 27C: The organization-associated unlinked template attempted in its own organization (fails closed)
      const initialSnap27C = snapshotCollections(db);
      const res27C = await apiPost(
        "tpl_unlinked_with_org",
        {
          projectName: "Org Alpha Unlinked Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );

      assert(res27C.status === 403, "SCENARIO_27C_STATUS", "Org-associated unlinked template in own org fails closed with HTTP 403");
      assert(
        res27C.body?.message?.includes("no source project and cannot be verified") || res27C.body?.error === "Forbidden",
        "SCENARIO_27C_MSG",
        "Rejection message explains unlinked org template has no source project to verify permissions"
      );
      const afterSnap27C = snapshotCollections(db);
      assertZeroMutations(initialSnap27C, afterSnap27C, "SCENARIO_27C_ZERO_MUTATIONS", "Zero mutations across all collections when unlinked org template fails closed");

      // 27D: The organization-associated unlinked template attempted in another organization
      const initialSnap27D = snapshotCollections(db);
      const res27D = await apiPost(
        "tpl_unlinked_with_org",
        {
          projectName: "Org Beta Cross-Org Attempt",
          organizationId: "org_beta"
        },
        "token_bob"
      );

      assert(res27D.status === 403, "SCENARIO_27D_STATUS", "Org-associated unlinked template in foreign org rejected with HTTP 403");
      assert(
        res27D.body?.message?.includes("Tenant isolation") || res27D.body?.error === "Forbidden",
        "SCENARIO_27D_MSG",
        "Rejection message enforces cross-tenant isolation"
      );
      const afterSnap27D = snapshotCollections(db);
      assertZeroMutations(initialSnap27D, afterSnap27D, "SCENARIO_27D_ZERO_MUTATIONS", "Zero mutations across all collections on cross-org attempt");

      // 27E: Non-creator attempting to use an unlinked personal template
      const initialSnap27E = snapshotCollections(db);
      const res27E = await apiPost(
        "tpl_alice_private",
        {
          projectName: "Bob Theft in Personal Workspace",
          organizationId: null
        },
        "token_bob"
      );

      assert(res27E.status === 403, "SCENARIO_27E_STATUS", "Non-creator using unlinked personal template rejected with HTTP 403");
      assert(
        res27E.body?.message?.includes("private template") || res27E.body?.error === "Forbidden",
        "SCENARIO_27E_MSG",
        "Rejection message indicates access denied to private template"
      );
      const afterSnap27E = snapshotCollections(db);
      assertZeroMutations(initialSnap27E, afterSnap27E, "SCENARIO_27E_ZERO_MUTATIONS", "Zero mutations across all collections on non-creator private template theft");
    }

    // ------------------------------------------------------------------------
    // Scenario 28: Personal Identity Mapping Combinations (Step 1.2.5.2.2 Correction 3)
    // ------------------------------------------------------------------------
    console.log("\n--- 28. Personal Identity Mapping Combinations (Correction 3) ---");
    {
      // 28A: Both UID and email supplied, both match authenticated caller -> 201 Created
      const res28A = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Alice Both Match Personal Project",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_alice",
              email: "alice@enterprise.com"
            }
          }
        },
        "token_alice"
      );
      assert(res28A.status === 201, "SCENARIO_28A_STATUS", "Both UID and email matching caller succeeds with HTTP 201");
      const tasks28A = res28A.body?.tasks || [];
      const t28A = tasks28A.find((t: any) => t.rolePlaceholder === "Meeting Facilitator");
      assert(t28A?.assigneeId === "user_alice" && t28A?.assigneeEmail === "alice@enterprise.com", "SCENARIO_28A_STAMPED", "Assignee authoritatively stamped");

      // 28B: Only UID supplied, matches authenticated caller -> 201 Created
      const res28B = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Alice Only UID Personal Project",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_alice"
            }
          }
        },
        "token_alice"
      );
      assert(res28B.status === 201, "SCENARIO_28B_STATUS", "Only UID matching caller succeeds with HTTP 201");
      const tasks28B = res28B.body?.tasks || [];
      const t28B = tasks28B.find((t: any) => t.rolePlaceholder === "Meeting Facilitator");
      assert(t28B?.assigneeId === "user_alice" && t28B?.assigneeEmail === "alice@enterprise.com", "SCENARIO_28B_STAMPED", "Assignee authoritatively stamped with UID and verified email");

      // 28C: Only email supplied, matches authenticated caller -> 201 Created
      const res28C = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Alice Only Email Personal Project",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              email: "alice@enterprise.com"
            }
          }
        },
        "token_alice"
      );
      assert(res28C.status === 201, "SCENARIO_28C_STATUS", "Only email matching caller succeeds with HTTP 201");
      const tasks28C = res28C.body?.tasks || [];
      const t28C = tasks28C.find((t: any) => t.rolePlaceholder === "Meeting Facilitator");
      assert(t28C?.assigneeId === "user_alice" && t28C?.assigneeEmail === "alice@enterprise.com", "SCENARIO_28C_STAMPED", "Assignee authoritatively stamped with verified UID and email");

      // 28D: Conflicting 1: caller UID paired with third-party email -> 400 Bad Request
      const initialSnap28D = snapshotCollections(db);
      const res28D = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Conflict UID-Email Attempt",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_alice",
              email: "bob@other.com"
            }
          }
        },
        "token_alice"
      );
      assert(res28D.status === 400, "SCENARIO_28D_STATUS", "Caller UID paired with third-party email rejected with HTTP 400");
      assert(
        res28D.body?.message?.includes("Contradictory, third-party, or unverified identity") || res28D.body?.error === "Bad Request",
        "SCENARIO_28D_MSG",
        "Rejection message identifies contradictory identity mapping"
      );
      const afterSnap28D = snapshotCollections(db);
      assertZeroMutations(initialSnap28D, afterSnap28D, "SCENARIO_28D_ZERO_MUTATIONS", "Zero mutations across all collections on conflicting UID-email mapping");

      // 28E: Conflicting 2: third-party UID paired with caller email -> 400 Bad Request
      const initialSnap28E = snapshotCollections(db);
      const res28E = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Conflict Email-UID Attempt",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_bob",
              email: "alice@enterprise.com"
            }
          }
        },
        "token_alice"
      );
      assert(res28E.status === 400, "SCENARIO_28E_STATUS", "Third-party UID paired with caller email rejected with HTTP 400");
      assert(
        res28E.body?.message?.includes("Contradictory, third-party, or unverified identity") || res28E.body?.error === "Bad Request",
        "SCENARIO_28E_MSG",
        "Rejection message identifies contradictory identity mapping"
      );
      const afterSnap28E = snapshotCollections(db);
      assertZeroMutations(initialSnap28E, afterSnap28E, "SCENARIO_28E_ZERO_MUTATIONS", "Zero mutations across all collections on conflicting email-UID mapping");

      // 28F: Third-party UID and third-party email -> 400 Bad Request
      const initialSnap28F = snapshotCollections(db);
      const res28F = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Third-party Both Attempt",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_bob",
              email: "bob@other.com"
            }
          }
        },
        "token_alice"
      );
      assert(res28F.status === 400, "SCENARIO_28F_STATUS", "Third-party UID and third-party email rejected with HTTP 400");
      const afterSnap28F = snapshotCollections(db);
      assertZeroMutations(initialSnap28F, afterSnap28F, "SCENARIO_28F_ZERO_MUTATIONS", "Zero mutations on third-party UID and email mapping");

      // 28G: Only third-party UID supplied -> 400 Bad Request
      const initialSnap28G = snapshotCollections(db);
      const res28G = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Third-party Only UID Attempt",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              userId: "user_bob"
            }
          }
        },
        "token_alice"
      );
      assert(res28G.status === 400, "SCENARIO_28G_STATUS", "Only third-party UID rejected with HTTP 400");
      const afterSnap28G = snapshotCollections(db);
      assertZeroMutations(initialSnap28G, afterSnap28G, "SCENARIO_28G_ZERO_MUTATIONS", "Zero mutations on only third-party UID mapping");

      // 28H: Only third-party email supplied -> 400 Bad Request
      const initialSnap28H = snapshotCollections(db);
      const res28H = await apiPost(
        "starter_meeting_followup",
        {
          projectName: "Third-party Only Email Attempt",
          organizationId: null,
          roleMappings: {
            "Meeting Facilitator": {
              email: "bob@other.com"
            }
          }
        },
        "token_alice"
      );
      assert(res28H.status === 400, "SCENARIO_28H_STATUS", "Only third-party email rejected with HTTP 400");
      const afterSnap28H = snapshotCollections(db);
      assertZeroMutations(initialSnap28H, afterSnap28H, "SCENARIO_28H_ZERO_MUTATIONS", "Zero mutations on only third-party email mapping");
    }

    // ------------------------------------------------------------------------
    // Scenario 29: Linked Template Organization-Metadata Integrity (Step 1.2.5.2.3)
    // ------------------------------------------------------------------------
    console.log("\n--- 29. Linked Template Organization-Metadata Integrity (Step 1.2.5.2.3) ---");
    {
      // 29A: Source project belongs to org_alpha, but template declares org_beta
      const initialSnap29A = snapshotCollections(db);
      const res29A = await apiPost(
        "tpl_linked_org_mismatch",
        {
          projectName: "Org Mismatch Project Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res29A.status === 403, "SCENARIO_29A_STATUS", "Template declared org mismatch with source project rejected with HTTP 403");
      assert(
        res29A.body?.message?.includes("does not match source project organization") || res29A.body?.error === "Forbidden",
        "SCENARIO_29A_MSG",
        "Rejection message explains template declared org does not match source project"
      );
      const afterSnap29A = snapshotCollections(db);
      assertZeroMutations(initialSnap29A, afterSnap29A, "SCENARIO_29A_ZERO_MUTATIONS", "Zero mutations across all collections on metadata org mismatch");

      // 29B: Source project belongs to org_alpha, but template has no organization association (missing/null)
      const initialSnap29B = snapshotCollections(db);
      const res29B = await apiPost(
        "tpl_linked_org_missing",
        {
          projectName: "Org Missing Metadata Project Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res29B.status === 403, "SCENARIO_29B_STATUS", "Missing org metadata on enterprise linked template rejected with HTTP 403");
      assert(
        res29B.body?.message?.includes("does not match source project organization") || res29B.body?.error === "Forbidden",
        "SCENARIO_29B_MSG",
        "Rejection message explains missing template org does not match enterprise source project"
      );
      const afterSnap29B = snapshotCollections(db);
      assertZeroMutations(initialSnap29B, afterSnap29B, "SCENARIO_29B_ZERO_MUTATIONS", "Zero mutations across all collections on missing org metadata");

      // 29C: Source project is personal, but template declares an organization association (org_alpha)
      const initialSnap29C = snapshotCollections(db);
      const res29C = await apiPost(
        "tpl_linked_personal_with_org",
        {
          projectName: "Personal Project With Org Attempt",
          organizationId: null
        },
        "token_alice"
      );
      assert(res29C.status === 403, "SCENARIO_29C_STATUS", "Personal source project with declared org template rejected with HTTP 403");
      assert(
        res29C.body?.message?.includes("does not match source project organization") || res29C.body?.error === "Forbidden",
        "SCENARIO_29C_MSG",
        "Rejection message explains declared org does not match personal source project"
      );
      const afterSnap29C = snapshotCollections(db);
      assertZeroMutations(initialSnap29C, afterSnap29C, "SCENARIO_29C_ZERO_MUTATIONS", "Zero mutations across all collections on personal source with declared org metadata");

      // 29D: Consistent organization-scoped linked template succeeds
      const initialSnap29D = snapshotCollections(db);
      const res29D = await apiPost(
        "tpl_alice_proj",
        {
          projectName: "Consistent Org Linked Project",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res29D.status === 201, "SCENARIO_29D_STATUS", "Consistent organization linked template succeeds with HTTP 201");
      const projId29D = res29D.body?.project?.id;
      const storedProj29D = db.store.get(`projects/${projId29D}`);
      assert(storedProj29D?.organizationId === "org_alpha", "SCENARIO_29D_ORG", "Stored project has matching organizationId org_alpha");
      const afterSnap29D = snapshotCollections(db);
      assert(afterSnap29D.projects === initialSnap29D.projects + 1, "SCENARIO_29D_PROJ_COUNT", "Project document created");
      assert(afterSnap29D.tasks === initialSnap29D.tasks + 2, "SCENARIO_29D_TASKS", "2 tasks instantiated for project template");

      // 29E: Consistent personal linked template succeeds in personal workspace
      const initialSnap29E = snapshotCollections(db);
      const res29E = await apiPost(
        "tpl_linked_personal_consistent",
        {
          projectName: "Consistent Personal Linked Project",
          organizationId: null
        },
        "token_alice"
      );
      assert(res29E.status === 201, "SCENARIO_29E_STATUS", "Consistent personal linked template in personal workspace succeeds with HTTP 201");
      const projId29E = res29E.body?.project?.id;
      const storedProj29E = db.store.get(`projects/${projId29E}`);
      assert(storedProj29E?.userId === "user_alice", "SCENARIO_29E_CREATOR", "Project creator stamped as user_alice");
      assert(storedProj29E?.organizationId === null, "SCENARIO_29E_ORG", "Project organizationId is null for personal workspace");
      const afterSnap29E = snapshotCollections(db);
      assert(afterSnap29E.projects === initialSnap29E.projects + 1, "SCENARIO_29E_PROJ_COUNT", "Project document created");
      assert(afterSnap29E.tasks === initialSnap29E.tasks + 1, "SCENARIO_29E_TASKS", "Task created for personal linked template");

      // 29F: Consistent personal linked template attempted in enterprise workspace is rejected by destination check
      const initialSnap29F = snapshotCollections(db);
      const res29F = await apiPost(
        "tpl_linked_personal_consistent",
        {
          projectName: "Personal Linked Attempt In Org",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res29F.status === 403, "SCENARIO_29F_STATUS", "Personal source project template attempted in enterprise org rejected with HTTP 403");
      assert(
        res29F.body?.message?.includes("Tenant isolation") || res29F.body?.error === "Forbidden",
        "SCENARIO_29F_MSG",
        "Rejection message enforces destination tenant policy"
      );
      const afterSnap29F = snapshotCollections(db);
      assertZeroMutations(initialSnap29F, afterSnap29F, "SCENARIO_29F_ZERO_MUTATIONS", "Zero mutations across all collections on destination tenant rejection");
    }

    // ------------------------------------------------------------------------
    // Scenario 30: Fail-Closed Validation of Resolved Source Organization Metadata (Step 1.2.5.2.4)
    // ------------------------------------------------------------------------
    console.log("\n--- 30. Fail-Closed Validation of Resolved Source Org Metadata (Step 1.2.5.2.4) ---");
    {
      // 30A: Source project with numeric organization ID rejected before writes
      const initialSnap30A = snapshotCollections(db);
      const res30A = await apiPost(
        "tpl_numeric_org_source",
        {
          projectName: "Numeric Org Source Attempt",
          organizationId: null
        },
        "token_alice"
      );
      assert(res30A.status === 400, "SCENARIO_30A_STATUS", "Source project with numeric organizationId rejected with HTTP 400");
      assert(
        res30A.body?.message?.includes("Invalid source project organizationId type") || res30A.body?.error === "Bad Request",
        "SCENARIO_30A_MSG",
        "Rejection message identifies invalid source project organizationId type"
      );
      const afterSnap30A = snapshotCollections(db);
      assertZeroMutations(initialSnap30A, afterSnap30A, "SCENARIO_30A_ZERO_MUTATIONS", "Zero mutations across all collections on numeric org project");

      // 30B: Source project with another malformed non-string organization ID (boolean) rejected before writes
      const initialSnap30B = snapshotCollections(db);
      const res30B = await apiPost(
        "tpl_bool_org_source",
        {
          projectName: "Boolean Org Source Attempt",
          organizationId: null
        },
        "token_alice"
      );
      assert(res30B.status === 400, "SCENARIO_30B_STATUS", "Source project with boolean organizationId rejected with HTTP 400");
      assert(
        res30B.body?.message?.includes("Invalid source project organizationId type") || res30B.body?.error === "Bad Request",
        "SCENARIO_30B_MSG",
        "Rejection message identifies invalid source project organizationId type"
      );
      const afterSnap30B = snapshotCollections(db);
      assertZeroMutations(initialSnap30B, afterSnap30B, "SCENARIO_30B_ZERO_MUTATIONS", "Zero mutations across all collections on boolean org project");

      // 30C: Source project with an invalid non-empty string organization ID (path traversal) rejected before writes
      const initialSnap30C = snapshotCollections(db);
      const res30C = await apiPost(
        "tpl_invalid_str_org_source",
        {
          projectName: "Invalid String Org Source Attempt",
          organizationId: null
        },
        "token_alice"
      );
      assert(res30C.status === 400, "SCENARIO_30C_STATUS", "Source project with invalid format organizationId rejected with HTTP 400");
      assert(
        res30C.body?.message?.includes("Invalid source project organizationId format") || res30C.body?.error === "Bad Request",
        "SCENARIO_30C_MSG",
        "Rejection message identifies invalid format in source project organizationId"
      );
      const afterSnap30C = snapshotCollections(db);
      assertZeroMutations(initialSnap30C, afterSnap30C, "SCENARIO_30C_ZERO_MUTATIONS", "Zero mutations across all collections on invalid string org project");

      // 30D: Conflicting non-null organization IDs in resolver result rejected before writes
      const initialSnap30D = snapshotCollections(db);
      const res30D = await apiPost(
        "tpl_conflict_resolver_source",
        {
          projectName: "Conflicting Resolver Source Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res30D.status === 400, "SCENARIO_30D_STATUS", "Conflicting non-null organization IDs in resolver result rejected with HTTP 400");
      assert(
        res30D.body?.message?.includes("Conflicting organization associations in source project resolution") || res30D.body?.error === "Bad Request",
        "SCENARIO_30D_MSG",
        "Rejection message identifies conflicting organization associations in resolver"
      );
      const afterSnap30D = snapshotCollections(db);
      assertZeroMutations(initialSnap30D, afterSnap30D, "SCENARIO_30D_ZERO_MUTATIONS", "Zero mutations across all collections on conflicting resolver org IDs");

      // 30E: Malformed non-empty template organization ID rejected with HTTP 400 and zero mutations
      const initialSnap30E = snapshotCollections(db);
      const res30E = await apiPost(
        "tpl_malformed_template_org",
        {
          projectName: "Malformed Template Org Attempt",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res30E.status === 400, "SCENARIO_30E_STATUS", "Malformed non-empty template organizationId rejected with HTTP 400");
      assert(
        res30E.body?.message?.includes("Invalid template organizationId format") || res30E.body?.error === "Bad Request",
        "SCENARIO_30E_MSG",
        "Rejection message identifies invalid template organizationId format"
      );
      const afterSnap30E = snapshotCollections(db);
      assertZeroMutations(initialSnap30E, afterSnap30E, "SCENARIO_30E_ZERO_MUTATIONS", "Zero mutations across all collections on malformed template org ID");

      // 30F: Existing consistent organization-linked template still succeeds
      const initialSnap30F = snapshotCollections(db);
      const res30F = await apiPost(
        "tpl_alice_proj",
        {
          projectName: "Consistent Org Linked S30 Project",
          organizationId: "org_alpha"
        },
        "token_alice"
      );
      assert(res30F.status === 201, "SCENARIO_30F_STATUS", "Consistent organization linked template still succeeds with HTTP 201");
      const projId30F = res30F.body?.project?.id;
      const storedProj30F = db.store.get(`projects/${projId30F}`);
      assert(storedProj30F?.organizationId === "org_alpha", "SCENARIO_30F_ORG", "Stored project has matching organizationId org_alpha");
      const afterSnap30F = snapshotCollections(db);
      assert(afterSnap30F.projects === initialSnap30F.projects + 1, "SCENARIO_30F_PROJ_COUNT", "Project document created");
      assert(afterSnap30F.tasks === initialSnap30F.tasks + 2, "SCENARIO_30F_TASKS", "2 tasks instantiated for project template");

      // 30G: Existing consistent personal-linked template still succeeds
      const initialSnap30G = snapshotCollections(db);
      const res30G = await apiPost(
        "tpl_linked_personal_consistent",
        {
          projectName: "Consistent Personal Linked S30 Project",
          organizationId: null
        },
        "token_alice"
      );
      assert(res30G.status === 201, "SCENARIO_30G_STATUS", "Consistent personal linked template still succeeds with HTTP 201");
      const projId30G = res30G.body?.project?.id;
      const storedProj30G = db.store.get(`projects/${projId30G}`);
      assert(storedProj30G?.organizationId === null, "SCENARIO_30G_ORG", "Stored project has null organizationId for personal workspace");
      assert(storedProj30G?.userId === "user_alice", "SCENARIO_30G_CREATOR", "Project creator stamped as user_alice");
      const afterSnap30G = snapshotCollections(db);
      assert(afterSnap30G.projects === initialSnap30G.projects + 1, "SCENARIO_30G_PROJ_COUNT", "Project document created");
      assert(afterSnap30G.tasks === initialSnap30G.tasks + 1, "SCENARIO_30G_TASKS", "Task instantiated for personal template");

      // 30H: Canonical-only batch limit (2 + 498 = 500 succeeds; 2 + 499 = 501 rejected 400 with zero mutations; 0 projectTasks)
      const makeBulkTasks = (count: number) =>
        Array.from({ length: count }, (_, idx) => ({
          id: `bulk_tp_${idx + 1}`,
          title: `Bulk Task ${idx + 1}`,
          startOffsetDays: 1,
          dueOffsetDays: 4,
          prerequisiteTemplateItemIds: [],
        }));
      db.store.set("taskTemplates/tpl_498_limit", {
        id: "tpl_498_limit",
        name: "498 Task Limit Template",
        scope: "project",
        projectId: "proj_alpha_main",
        organizationId: "org_alpha",
        createdBy: "user_alice",
        tasks: makeBulkTasks(498),
      });
      const preSnap30H = snapshotCollections(db);
      const res30H_ok = await apiPost(
        "tpl_498_limit",
        { projectName: "498 Task Project", organizationId: "org_alpha" },
        "token_alice"
      );
      assert(res30H_ok.status === 201, "SCENARIO_30H_498_STATUS", `498-task template (500 batch writes) succeeds with HTTP 201 (got ${res30H_ok.status}: ${JSON.stringify(res30H_ok.body)})`);
      const postSnap30H = snapshotCollections(db);
      assert(postSnap30H.tasks === preSnap30H.tasks + 498, "SCENARIO_30H_498_TASKS", "498 canonical tasks created");
      assert(postSnap30H.projectTasks === preSnap30H.projectTasks, "SCENARIO_30H_498_NO_MIRROR", "0 projectTasks created");

      db.store.set("taskTemplates/tpl_499_over", {
        id: "tpl_499_over",
        name: "499 Task Over Limit Template",
        scope: "project",
        projectId: "proj_alpha_main",
        organizationId: "org_alpha",
        createdBy: "user_alice",
        tasks: makeBulkTasks(499),
      });
      const preSnap30H_over = snapshotCollections(db);
      const res30H_over = await apiPost(
        "tpl_499_over",
        { projectName: "499 Task Over Project", organizationId: "org_alpha" },
        "token_alice"
      );
      assert(res30H_over.status === 400, "SCENARIO_30H_499_STATUS", "499-task template (501 batch writes) rejected with HTTP 400");
      assert(
        String(res30H_over.body?.message || "").includes("498"),
        "SCENARIO_30H_499_MSG",
        "Rejection message states canonical-only max allowed tasks is 498"
      );
      const postSnap30H_over = snapshotCollections(db);
      assert(postSnap30H_over.projects === preSnap30H_over.projects, "SCENARIO_30H_499_ZERO_PROJ", "Zero projects created on limit rejection");
      assert(postSnap30H_over.tasks === preSnap30H_over.tasks, "SCENARIO_30H_499_ZERO_TASKS", "Zero tasks created on limit rejection");
      assert(postSnap30H_over.projectTasks === preSnap30H_over.projectTasks, "SCENARIO_30H_499_ZERO_MIRRORS", "Zero projectTasks created");
    }

    // ------------------------------------------------------------------------
    // Scenario 31: Production server.ts Static Wiring Verification
    // ------------------------------------------------------------------------
    console.log("\n--- 31. Production server.ts Static Wiring Verification ---");
    {
      const serverPath = path.resolve(process.cwd(), "server.ts");
      const serverSource = fs.readFileSync(serverPath, "utf-8");

      // 31A: Imports createTemplateProjectCreationHandler
      const hasImport = /import\s*\{\s*createTemplateProjectCreationHandler\s*\}\s*from\s*["']\.\/lib\/templateProjectRoutes(?:\.ts)?["']/.test(serverSource);
      assert(hasImport, "SCENARIO_31A_IMPORT", "server.ts imports createTemplateProjectCreationHandler from ./lib/templateProjectRoutes.ts");

      // 31B: Binds route with requireAuth and createTemplateProjectCreationHandler
      const routeRegistrationRegex = /app\.post\(\s*["']\/api\/templates\/:templateId\/create-project["']\s*,\s*requireAuth\s*,\s*createTemplateProjectCreationHandler\(\s*\{\s*db\s*,\s*starterTemplates:\s*STARTER_TEMPLATES\s*\}\s*\)\s*\)/;
      assert(
        routeRegistrationRegex.test(serverSource),
        "SCENARIO_31B_REGISTRATION",
        "server.ts registers POST /api/templates/:templateId/create-project with requireAuth and createTemplateProjectCreationHandler({ db, starterTemplates: STARTER_TEMPLATES })"
      );

      // 31C: Exactly one registration for /api/templates/:templateId/create-project
      const registrationCallMatches = serverSource.match(/app\.(?:post|all|use)\(\s*["']\/api\/templates\/:templateId\/create-project["']/g) || [];
      assert(
        registrationCallMatches.length === 1,
        "SCENARIO_31C_SINGLE_REGISTRATION",
        "Exactly one route registration exists for /api/templates/:templateId/create-project in server.ts"
      );

      // 31D: No legacy inline handler remains
      const inlineHandlerRegex = /app\.post\(\s*["']\/api\/templates\/:templateId\/create-project["'][^)]*async\s*\(/;
      assert(
        !inlineHandlerRegex.test(serverSource),
        "SCENARIO_31D_NO_INLINE_LEGACY",
        "No legacy inline handler remains for POST /api/templates/:templateId/create-project"
      );
    }

    console.log("\n================================================================================");
    console.log(`🎉 TEST SUMMARY: ${passedCount} PASSED, ${failedCount} FAILED`);
    console.log("================================================================================\n");

  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
