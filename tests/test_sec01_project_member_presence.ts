/**
 * EchoNote SEC-01 Regression Test Suite: Project-Member Presence and Composite Document ID
 *
 * Verifies that:
 * 1. The composite document reference in projectMembers is constructed with canonical ordering: `${userId}_${projectId}`.
 * 2. updateDoc receives the exact document reference returned by doc().
 * 3. The update payload contains a valid ISO 8601 lastActive timestamp.
 * 4. The test strictly fails if the document ID ordering is reversed (${projectId}_${userId}).
 * 5. Missing membership documents (e.g. project owners/creators without an explicit membership document) are non-fatal.
 * 6. Unexpected errors (e.g. permission-denied, network drops) do not throw and do not disrupt the presence interval.
 * 7. Logging behavior distinguishes missing documents from unexpected errors, avoiding noisy production logging.
 * 8. CollaborationDashboard source integration uses canonical ordering and delegates to updateProjectMemberLastActive.
 */

import fs from 'fs';
import path from 'path';
import { updateProjectMemberLastActive } from '../components/CollaborationDashboard.tsx';

async function runSec01Tests() {
  console.log('🧪 Starting test_sec01_project_member_presence.ts...\n');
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

  const originalNodeEnv = process.env.NODE_ENV;

  try {
    const testUserId = 'usr_alice_alpha_99';
    const testProjectId = 'prj_research_gamma_42';
    const expectedCanonicalDocId = `${testUserId}_${testProjectId}`;
    const forbiddenReversedDocId = `${testProjectId}_${testUserId}`;

    // Test 1: Canonical Document ID Construction
    {
      let capturedCollectionName = '';
      let capturedDocId = '';
      let receivedDocRef: any = null;
      let receivedUpdatePayload: any = null;

      const mockDb = { type: 'mock_firestore_db' };
      const syntheticDocRef = { id: expectedCanonicalDocId, path: `projectMembers/${expectedCanonicalDocId}` };

      const mockDocFn = (db: any, collectionName: string, docId: string) => {
        capturedCollectionName = collectionName;
        capturedDocId = docId;
        return syntheticDocRef;
      };

      const mockUpdateDocFn = async (docRef: any, payload: any) => {
        receivedDocRef = docRef;
        receivedUpdatePayload = payload;
      };

      const result = await updateProjectMemberLastActive(
        mockDb,
        testUserId,
        testProjectId,
        { docFn: mockDocFn as any, updateDocFn: mockUpdateDocFn as any }
      );

      assert(result.success === true, 'updateProjectMemberLastActive resolves with success=true on normal update');
      assert(capturedCollectionName === 'projectMembers', 'Document lookup targets "projectMembers" collection');
      assert(
        capturedDocId === expectedCanonicalDocId,
        `Document ID matches canonical format: ${expectedCanonicalDocId}`
      );
      assert(
        capturedDocId !== forbiddenReversedDocId,
        `Document ID strictly rejects reversed format (${forbiddenReversedDocId})`
      );
      assert(
        receivedDocRef === syntheticDocRef,
        'updateDoc receives the exact document reference returned by doc()'
      );
      assert(
        typeof receivedUpdatePayload?.lastActive === 'string',
        'Update payload contains string property "lastActive"'
      );
      const parsedTimestamp = new Date(receivedUpdatePayload?.lastActive).getTime();
      const now = Date.now();
      assert(
        !isNaN(parsedTimestamp) && Math.abs(now - parsedTimestamp) < 5000,
        `lastActive is a valid fresh ISO timestamp (${receivedUpdatePayload?.lastActive})`
      );
    }

    // Test 2: Reversal Detection Invariant
    {
      const userId = 'user_test_bob';
      const projectId = 'proj_test_finance';
      const correctId: string = `${userId}_${projectId}`;
      const invertedId: string = `${projectId}_${userId}`;

      let generatedId = '';
      const mockDocFn = (_db: any, _col: string, id: string) => {
        generatedId = id;
        return { id };
      };
      const mockUpdateDocFn = async () => {};

      await updateProjectMemberLastActive(
        {},
        userId,
        projectId,
        { docFn: mockDocFn as any, updateDocFn: mockUpdateDocFn as any }
      );

      const matchesCanonical = (generatedId as string) === correctId;
      const notInverted = (generatedId as string) !== invertedId;
      assert(
        matchesCanonical && notInverted,
        `Reversal detector confirms generated ID "${generatedId}" matches canonical and does not equal "${invertedId}"`
      );
    }

    // Test 3: Missing Document Handling (Non-fatal with code: 'not-found')
    {
      const mockDocFn = (_db: any, _col: string, id: string) => ({ id });
      const mockUpdateDocFn = async () => {
        const err: any = new Error('No document to update');
        err.code = 'not-found';
        throw err;
      };

      let warningLogged = false;
      const originalWarn = console.warn;
      console.warn = (...args: any[]) => {
        warningLogged = true;
      };

      let result: any = null;
      try {
        result = await updateProjectMemberLastActive(
          {},
          testUserId,
          testProjectId,
          { docFn: mockDocFn as any, updateDocFn: mockUpdateDocFn as any }
        );
      } finally {
        console.warn = originalWarn;
      }

      assert(result !== null, 'Function resolves without throwing when document does not exist');
      assert(result.success === false, 'Result indicates success=false for non-existent document');
      assert(result.isNotFound === true, 'Result correctly identifies isNotFound=true');
      assert(!warningLogged, 'Missing membership document does not produce noisy warnings');
    }

    // Test 4: Missing Document Handling (Non-fatal with message: 'No document to update')
    {
      const mockDocFn = (_db: any, _col: string, id: string) => ({ id });
      const mockUpdateDocFn = async () => {
        throw new Error('No document to update: projects/echo/databases/(default)/documents/projectMembers/usr_alice_alpha_99_prj_research_gamma_42');
      };

      let warningLogged = false;
      const originalWarn = console.warn;
      console.warn = () => { warningLogged = true; };

      let result: any = null;
      try {
        result = await updateProjectMemberLastActive(
          {},
          testUserId,
          testProjectId,
          { docFn: mockDocFn as any, updateDocFn: mockUpdateDocFn as any }
        );
      } finally {
        console.warn = originalWarn;
      }

      assert(result.isNotFound === true, 'Textual "No document to update" error is classified as isNotFound=true');
      assert(!warningLogged, 'Textual missing-document error does not produce warnings');
    }

    // Test 5: Unexpected Errors Do Not Crash Presence Flow
    {
      const mockDocFn = (_db: any, _col: string, id: string) => ({ id });
      const mockUpdateDocFn = async () => {
        const err: any = new Error('Permission denied');
        err.code = 'permission-denied';
        throw err;
      };

      let loggedMessages: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: any[]) => {
        loggedMessages.push(args.join(' '));
      };

      process.env.NODE_ENV = 'development';
      let result: any = null;
      try {
        result = await updateProjectMemberLastActive(
          {},
          testUserId,
          testProjectId,
          { docFn: mockDocFn as any, updateDocFn: mockUpdateDocFn as any }
        );
      } finally {
        console.warn = originalWarn;
      }

      assert(result !== null, 'Function resolves without throwing on unexpected permission-denied error');
      assert(result.success === false, 'Result returns success=false');
      assert(result.isNotFound === false, 'Result classifies unexpected error as isNotFound=false');
      assert(
        loggedMessages.length > 0 && loggedMessages[0].includes('permission-denied'),
        'Unexpected error is logged in development with error code'
      );
      assert(
        !loggedMessages.some(m => m.includes(testUserId)),
        'Logged message does not leak user ID or sensitive information'
      );
    }

    // Test 6: Production Environment Suppresses Noisy Unexpected Error Logs
    {
      const mockDocFn = (_db: any, _col: string, id: string) => ({ id });
      const mockUpdateDocFn = async () => {
        const err: any = new Error('Transient network timeout');
        err.code = 'unavailable';
        throw err;
      };

      let loggedMessages: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: any[]) => {
        loggedMessages.push(args.join(' '));
      };

      process.env.NODE_ENV = 'production';
      let result: any = null;
      try {
        result = await updateProjectMemberLastActive(
          {},
          testUserId,
          testProjectId,
          { docFn: mockDocFn as any, updateDocFn: mockUpdateDocFn as any }
        );
      } finally {
        console.warn = originalWarn;
      }

      assert(result.success === false, 'Unavailable error is caught cleanly in production');
      assert(loggedMessages.length === 0, 'Production environment suppresses unexpected error console logs');
    }

    // Test 7: Source Code Integration in CollaborationDashboard.tsx
    {
      const dashboardPath = path.resolve('components/CollaborationDashboard.tsx');
      const content = fs.readFileSync(dashboardPath, 'utf8');

      // Must not contain the old reversed template string
      assert(
        !content.includes('${activeProject.id}_${userProfile.uid}'),
        'CollaborationDashboard.tsx no longer contains the reversed document ID `${activeProject.id}_${userProfile.uid}`'
      );

      // Must contain call to updateProjectMemberLastActive with correct argument order
      assert(
        content.includes('updateProjectMemberLastActive(db, userProfile.uid, activeProject.id)'),
        'CollaborationDashboard.tsx calls updateProjectMemberLastActive(db, userProfile.uid, activeProject.id)'
      );

      // Must export updateProjectMemberLastActive helper
      assert(
        content.includes('export async function updateProjectMemberLastActive'),
        'CollaborationDashboard.tsx exports updateProjectMemberLastActive for testability and maintainability'
      );
    }

  } finally {
    process.env.NODE_ENV = originalNodeEnv;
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

runSec01Tests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
