/**
 * EchoNote SEC-06 Step 2: Project Schema Alignment Test Suite
 *
 * Validates:
 * 1. Project interface accepts optional `description` as string.
 * 2. Project interface permits omitting `description` (optionality contract).
 * 3. Project interface permits explicit `undefined` for `description`.
 * 4. Preservation of canonical `organizationId` with `description`.
 * 5. Preservation of personal projects (`organizationId: null`) with `description`.
 * 6. Preservation of legacy `@deprecated orgId` with `description`.
 * 7. Static source contract verification in `types.ts` (ensuring non-destructive edits).
 */

import fs from 'fs';
import path from 'path';
import type { Project } from '../types.ts';

async function runSec06Tests() {
  console.log('🧪 Starting test_sec06_project_schema_alignment.ts...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${message}`);
      failed++;
    }
  }

  // ==========================================================================
  // 1. Compile-Time & Runtime Type Assignment: description included as string
  // ==========================================================================
  console.log('--- 1. Project Interface Accepts description as String ---');
  {
    const projectWithDescription: Project = {
      id: 'proj_desc_001',
      name: 'Architecture Remediation',
      description: 'Comprehensive tenant isolation and schema alignment project.',
      userId: 'usr_sec_lead',
      ownerEmail: 'sec@echonote.io',
      ownerName: 'Security Lead',
      isDefault: false,
      organizationId: 'org_enterprise_corp',
      orgId: 'org_enterprise_corp',
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(
      projectWithDescription.description === 'Comprehensive tenant isolation and schema alignment project.',
      'Project interface accepts description string value'
    );
    assert(
      typeof projectWithDescription.description === 'string',
      'Project.description is typed and evaluated as string'
    );
  }

  // ==========================================================================
  // 2. Optionality Verification: description omitted or undefined
  // ==========================================================================
  console.log('\n--- 2. Project Interface description is Strictly Optional ---');
  {
    const projectWithoutDescription: Project = {
      id: 'proj_desc_002',
      name: 'Quick Scratchpad',
      userId: 'usr_dev_001',
      isDefault: true,
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(
      projectWithoutDescription.description === undefined,
      'Project interface permits omitting description (description is undefined)'
    );

    const projectWithExplicitUndefined: Project = {
      id: 'proj_desc_003',
      name: 'Explicit Undefined Project',
      description: undefined,
      userId: 'usr_dev_002',
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(
      projectWithExplicitUndefined.description === undefined,
      'Project interface permits explicit undefined for description'
    );
  }

  // ==========================================================================
  // 3. Compatibility with Canonical organizationId & Personal Projects
  // ==========================================================================
  console.log('\n--- 3. Compatibility with Canonical organizationId & Personal Projects ---');
  {
    const enterpriseProject: Project = {
      id: 'proj_ent_001',
      name: 'Enterprise Initiative',
      description: 'Scoped to canonical organization.',
      userId: 'usr_org_owner',
      organizationId: 'org_acme_corp',
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(
      enterpriseProject.organizationId === 'org_acme_corp' &&
      enterpriseProject.description === 'Scoped to canonical organization.',
      'Project interface correctly pairs description with canonical organizationId'
    );

    const personalProject: Project = {
      id: 'proj_personal_001',
      name: 'Personal Notes',
      description: 'Personal workspace project.',
      userId: 'usr_personal_001',
      organizationId: null,
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(
      personalProject.organizationId === null &&
      personalProject.description === 'Personal workspace project.',
      'Project interface correctly pairs description with null organizationId for personal projects'
    );
  }

  // ==========================================================================
  // 4. Compatibility with Deprecated orgId
  // ==========================================================================
  console.log('\n--- 4. Compatibility with Deprecated orgId ---');
  {
    const legacyProject: Project = {
      id: 'proj_legacy_001',
      name: 'Legacy Org Project',
      description: 'Project using legacy orgId fallback.',
      userId: 'usr_legacy_user',
      orgId: 'org_legacy_fallback',
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(
      legacyProject.orgId === 'org_legacy_fallback' &&
      legacyProject.description === 'Project using legacy orgId fallback.',
      'Project interface correctly pairs description with legacy orgId'
    );
  }

  // ==========================================================================
  // 5. Static AST and Contract Verification in types.ts
  // ==========================================================================
  console.log('\n--- 5. Static AST and Contract Verification in types.ts ---');
  {
    const typesPath = path.resolve('types.ts');
    const typesContent = fs.readFileSync(typesPath, 'utf8');

    // Extract Project interface definition block
    const projectInterfaceMatch = typesContent.match(/export\s+interface\s+Project\s*\{([\s\S]*?)\}/);
    assert(projectInterfaceMatch !== null, 'types.ts contains export interface Project');

    if (projectInterfaceMatch) {
      const block = projectInterfaceMatch[1];

      // 1. description?: string
      assert(
        /description\?:\s*string;/.test(block),
        'Project interface declares "description?: string;"'
      );

      // 2. Canonical organizationId
      assert(
        /organizationId\?:\s*string\s*\|\s*null;/.test(block),
        'Project interface retains canonical "organizationId?: string | null;"'
      );
      assert(
        block.includes('Canonical organization identifier'),
        'Project interface retains canonical organizationId JSDoc documentation'
      );

      // 3. Deprecated orgId
      assert(
        /orgId\?:\s*string\s*\|\s*null;/.test(block),
        'Project interface retains legacy "orgId?: string | null;"'
      );
      assert(
        block.includes('@deprecated Legacy organization identifier'),
        'Project interface retains @deprecated JSDoc annotation on orgId'
      );

      // 4. Baseline fields preserved
      assert(/id:\s*string;/.test(block), 'Project interface retains "id: string;"');
      assert(/name:\s*string;/.test(block), 'Project interface retains "name: string;"');
      assert(/userId:\s*string;/.test(block), 'Project interface retains "userId: string;"');
      assert(/members:\s*ProjectMember\[\];/.test(block), 'Project interface retains "members: ProjectMember[];"');
      assert(/createdAt:\s*string;/.test(block), 'Project interface retains "createdAt: string;"');
    }
  }

  console.log(`\n========================================`);
  console.log(`Total tests passed: ${passed}`);
  console.log(`Total tests failed: ${failed}`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runSec06Tests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});

