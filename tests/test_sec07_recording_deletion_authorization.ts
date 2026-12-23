/**
 * EchoNote SEC-07 Step 2.2: Recording Deletion Authorization Alignment & Endpoint Integration Test Suite
 *
 * Verifies Policy C enforcement across:
 * - Direct authoritative authorization helper logic
 * - Real runtime Express HTTP endpoint pipeline (DELETE /api/recordings/:id)
 * - Coordinated storage & metadata purge guarantees
 * - Frontend fallback elimination in App.tsx
 * - Source-level AST integrity in server.ts
 */

import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import admin from 'firebase-admin';
import { authorizeRecordingAccess } from '../middleware/auth.ts';
import { requireAuth } from '../middleware/auth.ts';
import {
  createRecordingDeleteHandler,
  purgeRecordingStorageAndDocs,
  resolveStoragePath
} from '../lib/recordingDeletionRoutes.ts';

interface MockFirestoreOptions {
  shouldFailBatchCommit?: boolean;
  shouldFailDecisionHistoryQuery?: boolean;
}

// Deterministic in-memory mock Firestore supporting chained .where(), .limit(), and .doc()
function createMockFirestoreDb(docs: Map<string, any>, options?: MockFirestoreOptions) {
  function getDocsForCollection(collName: string): Array<{ id: string; data: any; ref: any }> {
    const prefix = `${collName}/`;
    const results: Array<{ id: string; data: any; ref: any }> = [];
    for (const [k, v] of docs.entries()) {
      if (k.startsWith(prefix) && !k.substring(prefix.length).includes('/')) {
        const id = k.substring(prefix.length);
        results.push({
          id,
          data: v,
          ref: { id, path: k }
        });
      }
    }
    return results;
  }

  function createQuery(collName: string, filters: Array<{ field: string; op: string; val: any }> = [], limitVal?: number): any {
    return {
      where: (field: string, op: string, val: any) => {
        return createQuery(collName, [...filters, { field, op, val }], limitVal);
      },
      limit: (n: number) => {
        return createQuery(collName, filters, n);
      },
      get: async () => {
        if (collName === 'decisionHistory' && options?.shouldFailDecisionHistoryQuery) {
          throw new Error('Simulated decisionHistory query failure (e.g. index building or Firestore error)');
        }
        let items = getDocsForCollection(collName);
        for (const f of filters) {
          items = items.filter(item => {
            const itemVal = item.data?.[f.field];
            if (f.op === '==') {
              if (typeof itemVal === 'string' && typeof f.val === 'string') {
                return itemVal.toLowerCase() === f.val.toLowerCase();
              }
              return itemVal === f.val;
            }
            if (f.op === '!=') return itemVal !== f.val;
            return true;
          });
        }
        if (typeof limitVal === 'number') {
          items = items.slice(0, limitVal);
        }
        return {
          empty: items.length === 0,
          size: items.length,
          docs: items.map(item => ({
            id: item.id,
            ref: item.ref,
            exists: true,
            data: () => JSON.parse(JSON.stringify(item.data))
          }))
        };
      }
    };
  }

  return {
    collection: (collName: string) => {
      const queryObj = createQuery(collName);
      return {
        ...queryObj,
        doc: (docId: string) => {
          const fullPath = `${collName}/${docId}`;
          const data = docs.get(fullPath);
          return {
            id: docId,
            path: fullPath,
            get: async () => ({
              id: docId,
              exists: !!data,
              data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined)
            }),
            set: async (val: any) => {
              docs.set(fullPath, val);
            },
            delete: async () => {
              docs.delete(fullPath);
            }
          };
        }
      };
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (docRef: any) => {
          ops.push(() => {
            if (docRef.path) docs.delete(docRef.path);
          });
        },
        commit: async () => {
          if (options?.shouldFailBatchCommit) {
            throw new Error('Simulated Firestore batch commit failure');
          }
          for (const op of ops) op();
        }
      };
    }
  } as any;
}

interface MockStorageBucketOptions {
  failDeletePaths?: Set<string>;
  failAllDeletes?: boolean;
  failListing?: boolean;
}

// Deterministic in-memory mock Cloud Storage bucket tracking actual files
function createMockStorageBucket(storageFiles: Map<string, string>, options: MockStorageBucketOptions = {}) {
  return {
    file: (filePath: string) => ({
      exists: async () => [storageFiles.has(filePath)],
      delete: async () => {
        if (options.failAllDeletes || options.failDeletePaths?.has(filePath)) {
          const err: any = new Error(`Simulated Cloud Storage delete failure for ${filePath}`);
          err.code = 500;
          throw err;
        }
        if (!storageFiles.has(filePath)) {
          const err: any = new Error(`No such object: ${filePath}`);
          err.code = 404;
          throw err;
        }
        storageFiles.delete(filePath);
      }
    }),
    getFiles: async ({ prefix }: { prefix: string }) => {
      if (options.failListing) {
        const err: any = new Error(`Simulated Cloud Storage listing failure for prefix ${prefix}`);
        err.code = 500;
        throw err;
      }
      const files: any[] = [];
      for (const key of storageFiles.keys()) {
        if (key.startsWith(prefix)) {
          files.push({
            name: key,
            delete: async () => {
              if (options.failAllDeletes || options.failDeletePaths?.has(key)) {
                const err: any = new Error(`Simulated Cloud Storage delete failure for ${key}`);
                err.code = 500;
                throw err;
              }
              storageFiles.delete(key);
            }
          });
        }
      }
      return [files];
    }
  };
}

// Simulated backend endpoint handler matching the updated server.ts implementation
async function simulateDeleteRecordingEndpoint(
  mockDb: any,
  docs: Map<string, any>,
  user: any,
  recordingId: string,
  options?: { idempotent?: boolean; purgeSpy?: (record: any) => void }
): Promise<{ status: number; body: any }> {
  // 1. Authentication check
  if (!user || !user.uid) {
    return { status: 401, body: { error: 'Unauthorized', message: 'Authentication required' } };
  }

  if (!recordingId) {
    return { status: 400, body: { error: 'Bad Request', message: 'Recording ID is required.' } };
  }

  // 2. Authoritative access check with allowDeleted: true and requiredAction: 'DELETE'
  const authResult = await authorizeRecordingAccess(mockDb, user, recordingId, {
    allowDeleted: true,
    requiredAction: 'DELETE'
  });

  if (!authResult.authorized) {
    if (authResult.status === 404 && options?.idempotent) {
      return {
        status: 200,
        body: {
          success: true,
          message: 'Recording already deleted or does not exist.',
          recordingId
        }
      };
    }
    return {
      status: authResult.status,
      body: {
        error: authResult.status === 404 ? 'Not Found' : (authResult.status === 410 ? 'Gone' : 'Forbidden'),
        message: authResult.message
      }
    };
  }

  // 3. Permission verification: Must possess canDelete permission
  if (!authResult.permissions?.canDelete) {
    return {
      status: 403,
      body: {
        error: 'Forbidden',
        message: 'You do not have permission to permanently delete this recording.'
      }
    };
  }

  // 4. Coordinated purge
  const record = authResult.record;
  if (options?.purgeSpy) {
    options.purgeSpy(record);
  }

  // Purge simulated in Firestore
  docs.delete(`recordings/${recordingId}`);
  docs.delete(`transcriptions/${recordingId}`);

  return {
    status: 200,
    body: {
      success: true,
      message: 'Recording and associated storage assets permanently deleted via server-coordinated deletion.',
      recordingId
    }
  };
}

// Factory constructing an Express server mounting the actual production DELETE /api/recordings/:id route
// wired with the REAL requireAuth middleware and controlled dependency injection.
function createHttpRecordingServer(
  mockDb: any,
  tokenUserMap: Record<string, any>,
  getMockBucket: () => any
) {
  const app = express();
  app.use(express.json());

  // Wire Firebase Admin Auth to in-memory test token claims for the REAL requireAuth middleware
  Object.defineProperty(admin, 'auth', {
    value: () => ({
      verifyIdToken: async (token: string) => {
        if (!token || token === 'tok_invalid_token_999' || !tokenUserMap[token]) {
          const err: any = new Error('Invalid or revoked authentication token.');
          err.code = 'auth/invalid-token';
          throw err;
        }
        return {
          ...tokenUserMap[token],
          auth_time: Math.floor(Date.now() / 1000)
        };
      }
    }),
    configurable: true,
    writable: true
  });

  // Mount endpoint using the ACTUAL production route handler from lib/recordingDeletionRoutes.ts
  const deleteHandler = createRecordingDeleteHandler({
    db: mockDb,
    getBucket: getMockBucket,
    authorizeRecordingAccess: (user: any, recId: string, opts?: any) =>
      authorizeRecordingAccess(mockDb, user, recId, opts),
    purgeRecordingStorageAndDocs
  });

  app.delete('/api/recordings/:id', requireAuth, deleteHandler);

  return app;
}

async function runSec07Tests() {
  console.log('🧪 Starting test_sec07_recording_deletion_authorization.ts...\n');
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

  const docs = new Map<string, any>();
  const db = createMockFirestoreDb(docs);

  // Test data setup
  const orgId = 'org_acme';
  const orgOwnerUid = 'usr_org_owner';
  const orgAdminUid = 'usr_org_admin';
  const projOwnerUid = 'usr_proj_owner';
  const recCreatorUid = 'usr_rec_creator';
  const projMemberUid = 'usr_proj_member';
  const projCommenterUid = 'usr_proj_commenter';
  const unrelatedUserUid = 'usr_unrelated';
  const crossOrgUserUid = 'usr_cross_org';
  const platformAdminUid = 'usr_platform_admin';

  // Organization
  docs.set(`organizations/${orgId}`, {
    id: orgId,
    name: 'Acme Corp',
    ownerId: orgOwnerUid,
    ownerEmail: 'owner@acme.com'
  });

  // Org Members
  docs.set(`orgMembers/${orgOwnerUid}_${orgId}`, {
    id: `${orgOwnerUid}_${orgId}`,
    orgId,
    userId: orgOwnerUid,
    email: 'owner@acme.com',
    role: 'owner',
    status: 'active'
  });
  docs.set(`orgMembers/${orgAdminUid}_${orgId}`, {
    id: `${orgAdminUid}_${orgId}`,
    orgId,
    userId: orgAdminUid,
    email: 'admin@acme.com',
    role: 'org_admin',
    status: 'active'
  });
  docs.set(`orgMembers/${projOwnerUid}_${orgId}`, {
    id: `${projOwnerUid}_${orgId}`,
    orgId,
    userId: projOwnerUid,
    email: 'proj_owner@acme.com',
    role: 'member',
    status: 'active'
  });
  docs.set(`orgMembers/${recCreatorUid}_${orgId}`, {
    id: `${recCreatorUid}_${orgId}`,
    orgId,
    userId: recCreatorUid,
    email: 'creator@acme.com',
    role: 'member',
    status: 'active'
  });
  docs.set(`orgMembers/${projMemberUid}_${orgId}`, {
    id: `${projMemberUid}_${orgId}`,
    orgId,
    userId: projMemberUid,
    email: 'member@acme.com',
    role: 'member',
    status: 'active'
  });
  docs.set(`orgMembers/${projCommenterUid}_${orgId}`, {
    id: `${projCommenterUid}_${orgId}`,
    orgId,
    userId: projCommenterUid,
    email: 'commenter@acme.com',
    role: 'member',
    status: 'active'
  });

  // Project (owned by projOwnerUid)
  const projId = 'proj_acme_main';
  docs.set(`projects/${projId}`, {
    id: projId,
    name: 'Acme Main Project',
    userId: projOwnerUid,
    organizationId: orgId,
    members: []
  });

  // Project Members
  docs.set(`projectMembers/${projOwnerUid}_${projId}`, {
    id: `${projOwnerUid}_${projId}`,
    projectId: projId,
    userId: projOwnerUid,
    email: 'proj_owner@acme.com',
    role: 'owner'
  });
  docs.set(`projectMembers/${recCreatorUid}_${projId}`, {
    id: `${recCreatorUid}_${projId}`,
    projectId: projId,
    userId: recCreatorUid,
    email: 'creator@acme.com',
    role: 'admin' // content edit permissions
  });
  docs.set(`projectMembers/${projMemberUid}_${projId}`, {
    id: `${projMemberUid}_${projId}`,
    projectId: projId,
    userId: projMemberUid,
    email: 'member@acme.com',
    role: 'viewer'
  });
  docs.set(`projectMembers/${projCommenterUid}_${projId}`, {
    id: `${projCommenterUid}_${projId}`,
    projectId: projId,
    userId: projCommenterUid,
    email: 'commenter@acme.com',
    role: 'commenter'
  });

  // Project Recording fixture
  const projectRecordingId = 'rec_project_doc';
  docs.set(`recordings/${projectRecordingId}`, {
    id: projectRecordingId,
    userId: recCreatorUid,
    projectId: projId,
    organizationId: orgId,
    title: 'Q4 Strategy Review Audio',
    storagePath: `recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`
  });

  // Standalone Personal Recording fixture
  const standaloneRecordingId = 'rec_personal_doc';
  docs.set(`recordings/${standaloneRecordingId}`, {
    id: standaloneRecordingId,
    userId: recCreatorUid,
    title: 'Personal Voice Memo',
    storagePath: `recordings/${recCreatorUid}/${standaloneRecordingId}/audio.webm`
  });

  // Soft-deleted Recording fixture (expired retention so Policy C authorization test can verify purge)
  const softDeletedRecordingId = 'rec_soft_deleted_doc';
  docs.set(`recordings/${softDeletedRecordingId}`, {
    id: softDeletedRecordingId,
    userId: recCreatorUid,
    projectId: projId,
    organizationId: orgId,
    deletedAt: new Date(Date.now() - 3600000).toISOString(),
    retentionUntil: '2020-01-01T00:00:00.000Z',
    legalHold: false,
    title: 'Trashed Recording'
  });

  // ==========================================================================
  // 1. Policy C Authorized Deletions (Authoritative Helper)
  // ==========================================================================
  console.log('--- 1. Policy C Authorized Deletions (Authoritative Helper) ---');

  // Test 1: Recording creator with content-edit in project
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: recCreatorUid, email: 'creator@acme.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Recording creator with edit permissions receives 200 OK');
    assert(purgeTracker.invoked === true, 'Recording creator deletion invokes coordinated purge');
    // Restore fixture for subsequent tests
    docs.set(`recordings/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      organizationId: orgId,
      title: 'Q4 Strategy Review Audio'
    });
  }

  // Test 2: Non-creator Project Owner can delete
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: projOwnerUid, email: 'proj_owner@acme.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Non-creator Project Owner receives 200 OK');
    assert(purgeTracker.invoked === true, 'Project Owner deletion invokes coordinated purge');
    // Restore fixture
    docs.set(`recordings/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      organizationId: orgId,
      title: 'Q4 Strategy Review Audio'
    });
  }

  // Test 3: Organization Owner can delete
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: orgOwnerUid, email: 'owner@acme.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Organization Owner receives 200 OK');
    assert(purgeTracker.invoked === true, 'Organization Owner deletion invokes coordinated purge');
    // Restore fixture
    docs.set(`recordings/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      organizationId: orgId,
      title: 'Q4 Strategy Review Audio'
    });
  }

  // Test 4: Organization Supervisory Admin can delete
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: orgAdminUid, email: 'admin@acme.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Organization Supervisory Admin receives 200 OK');
    assert(purgeTracker.invoked === true, 'Organization Admin deletion invokes coordinated purge');
    // Restore fixture
    docs.set(`recordings/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      organizationId: orgId,
      title: 'Q4 Strategy Review Audio'
    });
  }

  // Test 5: Platform Administrator can delete
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: platformAdminUid, email: 'ops@echonote.ai', platform_admin: true, role: 'admin' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Platform Administrator receives 200 OK');
    assert(purgeTracker.invoked === true, 'Platform Admin deletion invokes coordinated purge');
    // Restore fixture
    docs.set(`recordings/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      organizationId: orgId,
      title: 'Q4 Strategy Review Audio'
    });
  }

  // Test 6: Standalone personal recording creator can delete
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: recCreatorUid, email: 'creator@acme.com' },
      standaloneRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Standalone recording creator receives 200 OK');
    assert(purgeTracker.invoked === true, 'Standalone creator deletion invokes coordinated purge');
  }

  // Test 7: Soft-deleted recording can be permanently purged by authorized caller
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: projOwnerUid, email: 'proj_owner@acme.com' },
      softDeletedRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 200, 'Soft-deleted recording is permanently deleted by Project Owner (allowDeleted: true)');
    assert(purgeTracker.invoked === true, 'Soft-deleted purge invoked');
  }

  // ==========================================================================
  // 2. Denied Deletions & Isolation Enforcement (Authoritative Helper)
  // ==========================================================================
  console.log('\n--- 2. Denied Deletions & Isolation Enforcement (Authoritative Helper) ---');

  // Test 8: Ordinary project viewer without delete permission is rejected (403)
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: projMemberUid, email: 'member@acme.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 403, 'Project Viewer is rejected with 403 Forbidden');
    assert(purgeTracker.invoked === false, 'Denied viewer request triggers NO purge');
  }

  // Test 9: Project Commenter without delete permission is rejected (403)
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: projCommenterUid, email: 'commenter@acme.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 403, 'Project Commenter is rejected with 403 Forbidden');
    assert(purgeTracker.invoked === false, 'Denied commenter request triggers NO purge');
  }

  // Test 10: Unrelated authenticated user is rejected (403)
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: unrelatedUserUid, email: 'stranger@example.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 403, 'Unrelated authenticated user is rejected with 403 Forbidden');
    assert(purgeTracker.invoked === false, 'Denied unrelated user request triggers NO purge');
  }

  // Test 11: Unauthenticated caller is rejected (401)
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      null,
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 401, 'Unauthenticated caller is rejected with 401 Unauthorized');
    assert(purgeTracker.invoked === false, 'Denied unauthenticated request triggers NO purge');
  }

  // Test 12: Cross-organization caller is rejected (403 Tenant Isolation)
  {
    const purgeTracker = { invoked: false };
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: crossOrgUserUid, email: 'attacker@othercorp.com' },
      projectRecordingId,
      { purgeSpy: () => { purgeTracker.invoked = true; } }
    );
    assert(res.status === 403, 'Cross-org caller rejected with 403 Forbidden');
    assert(res.body.message.includes('Tenant isolation') || res.body.message.includes('denied'), 'Rejection cites tenant isolation or permission denial');
    assert(purgeTracker.invoked === false, 'Cross-org attack triggers NO purge');
  }

  // Test 13: Idempotent deletion on non-existent recording
  {
    const res = await simulateDeleteRecordingEndpoint(
      db,
      docs,
      { uid: recCreatorUid, email: 'creator@acme.com' },
      'non_existent_rec_id',
      { idempotent: true }
    );
    assert(res.status === 200, 'Non-existent recording with idempotent=true returns 200');
    assert(res.body.success === true, 'Idempotent response reports success');
  }

  // ==========================================================================
  // 3. Static AST & Source Integrity Checks
  // ==========================================================================
  console.log('\n--- 3. Static AST & Source Integrity Checks ---');

  // Test 14: App.tsx permanentlyDeleteAudioRecord does NOT contain deleteDoc fallback
  {
    const appPath = path.resolve('App.tsx');
    const appContent = fs.readFileSync(appPath, 'utf8');

    // Extract permanentlyDeleteAudioRecord definition
    const handlerMatch = appContent.match(/const permanentlyDeleteAudioRecord = async \([\s\S]*?\n  \};/);
    assert(handlerMatch !== null, 'App.tsx contains permanentlyDeleteAudioRecord function');

    if (handlerMatch) {
      const handlerText = handlerMatch[0];
      assert(
        !handlerText.includes("deleteDoc(doc(db, 'recordings', id))"),
        'permanentlyDeleteAudioRecord does NOT contain deleteDoc on recordings'
      );
      assert(
        !handlerText.includes("deleteDoc(doc(db, 'transcriptions', id))"),
        'permanentlyDeleteAudioRecord does NOT contain deleteDoc on transcriptions'
      );
      assert(
        handlerText.includes('addNotification'),
        'permanentlyDeleteAudioRecord surfaces failures via addNotification'
      );
      assert(
        handlerText.includes("method: 'DELETE'"),
        'permanentlyDeleteAudioRecord routes deletion through DELETE /api/recordings/:id'
      );
    }
  }

  // Test 15: server.ts DELETE /api/recordings/:id uses authoritative helper & canDelete check
  {
    const serverPath = path.resolve('server.ts');
    const serverContent = fs.readFileSync(serverPath, 'utf8');

    // Extract endpoint handler
    const endpointIndex = serverContent.indexOf('app.delete("/api/recordings/:id"');
    assert(endpointIndex !== -1, 'server.ts contains app.delete("/api/recordings/:id")');

    if (endpointIndex !== -1) {
      const endpointText = serverContent.substring(endpointIndex, endpointIndex + 500);
      assert(
        !serverContent.includes('const isOwner = record.userId === req.user.uid;'),
        'server.ts endpoint NO LONGER contains defective creator-only inline check'
      );
      assert(
        serverContent.includes('handlePermanentRecordingDelete = createRecordingDeleteHandler({'),
        'server.ts initializes handlePermanentRecordingDelete with createRecordingDeleteHandler'
      );
      assert(
        endpointText.includes('handlePermanentRecordingDelete'),
        'server.ts registers handlePermanentRecordingDelete directly on app.delete'
      );
      assert(
        endpointText.includes('requireAuth'),
        'server.ts route uses requireAuth middleware'
      );

      // Verify lib/recordingDeletionRoutes.ts enforces fail-closed checks
      const routesPath = path.resolve('lib/recordingDeletionRoutes.ts');
      const routesContent = fs.readFileSync(routesPath, 'utf8');

      assert(
        routesContent.includes("requiredAction: \"DELETE\"") || routesContent.includes("requiredAction: 'DELETE'"),
        "lib/recordingDeletionRoutes.ts passes requiredAction: 'DELETE' to authorizeRecordingAccess"
      );
      assert(
        routesContent.includes('authResult.permissions?.canDelete'),
        'lib/recordingDeletionRoutes.ts checks authResult.permissions?.canDelete before purge'
      );
      assert(
        routesContent.includes('storageBucketObj.file !== "function"') || routesContent.includes("storageBucketObj.file !== 'function'"),
        'lib/recordingDeletionRoutes.ts fails closed when storage bucket is unavailable'
      );
      assert(
        !routesContent.includes('catch (decErr'),
        'lib/recordingDeletionRoutes.ts NO LONGER swallows decisionHistory query errors'
      );
    }
  }

  // ==========================================================================
  // 4. Runtime HTTP Express Endpoint Integration Tests (Production Route & Real Middleware)
  // ==========================================================================
  console.log('\n--- 4. Runtime HTTP Express Endpoint Integration Tests (Production Route & Real Middleware) ---');

  const tokenUserMap: Record<string, any> = {
    'tok_creator': { uid: recCreatorUid, email: 'creator@acme.com' },
    'tok_proj_owner': { uid: projOwnerUid, email: 'proj_owner@acme.com' },
    'tok_org_owner': { uid: orgOwnerUid, email: 'owner@acme.com' },
    'tok_org_admin': { uid: orgAdminUid, email: 'admin@acme.com' },
    'tok_platform_admin': { uid: platformAdminUid, email: 'ops@echonote.ai', platform_admin: true, role: 'admin' },
    'tok_viewer': { uid: projMemberUid, email: 'member@acme.com' },
    'tok_commenter': { uid: projCommenterUid, email: 'commenter@acme.com' },
    'tok_unrelated': { uid: unrelatedUserUid, email: 'stranger@example.com' },
    'tok_cross_org': { uid: crossOrgUserUid, email: 'attacker@othercorp.com' }
  };

  const dbOptions: MockFirestoreOptions = { shouldFailBatchCommit: false };
  const httpDb = createMockFirestoreDb(docs, dbOptions);

  const storageFiles = new Map<string, string>();
  const bucketOptions: MockStorageBucketOptions = {};
  const httpBucket = createMockStorageBucket(storageFiles, bucketOptions);
  let currentBucket: any = httpBucket;

  // Helper to re-seed standard recording fixture with storage and linked decisions
  function seedRecordingFixture() {
    docs.set(`recordings/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      organizationId: orgId,
      title: 'Q4 Strategy Review Audio',
      storagePath: `recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`,
      retentionUntil: '2020-01-01T00:00:00.000Z',
      legalHold: false,
    });
    docs.set(`transcriptions/${projectRecordingId}`, {
      id: projectRecordingId,
      userId: recCreatorUid,
      projectId: projId,
      transcript: 'Hello world'
    });
    docs.set(`decisionHistory/dec_q4_1`, {
      id: 'dec_q4_1',
      recordingId: projectRecordingId,
      title: 'Q4 Roadmap Approval'
    });
    docs.set(`decisionHistory/dec_q4_2`, {
      id: 'dec_q4_2',
      recordingId: projectRecordingId,
      title: 'Budget Allocation'
    });
    docs.set(`decisionHistory/dec_unrelated`, {
      id: 'dec_unrelated',
      recordingId: 'rec_other_unrelated',
      title: 'Other Meeting Decision'
    });

    storageFiles.clear();
    storageFiles.set(`recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`, 'audio_content');
    storageFiles.set(`recordings/${recCreatorUid}/${projectRecordingId}/waveform.json`, 'waveform_content');
    storageFiles.set(`recordings/${recCreatorUid}/${projectRecordingId}/chunk_1.webm`, 'chunk_content');
  }

  // Instantiate Express app mounting the ACTUAL production route handler wired to real requireAuth
  const testApp = createHttpRecordingServer(httpDb, tokenUserMap, () => currentBucket);
  const httpServer = http.createServer(testApp);

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const address = httpServer.address() as any;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Test 16: Valid recording owner deletion purges storage & metadata
    {
      seedRecordingFixture();
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data = await res.json();
      assert(res.status === 200, 'HTTP DELETE: Creator receives 200 OK');
      assert(data.success === true && data.recordingId === projectRecordingId, 'HTTP DELETE: Response payload matches expected success schema');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Recording document deleted from Firestore');
      assert(!docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Transcription document deleted from Firestore');
      assert(!docs.has(`decisionHistory/dec_q4_1`), 'HTTP DELETE: Linked decisionHistory doc 1 deleted from Firestore');
      assert(!docs.has(`decisionHistory/dec_q4_2`), 'HTTP DELETE: Linked decisionHistory doc 2 deleted from Firestore');
      assert(docs.has(`decisionHistory/dec_unrelated`), 'HTTP DELETE: Unrelated decisionHistory doc preserved');
      assert(!storageFiles.has(`recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`), 'HTTP DELETE: Primary storage file deleted');
      assert(!storageFiles.has(`recordings/${recCreatorUid}/${projectRecordingId}/waveform.json`), 'HTTP DELETE: Prefix storage file 1 deleted');
      assert(!storageFiles.has(`recordings/${recCreatorUid}/${projectRecordingId}/chunk_1.webm`), 'HTTP DELETE: Prefix storage file 2 deleted');
    }

    // Test 17: Authorized non-creator Project Owner deletion purges storage & metadata
    {
      seedRecordingFixture();
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_proj_owner' }
      });
      const data = await res.json();
      assert(res.status === 200, 'HTTP DELETE: Project Owner receives 200 OK');
      assert(data.success === true, 'HTTP DELETE: Project Owner receives success: true');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Project Owner deletion removes recording document');
      assert(storageFiles.size === 0, 'HTTP DELETE: Project Owner deletion purges all storage files');
    }

    // Test 18: Authorized Organization Administrator deletion purges storage & metadata
    {
      seedRecordingFixture();
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_org_admin' }
      });
      const data = await res.json();
      assert(res.status === 200, 'HTTP DELETE: Org Admin receives 200 OK');
      assert(data.success === true, 'HTTP DELETE: Org Admin receives success: true');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Org Admin deletion removes recording document');
      assert(storageFiles.size === 0, 'HTTP DELETE: Org Admin deletion purges all storage files');
    }

    // Test 19: Viewer denial returns 403 Forbidden with zero persistence/storage mutations
    {
      seedRecordingFixture();
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_viewer' }
      });
      const data = await res.json();
      assert(res.status === 403, 'HTTP DELETE: Viewer receives 403 Forbidden');
      assert(data.error === 'Forbidden', 'HTTP DELETE: Viewer error is "Forbidden"');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Denied viewer leaves recording document intact');
      assert(storageFiles.has(`recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`), 'HTTP DELETE: Denied viewer leaves storage files intact');
    }

    // Test 20: Commenter denial returns 403 Forbidden with zero persistence/storage mutations
    {
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_commenter' }
      });
      assert(res.status === 403, 'HTTP DELETE: Commenter receives 403 Forbidden');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Denied commenter leaves recording document intact');
      assert(storageFiles.has(`recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`), 'HTTP DELETE: Denied commenter leaves storage files intact');
    }

    // Test 21: Unauthenticated request (no Authorization header) returns 401 Unauthorized via real requireAuth
    {
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      assert(res.status === 401, 'HTTP DELETE: Unauthenticated caller receives 401 Unauthorized');
      assert(data.error === 'Unauthorized', 'HTTP DELETE: Error code is Unauthorized');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Unauthenticated request leaves recording intact');
    }

    // Test 22: Invalid token request returns 401 Unauthorized via real requireAuth
    {
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_invalid_token_999' }
      });
      const data = await res.json();
      assert(res.status === 401, 'HTTP DELETE: Invalid token receives 401 Unauthorized');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Invalid token leaves recording intact');
    }

    // Test 23: Cross-organization deletion request returns 403 Tenant Isolation
    {
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_cross_org' }
      });
      const data = await res.json();
      assert(res.status === 403, 'HTTP DELETE: Cross-org attacker receives 403 Forbidden');
      assert(data.message.includes('Tenant isolation') || data.message.includes('denied'), 'HTTP DELETE: Cross-org rejection cites tenant isolation');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Cross-org attack leaves recording intact');
    }

    // Test 24: Client payload spoofing attempt is rejected without mutation
    {
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: {
          'Authorization': 'Bearer tok_viewer',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          role: 'owner',
          isOwner: true,
          platform_admin: true,
          orgRole: 'org_admin',
          organizationId: orgId
        })
      });
      const data = await res.json();
      assert(res.status === 403, 'HTTP DELETE: Client body spoofing is rejected with 403 Forbidden');
      assert(data.error === 'Forbidden', 'HTTP DELETE: Untrusted client claims do not grant delete permission');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Spoofed payload leaves recording intact');
    }

    // Test 25: Missing recording behavior (404 without idempotent flag, 200 with idempotent=true)
    {
      const res404 = await fetch(`${baseUrl}/api/recordings/non_existent_rec_404`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data404 = await res404.json();
      assert(res404.status === 404, 'HTTP DELETE: Missing recording without idempotent flag returns 404 Not Found');
      assert(data404.error === 'Not Found', 'HTTP DELETE: Error indicates Not Found');

      const resIdem = await fetch(`${baseUrl}/api/recordings/non_existent_rec_404?idempotent=true`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const dataIdem = await resIdem.json();
      assert(resIdem.status === 200, 'HTTP DELETE: Missing recording with ?idempotent=true returns 200 OK');
      assert(dataIdem.success === true, 'HTTP DELETE: Idempotent response returns success: true');
    }

    // Test 26: Soft-deleted recording can be permanently purged
    {
      docs.set(`recordings/${softDeletedRecordingId}`, {
        id: softDeletedRecordingId,
        userId: recCreatorUid,
        projectId: projId,
        organizationId: orgId,
        deletedAt: new Date(Date.now() - 3600000).toISOString(),
        retentionUntil: '2020-01-01T00:00:00.000Z',
        legalHold: false,
        title: 'Trashed Recording',
        storagePath: `recordings/${recCreatorUid}/${softDeletedRecordingId}/audio.webm`
      });
      storageFiles.set(`recordings/${recCreatorUid}/${softDeletedRecordingId}/audio.webm`, 'trashed_audio');

      const res = await fetch(`${baseUrl}/api/recordings/${softDeletedRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_proj_owner' }
      });
      const data = await res.json();
      assert(res.status === 200, 'HTTP DELETE: Soft-deleted recording permanently purged');
      assert(data.success === true, 'HTTP DELETE: Soft-deleted purge reports success');
      assert(!docs.has(`recordings/${softDeletedRecordingId}`), 'HTTP DELETE: Soft-deleted recording removed from Firestore');
      assert(!storageFiles.has(`recordings/${recCreatorUid}/${softDeletedRecordingId}/audio.webm`), 'HTTP DELETE: Soft-deleted audio removed from storage');
    }

    // Test 27: Storage object already missing is handled idempotently
    {
      seedRecordingFixture();
      // Remove all files from storageFiles so they are already missing
      storageFiles.clear();

      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data = await res.json();
      assert(res.status === 200, 'HTTP DELETE: Already-missing storage object handled idempotently with 200 OK');
      assert(data.success === true, 'HTTP DELETE: Reports success when storage objects were already missing');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Firestore docs deleted when storage was already cleaned up');
    }

    // Test 28: Storage deletion failure returns 500, PRESERVES Firestore metadata, and reports NO success
    {
      seedRecordingFixture();
      const primaryPath = `recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`;
      bucketOptions.failDeletePaths = new Set([primaryPath]);

      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data = await res.json();
      assert(res.status === 500, 'HTTP DELETE: Storage deletion failure returns 500 Internal Server Error');
      assert(data.error === 'Internal Server Error', 'HTTP DELETE: Error code is Internal Server Error');
      assert(data.success !== true, 'HTTP DELETE: Does NOT report success when storage cleanup failed');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: CRITICAL — Firestore recording doc PRESERVED on storage failure');
      assert(docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Firestore transcription doc PRESERVED on storage failure');
      assert(storageFiles.has(primaryPath), 'HTTP DELETE: Storage object remains preserved for retry');

      bucketOptions.failDeletePaths.clear();
    }

    // Test 29: Recording-specific prefix cleanup cleans all associated storage files
    {
      seedRecordingFixture();
      const prefix = `recordings/${recCreatorUid}/${projectRecordingId}/`;
      storageFiles.set(`${prefix}extra_export.pdf`, 'pdf_content');
      storageFiles.set(`${prefix}temp_slice.wav`, 'wav_content');

      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      assert(res.status === 200, 'HTTP DELETE: Prefix cleanup receives 200 OK');
      assert(storageFiles.size === 0, 'HTTP DELETE: All storage objects under recording prefix are cleaned up');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Recording document deleted');
    }

    // Test 30: Firestore batch failure returns 500 and does NOT report success
    {
      seedRecordingFixture();
      dbOptions.shouldFailBatchCommit = true;

      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data = await res.json();
      assert(res.status === 500, 'HTTP DELETE: Firestore batch failure returns 500 Internal Server Error');
      assert(data.success !== true, 'HTTP DELETE: Does NOT report success when Firestore batch commit fails');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Recording doc preserved when batch commit fails');

      dbOptions.shouldFailBatchCommit = false;
    }

    // Test 31: Linked decision-history deletion removes all matching records
    {
      seedRecordingFixture();
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      assert(res.status === 200, 'HTTP DELETE: Deletion succeeds');
      assert(!docs.has(`decisionHistory/dec_q4_1`), 'HTTP DELETE: Linked decisionHistory doc 1 deleted');
      assert(!docs.has(`decisionHistory/dec_q4_2`), 'HTTP DELETE: Linked decisionHistory doc 2 deleted');
      assert(docs.has(`decisionHistory/dec_unrelated`), 'HTTP DELETE: Unrelated decisionHistory doc preserved');
    }

    // Test 32: Safe retry after partial failure (Storage failure on attempt 1, successful on attempt 2)
    {
      seedRecordingFixture();
      const primaryPath = `recordings/${recCreatorUid}/${projectRecordingId}/audio.webm`;

      // Attempt 1: Simulate transient storage failure
      bucketOptions.failDeletePaths = new Set([primaryPath]);
      const res1 = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      assert(res1.status === 500, 'HTTP DELETE: Retry test attempt 1 fails with 500');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Retry test attempt 1 preserves Firestore metadata');
      bucketOptions.failDeletePaths.clear();

      // Attempt 2: Retry after transient storage failure resolves
      const res2 = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data2 = await res2.json();
      assert(res2.status === 200, 'HTTP DELETE: Retry test attempt 2 succeeds with 200 OK');
      assert(data2.success === true, 'HTTP DELETE: Retry test attempt 2 reports success');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Retry test attempt 2 removes Firestore document');
      assert(storageFiles.size === 0, 'HTTP DELETE: Retry test attempt 2 removes all storage files');
    }

    // Test 33: Safe retry after partial failure (Firestore batch failure on attempt 1, successful on attempt 2)
    {
      seedRecordingFixture();

      // Attempt 1: Simulate transient Firestore failure (storage files deleted, but commit fails)
      dbOptions.shouldFailBatchCommit = true;
      const res1 = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      assert(res1.status === 500, 'HTTP DELETE: Batch retry attempt 1 fails with 500');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Metadata preserved on attempt 1');
      dbOptions.shouldFailBatchCommit = false;

      // Attempt 2: Retry with storage files already deleted (idempotent storage handling)
      const res2 = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data2 = await res2.json();
      assert(res2.status === 200, 'HTTP DELETE: Batch retry attempt 2 succeeds with 200 OK');
      assert(data2.success === true, 'HTTP DELETE: Batch retry attempt 2 reports success');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Firestore document successfully deleted on retry');
    }

    // Test 34: No success response when required cleanup is incomplete
    {
      seedRecordingFixture();
      bucketOptions.failAllDeletes = true;
      const res = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data = await res.json();
      assert(res.status === 500, 'HTTP DELETE: Incomplete cleanup yields 500');
      assert(data.success !== true, 'HTTP DELETE: Incomplete cleanup NEVER returns success: true');
      bucketOptions.failAllDeletes = false;
    }

    // Test 35: Fail closed when Storage bucket is unavailable (null, undefined, invalid)
    {
      // 35a: getBucket returns null
      seedRecordingFixture();
      currentBucket = null;
      const resNull = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const dataNull = await resNull.json();
      assert(resNull.status === 500, 'HTTP DELETE: Null bucket yields 500');
      assert(dataNull.success !== true, 'HTTP DELETE: Null bucket NEVER returns success: true');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Null bucket preserves recording doc');
      assert(docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Null bucket preserves transcription doc');
      assert(docs.has('decisionHistory/dec_q4_1'), 'HTTP DELETE: Null bucket preserves decisionHistory doc 1');
      assert(docs.has('decisionHistory/dec_q4_2'), 'HTTP DELETE: Null bucket preserves decisionHistory doc 2');

      // 35b: getBucket returns undefined
      seedRecordingFixture();
      currentBucket = undefined;
      const resUndef = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const dataUndef = await resUndef.json();
      assert(resUndef.status === 500, 'HTTP DELETE: Undefined bucket yields 500');
      assert(dataUndef.success !== true, 'HTTP DELETE: Undefined bucket NEVER returns success: true');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Undefined bucket preserves recording doc');
      assert(docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Undefined bucket preserves transcription doc');

      // 35c: getBucket returns invalid object without .file function
      seedRecordingFixture();
      currentBucket = { notAFileFunction: true };
      const resInvalid = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const dataInvalid = await resInvalid.json();
      assert(resInvalid.status === 500, 'HTTP DELETE: Invalid bucket yields 500');
      assert(dataInvalid.success !== true, 'HTTP DELETE: Invalid bucket NEVER returns success: true');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Invalid bucket preserves recording doc');
      assert(docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Invalid bucket preserves transcription doc');

      // Restore bucket
      currentBucket = httpBucket;
    }

    // Test 36: Fail closed on decision-history query errors and verify safe retry
    {
      seedRecordingFixture();

      // Attempt 1: Inject decisionHistory query failure
      dbOptions.shouldFailDecisionHistoryQuery = true;
      const res1 = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data1 = await res1.json();
      assert(res1.status === 500, 'HTTP DELETE: Decision-history query failure yields 500');
      assert(data1.success !== true, 'HTTP DELETE: Decision-history query failure NEVER returns success: true');
      assert(docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Recording doc preserved on decision query failure');
      assert(docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Transcription doc preserved on decision query failure');
      assert(docs.has('decisionHistory/dec_q4_1'), 'HTTP DELETE: Linked decisionHistory doc 1 preserved on query failure');
      assert(docs.has('decisionHistory/dec_q4_2'), 'HTTP DELETE: Linked decisionHistory doc 2 preserved on query failure');
      assert(docs.has('decisionHistory/dec_unrelated'), 'HTTP DELETE: Unrelated decisionHistory doc preserved');

      // Attempt 2: Clear failure; retry succeeds (idempotent storage handling + Firestore purge)
      dbOptions.shouldFailDecisionHistoryQuery = false;
      const res2 = await fetch(`${baseUrl}/api/recordings/${projectRecordingId}`, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer tok_creator' }
      });
      const data2 = await res2.json();
      assert(res2.status === 200, 'HTTP DELETE: Retry after decision-history failure succeeds with 200 OK');
      assert(data2.success === true, 'HTTP DELETE: Retry reports success: true');
      assert(!docs.has(`recordings/${projectRecordingId}`), 'HTTP DELETE: Recording doc removed on retry');
      assert(!docs.has(`transcriptions/${projectRecordingId}`), 'HTTP DELETE: Transcription doc removed on retry');
      assert(!docs.has('decisionHistory/dec_q4_1'), 'HTTP DELETE: Linked decisionHistory doc 1 removed on retry');
      assert(!docs.has('decisionHistory/dec_q4_2'), 'HTTP DELETE: Linked decisionHistory doc 2 removed on retry');
      assert(docs.has('decisionHistory/dec_unrelated'), 'HTTP DELETE: Unrelated decisionHistory doc preserved on retry');
      assert(storageFiles.size === 0, 'HTTP DELETE: All storage files cleaned up on retry');
    }
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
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

runSec07Tests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
