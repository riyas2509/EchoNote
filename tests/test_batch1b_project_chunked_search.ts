process.env.ECHONOTE_SKIP_AUTO_START = 'true';
process.env.NODE_ENV = 'test';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TranscriptChunkDocument, TranscriptVersionMetadata } from '../types';

const { createProjectSearchHandler } = await import('../server');

/**
 * Minimal in-memory Firestore mock supporting:
 * - top-level collections (`projects`, `meetingSessions`, `recordings`, `transcriptions`, `decisionHistory`, `tasks`)
 * - nested subcollections (`recordings/{id}/transcriptVersions/{v}`, `.../chunks/{i}`, `recordings/{id}/stagedAttempts/{k}/chunks/{id}`)
 * - `where(field, op, val)` for `==` and `array-contains`
 */
class InMemoryFirestore {
  private stores = new Map<string, Map<string, any>>();

  private getMap(path: string): Map<string, any> {
    if (!this.stores.has(path)) {
      this.stores.set(path, new Map());
    }
    return this.stores.get(path)!;
  }

  seed(path: string, docId: string, data: any) {
    this.getMap(path).set(docId, structuredClone(data));
  }

  collection(name: string, prefix = ''): any {
    const colPath = prefix ? `${prefix}/${name}` : name;
    const colMap = this.getMap(colPath);

    const makeSnap = (docs: Array<{ id: string; data: any }>) => ({
      empty: docs.length === 0,
      size: docs.length,
      docs: docs.map((d) => ({
        id: d.id,
        exists: true,
        data: () => structuredClone(d.data),
      })),
    });

    return {
      doc: (id: string) => {
        const docPrefix = `${colPath}/${id}`;
        return {
          id,
          get: async () => {
            const data = colMap.get(id);
            return {
              id,
              exists: data !== undefined,
              data: () => (data !== undefined ? structuredClone(data) : undefined),
            };
          },
          set: async (data: any) => {
            colMap.set(id, structuredClone(data));
          },
          collection: (subName: string) => this.collection(subName, docPrefix),
        };
      },
      where: (field: string, op: string, val: any) => {
        const filters = [{ field, op, val }];
        const queryObj: any = {
          where: (f2: string, op2: string, v2: any) => {
            filters.push({ field: f2, op: op2, val: v2 });
            return queryObj;
          },
          get: async () => {
            const matches: Array<{ id: string; data: any }> = [];
            for (const [docId, docData] of colMap.entries()) {
              const ok = filters.every((f) => {
                if (f.op === '==') return docData[f.field] === f.val;
                if (f.op === 'array-contains') {
                  return Array.isArray(docData[f.field]) && docData[f.field].includes(f.val);
                }
                return true;
              });
              if (ok) {
                matches.push({ id: docId, data: docData });
              }
            }
            return makeSnap(matches);
          },
        };
        return queryObj;
      },
      get: async () => {
        const all = Array.from(colMap.entries()).map(([id, data]) => ({ id, data }));
        return makeSnap(all);
      },
    };
  }
}

function createMockResolveProjectAccess(db: InMemoryFirestore) {
  return async (_db: any, user: any, projectId: string) => {
    const snap = await db.collection('projects').doc(projectId).get();
    if (!snap.exists) {
      return { hasAccess: false, notFound: true, project: null } as any;
    }
    const proj = snap.data();
    const isOwner = proj.userId === user?.uid;
    const isMember = Array.isArray(proj.members) && proj.members.some((m: any) => m.uid === user?.uid);
    if (!isOwner && !isMember) {
      return { hasAccess: false, notFound: false, project: null } as any;
    }
    return { hasAccess: true, notFound: false, project: proj } as any;
  };
}

async function invokeSearch(
  db: InMemoryFirestore,
  params: {
    projectId: string;
    query?: Record<string, string>;
    user?: { uid: string; email?: string };
  }
) {
  const handler = createProjectSearchHandler({
    db,
    resolveProjectAccess: createMockResolveProjectAccess(db) as any,
  });

  let statusCode = 200;
  let body: any = null;
  const req: any = {
    params: { projectId: params.projectId },
    query: params.query || {},
    user: params.user || { uid: 'user_1', email: 'u1@example.com' },
  };
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      body = payload;
      return this;
    },
  };

  await handler(req, res);
  return { status: statusCode, body };
}

function seedChunkedRecording(
  db: InMemoryFirestore,
  opts: {
    recordingId: string;
    projectId: string;
    fileName?: string;
    activeVersion: number;
    storageMode?: 'chunked_v2' | 'dual_v1_v2';
    inlineStaleSegments?: any[];
    versions: Array<{
      version: number;
      published: boolean;
      stagedAttemptKey?: string;
      transcriptionAttemptId?: string;
      leaseGeneration?: number;
      chunkCount?: number;
      segmentCount?: number;
      chunks: Array<{
        chunkIndex: number;
        recordingId?: string;
        version?: number;
        segments: Array<{ segmentId: string; speaker: string; text: string; startTime: number; endTime: number }>;
      }>;
    }>;
  }
) {
  db.seed('recordings', opts.recordingId, {
    id: opts.recordingId,
    projectId: opts.projectId,
    fileName: opts.fileName || 'Q4_Planning.webm',
    status: 'completed',
    transcriptStorageMode: opts.storageMode || 'chunked_v2',
    activeTranscriptVersion: opts.activeVersion,
    transcript: opts.inlineStaleSegments || [],
    createdAt: '2026-12-01T10:00:00.000Z',
  });

  for (const v of opts.versions) {
    const totalSegments = v.chunks.reduce((acc, c) => acc + c.segments.length, 0);
    const chunkByteLengths = v.chunks.map((c) => Buffer.byteLength(JSON.stringify(c.segments), 'utf8'));
    const totalBytes = chunkByteLengths.reduce((acc, b) => acc + b, 0);
    const meta: TranscriptVersionMetadata = {
      recordingId: opts.recordingId,
      userId: 'user_1',
      version: v.version,
      storageMode: opts.storageMode || 'chunked_v2',
      chunkCount: v.chunkCount ?? v.chunks.length,
      segmentCount: v.segmentCount ?? totalSegments,
      totalBytes,
      published: v.published,
      createdAt: '2026-12-01T10:00:00.000Z',
      ...(v.stagedAttemptKey ? { stagedAttemptKey: v.stagedAttemptKey } : {}),
      ...(v.transcriptionAttemptId ? { transcriptionAttemptId: v.transcriptionAttemptId } : {}),
      ...(v.leaseGeneration !== undefined ? { leaseGeneration: v.leaseGeneration } : {}),
    };
    db.seed(`recordings/${opts.recordingId}/transcriptVersions`, String(v.version), meta);

    for (let idx = 0; idx < v.chunks.length; idx++) {
      const c = v.chunks[idx];
      const chunkDoc: TranscriptChunkDocument = {
        recordingId: c.recordingId ?? opts.recordingId,
        version: c.version ?? v.version,
        chunkIndex: c.chunkIndex,
        segmentCount: c.segments.length,
        byteLength: chunkByteLengths[idx],
        segments: c.segments,
      };
      if (v.published && v.stagedAttemptKey && v.transcriptionAttemptId && v.leaseGeneration !== undefined) {
        const stagedChunkId = `${opts.recordingId}_att_${v.transcriptionAttemptId}_gen_${v.leaseGeneration}_v${v.version}_chk_${c.chunkIndex}`;
        db.seed(
          `recordings/${opts.recordingId}/stagedAttempts/${v.stagedAttemptKey}/chunks`,
          stagedChunkId,
          chunkDoc
        );
      } else {
        db.seed(
          `recordings/${opts.recordingId}/transcriptVersions/${v.version}/chunks`,
          String(c.chunkIndex),
          chunkDoc
        );
      }
    }
  }
}

describe('Defect B: GET /api/projects/:projectId/search canonical chunked transcript search', () => {
  it('1 & 2 & 3. Finds phrase in published multi-chunk transcript (stagedAttempts & direct fallback) in chunk order', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });

    seedChunkedRecording(db, {
      recordingId: 'rec_staged',
      projectId: 'proj_1',
      fileName: 'BoardSync.webm',
      activeVersion: 1,
      versions: [
        {
          version: 1,
          published: true,
          stagedAttemptKey: 'rec_staged_att_att1_gen_1',
          transcriptionAttemptId: 'att1',
          leaseGeneration: 1,
          chunks: [
            {
              chunkIndex: 0,
              segments: [
                { segmentId: 's0', speaker: 'Alice', text: 'Opening remarks about roadmap.', startTime: 0, endTime: 5 },
              ],
            },
            {
              chunkIndex: 1,
              segments: [
                { segmentId: 's1', speaker: 'Bob', text: 'We approved the quantum ledger migration.', startTime: 6, endTime: 12 },
              ],
            },
          ],
        },
      ],
    });

    const res = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'quantum ledger', type: 'transcript' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.totalMatches, 1);
    assert.equal(res.body.countsByType.transcript, 1);
    assert.equal(res.body.results[0].id, 'rec_staged_recseg_1');
    assert.equal(res.body.results[0].metadata.recordingId, 'rec_staged');
    assert.equal(res.body.results[0].metadata.speaker, 'Bob');
    assert.equal(res.body.results[0].metadata.timestampSeconds, 6);
    assert.ok(res.body.results[0].excerpt.toLowerCase().includes('quantum ledger'));
  });

  it('4. Legacy inline transcript search still works', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });
    db.seed('recordings', 'rec_legacy', {
      id: 'rec_legacy',
      projectId: 'proj_1',
      fileName: 'LegacyCall.webm',
      transcriptStorageMode: 'inline_v1',
      transcript: [{ speaker: 'Carol', text: 'Legacy inline phoenix milestone discussion.', startTime: 15, endTime: 20 }],
      createdAt: '2026-11-01T10:00:00.000Z',
    });

    const res = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'phoenix milestone', type: 'transcript' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.totalMatches, 1);
    assert.equal(res.body.results[0].id, 'rec_legacy_recseg_0');
    assert.equal(res.body.results[0].metadata.speaker, 'Carol');
  });

  it('5. Previous transcript version is not searched when a newer active version exists', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });

    seedChunkedRecording(db, {
      recordingId: 'rec_v2',
      projectId: 'proj_1',
      activeVersion: 2,
      inlineStaleSegments: [{ speaker: 'Stale', text: 'Stale inline secret', startTime: 0, endTime: 1 }],
      versions: [
        {
          version: 1,
          published: true,
          chunks: [
            {
              chunkIndex: 0,
              segments: [{ segmentId: 'v1_s0', speaker: 'Alice', text: 'Obsolete v1 phrase.', startTime: 0, endTime: 3 }],
            },
          ],
        },
        {
          version: 2,
          published: true,
          chunks: [
            {
              chunkIndex: 0,
              segments: [{ segmentId: 'v2_s0', speaker: 'Alice', text: 'Authoritative v2 phrase.', startTime: 0, endTime: 3 }],
            },
          ],
        },
      ],
    });

    const oldRes = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'Obsolete v1', type: 'transcript' } });
    assert.equal(oldRes.status, 200);
    assert.equal(oldRes.body.totalMatches, 0);

    const staleInlineRes = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'Stale inline secret', type: 'transcript' } });
    assert.equal(staleInlineRes.status, 200);
    assert.equal(staleInlineRes.body.totalMatches, 0);

    const newRes = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'Authoritative v2', type: 'transcript' } });
    assert.equal(newRes.status, 200);
    assert.equal(newRes.body.totalMatches, 1);
  });

  it('6. Unpublished transcript version is not searchable and fails closed', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });

    seedChunkedRecording(db, {
      recordingId: 'rec_unpub',
      projectId: 'proj_1',
      activeVersion: 1,
      versions: [
        {
          version: 1,
          published: false,
          chunks: [
            {
              chunkIndex: 0,
              segments: [{ segmentId: 'u0', speaker: 'Alice', text: 'Unpublished confidential draft.', startTime: 0, endTime: 2 }],
            },
          ],
        },
      ],
    });

    const res = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'confidential draft', type: 'transcript' } });
    assert.equal(res.status, 500);
    assert.equal(res.body.results, undefined);
  });

  it('7. Missing chunks cause fail-closed behavior rather than partial results or inline fallback', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });

    seedChunkedRecording(db, {
      recordingId: 'rec_missing_chk',
      projectId: 'proj_1',
      activeVersion: 1,
      storageMode: 'dual_v1_v2',
      inlineStaleSegments: [{ speaker: 'Inline', text: 'Fallback inline phrase', startTime: 0, endTime: 1 }],
      versions: [
        {
          version: 1,
          published: true,
          chunkCount: 2,
          segmentCount: 2,
          chunks: [
            {
              chunkIndex: 0,
              segments: [{ segmentId: 'm0', speaker: 'Alice', text: 'First chunk phrase.', startTime: 0, endTime: 2 }],
            },
            // Chunk 1 intentionally omitted!
          ],
        },
      ],
    });

    const res = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'First chunk', type: 'transcript' } });
    assert.equal(res.status, 500);
    assert.equal(res.body.results, undefined);
  });

  it('8. Incorrect chunk identity/version or manifest inconsistency fails closed', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });

    seedChunkedRecording(db, {
      recordingId: 'rec_bad_chunk',
      projectId: 'proj_1',
      activeVersion: 1,
      versions: [
        {
          version: 1,
          published: true,
          chunkCount: 1,
          segmentCount: 1,
          chunks: [
            {
              chunkIndex: 0,
              recordingId: 'rec_other', // Mismatched recordingId
              segments: [{ segmentId: 'b0', speaker: 'Alice', text: 'Tampered chunk', startTime: 0, endTime: 2 }],
            },
          ],
        },
      ],
    });

    const res = await invokeSearch(db, { projectId: 'proj_1', query: { q: 'Tampered', type: 'transcript' } });
    assert.equal(res.status, 500);

    // Also test manifest segmentCount mismatch
    const db2 = new InMemoryFirestore();
    db2.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });
    seedChunkedRecording(db2, {
      recordingId: 'rec_bad_manifest',
      projectId: 'proj_1',
      activeVersion: 1,
      versions: [
        {
          version: 1,
          published: true,
          chunkCount: 1,
          segmentCount: 5, // Manifest claims 5 segments, chunk only has 1
          chunks: [
            {
              chunkIndex: 0,
              segments: [{ segmentId: 'bm0', speaker: 'Alice', text: 'Inconsistent manifest', startTime: 0, endTime: 2 }],
            },
          ],
        },
      ],
    });

    const res2 = await invokeSearch(db2, { projectId: 'proj_1', query: { q: 'Inconsistent', type: 'transcript' } });
    assert.equal(res2.status, 500);
  });

  it('9 & 10. Preserves project authorization, tenant isolation, tasks, and decisions', async () => {
    const db = new InMemoryFirestore();
    db.seed('projects', 'proj_1', { id: 'proj_1', name: 'Alpha', userId: 'user_1', members: [] });
    db.seed('projects', 'proj_2', { id: 'proj_2', name: 'Beta', userId: 'user_2', members: [] });

    seedChunkedRecording(db, {
      recordingId: 'rec_p1',
      projectId: 'proj_1',
      activeVersion: 1,
      versions: [
        {
          version: 1,
          published: true,
          chunks: [{ chunkIndex: 0, segments: [{ segmentId: 'p1_s0', speaker: 'Alice', text: 'Alpha launch readiness', startTime: 0, endTime: 4 }] }],
        },
      ],
    });
    seedChunkedRecording(db, {
      recordingId: 'rec_p2',
      projectId: 'proj_2',
      activeVersion: 1,
      versions: [
        {
          version: 1,
          published: true,
          chunks: [{ chunkIndex: 0, segments: [{ segmentId: 'p2_s0', speaker: 'Eve', text: 'Beta launch readiness', startTime: 0, endTime: 4 }] }],
        },
      ],
    });

    db.seed('tasks', 'task_1', {
      projectId: 'proj_1',
      title: 'Verify launch readiness checklist',
      status: 'pending',
      priority: 'high',
      createdAt: '2026-12-01T11:00:00.000Z',
    });
    db.seed('decisionHistory', 'dec_1', {
      projectId: 'proj_1',
      title: 'Launch Readiness Sign-off',
      output: { decision: 'Proceed with launch readiness review' },
      createdAt: '2026-12-01T12:00:00.000Z',
    });

    // Unauthorized caller on proj_1 -> 403
    const forbiddenRes = await invokeSearch(db, {
      projectId: 'proj_1',
      query: { q: 'launch readiness' },
      user: { uid: 'outsider' },
    });
    assert.equal(forbiddenRes.status, 403);

    // Non-existent project -> 404
    const notFoundRes = await invokeSearch(db, {
      projectId: 'proj_missing',
      query: { q: 'launch readiness' },
    });
    assert.equal(notFoundRes.status, 404);

    // Authorized caller on proj_1 gets transcript + task + decision, zero Beta leakage
    const okRes = await invokeSearch(db, {
      projectId: 'proj_1',
      query: { q: 'launch readiness' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.countsByType.transcript, 1);
    assert.equal(okRes.body.countsByType.task, 1);
    assert.equal(okRes.body.countsByType.decision, 1);
    assert.ok(okRes.body.results.every((r: any) => !String(r.excerpt).includes('Beta')));
  });
});
