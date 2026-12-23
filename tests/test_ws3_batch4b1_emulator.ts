/**
 * Workstream 3, Batch 4B.1 — Firestore Emulator Concurrency, Membership & Monotonicity Suite
 *
 * Exercises real Firestore Emulator transactions via firebase-admin and
 * FirestoreMonitoredSourcePersistenceAdapter.
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  indexPublishedRecordingIntelligence,
  removeRecordingIntelligenceContribution,
} from '../lib/folderIntelligenceService.js';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.js';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.js';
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

async function clearEmulatorCollections() {
  const collections = [
    'monitoredSources',
    'monitoredSourceDiscoveries',
    'sourceSyncSchedules',
    'recordings',
    'ingestionJobs',
    'transcriptionAttempts',
    'sourceIntelligenceContributions',
  ];
  for (const colName of collections) {
    const snap = await db.collection(colName).get();
    for (const doc of snap.docs) {
      if (colName === 'monitoredSources') {
        const sub = await doc.ref.collection('contributions').get();
        for (const s of sub.docs) await s.ref.delete();
      }
      if (colName === 'recordings') {
        const vers = await doc.ref.collection('transcriptVersions').get();
        for (const v of vers.docs) {
          const chunks = await v.ref.collection('chunks').get();
          for (const c of chunks.docs) await c.ref.delete();
          await v.ref.delete();
        }
      }
      await doc.ref.delete();
    }
  }
}

async function seedPublishedRecording(opts: {
  sourceId: string;
  recordingId: string;
  discoveryId?: string;
  discoveryStatus?: string;
  version?: number;
  contentHash?: string;
  organizationId?: string | null;
  userId?: string;
  summary?: any;
  text?: string;
  skipDiscovery?: boolean;
}) {
  const ver = opts.version ?? 1;
  const orgId = opts.organizationId !== undefined ? opts.organizationId : 'org_emu_001';
  const userId = opts.userId ?? 'user_emu_001';
  const hash = opts.contentHash ?? sha256(`${opts.recordingId}_v${ver}`);
  const jobId = `job_${opts.recordingId}_v${ver}`;
  const attemptId = `att_${opts.recordingId}_v${ver}`;
  const discId = opts.discoveryId ?? `disc_${opts.recordingId}`;
  const nowIso = new Date().toISOString();
  const segments = [
    {
      speaker: 'Speaker 1',
      text: opts.text ?? `Emulator segment version ${ver} discussing architecture.`,
      startTime: 0,
      endTime: 5,
    },
  ];

  await db.collection('monitoredSources').doc(opts.sourceId).set({
    id: opts.sourceId,
    organizationId: orgId,
    userId,
    status: 'active',
    folderName: 'Emulator Test Folder',
    updatedAt: nowIso,
  });

  await db.collection('sourceSyncSchedules').doc(opts.sourceId).set({
    sourceId: opts.sourceId,
    organizationId: orgId,
    userId,
    dispatchFencingToken: 1,
    dispatchClaimOwner: 'emu_worker',
    dispatchClaimExpiresAt: Date.now() + 120_000,
  });

  const recPayload: Record<string, any> = {
    id: opts.recordingId,
    userId,
    organizationId: orgId,
    fileName: `${opts.recordingId}.mp3`,
    status: 'completed',
    activeTranscriptVersion: ver,
    contentHash: hash,
    jobId,
    transcriptionAttemptId: attemptId,
    speakers: ['Speaker 1'],
    speakerMap: { 'Speaker 1': 'Alice' },
    transcript: segments,
    sourceProvenance: {
      sourceId: opts.sourceId,
      providerArtifactId: `art_${opts.recordingId}`,
      discoveryId: discId,
    },
  };
  if (opts.summary !== undefined) {
    recPayload.summary = opts.summary;
  }
  await db.collection('recordings').doc(opts.recordingId).set(recPayload);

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

  if (!opts.skipDiscovery) {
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
      status: opts.discoveryStatus ?? 'completed',
      updatedAt: nowIso,
    });
  }

  return { hash, jobId, attemptId, discId, orgId, userId, nowIso };
}

describe('WS3 Batch 4B.1 — Firestore Emulator Concurrency & Monotonicity', () => {
  before(async () => {
    emulatorHandle = await startLocalEmulator();
  });

  after(async () => {
    const withTimeout = <T>(p: Promise<T>, ms: number) =>
      Promise.race([
        p,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref();
        }),
      ]);

    try {
      await withTimeout(clearEmulatorCollections().catch(() => {}), 3000);
      await withTimeout(db.terminate().catch(() => {}), 3000);
      await withTimeout(admin.app().delete().catch(() => {}), 3000);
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
              child.kill();
            } catch {
              clearTimeout(timer);
              resolve();
            }
          });
        }
        child.unref();
      }
    }
  });

  beforeEach(async () => {
    await clearEmulatorCollections();
  });

  // ==========================================================================
  // Section 4: Concurrency & Membership Invalidation
  // ==========================================================================

  it('Test A1: Sequential membership invalidation wins and prevents contribution creation', async () => {
    const sourceId = 'src_emu_a1';
    const recordingId = 'rec_emu_a1';
    const discoveryId = 'disc_emu_a1';
    await seedPublishedRecording({ sourceId, recordingId, discoveryId, discoveryStatus: 'completed' });

    // Transactionally invalidate the discovery and commit
    await db.runTransaction(async (fsTx: any) => {
      const ref = db.collection('monitoredSourceDiscoveries').doc(discoveryId);
      const snap = await fsTx.get(ref);
      assert.strictEqual(snap.exists, true);
      fsTx.set(ref, { ...snap.data(), status: 'superseded' });
    });

    // Attempt indexing using the old discovery association
    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId,
      discoveryId,
      db,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.status, 'unrelated_source');

    const subSnap = await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get();
    const rootSnap = await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get();
    assert.strictEqual(subSnap.exists, false);
    assert.strictEqual(rootSnap.exists, false);
  });

  it('Test A2: Competing indexing and membership invalidation transactions resolve without deadlock or stale contribution', async () => {
    const sourceId = 'src_emu_a2';
    const recordingId = 'rec_emu_a2';
    const discoveryId = 'disc_emu_a2';
    await seedPublishedRecording({ sourceId, recordingId, discoveryId, discoveryStatus: 'completed' });

    let txAAttempts = 0;
    const txAPromise = db.runTransaction(async (fsTx: any) => {
      txAAttempts += 1;
      const wrappedTx = {
        firestoreTransaction: fsTx,
        get: fsTx.get.bind(fsTx),
        set: fsTx.set.bind(fsTx),
        delete: fsTx.delete.bind(fsTx),
      };
      return indexPublishedRecordingIntelligence({
        sourceId,
        recordingId,
        discoveryId,
        db,
        tx: wrappedTx,
      });
    });

    const txBPromise = db.runTransaction(async (fsTx: any) => {
      const ref = db.collection('monitoredSourceDiscoveries').doc(discoveryId);
      const snap = await fsTx.get(ref);
      assert.strictEqual(snap.exists, true);
      fsTx.set(ref, { ...snap.data(), status: 'superseded' });
    });

    const [resA] = await Promise.all([txAPromise, txBPromise]);
    const discAfter = (await db.doc(`monitoredSourceDiscoveries/${discoveryId}`).get()).data();
    assert.strictEqual(discAfter?.status, 'superseded');

    if (resA.success) {
      // Indexing committed first; subsequent invalidation + cleanup must leave no contribution,
      // and a delayed retry must not recreate it.
      await removeRecordingIntelligenceContribution(sourceId, recordingId, db);
      const retry = await indexPublishedRecordingIntelligence({
        sourceId,
        recordingId,
        discoveryId,
        db,
      });
      assert.strictEqual(retry.success, false);
      assert.strictEqual(retry.status, 'unrelated_source');
    } else {
      assert.strictEqual(resA.status, 'unrelated_source');
    }

    const subSnap = await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get();
    const rootSnap = await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get();
    assert.strictEqual(subSnap.exists, false);
    assert.strictEqual(rootSnap.exists, false);
    assert.ok(txAAttempts >= 1);
    console.log(
      `  [Test A2 observed] txAAttempts=${txAAttempts}, resA.success=${resA.success}, resA.status=${resA.status}`
    );
  });

  it('Test B: Delayed indexing retry after unlink/cleanup does not recreate contribution', async () => {
    const sourceId = 'src_emu_b';
    const recordingId = 'rec_emu_b';
    const discoveryId = 'disc_emu_b';
    await seedPublishedRecording({ sourceId, recordingId, discoveryId, discoveryStatus: 'completed' });

    const initial = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(initial.success, true);

    // Unlink discovery and clean up contributions
    await db.collection('monitoredSourceDiscoveries').doc(discoveryId).set(
      { status: 'superseded' },
      { merge: true }
    );
    await removeRecordingIntelligenceContribution(sourceId, recordingId, db);

    // Delayed retry
    const retry = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(retry.success, false);
    assert.strictEqual(retry.status, 'unrelated_source');

    const subSnap = await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get();
    const rootSnap = await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get();
    assert.strictEqual(subSnap.exists, false);
    assert.strictEqual(rootSnap.exists, false);
  });

  it('Test C: Duplicate discovery preservation selects remaining valid discovery and rejects removed one alone', async () => {
    const sourceId = 'src_emu_c';
    const recordingId = 'rec_emu_c';
    const disc1 = 'disc_emu_c_1';
    const disc2 = 'disc_emu_c_2';
    const seeded = await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId: disc1,
      discoveryStatus: 'completed',
    });
    await db.collection('monitoredSourceDiscoveries').doc(disc2).set({
      id: disc2,
      sourceId,
      organizationId: seeded.orgId,
      userId: seeded.userId,
      providerArtifactId: `art_${recordingId}_2`,
      providerRevision: '1',
      fileName: `${recordingId}.mp3`,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: seeded.nowIso,
      discoveredAt: seeded.nowIso,
      canonicalRecordingId: recordingId,
      status: 'completed',
      updatedAt: seeded.nowIso,
    });

    // Remove disc1
    await db.collection('monitoredSourceDiscoveries').doc(disc1).delete();

    // Indexing via remaining valid disc2 (or fallback from removed disc1) records disc2
    const res = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId,
      discoveryId: disc1,
      db,
    });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.contribution?.discoveryId, disc2);

    const subSnap = await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get();
    const rootSnap = await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get();
    assert.strictEqual(subSnap.data()?.discoveryId, disc2);
    assert.strictEqual(rootSnap.data()?.discoveryId, disc2);

    // If disc2 is also superseded, removed disc1 cannot independently authorize
    await db.collection('monitoredSourceDiscoveries').doc(disc2).set(
      { status: 'superseded' },
      { merge: true }
    );
    const resAfterBothRemoved = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId,
      discoveryId: disc1,
      db,
    });
    assert.strictEqual(resAfterBothRemoved.success, false);
    assert.strictEqual(resAfterBothRemoved.status, 'unrelated_source');
  });

  it('Test D: Completion transaction rollback leaves no partial contributions and no completed discovery', async () => {
    const sourceId = 'src_emu_d';
    const recordingId = 'rec_emu_d';
    const discoveryId = 'disc_emu_d';
    const seeded = await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId,
      discoveryStatus: 'processing',
    });

    const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
    const failingPersistence = {
      ...basePersistence,
      runTransaction: async (fn: (tx: any) => Promise<any>) => {
        return basePersistence.runTransaction(async (tx: any) => {
          return fn({
            ...tx,
            saveDiscovery: async () => {
              throw new Error('Forced post-indexing rollback');
            },
          });
        });
      },
    };

    await assert.rejects(
      () =>
        completeDiscoveryWithPublicationGate({
          discoveryId,
          persistence: failingPersistence as any,
          db,
          expectedSourceId: sourceId,
          workerId: 'emu_worker',
          expectedFencingToken: 1,
          expectedJobId: seeded.jobId,
          expectedTranscriptionAttemptId: seeded.attemptId,
          expectedContentHash: seeded.hash,
          nowIso: seeded.nowIso,
        }),
      /Forced post-indexing rollback/
    );

    const discSnap = await db.doc(`monitoredSourceDiscoveries/${discoveryId}`).get();
    const subSnap = await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get();
    const rootSnap = await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get();
    assert.strictEqual(discSnap.data()?.status, 'processing');
    assert.strictEqual(subSnap.exists, false);
    assert.strictEqual(rootSnap.exists, false);
  });

  // ==========================================================================
  // Section 5: Monotonicity & Provenance
  // ==========================================================================

  it('Monotonicity 1-4 & 7-8: v1->v2 upgrade, optional field removal, v2->v1 stale rejection, same-version idempotency & hash conflict', async () => {
    const sourceId = 'src_emu_mono';
    const recordingId = 'rec_emu_mono';
    const discoveryId = 'disc_emu_mono';
    const hashV1 = sha256(`${recordingId}_v1`);
    const hashV2 = sha256(`${recordingId}_v2`);

    // 1. Index v1 with optional `summary`
    await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId,
      version: 1,
      contentHash: hashV1,
      summary: { overview: 'Legacy v1 summary' },
    });
    const r1 = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(r1.success, true);
    assert.strictEqual(r1.contribution?.transcriptVersion, 1);
    assert.deepStrictEqual(r1.contribution?.summary, { overview: 'Legacy v1 summary' });

    // 2. Same version, same hash -> Idempotent
    const rIdem = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(rIdem.success, true);
    assert.strictEqual(rIdem.reason, 'IDEMPOTENT_NO_OP');

    // 3. Same version, different hash -> Provenance conflict
    const conflictHash = sha256(`${recordingId}_v1_tampered`);
    await db.collection('recordings').doc(recordingId).set({ contentHash: conflictHash }, { merge: true });
    await db
      .collection('recordings')
      .doc(recordingId)
      .collection('transcriptVersions')
      .doc('1')
      .set({ contentHash: conflictHash }, { merge: true });
    await db.collection('ingestionJobs').doc(`job_${recordingId}_v1`).set({ contentHash: conflictHash }, { merge: true });
    await db.collection('transcriptionAttempts').doc(`att_${recordingId}_v1`).set({ contentHash: conflictHash }, { merge: true });

    const rConflict = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(rConflict.success, false);
    assert.strictEqual(rConflict.status, 'provenance_conflict');

    // 4. Existing v1, incoming v2 (omits `summary`) -> Accepted, old optional `summary` removed
    await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId,
      version: 2,
      contentHash: hashV2,
      summary: undefined,
    });
    const r2 = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(r2.success, true);
    assert.strictEqual(r2.contribution?.transcriptVersion, 2);

    const subV2 = (await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get()).data();
    const rootV2 = (await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get()).data();
    assert.strictEqual(subV2?.transcriptVersion, 2);
    assert.strictEqual(rootV2?.transcriptVersion, 2);
    assert.strictEqual('summary' in (subV2 || {}), false);
    assert.strictEqual('summary' in (rootV2 || {}), false);

    // 5. Existing v2, incoming v1 -> Reject stale update (normal + supplied tx)
    await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId,
      version: 1,
      contentHash: hashV1,
    });
    const rStale = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(rStale.success, false);
    assert.strictEqual(rStale.status, 'stale_version');

    const rStaleTx = await db.runTransaction(async (fsTx: any) =>
      indexPublishedRecordingIntelligence({
        sourceId,
        recordingId,
        discoveryId,
        db,
        tx: {
          firestoreTransaction: fsTx,
          get: fsTx.get.bind(fsTx),
          set: fsTx.set.bind(fsTx),
          delete: fsTx.delete.bind(fsTx),
        },
      })
    );
    assert.strictEqual(rStaleTx.success, false);
    assert.strictEqual(rStaleTx.status, 'stale_version');

    // Verify v2 remains intact in both docs
    assert.strictEqual(
      (await db.doc(`monitoredSources/${sourceId}/contributions/${recordingId}`).get()).data()?.transcriptVersion,
      2
    );
    assert.strictEqual(
      (await db.doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`).get()).data()?.transcriptVersion,
      2
    );
  });

  it('Monotonicity 5-6: Subcollection and root disagreement on version or hash fails closed', async () => {
    const sourceId = 'src_emu_disagree';
    const recordingId = 'rec_emu_disagree';
    const discoveryId = 'disc_emu_disagree';
    const hashV1 = sha256(`${recordingId}_v1`);
    const hashV2 = sha256(`${recordingId}_v2`);

    await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId,
      version: 2,
      contentHash: hashV2,
    });
    const okRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(okRes.success, true);

    // Version disagreement
    await db
      .doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`)
      .set({ transcriptVersion: 1 }, { merge: true });
    const verMismatch = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(verMismatch.success, false);
    assert.strictEqual(verMismatch.status, 'inconsistent_contribution');
    assert.strictEqual(verMismatch.reason, 'CONTRIBUTION_VERSION_MISMATCH');

    // Hash disagreement
    await db
      .doc(`sourceIntelligenceContributions/${sourceId}_${recordingId}`)
      .set({ transcriptVersion: 2, contentHash: hashV1 }, { merge: true });
    const hashMismatch = await indexPublishedRecordingIntelligence({ sourceId, recordingId, discoveryId, db });
    assert.strictEqual(hashMismatch.success, false);
    assert.strictEqual(hashMismatch.status, 'inconsistent_contribution');
    assert.strictEqual(hashMismatch.reason, 'CONTRIBUTION_HASH_MISMATCH');
  });

  it('Provenance content hash mismatch: versionMeta vs recording hash rejected, and stale keywordIntelligence recomputed from canonical chunks', async () => {
    const sourceId = 'src_emu_hash_check';
    const recordingId = 'rec_emu_hash_check';
    const discoveryId = 'disc_emu_hash_check';
    const canonicalHash = sha256(`${recordingId}_canonical`);
    const staleHash = sha256(`${recordingId}_stale_kw`);

    await seedPublishedRecording({
      sourceId,
      recordingId,
      discoveryId,
      version: 1,
      contentHash: canonicalHash,
      text: 'Canonical architecture review with kubernetes deployment.',
    });

    // Seed stale keywordIntelligence with mismatched contentHash (same version 1)
    await db.collection('recordings').doc(recordingId).set(
      {
        keywordIntelligence: {
          transcriptVersion: 1,
          contentHash: staleHash,
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          analyzedAt: new Date().toISOString(),
          keywords: [
            {
              keyword: 'stale_phantom_keyword',
              normalizedKeyword: 'stale_phantom_keyword',
              category: 'general',
              frequency: 99,
              relevanceScore: 1,
              speakerDistribution: { 'Speaker 1': 99 },
              occurrences: [],
            },
          ],
        },
      },
      { merge: true }
    );

    const recomputedRes = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId,
      discoveryId,
      db,
    });
    assert.strictEqual(recomputedRes.success, true);
    const kwNames = (recomputedRes.contribution?.keywords || []).map((k) => k.normalizedKeyword);
    assert.strictEqual(kwNames.includes('stale_phantom_keyword'), false);
    assert.strictEqual(recomputedRes.contribution?.contentHash, canonicalHash);

    // Now corrupt versionMeta.contentHash vs recording.contentHash -> must fail closed as not_eligible
    await db
      .collection('recordings')
      .doc(recordingId)
      .collection('transcriptVersions')
      .doc('1')
      .set({ contentHash: staleHash }, { merge: true });

    const mismatchRes = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId,
      discoveryId,
      db,
    });
    assert.strictEqual(mismatchRes.success, false);
    assert.strictEqual(mismatchRes.status, 'not_eligible');
  });
});
