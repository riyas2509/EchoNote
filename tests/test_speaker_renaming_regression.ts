/**
 * Hermetic Regression Suite: Persistent Meeting-Local Speaker Renaming (Step 1.3B)
 *
 * Exercises the actual production route handler (`registerSpeakerRoutes`),
 * actual `authorizeRecordingAccess` (`middleware/auth.ts`), actual `validateAndBuildSpeakerMapUpdate`
 * (`lib/speakerMapping.ts`), and post-rename transcript exports (`services/downloadService.ts`)
 * against a transaction-aware in-memory Firestore mock.
 *
 * NOTE: Persistence and concurrency are verified against an in-memory transactional
 * Firestore mock (not a live Firestore emulator or production database).
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
import { authorizeRecordingAccess as authRecordingHelper } from '../middleware/auth.ts';
import { registerSpeakerRoutes } from '../lib/speakerRoutes.ts';
import { resolveSpeakerDisplayName } from '../lib/speakerMapping.ts';
import { generateTranscriptBlob, revokeOwnedBlobUrl } from '../services/downloadService.ts';

type DocMap = Map<string, any>;

function deepClone<T>(val: T): T {
  return val === undefined ? val : JSON.parse(JSON.stringify(val));
}

function createTransactionalFirestoreMock() {
  const collections = new Map<string, DocMap>();
  let versionCounter = 1;
  const docVersions = new Map<string, number>();
  let simulateConflictOnce = false;
  let forceTransactionError: Error | null = null;

  const getCol = (name: string): DocMap => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name)!;
  };

  const docKey = (col: string, id: string) => `${col}/${id}`;

  const makeDocRef = (colName: string, id: string) => ({
    id,
    path: `${colName}/${id}`,
    __col: colName,
    get: async () => {
      const col = getCol(colName);
      const exists = col.has(id);
      return {
        id,
        exists,
        data: () => (exists ? deepClone(col.get(id)) : undefined),
      };
    },
    set: async (data: any) => {
      getCol(colName).set(id, deepClone(data));
      docVersions.set(docKey(colName, id), ++versionCounter);
    },
    update: async (patch: any) => {
      const col = getCol(colName);
      const cur = col.get(id) || {};
      col.set(id, { ...cur, ...deepClone(patch) });
      docVersions.set(docKey(colName, id), ++versionCounter);
    },
  });

  // Simple serialized lock + optimistic version check to model Firestore transactions
  let txQueue = Promise.resolve();

  const makeQuery = (colName: string, filters: Array<{ field: string; op: string; value: any }>) => {
    const execute = async () => {
      const col = getCol(colName);
      const docs: any[] = [];
      for (const [id, data] of col.entries()) {
        const match = filters.every((f) => {
          if (f.op === '==') return data?.[f.field] === f.value;
          if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(data?.[f.field]);
          return false;
        });
        if (match) {
          docs.push({ id, exists: true, data: () => deepClone(data) });
        }
      }
      return { empty: docs.length === 0, docs };
    };
    return {
      where: (field: string, op: string, value: any) => makeQuery(colName, [...filters, { field, op, value }]),
      limit: (_n: number) => ({ get: execute }),
      get: execute,
    };
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => makeDocRef(name, id),
      where: (field: string, op: string, value: any) => makeQuery(name, [{ field, op, value }]),
    }),
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const runAttempt = async (): Promise<T> => {
        if (forceTransactionError) {
          throw forceTransactionError;
        }
        const readVersions = new Map<string, number>();
        const pendingUpdates: Array<{ col: string; id: string; patch: any }> = [];

        const tx = {
          get: async (ref: any) => {
            const colName = ref.__col;
            const id = ref.id;
            const key = docKey(colName, id);
            readVersions.set(key, docVersions.get(key) || 0);
            const col = getCol(colName);
            const exists = col.has(id);
            return {
              id,
              exists,
              data: () => (exists ? deepClone(col.get(id)) : undefined),
            };
          },
          update: (ref: any, patch: any) => {
            pendingUpdates.push({ col: ref.__col, id: ref.id, patch: deepClone(patch) });
          },
        };

        const result = await fn(tx);

        if (simulateConflictOnce) {
          simulateConflictOnce = false;
          throw new Error('ABORTED: Simulated Firestore transaction contention');
        }

        for (const [key, seenVer] of readVersions.entries()) {
          if ((docVersions.get(key) || 0) !== seenVer) {
            throw new Error('ABORTED: Concurrent modification detected');
          }
        }

        for (const u of pendingUpdates) {
          const col = getCol(u.col);
          const cur = col.get(u.id) || {};
          col.set(u.id, { ...cur, ...u.patch });
          docVersions.set(docKey(u.col, u.id), ++versionCounter);
        }

        return result;
      };

      const prev = txQueue;
      let release!: () => void;
      txQueue = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            return await runAttempt();
          } catch (err: any) {
            if (String(err?.message || '').startsWith('ABORTED:') && attempt < 2) {
              continue;
            }
            throw err;
          }
        }
        throw new Error('Transaction failed after retries');
      } finally {
        release();
      }
    },
  };

  return {
    db,
    seed: (colName: string, id: string, data: any) => {
      getCol(colName).set(id, deepClone(data));
      docVersions.set(docKey(colName, id), ++versionCounter);
    },
    getRaw: (colName: string, id: string) => deepClone(getCol(colName).get(id)),
    setSimulateConflictOnce: (val: boolean) => {
      simulateConflictOnce = val;
    },
    setForceTransactionError: (err: Error | null) => {
      forceTransactionError = err;
    },
  };
}

export async function runSpeakerRenamingRegressionTests() {
  console.log('=== RUNNING SPEAKER RENAMING REGRESSION SUITE (STEP 1.3B) ===');
  const store = createTransactionalFirestoreMock();
  const auditEvents: any[] = [];
  let failAuditWrites = false;

  // Seed organizations, projects, memberships, recordings & transcriptions
  store.seed('organizations', 'org-1', { ownerId: 'org-owner-1', ownerEmail: 'orgowner@acme.com' });
  store.seed('organizations', 'org-2', { ownerId: 'other-org-owner', ownerEmail: 'ceo@other.com' });
  store.seed('orgMembers', 'org-1_owner@acme.com', { orgId: 'org-1', organizationId: 'org-1', email: 'owner@acme.com', userId: 'u-owner', role: 'member', status: 'active' });
  store.seed('orgMembers', 'org-1_admin@acme.com', { orgId: 'org-1', organizationId: 'org-1', email: 'admin@acme.com', userId: 'u-admin', role: 'member', status: 'active' });
  store.seed('orgMembers', 'org-1_editor@acme.com', { orgId: 'org-1', organizationId: 'org-1', email: 'editor@acme.com', userId: 'u-editor', role: 'member', status: 'active' });
  store.seed('orgMembers', 'org-1_commenter@acme.com', { orgId: 'org-1', organizationId: 'org-1', email: 'commenter@acme.com', userId: 'u-commenter', role: 'member', status: 'active' });
  store.seed('orgMembers', 'org-1_viewer@acme.com', { orgId: 'org-1', organizationId: 'org-1', email: 'viewer@acme.com', userId: 'u-viewer', role: 'member', status: 'active' });
  store.seed('orgMembers', 'org-2_outsider@other.com', { orgId: 'org-2', organizationId: 'org-2', email: 'outsider@other.com', userId: 'u-outsider', role: 'owner', status: 'active' });

  store.seed('projects', 'proj-1', { userId: 'u-proj-owner', ownerEmail: 'projowner@acme.com', organizationId: 'org-1', name: 'Alpha' });
  store.seed('orgMembers', 'org-1_projowner@acme.com', { orgId: 'org-1', organizationId: 'org-1', email: 'projowner@acme.com', userId: 'u-proj-owner', role: 'member', status: 'active' });
  store.seed('projectMembers', 'u-proj-owner_proj-1', { projectId: 'proj-1', userId: 'u-proj-owner', role: 'owner' });
  store.seed('projectMembers', 'u-admin_proj-1', { projectId: 'proj-1', userId: 'u-admin', role: 'admin' });
  store.seed('projectMembers', 'u-editor_proj-1', { projectId: 'proj-1', userId: 'u-editor', role: 'editor' });
  store.seed('projectMembers', 'u-commenter_proj-1', { projectId: 'proj-1', userId: 'u-commenter', role: 'commenter' });
  store.seed('projectMembers', 'u-viewer_proj-1', { projectId: 'proj-1', userId: 'u-viewer', role: 'viewer' });

  const baseTranscript = [
    { speaker: 'Speaker 1', text: 'Let us finalize the release.', startTime: 0, endTime: 5 },
    { speaker: 'Speaker 2', text: 'Agreed, shipping tomorrow.', startTime: 6, endTime: 10 },
  ];

  // Rec A: project recording in recordings/{id}
  store.seed('recordings', 'rec-a', {
    id: 'rec-a',
    lifecycleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    userId: 'u-owner',
    ownerEmail: 'owner@acme.com',
    organizationId: 'org-1',
    projectId: 'proj-1',
    fileName: 'alpha-sync.mp3',
    createdAt: '2026-11-01T10:00:00.000Z',
    transcript: baseTranscript,
    speakers: ['Speaker 1', 'Speaker 2'],
    speakerMap: { 'Speaker 2': 'Bob' },
    bookmarks: [{ id: 'bm-1', segmentIndex: 0, speaker: 'Speaker 1', text: 'Let us finalize the release.', timestamp: 1 }],
  });

  // Rec B: separate recording to verify cross-recording isolation
  store.seed('recordings', 'rec-b', {
    id: 'rec-b',
    lifecycleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    userId: 'u-owner',
    ownerEmail: 'owner@acme.com',
    organizationId: 'org-1',
    projectId: 'proj-1',
    fileName: 'beta-sync.mp3',
    createdAt: '2026-11-02T10:00:00.000Z',
    transcript: baseTranscript,
    speakers: ['Speaker 1', 'Speaker 2'],
  });

  // Rec Legacy: no speakerMap, speakers list only (empty transcript)
  store.seed('recordings', 'rec-legacy', {
    id: 'rec-legacy',
    lifecycleId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    userId: 'u-owner',
    ownerEmail: 'owner@acme.com',
    fileName: 'legacy.wav',
    createdAt: '2025-01-01T00:00:00.000Z',
    transcript: [],
    speakers: ['Speaker 1', 'Speaker 2'],
  });

  // Rec Deleted: soft-deleted
  store.seed('recordings', 'rec-deleted', {
    id: 'rec-deleted',
    userId: 'u-owner',
    ownerEmail: 'owner@acme.com',
    deletedAt: '2026-11-10T00:00:00.000Z',
    transcript: baseTranscript,
  });

  // Transcription fallback path: transcriptions/{id}
  store.seed('transcriptions', 'trn-1', {
    id: 'trn-1',
    userId: 'u-owner',
    ownerEmail: 'owner@acme.com',
    organizationId: 'org-1',
    projectId: 'proj-1',
    fileName: 'zoom-call.m4a',
    createdAt: '2026-11-03T10:00:00.000Z',
    transcript: baseTranscript,
    speakers: ['Speaker 1', 'Speaker 2'],
  });

  // Cross-tenant transcription
  store.seed('transcriptions', 'trn-org2', {
    id: 'trn-org2',
    userId: 'u-outsider',
    ownerEmail: 'outsider@other.com',
    organizationId: 'org-2',
    transcript: baseTranscript,
  });

  const USERS: Record<string, any> = {
    owner: { uid: 'u-owner', email: 'owner@acme.com' },
    projOwner: { uid: 'u-proj-owner', email: 'projowner@acme.com' },
    admin: { uid: 'u-admin', email: 'admin@acme.com' },
    editor: { uid: 'u-editor', email: 'editor@acme.com' },
    commenter: { uid: 'u-commenter', email: 'commenter@acme.com' },
    viewer: { uid: 'u-viewer', email: 'viewer@acme.com' },
    nonMember: { uid: 'u-nonmember', email: 'stranger@acme.com' },
    outsider: { uid: 'u-outsider', email: 'outsider@other.com' },
  };

  const app = express();
  app.use(express.json());

  const testRequireAuth: express.RequestHandler = (req: any, res, next) => {
    const token = req.headers['x-test-user'] as string | undefined;
    if (!token || !USERS[token]) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required.' });
    }
    req.user = USERS[token];
    next();
  };

  registerSpeakerRoutes({
    app,
    db: store.db,
    requireAuth: testRequireAuth,
    authorizeRecordingAccess: (user, recordingId, options) => authRecordingHelper(store.db, user, recordingId, options),
    recordAuthAuditEvent: async (_db, event) => {
      if (failAuditWrites) {
        throw new Error('Simulated audit sink failure');
      }
      auditEvents.push(event);
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const patchSpeakers = async (recId: string, body: any, userKey?: string) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (userKey) headers['x-test-user'] = userKey;
    const res = await fetch(`${baseUrl}/api/recordings/${encodeURIComponent(recId)}/speakers`, {
      method: 'PATCH',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  try {
    // 1. Authorization & Storage Paths
    console.log('--- 1. Endpoint Authorization & Storage Path Tests ---');
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'XY2' } })).status, 401, 'Unauthenticated must return 401');
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'XY2' } }, 'viewer')).status, 403, 'Viewer must be rejected');
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'XY2' } }, 'commenter')).status, 403, 'Commenter must be rejected');
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'XY2' } }, 'nonMember')).status, 403, 'Non-member must be rejected');
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'XY2' } }, 'outsider')).status, 403, 'Cross-tenant must be rejected');
    assert.equal((await patchSpeakers('trn-org2', { speakerMap: { 'Speaker 1': 'XY2' } }, 'owner')).status, 403, 'Cross-tenant transcription must be rejected');
    assert.equal((await patchSpeakers('missing-rec', { speakerMap: { 'Speaker 1': 'XY2' } }, 'owner')).status, 404, 'Missing recording must return 404');
    assert.equal((await patchSpeakers('rec-deleted', { speakerMap: { 'Speaker 1': 'XY2' } }, 'owner')).status, 410, 'Soft-deleted recording must return 410');

    // Allowed roles: recording owner, project owner, admin, editor
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'OwnerName' } }, 'owner')).status, 200);
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'ProjOwnerName' } }, 'projOwner')).status, 200);
    assert.equal((await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'AdminName' } }, 'admin')).status, 200);
    const editorRes = await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'XY2' } }, 'editor');
    assert.equal(editorRes.status, 200);
    assert.deepEqual(editorRes.json.speakerMap, { 'Speaker 1': 'XY2', 'Speaker 2': 'Bob' });

    // transcriptions/{id} fallback path
    const trnRes = await patchSpeakers('trn-1', { speakerMap: { 'Speaker 1': 'ZoomLead' } }, 'editor');
    assert.equal(trnRes.status, 200);
    assert.equal(store.getRaw('transcriptions', 'trn-1').speakerMap['Speaker 1'], 'ZoomLead');

    // 2. Persistence & Cross-Recording Isolation
    console.log('--- 2. Persistence & Isolation Tests ---');
    const savedA = store.getRaw('recordings', 'rec-a');
    assert.equal(savedA.speakerMap['Speaker 1'], 'XY2');
    assert.equal(savedA.speakerMap['Speaker 2'], 'Bob', 'Other speaker mapping must remain unchanged');
    assert.equal(savedA.transcript[0].speaker, 'Speaker 1', 'TranscriptSegment.speaker must remain immutable');
    assert.equal(savedA.transcript[0].text, 'Let us finalize the release.', 'Transcript text must remain unchanged');
    assert.equal(savedA.bookmarks[0].speaker, 'Speaker 1', 'Bookmark snapshot must remain unchanged');
    assert.equal(savedA.createdAt, '2026-11-01T10:00:00.000Z', 'createdAt must remain unchanged');

    const savedB = store.getRaw('recordings', 'rec-b');
    assert.equal(savedB.speakerMap, undefined, 'Rename in Recording A must not affect Recording B');

    // Legacy record with no speakerMap and speakers-only list
    const legacyRes = await patchSpeakers('rec-legacy', { speakerMap: { 'Speaker 1': 'LegacyUser' } }, 'owner');
    assert.equal(legacyRes.status, 200);
    assert.deepEqual(store.getRaw('recordings', 'rec-legacy').speakerMap, { 'Speaker 1': 'LegacyUser' });

    // 3. Concurrency & Transaction Retry
    console.log('--- 3. Concurrency & Transaction Retry Tests ---');
    const [c1, c2] = await Promise.all([
      patchSpeakers('rec-b', { speakerMap: { 'Speaker 1': 'Alice_B' } }, 'owner'),
      patchSpeakers('rec-b', { speakerMap: { 'Speaker 2': 'Charlie_B' } }, 'admin'),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.deepEqual(store.getRaw('recordings', 'rec-b').speakerMap, { 'Speaker 1': 'Alice_B', 'Speaker 2': 'Charlie_B' });

    // Concurrent updates to the same key remain deterministic and valid
    const [s1, s2] = await Promise.all([
      patchSpeakers('rec-b', { speakerMap: { 'Speaker 1': 'FirstWrite' } }, 'owner'),
      patchSpeakers('rec-b', { speakerMap: { 'Speaker 1': 'SecondWrite' } }, 'admin'),
    ]);
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(store.getRaw('recordings', 'rec-b').speakerMap['Speaker 1'], 'SecondWrite');

    // Transaction contention retry succeeds cleanly
    store.setSimulateConflictOnce(true);
    const retryRes = await patchSpeakers('rec-b', { speakerMap: { 'Speaker 1': 'AfterRetry' } }, 'owner');
    assert.equal(retryRes.status, 200);
    assert.equal(store.getRaw('recordings', 'rec-b').speakerMap['Speaker 1'], 'AfterRetry');

    // 4. Validation & Payload Hardening
    console.log('--- 4. Validation & Payload Hardening Tests ---');
    const beforeValidation = store.getRaw('recordings', 'rec-a');
    const invalidCases: Array<[any, number, string]> = [
      [[], 400, 'Array body'],
      [{ speakerMap: { 'Speaker 1': 'X' }, userId: 'attacker' }, 400, 'Extra userId field'],
      [{ speakerMap: { 'Speaker 1': 'X' }, projectId: 'other-proj' }, 400, 'Extra projectId field'],
      [{ speakerMap: {} }, 400, 'Empty speakerMap'],
      [{ speakerMap: { 'Speaker 1': '' } }, 400, 'Empty name'],
      [{ speakerMap: { 'Speaker 1': '   \t ' } }, 400, 'Whitespace/control name'],
      [{ speakerMap: { 'Speaker 1': 'A'.repeat(81) } }, 400, 'Name > 80 chars'],
      [{ speakerMap: { 'Speaker 1': 'Bad\x00Name' } }, 400, 'Control char'],
      [{ speakerMap: { 'Speaker 1': 'Bob' } }, 409, 'Duplicate display name (Bob already assigned to Speaker 2)'],
      [{ speakerMap: { 'Speaker 1': 'bob' } }, 409, 'Case-insensitive duplicate display name'],
      [{ speakerMap: { 'Speaker 99': 'Unknown' } }, 400, 'Unknown diarization key'],
      [JSON.parse('{"speakerMap":{"__proto__":"Evil"}}'), 400, 'Prototype pollution __proto__'],
      [{ speakerMap: { constructor: 'Evil' } }, 400, 'Prototype pollution constructor'],
      [{ speakerMap: { prototype: 'Evil' } }, 400, 'Prototype pollution prototype'],
    ];

    for (const [payload, expectedStatus, label] of invalidCases) {
      const res = await patchSpeakers('rec-a', payload, 'owner');
      assert.equal(res.status, expectedStatus, `${label} should return ${expectedStatus} (got ${res.status})`);
    }
    assert.deepEqual(store.getRaw('recordings', 'rec-a'), beforeValidation, 'Failed validations must leave recording unchanged');

    // 5. Audit Consistency
    console.log('--- 5. Audit Consistency Tests ---');
    const countBeforeRejected = auditEvents.length;
    await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'Blocked' } }, 'viewer');
    await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': '' } }, 'owner');
    assert.equal(auditEvents.length, countBeforeRejected, 'Rejected requests must not emit SPEAKER_IDENTITY_UPDATED');

    store.setForceTransactionError(new Error('Simulated DB write failure'));
    const failedTxRes = await patchSpeakers('rec-a', { speakerMap: { 'Speaker 1': 'ShouldFail' } }, 'owner');
    store.setForceTransactionError(null);
    assert.equal(failedTxRes.status, 500);
    assert.equal(auditEvents.length, countBeforeRejected, 'Failed transaction must not emit SPEAKER_IDENTITY_UPDATED');

    const latestAudit = auditEvents[auditEvents.length - 1];
    assert.equal(latestAudit.eventType, 'SPEAKER_IDENTITY_UPDATED');
    assert.equal(latestAudit.resourceId, 'rec-b');
    assert(!JSON.stringify(latestAudit).includes('Let us finalize'), 'Audit event must not leak transcript content');

    // Non-transactional audit sink failure does not roll back committed rename
    failAuditWrites = true;
    const auditFailRes = await patchSpeakers('rec-b', { speakerMap: { 'Speaker 1': 'AuditResilient' } }, 'owner');
    failAuditWrites = false;
    assert.equal(auditFailRes.status, 200);
    assert.equal(store.getRaw('recordings', 'rec-b').speakerMap['Speaker 1'], 'AuditResilient');

    // 6. Frontend Contracts & Post-Rename Exports
    console.log('--- 6. Frontend Contracts & Post-Rename Export Tests ---');
    const audioViewSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/AudioToTextView.tsx'), 'utf8');
    const historySrc = fs.readFileSync(path.resolve(process.cwd(), 'components/HistoryDashboard.tsx'), 'utf8');
    const editorSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/SpeakerIdentityEditor.tsx'), 'utf8');
    assert(audioViewSrc.includes('<SpeakerIdentityEditor') && !audioViewSrc.includes('const updateSpeaker'), 'AudioToTextView must use SpeakerIdentityEditor without keystroke save');
    assert(historySrc.includes('<SpeakerIdentityEditor'), 'HistoryDashboard must render SpeakerIdentityEditor');
    assert(editorSrc.includes('updateRecordingSpeakers(recordingId') && editorSrc.includes('if (!res.ok || !res.data?.speakerMap)'), 'Editor must only update parent state after 200 OK');

    // Legacy fallback & bookmark dynamic resolution
    assert.equal(resolveSpeakerDisplayName(undefined, 'Speaker 1'), 'Speaker 1');
    assert.equal(resolveSpeakerDisplayName({ 'Speaker 1': 'XY2' }, 'Speaker 1'), 'XY2');

    // Post-rename exports (TXT, DOCX, Latin-1 PDF, and blocked Unicode PDF)
    const renamedRecord = store.getRaw('recordings', 'rec-a');
    const exportSegments = renamedRecord.transcript.map((s: any, idx: number) => ({
      speaker: resolveSpeakerDisplayName(renamedRecord.speakerMap, s.speaker),
      text: s.text,
      startTime: s.startTime,
      endTime: s.endTime,
      isBookmarked: idx === 0,
    }));

    const blobMap = new Map<string, Blob>();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let bIdx = 0;
    (URL as any).createObjectURL = (b: Blob) => {
      const u = `blob:speaker-test-${++bIdx}`;
      blobMap.set(u, b);
      return u;
    };
    (URL as any).revokeObjectURL = () => {};

    try {
      const txtUrl = generateTranscriptBlob(exportSegments, 'txt');
      const txtText = new TextDecoder('utf-8').decode(new Uint8Array(await blobMap.get(txtUrl)!.arrayBuffer()));
      assert(txtText.includes('[XY2]: Let us finalize the release.') && txtText.includes('[Bob]: Agreed, shipping tomorrow.'), 'TXT export must use renamed speakers');
      revokeOwnedBlobUrl(txtUrl, 0);

      const docxUrl = generateTranscriptBlob(exportSegments, 'docx');
      const docxZip = await JSZip.loadAsync(new Uint8Array(await blobMap.get(docxUrl)!.arrayBuffer()));
      const docXml = await docxZip.file('word/document.xml')!.async('string');
      assert(docXml.includes('[00:00:00 - 00:00:05] [XY2]: ') && docXml.includes('[00:00:06 - 00:00:10] [Bob]: '), 'DOCX export must use renamed speakers');
      revokeOwnedBlobUrl(docxUrl, 0);

      const pdfUrl = generateTranscriptBlob(exportSegments, 'pdf');
      const pdfBytes = new TextDecoder('latin1').decode(new Uint8Array(await blobMap.get(pdfUrl)!.arrayBuffer()));
      assert(pdfBytes.startsWith('%PDF-') && pdfBytes.includes('XY2'), 'Latin-1 PDF export must include renamed speaker');
      revokeOwnedBlobUrl(pdfUrl, 0);

      assert.throws(
        () => generateTranscriptBlob([{ speaker: 'XY2', text: 'नमस्ते', isBookmarked: false }], 'pdf'),
        /Client-side PDF generation does not support non-Latin scripts/
      );
    } finally {
      (URL as any).createObjectURL = origCreate;
      (URL as any).revokeObjectURL = origRevoke;
    }

    console.log('\n=== ALL SPEAKER RENAMING REGRESSION TESTS PASSED ===');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runSpeakerRenamingRegressionTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ SPEAKER RENAMING REGRESSION SUITE FAILED:', err);
    process.exit(1);
  });
