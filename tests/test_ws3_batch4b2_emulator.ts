/**
 * Workstream 3, Batch 4B.2 — Firestore Emulator Removal & Reconciliation Suite
 *
 * Verifies against the real isolated Firestore Emulator:
 * 1. Atomic paired deletion of canonical subcollection + root index doc
 * 2. Failure rollback when either canonical or root deletion fails in transaction
 * 3. Root-only orphan cannot be resurrected via load or analytics
 * 4. Canonical + root-only orphan reconciliation preserves valid canonical docs
 * 5. Repeated removal is idempotent and returns truthful boolean
 * 6. Read failure does not cause destructive cleanup
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  indexPublishedRecordingIntelligence,
  removeRecordingIntelligenceContribution,
  loadMonitoredSourceContributions,
  rebuildMonitoredSourceIntelligence,
  getMonitoredSourceKeywordAnalytics,
} from '../lib/folderIntelligenceService.js';
import {
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.js';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
const PROJECT_ID = DEMO_PROJECT_ID;

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

let emulatorHandle: Awaited<ReturnType<typeof startLocalEmulator>> | null = null;

function sha256(seed: string): string {
  return `sha256:${crypto.createHash('sha256').update(seed, 'utf8').digest('hex')}`;
}

const AUTHORIZED_CLEANUP_COLLECTIONS = [
  'monitoredSources',
  'monitoredSourceDiscoveries',
  'recordings',
  'ingestionJobs',
  'transcriptionAttempts',
  'sourceIntelligenceContributions',
] as const;

const CLEANUP_BATCH_SIZE = 400;

async function commitDeleteRefsInBatches(refs: any[]) {
  for (let i = 0; i < refs.length; i += CLEANUP_BATCH_SIZE) {
    const slice = refs.slice(i, i + CLEANUP_BATCH_SIZE);
    const batch = db.batch();
    for (const ref of slice) {
      batch.delete(ref);
    }
    await batch.commit();
  }
}

async function clearEmulatorCollections() {
  const refsToDelete: any[] = [];

  for (const colName of AUTHORIZED_CLEANUP_COLLECTIONS) {
    const snap = await db.collection(colName).get();
    for (const doc of snap.docs) {
      if (colName === 'monitoredSources') {
        const sub = await doc.ref.collection('contributions').get();
        for (const s of sub.docs) refsToDelete.push(s.ref);
        const recState = await doc.ref.collection('reconciliationState').get();
        for (const r of recState.docs) refsToDelete.push(r.ref);
      }
      if (colName === 'recordings') {
        const vers = await doc.ref.collection('transcriptVersions').get();
        for (const v of vers.docs) {
          const chunks = await v.ref.collection('chunks').get();
          for (const c of chunks.docs) refsToDelete.push(c.ref);
          refsToDelete.push(v.ref);
        }
      }
      refsToDelete.push(doc.ref);
    }
  }

  await commitDeleteRefsInBatches(refsToDelete);
}

async function seedEmulatorPublishedRecording(opts: {
  sourceId: string;
  recordingId: string;
  discoveryId?: string;
  organizationId?: string | null;
  userId?: string;
  text?: string;
}) {
  const ver = 1;
  const orgId = opts.organizationId !== undefined ? opts.organizationId : 'org_emu_4b2';
  const userId = opts.userId ?? 'user_emu_4b2';
  const hash = sha256(`${opts.recordingId}_v${ver}`);
  const jobId = `job_${opts.recordingId}_v${ver}`;
  const attemptId = `att_${opts.recordingId}_v${ver}`;
  const discId = opts.discoveryId ?? `disc_${opts.recordingId}`;
  const nowIso = new Date().toISOString();
  const segments = [
    {
      speaker: 'Speaker 1',
      text: opts.text ?? 'Emulator architecture review discussing telemetry and kubernetes.',
      startTime: 0,
      endTime: 5,
    },
  ];

  await db.collection('monitoredSources').doc(opts.sourceId).set({
    id: opts.sourceId,
    organizationId: orgId,
    userId,
    provider: 'google_drive',
    status: 'active',
    updatedAt: nowIso,
  });

  await db.collection('recordings').doc(opts.recordingId).set({
    id: opts.recordingId,
    organizationId: orgId,
    userId,
    fileName: `${opts.recordingId}.mp3`,
    contentHash: hash,
    activeTranscriptVersion: ver,
    transcriptStatus: 'completed',
    status: 'completed',
    sourceProvenance: {
      sourceId: opts.sourceId,
      monitoredSourceId: opts.sourceId,
      discoveryId: discId,
      providerArtifactId: `art_${opts.recordingId}`,
    },
  });

  await db
    .collection('recordings')
    .doc(opts.recordingId)
    .collection('transcriptVersions')
    .doc(String(ver))
    .set({
      version: ver,
      recordingId: opts.recordingId,
      jobId,
      transcriptionAttemptId: attemptId,
      contentHash: hash,
      published: true,
      chunkCount: 1,
      segmentCount: segments.length,
    });

  await db
    .collection('recordings')
    .doc(opts.recordingId)
    .collection('transcriptVersions')
    .doc(String(ver))
    .collection('chunks')
    .doc('0')
    .set({
      recordingId: opts.recordingId,
      version: ver,
      chunkIndex: 0,
      segmentCount: segments.length,
      segments,
    });

  await db.collection('ingestionJobs').doc(jobId).set({
    id: jobId,
    organizationId: orgId,
    userId,
    recordingId: opts.recordingId,
    contentHash: hash,
    status: 'completed',
    activeAttemptId: attemptId,
    attempts: [{ id: attemptId, status: 'completed', recordingId: opts.recordingId, jobId }],
  });

  await db.collection('transcriptionAttempts').doc(attemptId).set({
    id: attemptId,
    jobId,
    recordingId: opts.recordingId,
    organizationId: orgId,
    userId,
    status: 'completed',
    contentHash: hash,
  });

  await db.collection('monitoredSourceDiscoveries').doc(discId).set({
    id: discId,
    sourceId: opts.sourceId,
    organizationId: orgId,
    userId,
    providerArtifactId: `art_${opts.recordingId}`,
    providerRevision: '1',
    fileName: `${opts.recordingId}.mp3`,
    mimeType: 'audio/mpeg',
    fileSize: 1024,
    providerModifiedAt: nowIso,
    discoveredAt: nowIso,
    canonicalRecordingId: opts.recordingId,
    status: 'completed',
    updatedAt: nowIso,
  });
}

describe('WS3 Batch 4B.2 — Firestore Emulator Removal & Reconciliation', () => {
  before(async () => {
    emulatorHandle = await startLocalEmulator();
  });

  after(async () => {
    const rejectAfterTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error(`${label} timed out after ${ms}ms`));
        }, ms);
        t.unref();
        p.then(
          (val) => {
            clearTimeout(t);
            resolve(val);
          },
          (err) => {
            clearTimeout(t);
            reject(err);
          }
        );
      });

    const withBoundedTeardown = <T>(p: Promise<T>, ms: number) =>
      Promise.race([
        p,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref();
        }),
      ]);

    let cleanupError: unknown = null;
    try {
      try {
        await rejectAfterTimeout(clearEmulatorCollections(), 10_000, 'clearEmulatorCollections');
      } catch (err) {
        cleanupError = err;
        console.error('Teardown cleanup failed:', err);
      }
      await withBoundedTeardown(db.terminate().catch(() => {}), 3000);
      await withBoundedTeardown(admin.app().delete().catch(() => {}), 3000);
    } finally {
      const child = emulatorHandle?.process;
      emulatorHandle = null;
      if (child) {
        child.stdout?.removeAllListeners();
        child.stderr?.removeAllListeners();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3000);
            timer.unref();
            child.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
            try {
              child.kill('SIGKILL');
            } catch {}
          });
        }
      }
    }

    if (cleanupError) {
      throw cleanupError;
    }
  });

  beforeEach(async () => {
    await clearEmulatorCollections();
  });

  it('Cleanup Boundary: clearEmulatorCollections deletes all 6 authorized collection trees (and nested subcollections) while preserving unrelated top-level collections', async () => {
    const sentinelPayload = { marker: 'preserve_unrelated_collection', runTag: 'b4_1_1' };
    const sentinelRef = db.doc('unrelatedAuditSentinel/sentinel_b411');

    const authorizedPaths = [
      'monitoredSources/src_b411',
      'monitoredSources/src_b411/contributions/rec_b411',
      'monitoredSources/src_b411/reconciliationState/rootContributions',
      'recordings/rec_b411',
      'recordings/rec_b411/transcriptVersions/1',
      'recordings/rec_b411/transcriptVersions/1/chunks/chunk_0',
      'monitoredSourceDiscoveries/disc_b411',
      'ingestionJobs/job_b411',
      'transcriptionAttempts/att_b411',
      'sourceIntelligenceContributions/src_b411_rec_b411',
    ];

    await sentinelRef.set(sentinelPayload);
    for (const p of authorizedPaths) {
      await db.doc(p).set({ id: p, seededFor: 'b4_1_1' });
    }

    await clearEmulatorCollections();

    for (const p of authorizedPaths) {
      const snap = await db.doc(p).get();
      assert.strictEqual(snap.exists, false, `Expected authorized document "${p}" to be deleted`);
    }

    const sentinelSnap = await sentinelRef.get();
    assert.strictEqual(sentinelSnap.exists, true, 'Unrelated top-level collection sentinel must survive cleanup');
    assert.deepStrictEqual(sentinelSnap.data(), sentinelPayload);

    await sentinelRef.delete();
  });

  it('Emu-1: Atomic paired deletion removes both canonical and root documents in one transaction', async () => {
    const sourceId = 'src_emu_4b2_1';
    const recordingId = 'rec_emu_4b2_1';
    await seedEmulatorPublishedRecording({ sourceId, recordingId });

    const idx = await indexPublishedRecordingIntelligence({ sourceId, recordingId, db });
    assert.strictEqual(idx.success, true);

    const subRef = db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`);
    const rootRef = db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`);
    assert.strictEqual((await subRef.get()).exists, true);
    assert.strictEqual((await rootRef.get()).exists, true);

    const removed = await removeRecordingIntelligenceContribution(sourceId, recordingId, db);
    assert.strictEqual(removed, true);
    assert.strictEqual((await subRef.get()).exists, false);
    assert.strictEqual((await rootRef.get()).exists, false);
  });

  it('Emu-2: Transaction callback failure rollback on either canonical or root deletion leaves both representations intact', async () => {
    const sourceId = 'src_emu_4b2_2';
    const recordingId = 'rec_emu_4b2_2';
    await seedEmulatorPublishedRecording({ sourceId, recordingId });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId, db });

    const subRef = db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`);
    const rootRef = db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`);

    for (const failTarget of ['canonical', 'root'] as const) {
      const wrappedDb = {
        collection: db.collection.bind(db),
        runTransaction: async (fn: (tx: any) => Promise<any>) => {
          return db.runTransaction(async (realTx: any) => {
            const proxyTx = {
              get: (ref: any) => realTx.get(ref),
              set: (ref: any, data: any, opts?: any) => realTx.set(ref, data, opts),
              delete: (ref: any) => {
                const path = ref.path || '';
                if (failTarget === 'canonical' && path.includes('/contributions/')) {
                  throw new Error('Injected emulator canonical delete failure');
                }
                if (failTarget === 'root' && path.startsWith('sourceIntelligenceContributions/')) {
                  throw new Error('Injected emulator root delete failure');
                }
                return realTx.delete(ref);
              },
            };
            return fn(proxyTx);
          });
        },
      };

      await assert.rejects(
        () => removeRecordingIntelligenceContribution(sourceId, recordingId, wrappedDb),
        /Injected emulator .* delete failure/i
      );

      // Both documents must still exist in the real Firestore Emulator
      assert.strictEqual((await subRef.get()).exists, true, `Canonical must remain on ${failTarget} failure`);
      assert.strictEqual((await rootRef.get()).exists, true, `Root must remain on ${failTarget} failure`);
    }
  });

  it('Emu-3: Root-only orphan cannot be resurrected when canonical collection is empty', async () => {
    const sourceId = 'src_emu_4b2_3';
    const orphanRecId = 'rec_emu_orphan_3';

    await db.collection('monitoredSources').doc(sourceId).set({
      id: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      provider: 'google_drive',
      status: 'active',
    });

    await db.collection('sourceIntelligenceContributions').doc(`${sourceId}_${orphanRecId}`).set({
      id: `${sourceId}_${orphanRecId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      recordingId: orphanRecId,
      fileName: 'ghost_emu.mp3',
      status: 'completed',
      keywords: [{ keyword: 'phantom', normalizedKeyword: 'phantom', frequency: 7, speakerDistribution: {}, occurrences: [] }],
      speakers: [],
    });

    const loaded = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(loaded.length, 0);

    const analytics = await getMonitoredSourceKeywordAnalytics(sourceId, db);
    assert.strictEqual(analytics.keywords.length, 0);
  });

  it('Emu-4: Canonical + root-only orphan reconciliation removes only the orphan and preserves valid canonical', async () => {
    const sourceId = 'src_emu_4b2_4';
    const validRecId = 'rec_emu_valid_4';
    const orphanRecId = 'rec_emu_orphan_4';

    await seedEmulatorPublishedRecording({ sourceId, recordingId: validRecId });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: validRecId, db });

    await db.collection('sourceIntelligenceContributions').doc(`${sourceId}_${orphanRecId}`).set({
      id: `${sourceId}_${orphanRecId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      recordingId: orphanRecId,
      fileName: 'orphan_emu.mp3',
      status: 'completed',
      keywords: [{ keyword: 'orphan_kw', normalizedKeyword: 'orphan_kw', frequency: 2, speakerDistribution: {}, occurrences: [] }],
      speakers: [],
    });

    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(rebuildRes.failedCount, 0);
    assert.strictEqual(rebuildRes.staleRemovedCount, 1);

    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/${validRecId}`).get()).exists, true);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${validRecId}`).get()).exists, true);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${orphanRecId}`).get()).exists, false);
  });

  it('Emu-5: Repeated removal is idempotent and returns true', async () => {
    const sourceId = 'src_emu_4b2_5';
    const recordingId = 'rec_emu_4b2_5';
    await seedEmulatorPublishedRecording({ sourceId, recordingId });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId, db });

    assert.strictEqual(await removeRecordingIntelligenceContribution(sourceId, recordingId, db), true);
    assert.strictEqual(await removeRecordingIntelligenceContribution(sourceId, recordingId, db), true);
    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get()).exists, false);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get()).exists, false);
  });

  it('Emu-6: Read failure does not cause destructive cleanup in the emulator', async () => {
    const sourceId = 'src_emu_4b2_6';
    const recordingId = 'rec_emu_4b2_6';
    await seedEmulatorPublishedRecording({ sourceId, recordingId });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId, db });

    // Wrap db so reading recordings/{recordingId} fails transiently during rebuild
    const failingReadDb = {
      runTransaction: db.runTransaction.bind(db),
      collection: (colName: string) => {
        const col = db.collection(colName);
        if (colName !== 'recordings') return col;
        return {
          doc: (docId: string) => ({
            get: async () => {
              throw new Error('Injected emulator recording read failure');
            },
          }),
          where: col.where.bind(col),
          get: col.get.bind(col),
        };
      },
    };

    const rebuildRes = await rebuildMonitoredSourceIntelligence(sourceId, failingReadDb);
    assert.strictEqual(rebuildRes.failedCount >= 1, true);
    assert.strictEqual(rebuildRes.staleRemovedCount, 0);

    // Both canonical and root documents must still exist in the real emulator
    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get()).exists, true);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get()).exists, true);
  });

  it('Emu-7: Paginated root reconciliation (>500 docs) progresses across rebuild passes and preserves valid canonical docs', async () => {
    const sourceId = 'src_emu_4b2_7';
    const orgId = 'org_emu_4b2';
    const userId = 'user_emu_4b2';
    const validCount = 505;

    await db.collection('monitoredSources').doc(sourceId).set({
      id: sourceId,
      organizationId: orgId,
      userId,
      provider: 'google_drive',
      status: 'active',
    });

    // Seed 505 valid canonical+root docs, recordings, and discoveries in batches
    const BATCH_LIMIT = 400;
    let batch = db.batch();
    let opCount = 0;
    const commitIfFull = async () => {
      if (opCount >= BATCH_LIMIT) {
        await batch.commit();
        batch = db.batch();
        opCount = 0;
      }
    };

    const hash = sha256('page_hash');
    for (let i = 0; i < validCount; i++) {
      const padded = String(i).padStart(4, '0');
      const recId = `rec_emu_${padded}`;
      const contrib = {
        id: `${sourceId}_${recId}`,
        sourceId,
        monitoredSourceId: sourceId,
        organizationId: orgId,
        userId,
        recordingId: recId,
        fileName: `${recId}.mp3`,
        status: 'completed',
        transcriptVersion: 1,
        contentHash: hash,
        keywords: [],
        speakers: [],
      };
      batch.set(db.doc(`monitoredSources/${sourceId}/contributions/${recId}`), contrib);
      batch.set(db.doc(`sourceIntelligenceContributions/${sourceId}_${recId}`), contrib);
      batch.set(db.doc(`recordings/${recId}`), {
        id: recId,
        organizationId: orgId,
        userId,
        status: 'completed',
        activeTranscriptVersion: 1,
      });
      // Use non-completed status or omit discovery? Wait: if discovery is completed, rebuild will try to re-index 505 recordings!
      // Instead, seed completed discoveries only for a couple, or let rebuild skip non-completed?
      // Wait: if discovery is NOT completed, rebuild's Phase C would treat valid canonical as unlinked!
      // So seed completed discovery + versionMeta + chunks? Or seed minimal valid docs?
      // Even simpler: seed recordings with status='completed' and discoveries with status='completed',
      // and note that indexPublishedRecordingIntelligence will fail eligibility if transcriptVersions are missing,
      // which adds them to failedIndexingRecordingIds AND preserves existing canonical contributions when hasCompletedDisc is true!
      batch.set(db.doc(`monitoredSourceDiscoveries/disc_${recId}`), {
        id: `disc_${recId}`,
        sourceId,
        organizationId: orgId,
        userId,
        canonicalRecordingId: recId,
        recordingId: recId,
        status: 'completed',
      });
      opCount += 4;
      await commitIfFull();
    }

    const orphanIds = ['rec_emu_9001_orphan', 'rec_emu_9002_orphan'];
    for (const oId of orphanIds) {
      batch.set(db.doc(`sourceIntelligenceContributions/${sourceId}_${oId}`), {
        id: `${sourceId}_${oId}`,
        sourceId,
        monitoredSourceId: sourceId,
        organizationId: orgId,
        userId,
        recordingId: oId,
        fileName: `${oId}.mp3`,
        status: 'completed',
        keywords: [],
        speakers: [],
      });
      opCount += 1;
      await commitIfFull();
    }
    if (opCount > 0) {
      await batch.commit();
    }

    // Pass 1: processes first 500 root docs, advances cursor, leaves later orphans untouched
    const pass1 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass1.staleRemovedCount, 0);
    const cursor1 = (await db.doc(`monitoredSources/${sourceId}/reconciliationState/rootContributions`).get()).data();
    assert.strictEqual(cursor1?.lastDocId, `${sourceId}_rec_emu_0499`);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${orphanIds[0]}`).get()).exists, true);

    // Pass 2: resumes via Firestore startAfter(cursor), reconciles the 2 later orphans, transitions to monitoredSourceId phase
    const pass2 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass2.staleRemovedCount, 2);
    const cursor2 = (await db.doc(`monitoredSources/${sourceId}/reconciliationState/rootContributions`).get()).data();
    assert.strictEqual(cursor2?.phase, 'monitoredSourceId');
    assert.strictEqual(cursor2?.lastDocId, null);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${orphanIds[0]}`).get()).exists, false);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${orphanIds[1]}`).get()).exists, false);

    // Verify valid canonical contributions (first and last) are preserved
    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/rec_emu_0000`).get()).exists, true);
    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/rec_emu_0504`).get()).exists, true);

    // Clean up the 505 recordings/discoveries/contributions in batches so clearEmulatorCollections stays fast
    let delBatch = db.batch();
    let delOps = 0;
    for (let i = 0; i < validCount; i++) {
      const padded = String(i).padStart(4, '0');
      const recId = `rec_emu_${padded}`;
      delBatch.delete(db.doc(`monitoredSources/${sourceId}/contributions/${recId}`));
      delBatch.delete(db.doc(`sourceIntelligenceContributions/${sourceId}_${recId}`));
      delBatch.delete(db.doc(`recordings/${recId}`));
      delBatch.delete(db.doc(`monitoredSourceDiscoveries/disc_${recId}`));
      delOps += 4;
      if (delOps >= 400) {
        await delBatch.commit();
        delBatch = db.batch();
        delOps = 0;
      }
    }
    if (delOps > 0) await delBatch.commit();
  });

  it('Emu-8: Missing recording is excluded from active analytics while transient recording read failure surfaces error', async () => {
    const sourceId = 'src_emu_4b2_8';
    const recId = 'rec_emu_4b2_8';
    await db.collection('monitoredSources').doc(sourceId).set({
      id: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      provider: 'google_drive',
      status: 'active',
    });

    const contribRef = db.doc(`monitoredSources/${sourceId}/contributions/${recId}`);
    await contribRef.set({
      id: `${sourceId}_${recId}`,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      recordingId: recId,
      fileName: 'missing.mp3',
      status: 'completed',
      keywords: [{ keyword: 'alpha', normalizedKeyword: 'alpha', frequency: 2, speakerDistribution: {}, occurrences: [] }],
      speakers: [],
    });

    // 1. Missing recording: excluded from active contributions, canonical doc preserved
    const loadedMissing = await loadMonitoredSourceContributions(sourceId, db);
    assert.strictEqual(loadedMissing.length, 0);
    assert.strictEqual((await contribRef.get()).exists, true);

    // 2. Transient recording read failure: surfaces RECORDING_LOOKUP_FAILED, canonical doc preserved
    const failingReadDb = {
      runTransaction: db.runTransaction.bind(db),
      collection: (colName: string) => {
        const col = db.collection(colName);
        if (colName !== 'recordings') return col;
        return {
          doc: () => ({
            get: async () => {
              throw new Error('Injected emulator recording lookup failure');
            },
          }),
          where: col.where.bind(col),
          get: col.get.bind(col),
        };
      },
    };

    await assert.rejects(
      () => loadMonitoredSourceContributions(sourceId, failingReadDb),
      (err: any) => err?.code === 'RECORDING_LOOKUP_FAILED'
    );
    await assert.rejects(
      () => getMonitoredSourceKeywordAnalytics(sourceId, failingReadDb),
      (err: any) => err?.code === 'RECORDING_LOOKUP_FAILED'
    );
    assert.strictEqual((await contribRef.get()).exists, true);
  });

  it('Emu-9: Legacy monitoredSourceId-only orphan is reconciled across phases while conflicting/foreign docs and valid canonical docs are preserved', async () => {
    const sourceId = 'src_emu_4b2_9';
    const validRecId = 'rec_emu_valid_9';
    const legacyOrphanId = 'rec_emu_legacy_only_9';

    await seedEmulatorPublishedRecording({ sourceId, recordingId: validRecId });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: validRecId, db });

    // 1. Legacy monitoredSourceId-only orphan (no sourceId)
    const legacyRef = db.doc(`sourceIntelligenceContributions/${sourceId}_${legacyOrphanId}`);
    await legacyRef.set({
      id: `${sourceId}_${legacyOrphanId}`,
      monitoredSourceId: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      recordingId: legacyOrphanId,
      fileName: 'legacy_only_emu.mp3',
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    // 2. Conflicting sourceId vs monitoredSourceId (must NOT be deleted by sourceId)
    const conflictRef = db.doc(`sourceIntelligenceContributions/src_other_rec_conflict_9`);
    await conflictRef.set({
      id: 'src_other_rec_conflict_9',
      sourceId: 'src_other',
      monitoredSourceId: sourceId,
      organizationId: 'org_emu_4b2',
      userId: 'user_emu_4b2',
      recordingId: 'rec_conflict_9',
      fileName: 'conflict_emu.mp3',
      status: 'completed',
      keywords: [],
      speakers: [],
    });

    // Pass 1: sweeps sourceId phase (1 valid doc), transitions to monitoredSourceId phase
    const pass1 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass1.staleRemovedCount, 0);
    assert.strictEqual((await legacyRef.get()).exists, true);
    const cursor1 = (await db.doc(`monitoredSources/${sourceId}/reconciliationState/rootContributions`).get()).data();
    assert.strictEqual(cursor1?.phase, 'monitoredSourceId');

    // Pass 2: sweeps monitoredSourceId phase, removes legacyOrphanId, preserves conflictRef & valid canonical, wraps back to sourceId
    const pass2 = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(pass2.staleRemovedCount, 1);
    assert.strictEqual((await legacyRef.get()).exists, false);
    assert.strictEqual((await conflictRef.get()).exists, true);
    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/${validRecId}`).get()).exists, true);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${validRecId}`).get()).exists, true);
    const cursor2 = (await db.doc(`monitoredSources/${sourceId}/reconciliationState/rootContributions`).get()).data();
    assert.strictEqual(cursor2?.phase, 'sourceId');
    assert.strictEqual(cursor2?.lastDocId, null);
  });

  it('Emu-10: Deterministic stale-worker CAS race prevents stale rebuild worker from overwriting newer cursor', async () => {
    const sourceId = 'src_emu_4b2_10';
    const validRecId = 'rec_emu_cas_10';
    await seedEmulatorPublishedRecording({ sourceId, recordingId: validRecId });
    await indexPublishedRecordingIntelligence({ sourceId, recordingId: validRecId, db });

    let workerAReadyForCas!: () => void;
    const workerAReadyForCasPromise = new Promise<void>((resolve) => {
      workerAReadyForCas = resolve;
    });
    let releaseWorkerA!: () => void;
    const releaseWorkerAPromise = new Promise<void>((resolve) => {
      releaseWorkerA = resolve;
    });

    const initialCursorReads: Array<{
      exists: boolean;
      phase: string | null;
      lastDocId: string | null;
    }> = [];
    const casReads: Array<{
      exists: boolean;
      phase: string | null;
      lastDocId: string | null;
    }> = [];
    const casReturnValues: boolean[] = [];
    let casSetCount = 0;

    let casPausedOnce = false;

    // Wrap db for Worker A:
    // 1) Observe the initial non-transactional cursor read (readRootReconcileCursor).
    // 2) After readRootReconcileCursor has run, pause OUTSIDE any Firestore transaction before
    //    compareAndSetRootReconcileCursor starts db.runTransaction.
    // 3) After Worker B commits, run the real production CAS transaction against the real emulator.
    const workerADb = {
      collection: (colName: string) => {
        const realCol = db.collection(colName);
        if (colName !== 'monitoredSources') return realCol;
        return new Proxy(realCol, {
          get(target, prop) {
            if (prop !== 'doc') {
              const v = Reflect.get(target, prop);
              return typeof v === 'function' ? v.bind(target) : v;
            }
            return (docId: string) => {
              const realDoc = target.doc(docId);
              return new Proxy(realDoc, {
                get(docTarget, docProp) {
                  if (docProp !== 'collection') {
                    const v = Reflect.get(docTarget, docProp);
                    return typeof v === 'function' ? v.bind(docTarget) : v;
                  }
                  return (subName: string) => {
                    const realSub = docTarget.collection(subName);
                    if (subName !== 'reconciliationState') return realSub;
                    return new Proxy(realSub, {
                      get(subTarget, subProp) {
                        if (subProp !== 'doc') {
                          const v = Reflect.get(subTarget, subProp);
                          return typeof v === 'function' ? v.bind(subTarget) : v;
                        }
                        return (subDocId: string) => {
                          const realSubDoc = subTarget.doc(subDocId);
                          if (subDocId !== 'rootContributions') return realSubDoc;
                          return new Proxy(realSubDoc, {
                            get(sdTarget, sdProp) {
                              if (sdProp !== 'get') {
                                const v = Reflect.get(sdTarget, sdProp);
                                return typeof v === 'function' ? v.bind(sdTarget) : v;
                              }
                              return async () => {
                                const snap = await sdTarget.get();
                                const data = snap.exists ? snap.data() : null;
                                initialCursorReads.push({
                                  exists: snap.exists,
                                  phase: data?.phase ?? null,
                                  lastDocId: data?.lastDocId ?? null,
                                });
                                return snap;
                              };
                            },
                          });
                        };
                      },
                    });
                  };
                },
              });
            };
          },
        });
      },
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        if (initialCursorReads.length === 0 || casPausedOnce) {
          return db.runTransaction(fn);
        }
        casPausedOnce = true;

        // Pause OUTSIDE any Firestore transaction callback so no lock is held while Worker B commits
        workerAReadyForCas();
        await releaseWorkerAPromise;

        const txResult = await db.runTransaction(async (realTx: any) => {
          const proxyTx = {
            get: async (ref: any) => {
              const snap = await realTx.get(ref);
              if (ref?.path?.endsWith('/reconciliationState/rootContributions')) {
                const data = snap.exists ? snap.data() : null;
                casReads.push({
                  exists: snap.exists,
                  phase: data?.phase ?? null,
                  lastDocId: data?.lastDocId ?? null,
                });
              }
              return snap;
            },
            set: (...args: any[]) => {
              casSetCount++;
              return realTx.set(...args);
            },
            delete: realTx.delete.bind(realTx),
          };
          return fn(proxyTx);
        });

        casReturnValues.push(Boolean(txResult));
        return txResult;
      },
    };

    // 1. Start Worker A: reads initial cursor, completes page scan, and pauses BEFORE CAS transaction starts
    const workerAPromise = rebuildMonitoredSourceIntelligence(sourceId, workerADb);
    await workerAReadyForCasPromise;
    assert.strictEqual(initialCursorReads.length, 1);
    assert.strictEqual(initialCursorReads[0].exists, false);
    assert.strictEqual(casReads.length, 0, 'Worker A must not hold an open transaction while paused');

    // 2. While Worker A is paused outside any transaction, Worker B commits a newer cursor in real Firestore Emulator
    const cursorRef = db.doc(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    await cursorRef.set(
      {
        sourceId,
        phase: 'monitoredSourceId',
        lastDocId: `${sourceId}_rec_newer_emu`,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    const workerBPersisted = (await cursorRef.get()).data();
    assert.strictEqual(workerBPersisted?.phase, 'monitoredSourceId');
    assert.strictEqual(workerBPersisted?.lastDocId, `${sourceId}_rec_newer_emu`);

    // 3. Release Worker A: production compareAndSetRootReconcileCursor runs against real emulator and rejects stale state
    releaseWorkerA();
    const resA = await workerAPromise;
    assert.strictEqual(resA.failedCount, 0);

    // Verify CAS observed Worker B's newer cursor, returned false, and did not write
    assert.strictEqual(casReads.length, 1);
    assert.strictEqual(casReads[0].exists, true);
    assert.strictEqual(casReads[0].phase, 'monitoredSourceId');
    assert.strictEqual(casReads[0].lastDocId, `${sourceId}_rec_newer_emu`);
    assert.deepStrictEqual(casReturnValues, [false]);
    assert.strictEqual(casSetCount, 0);
    console.log('  [Emu-10 casReturnValues]', JSON.stringify(casReturnValues), 'casReads:', JSON.stringify(casReads));

    // Newer cursor must remain persisted in Firestore Emulator unchanged
    const persisted = (await cursorRef.get()).data();
    assert.strictEqual(persisted?.phase, 'monitoredSourceId');
    assert.strictEqual(persisted?.lastDocId, `${sourceId}_rec_newer_emu`);

    // Subsequent rebuild continues pagination from Worker B's newer cursor and wraps cleanly to sourceId
    const nextRes = await rebuildMonitoredSourceIntelligence(sourceId, db);
    assert.strictEqual(nextRes.failedCount, 0);
    const afterNext = (await cursorRef.get()).data();
    assert.strictEqual(afterNext?.phase, 'sourceId');
    assert.strictEqual(afterNext?.lastDocId, null);

    // Valid canonical contribution remains intact
    assert.strictEqual((await db.doc(`monitoredSources/${sourceId}/contributions/${validRecId}`).get()).exists, true);
    assert.strictEqual((await db.doc(`sourceIntelligenceContributions/${sourceId}_${validRecId}`).get()).exists, true);
  });
});
