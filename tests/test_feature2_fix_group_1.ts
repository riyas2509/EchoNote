/**
 * Feature 2 — Fix Group 1 Verification Suite
 * Tests:
 * 1. Firestore composite index definitions for taskExceptions & followUpMeetings
 * 2. Server-authoritative Firestore rules for tasks & trackingMonitoringJobs
 * 3. Canonical assignee eligibility validation (verifyEligibleAssignee & validateProjectMemberStatus)
 * 4. Automated tagging service & server-side persistence contract
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { verifyEligibleAssignee } from '../lib/taskValidation.ts';
import { validateProjectMemberStatus } from '../middleware/auth.ts';

process.env.VITE_USE_FIREBASE_EMULATOR = process.env.VITE_USE_FIREBASE_EMULATOR || 'true';
const { runAutomatedTaggingService } = await import('../services/automatedTaggingService.ts');

type DocMap = Record<string, Record<string, any>>;

function createMockFirestore(collections: Record<string, DocMap>, options?: { failCollection?: string }) {
  return {
    collection(name: string) {
      const filters: Array<{ field: string; op: string; value: any }> = [];
      const queryBuilder: any = {
        where(field: string, op: string, value: any) {
          filters.push({ field, op, value });
          return queryBuilder;
        },
        limit() {
          return queryBuilder;
        },
        async get() {
          if (options?.failCollection === name) {
            throw new Error(`Simulated Firestore error on ${name}`);
          }
          const col = collections[name] || {};
          const docs = Object.entries(col)
            .filter(([, data]) =>
              filters.every((f) => {
                const actual = data?.[f.field];
                switch (f.op) {
                  case '==':
                    return actual === f.value;
                  case '!=':
                    return (
                      data != null &&
                      Object.prototype.hasOwnProperty.call(data, f.field) &&
                      actual !== undefined &&
                      actual !== null &&
                      actual !== f.value
                    );
                  case 'in':
                    return Array.isArray(f.value) && f.value.includes(actual);
                  case 'array-contains':
                    return Array.isArray(actual) && actual.includes(f.value);
                  case '<':
                    return actual !== undefined && actual !== null && actual < f.value;
                  case '<=':
                    return actual !== undefined && actual !== null && actual <= f.value;
                  case '>':
                    return actual !== undefined && actual !== null && actual > f.value;
                  case '>=':
                    return actual !== undefined && actual !== null && actual >= f.value;
                  default:
                    throw new Error(`Unsupported mock Firestore operator: ${f.op}`);
                }
              })
            )
            .map(([id, data]) => ({
              id,
              exists: true,
              data: () => data,
            }));
          return {
            empty: docs.length === 0,
            size: docs.length,
            docs,
          };
        },
        doc(id: string) {
          return {
            id,
            async get() {
              if (options?.failCollection === name) {
                throw new Error(`Simulated Firestore error on ${name}`);
              }
              const col = collections[name] || {};
              const data = col[id];
              return {
                id,
                exists: Boolean(data),
                data: () => data,
              };
            },
          };
        },
      };
      return queryBuilder;
    },
  };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Feature 2 — Fix Group 1 Verification Suite');
  console.log('================================================================================\n');

  // 1. Composite index definitions
  {
    const indexesPath = path.join(process.cwd(), 'firestore.indexes.json');
    const indexesJson = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
    const hasIndex = (collectionGroup: string, fields: string[]) =>
      Array.isArray(indexesJson.indexes) &&
      indexesJson.indexes.some(
        (idx: any) =>
          idx.collectionGroup === collectionGroup &&
          idx.queryScope === 'COLLECTION' &&
          Array.isArray(idx.fields) &&
          idx.fields.length === fields.length &&
          fields.every((f, i) => idx.fields[i]?.fieldPath === f && idx.fields[i]?.order === 'ASCENDING')
      );

    assert.ok(hasIndex('taskExceptions', ['projectId', 'status']), 'Missing taskExceptions (projectId ASC, status ASC) index');
    assert.ok(hasIndex('followUpMeetings', ['projectId', 'status']), 'Missing followUpMeetings (projectId ASC, status ASC) index');
    console.log('✅ Test 1 passed: Composite index definitions for taskExceptions and followUpMeetings verified.');
  }

  // 2. Firestore rules server-authoritative checks
  {
    const rulesContent = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
    const tasksIdx = rulesContent.indexOf('match /tasks/{taskId}');
    const tasksEnd = rulesContent.indexOf('match /taskTemplates/{templateId}');
    const tasksBlock = rulesContent.slice(tasksIdx, tasksEnd);
    assert.ok(tasksBlock.includes('allow get:'), 'tasks must preserve authorized get');
    assert.ok(tasksBlock.includes('allow list:'), 'tasks must preserve authorized list');
    assert.ok(tasksBlock.includes('allow create, update, delete: if false;'), 'tasks must deny direct client create/update/delete');

    const jobsIdx = rulesContent.indexOf('match /trackingMonitoringJobs/{jobId}');
    const jobsEnd = rulesContent.indexOf('match /comments/{commentId}');
    const jobsBlock = rulesContent.slice(jobsIdx, jobsEnd);
    assert.ok(jobsBlock.includes('allow get:'), 'trackingMonitoringJobs must preserve authorized get');
    assert.ok(jobsBlock.includes('allow list:'), 'trackingMonitoringJobs must preserve authorized list');
    assert.ok(jobsBlock.includes('allow create, update, delete: if false;'), 'trackingMonitoringJobs must deny direct client create/update/delete');
    console.log('✅ Test 2 passed: Server-authoritative Firestore rules for tasks and trackingMonitoringJobs verified.');
  }

  // 3. Canonical validateProjectMemberStatus & verifyEligibleAssignee
  {
    // Canonical status helper
    for (const validStatus of ['active', 'ACTIVE', ' active ', '', '   ', undefined, null]) {
      assert.equal(validateProjectMemberStatus({ status: validStatus }).valid, true, `Expected status ${String(validStatus)} to be valid`);
    }
    for (const invalidStatus of ['inactive', 'revoked', 'removed', 'suspended', 'pending', 'invited', 'deactivated', 'unknown', 123, {}]) {
      assert.equal(validateProjectMemberStatus({ status: invalidStatus }).valid, false, `Expected status ${String(invalidStatus)} to be invalid`);
    }

    const projectId = 'proj_fg1';
    const orgId = 'org_fg1';
    const baseProject = {
      id: projectId,
      userId: 'owner_uid',
      ownerEmail: 'owner@example.com',
      ownerName: 'Project Owner',
      organizationId: orgId,
      members: [
        { email: 'embedded.active@example.com', status: 'ACTIVE', displayName: 'Embedded Active', uid: 'u_emb_1' },
        { email: 'embedded.legacy@example.com', displayName: 'Embedded Legacy', uid: 'u_emb_2' },
        { email: 'embedded.revoked@example.com', status: 'revoked', displayName: 'Embedded Revoked', uid: 'u_emb_3' },
      ],
    };

    const db = createMockFirestore({
      organizations: {
        [orgId]: { id: orgId, ownerId: 'org_owner_uid', ownerEmail: 'orgowner@example.com' },
      },
      orgMembers: {
        org_active_member: { orgId, email: 'org.member@example.com', status: 'active', role: 'member' },
        org_overridden_member: { orgId, email: 'revoked.proj@example.com', status: 'active', role: 'member' },
        org_inactive_member: { orgId, email: 'org.inactive@example.com', status: 'inactive', role: 'member' },
      },
      projectMembers: {
        // Stale revoked record for project owner — ownerEmail must still succeed
        pm_owner_stale: { projectId, email: 'owner@example.com', status: 'revoked', userId: 'owner_uid' },
        pm_active: { projectId, email: 'active@example.com', status: 'active', displayName: 'Active User', userId: 'u_1' },
        pm_active_upper: { projectId, email: 'active.upper@example.com', status: 'ACTIVE', displayName: 'Upper User', userId: 'u_2' },
        pm_legacy_missing: { projectId, email: 'legacy.missing@example.com', displayName: 'Legacy Missing', userId: 'u_3' },
        pm_legacy_null: { projectId, email: 'legacy.null@example.com', status: null, displayName: 'Legacy Null', userId: 'u_4' },
        pm_legacy_empty: { projectId, email: 'legacy.empty@example.com', status: '', displayName: 'Legacy Empty', userId: 'u_5' },
        pm_legacy_mixed_case: { projectId, email: 'Legacy.Mixed@Example.COM', status: 'active', displayName: 'Mixed Case', userId: 'u_mixed' },
        pm_other_project_same_email: { projectId: 'other_proj', email: 'other.only@example.com', status: 'active', userId: 'u_other' },
        pm_revoked: { projectId, email: 'revoked.proj@example.com', status: 'revoked', userId: 'u_6' },
        pm_inactive: { projectId, email: 'inactive@example.com', status: 'inactive', userId: 'u_7' },
        pm_removed: { projectId, email: 'removed@example.com', status: 'removed', userId: 'u_8' },
        pm_suspended: { projectId, email: 'suspended@example.com', status: 'suspended', userId: 'u_9' },
        pm_pending: { projectId, email: 'pending@example.com', status: 'pending', userId: 'u_10' },
        pm_invited: { projectId, email: 'invited@example.com', status: 'invited', userId: 'u_11' },
        pm_unknown: { projectId, email: 'unknown@example.com', status: 'mystery', userId: 'u_12' },
        // Multiple records for same email: one revoked + one active
        pm_multi_1: { projectId, email: 'multi@example.com', status: 'revoked', userId: 'u_13' },
        pm_multi_2: { projectId, email: 'multi@example.com', status: 'active', displayName: 'Multi Active', userId: 'u_13' },
        // Multiple records all inactive
        pm_multi_bad_1: { projectId, email: 'multibad@example.com', status: 'revoked', userId: 'u_14' },
        pm_multi_bad_2: { projectId, email: 'multibad@example.com', status: 'suspended', userId: 'u_14' },
      },
    });

    // Unassigned
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, undefined)).eligible, true);
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, '   ')).eligible, true);

    // Authoritative owner checked before stale membership records
    const ownerRes = await verifyEligibleAssignee(db, projectId, baseProject, 'OWNER@EXAMPLE.COM');
    assert.equal(ownerRes.eligible, true);
    assert.equal(ownerRes.memberUid, 'owner_uid');

    // Active & legacy projectMembers
    for (const email of [
      'active@example.com',
      'ACTIVE.UPPER@EXAMPLE.COM',
      'legacy.missing@example.com',
      'legacy.null@example.com',
      'legacy.empty@example.com',
    ]) {
      const res = await verifyEligibleAssignee(db, projectId, baseProject, email);
      assert.equal(res.eligible, true, `Expected ${email} to be eligible`);
    }

    // Multiple matching docs
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'multi@example.com')).eligible, true);
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'multibad@example.com')).eligible, false);

    // Explicitly inactive projectMembers — including overriding active org membership
    for (const email of [
      'revoked.proj@example.com',
      'inactive@example.com',
      'removed@example.com',
      'suspended@example.com',
      'pending@example.com',
      'invited@example.com',
      'unknown@example.com',
    ]) {
      const res = await verifyEligibleAssignee(db, projectId, baseProject, email);
      assert.equal(res.eligible, false, `Expected ${email} to be rejected`);
    }

    // Embedded projectData.members
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'embedded.active@example.com')).eligible, true);
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'embedded.legacy@example.com')).eligible, true);
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'embedded.revoked@example.com')).eligible, false);

    // Organization fallback
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'org.member@example.com')).eligible, true);
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'org.inactive@example.com')).eligible, false);
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'outsider@example.com')).eligible, false);

    // Fail-closed on DB query failure
    const failingDb = createMockFirestore({}, { failCollection: 'projectMembers' });
    const failRes = await verifyEligibleAssignee(failingDb, projectId, baseProject, 'org.member@example.com');
    assert.equal(failRes.eligible, false, 'DB query failure must fail closed');

    // Legacy mixed-case stored emails matched by lowercase, uppercase, and whitespace-padded inputs
    for (const input of ['legacy.mixed@example.com', 'LEGACY.MIXED@EXAMPLE.COM', '  Legacy.Mixed@Example.COM  ']) {
      const mixedRes = await verifyEligibleAssignee(db, projectId, baseProject, input);
      assert.equal(mixedRes.eligible, true, `Mixed-case stored email must match "${input}"`);
      assert.equal(mixedRes.memberUid, 'u_mixed');
    }

    // Project scoping: member in another project must not match this project
    assert.equal((await verifyEligibleAssignee(db, projectId, baseProject, 'other.only@example.com')).eligible, false);

    // Missing or malformed ownerEmail handled safely without throwing
    for (const badOwnerEmail of [undefined, null, 123, { email: 'x@y.com' }]) {
      const projBadOwner = { ...baseProject, ownerEmail: badOwnerEmail };
      const res = await verifyEligibleAssignee(db, projectId, projBadOwner, 'active@example.com');
      assert.equal(res.eligible, true, `Malformed ownerEmail (${String(badOwnerEmail)}) must not break eligibility`);
    }

    // Mock Firestore '!=' operator semantics: excludes missing, null, and equal values
    const neqDb = createMockFirestore({
      items: {
        diff: { status: 'active' },
        same: { status: 'revoked' },
        missing: {},
        nulled: { status: null },
      },
    });
    const neqSnap = await neqDb.collection('items').where('status', '!=', 'revoked').get();
    assert.deepEqual(
      neqSnap.docs.map((d: any) => d.id),
      ['diff'],
      "Firestore '!=' must match only non-null existing fields with a different value"
    );

    // Mock Firestore query must throw on unsupported operator
    await assert.rejects(
      async () => {
        await db.collection('projectMembers').where('email', 'regex', '.*').get();
      },
      /Unsupported mock Firestore operator: regex/
    );

    console.log('✅ Test 3 passed: verifyEligibleAssignee canonical status, owner precedence, multi-doc, org fallback, and fail-closed verified.');
  }

  // 4. Automated-tagging service & server persistence contract
  {
    const taggingServiceSource = fs.readFileSync(path.join(process.cwd(), 'services/automatedTaggingService.ts'), 'utf8');
    assert.equal(taggingServiceSource.includes('updateDoc'), false, 'Client automatedTaggingService must not call updateDoc on tasks');
    assert.equal(taggingServiceSource.includes('firebase/firestore'), false, 'Client automatedTaggingService must not import firebase/firestore');

    const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    const routeIdx = serverSource.indexOf('"/api/ai/automated-tagging"');
    assert.ok(routeIdx !== -1, 'Server automated-tagging route must exist');
    const handlerSource = fs.readFileSync(path.join(process.cwd(), 'lib/automatedTaggingHandler.ts'), 'utf8');
    assert.ok(handlerSource.includes("db.collection('tasks').doc(cleanTaskId)"), 'Server automated-tagging must update tasks via Admin SDK');
    assert.ok(handlerSource.includes("db.collection('projectTasks').doc(cleanTaskId)"), 'Server automated-tagging must maintain projectTasks mirror');
    assert.ok(handlerSource.includes('db.runTransaction'), 'Server automated-tagging must persist atomically in a transaction');
    assert.ok(handlerSource.includes("db.collection('notifications').doc("), 'Server automated-tagging must persist notification transactionally');

    // Verify runAutomatedTaggingService delegates to backend API and returns backend results cleanly
    const originalFetch = globalThis.fetch;
    try {
      let calledUrl = '';
      globalThis.fetch = (async (input: any) => {
        calledUrl = String(input);
        return new Response(
          JSON.stringify({
            detections: [
              {
                memberEmail: 'alice@example.com',
                memberName: 'Alice',
                memberUid: 'uid_alice',
                taskId: 'task_1',
                taskTitle: 'Prepare Deck',
                transcriptQuote: 'Alice will prepare the deck by Friday',
                confidence: 0.92,
                detectedDeadline: '2026-05-01',
                applied: true,
              },
            ],
            updatedTasksCount: 1,
            updatedTaskIds: ['task_1'],
            createdTasksCount: 0,
            createdTaskIds: [],
            message: 'Assigned 1 task(s) based on transcript mentions.',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as any;

      const res = await runAutomatedTaggingService({
        transcript: [{ speaker: 'Bob', text: 'Alice will prepare the deck by Friday' }],
        projectId: 'proj_1',
        recordingId: 'rec_1',
        members: [{ email: 'alice@example.com', displayName: 'Alice', role: 'editor', uid: 'uid_alice' } as any],
        tasks: [{ id: 'task_1', title: 'Prepare Deck', status: 'pending' } as any],
        autoApply: true,
      });

      assert.ok(calledUrl.includes('/api/ai/automated-tagging'), 'runAutomatedTaggingService must call /api/ai/automated-tagging');
      assert.equal(res.success, true);
      assert.equal(res.updatedTasksCount, 1);
      assert.deepEqual(res.updatedTaskIds, ['task_1']);
    } finally {
      globalThis.fetch = originalFetch;
    }

    console.log('✅ Test 4 passed: Automated tagging server-side persistence contract & client service delegation verified.');
  }

  console.log('\n================================================================================');
  console.log('ALL FEATURE 2 FIX GROUP 1 TESTS PASSED!');
  console.log('================================================================================');
}

runTests().catch((err) => {
  console.error('❌ Feature 2 Fix Group 1 test failed:', err);
  process.exit(1);
});
