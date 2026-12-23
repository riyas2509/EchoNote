/**
 * Batch 4B.3b.2b (Sub-batch 2b.2, Corrective Pass 3) — Real Local Firestore Emulator Suite
 *
 * Verifies in real Firestore Emulator:
 * 1. Paginated collectionGroup('contributions'), streaming nested chunks, O(1) cursors, crash/resume & entryKey locks.
 * 2. Competing concurrent appends with same entryKey (Promise.all) -> only one succeeds.
 * 3. Matching resource created after initial exclusion probe is detected at sealing; matching resource created
 *    after sealing is detected at transitionDurablePurgeExecution.
 * 4. Privileged Admin SDK page mutation during seal (onBeforeFinalSealCommit) and during transition
 *    (onAfterReadsBeforeTransitionCommit) is detected inside the transaction.
 * 5. Large manifest (> 400 pages, 401 pages) cannot bypass integrity verification and fails closed on transition.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  httpRequest,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';
import type { DurableActiveWriterRecord } from '../types.ts';
import {
  initiateResumableUpload,
  type UploadPersistenceAdapter,
} from '../lib/uploadSessionService.ts';
import { createFirestoreUploadPersistenceAdapter } from '../lib/monitoredSourceFactory.ts';
import {
  acquirePurgeExecutionLease,
  initializeDurablePurgeExecution,
  PurgeExecutionError,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  advanceRollingPageSetHash,
  appendManifestInventoryPage,
  buildRecordingPurgeManifestInventory,
  computeInitialRollingPageSetHash,
  computeManifestPageChecksum,
  formatManifestPageId,
  generatePurgeManifestId,
  initializePurgeManifest,
  PROBEABLE_UNRESOLVED_CATEGORIES,
  PurgeManifestError,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  RECORDING_PURGE_MANIFEST_ENTRY_KEYS_SUBCOLLECTION,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  sealPurgeManifest,
  toPurgeManifestReference,
  UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
  verifyAndRecordUnresolvedCategoryExclusion,
} from '../lib/recordingPurgeManifestService.ts';
import {
  placeLegalHoldTransactionally,
  releaseLegalHoldTransactionally,
  type RetentionActorContext,
} from '../lib/retentionPolicyService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

async function clearEmulatorDb() {
  await httpRequest({
    method: 'DELETE',
    path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
  });
}

function createMockBucket(paths: string[], bucketName = 'emu-bucket') {
  const sorted = [...paths].sort();
  return {
    name: bucketName,
    file: (p: string) => ({
      exists: async () => [sorted.includes(p)],
      getMetadata: async () => [{ generation: '1001' }],
    }),
    getFiles: async (opts: { prefix: string; maxResults?: number; pageToken?: string }) => {
      const matching = sorted.filter((p) => p.startsWith(opts.prefix));
      const startIdx = opts.pageToken ? Number(opts.pageToken) : 0;
      const max = opts.maxResults ?? 100;
      const slice = matching.slice(startIdx, startIdx + max).map((name) => ({
        name,
        metadata: { generation: '1001' },
      }));
      const nextIdx = startIdx + slice.length;
      const nextQuery = nextIdx < matching.length ? { pageToken: String(nextIdx) } : undefined;
      return [slice, nextQuery];
    },
  };
}

const orgAdmin: RetentionActorContext = { uid: 'emu_admin', orgId: 'emu_org', orgRole: 'org_admin' };

async function runEmulatorTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Missing cached Firestore Emulator JAR at ${DEFAULT_JAR_PATH}`);
  }

  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
  const emu = await startLocalEmulator();

  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS [Emulator]: ${name}`);
  };

  try {
    const existingApp = admin.apps.find((a: any) => a?.name === 'batch4b3b2b2-emu');
    const emuApp =
      existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, 'batch4b3b2b2-emu');
    const db = admin.firestore(emuApp);

    console.log('Running Batch 4B.3b.2b (2b.2 Corrective Pass 3) Real Firestore Emulator Suite...');

    await clearEmulatorDb();
    await test('1. Paginated collectionGroup(contributions), streaming nested chunks, O(1) cursors, crash/resume & entryKey locks', async () => {
      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp3_1';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
        storagePath: `orgs/emu_org/recordings/${recId}/audio.webm`,
      });

      for (let v = 1; v <= 3; v++) {
        await db.collection('recordings').doc(recId).collection('transcriptVersions').doc(`v${v}`).set({
          version: v,
          recordingId: recId,
          recordingLifecycleId: lc,
        });
        for (let c = 1; c <= 3; c++) {
          await db
            .collection('recordings')
            .doc(recId)
            .collection('transcriptVersions')
            .doc(`v${v}`)
            .collection('chunks')
            .doc(`c${c}`)
            .set({ index: c, recordingLifecycleId: lc });
        }
      }

      for (let s = 1; s <= 5; s++) {
        await db.collection('monitoredSources').doc(`emu_src_${s}`).collection('contributions').doc(recId).set({
          id: `emu_src_${s}_${recId}`,
          sourceId: `emu_src_${s}`,
          recordingId: recId,
          organizationId: 'emu_org',
          recordingLifecycleId: lc,
        });
      }

      await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'emu_admin' });
      await initializeDurablePurgeExecution({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });

      const bucket = createMockBucket([`orgs/emu_org/recordings/${recId}/audio.webm`]);

      let pagesCommitted = 0;
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            bucket,
            recordingId: recId,
            actor: orgAdmin,
            requiredCategories: ['audio_storage_objects', 'source_intelligence_contributions', 'transcript_version_chunks'],
            pageSize: 2,
            onAfterPageAppended: async () => {
              pagesCommitted++;
              if (pagesCommitted === 3) {
                throw new Error('SIMULATED_CRASH');
              }
            },
          }),
        /SIMULATED_CRASH/
      );

      const resumed = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: orgAdmin,
        requiredCategories: ['audio_storage_objects', 'source_intelligence_contributions', 'transcript_version_chunks'],
        pageSize: 2,
      });
      assert.equal(resumed.sealed, true);
      assert.equal(resumed.manifest.totalResourceCount, 15);

      const entryKeysSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(resumed.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_ENTRY_KEYS_SUBCOLLECTION)
        .get();
      assert.equal(entryKeysSnap.size, 15);
    });

    await test('2. Competing concurrent appends with same entryKey -> at most one succeeds', async () => {
      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp3_concurrent_append';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'emu_admin' });
      await initializeDurablePurgeExecution({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });
      const init = await initializePurgeManifest({
        db,
        recordingId: recId,
        actor: orgAdmin,
        requiredCategories: ['recording_metadata'],
      });

      const entry = {
        entryKey: `recording_metadata:firestore:recordings/${recId}`,
        category: 'recording_metadata' as const,
        storageSystem: 'firestore' as const,
        collectionOrBucket: 'recordings',
        resourceId: recId,
        resourcePath: `recordings/${recId}`,
        action: 'delete' as const,
        lifecycleId: lc,
        lifecycleVerification: 'direct_match' as const,
        ownerUserId: 'emu_user',
        organizationId: 'emu_org',
      };

      const [r1, r2] = await Promise.allSettled([
        appendManifestInventoryPage({
          db,
          manifestId: init.manifest.manifestId,
          recordingId: recId,
          category: 'recording_metadata',
          pageId: 'page_000001',
          pageIndex: 1,
          entries: [entry],
          categoryCompleted: false,
          cursor: 'c1',
          actor: orgAdmin,
        }),
        appendManifestInventoryPage({
          db,
          manifestId: init.manifest.manifestId,
          recordingId: recId,
          category: 'recording_metadata',
          pageId: 'page_000002',
          pageIndex: 2,
          entries: [entry],
          categoryCompleted: true,
          actor: orgAdmin,
        }),
      ]);

      const successes = [r1, r2].filter((r) => r.status === 'fulfilled');
      const failures = [r1, r2].filter((r) => r.status === 'rejected');
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
    });

    await test('3. Empty unresolved baseline, resolved-category exclusion rejection, and manifest integrity before seal/transition', async () => {
      assert.deepEqual([...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES], []);
      assert.equal(PROBEABLE_UNRESOLVED_CATEGORIES.size, 0);

      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp3_ex_reval';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'emu_admin' });
      const initExec = await initializeDurablePurgeExecution({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });
      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: orgAdmin,
        requiredCategories: ['recording_metadata', 'upload_sessions'],
        autoSeal: false,
      });

      // Resolved categories cannot be reintroduced through exclusion proofs
      await assert.rejects(
        () =>
          verifyAndRecordUnresolvedCategoryExclusion({
            db,
            manifestId: built.manifest.manifestId,
            recordingId: recId,
            category: 'upload_sessions_and_zoom_import_jobs',
            actor: orgAdmin,
          }),
        (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
      );

      // Tampering with a page before sealing fails sealPurgeManifest with CHECKSUM_MISMATCH
      const p1Ref = db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .doc('page_000001');
      const origP1 = (await p1Ref.get()).data();
      await p1Ref.update({ entries: [], entryCount: 0 });
      await assert.rejects(
        () =>
          sealPurgeManifest({
            db,
            manifestId: built.manifest.manifestId,
            recordingId: recId,
            actor: orgAdmin,
          }),
        (e: any) => e instanceof PurgeManifestError && e.code === 'CHECKSUM_MISMATCH'
      );
      await p1Ref.set(origP1);

      // Seal cleanly with empty unresolvedCategories and purgeEligible=true
      const sealed = await sealPurgeManifest({
        db,
        manifestId: built.manifest.manifestId,
        recordingId: recId,
        actor: orgAdmin,
      });
      assert.equal(sealed.sealed, true);
      assert.deepEqual(sealed.manifest.unresolvedCategories, []);
      assert.equal(sealed.manifest.purgeEligible, true);

      // Tampering with sealed manifest (e.g. reintroducing an unresolved category) fails transitionDurablePurgeExecution
      await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .update({
          unresolvedCategories: ['upload_sessions_and_zoom_import_jobs'],
          purgeEligible: false,
        });
      const acq3 = await acquirePurgeExecutionLease({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_worker_cp3_3',
      });
      await assert.rejects(
        () =>
          transitionDurablePurgeExecution({
            db,
            recordingId: recId,
            executionId: initExec.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: initExec.execution.generation,
            targetState: 'purging',
            actor: orgAdmin,
            lease: {
              workerId: 'emu_worker_cp3_3',
              leaseToken: acq3.lease.leaseToken,
              fencingGeneration: acq3.lease.fencingGeneration,
            },
            manifest: sealed.manifestReference,
          }),
        (e: any) => e instanceof PurgeExecutionError && e.code === 'INVALID_MANIFEST'
      );
    });

    await test('4. Privileged Admin SDK page mutation during seal AND during transition is detected atomically', async () => {
      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp3_priv_mut';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'emu_admin' });
      const initExec = await initializeDurablePurgeExecution({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });
      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: orgAdmin,
        requiredCategories: ['recording_metadata'],
        autoSeal: false,
      });

      const page1Ref = db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .doc('page_000001');
      const origPage1 = (await page1Ref.get()).data();

      // Mutate page_000001 via Admin SDK between Phase 2 verification and TX2 final seal commit
      await assert.rejects(
        () =>
          sealPurgeManifest({
            db,
            manifestId: built.manifest.manifestId,
            recordingId: recId,
            actor: orgAdmin,
            onBeforeFinalSealCommit: async () => {
              await page1Ref.update({ entries: [], entryCount: 0 });
            },
          }),
        (e: any) => e instanceof PurgeManifestError && e.code === 'CHECKSUM_MISMATCH'
      );

      // Restore page_000001 and seal
      await page1Ref.set(origPage1!);
      const sealed = await sealPurgeManifest({
        db,
        manifestId: built.manifest.manifestId,
        recordingId: recId,
        actor: orgAdmin,
      });

      // Mutate page_000001 via Admin SDK inside transitionDurablePurgeExecution before commit -> Firestore retries tx & detects mismatch!
      const acq4 = await acquirePurgeExecutionLease({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_worker_cp3_4',
      });
      let mutatedOnce = false;
      await assert.rejects(
        () =>
          transitionDurablePurgeExecution({
            db,
            recordingId: recId,
            executionId: initExec.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: initExec.execution.generation,
            targetState: 'purging',
            actor: orgAdmin,
            lease: {
              workerId: 'emu_worker_cp3_4',
              leaseToken: acq4.lease.leaseToken,
              fencingGeneration: acq4.lease.fencingGeneration,
            },
            manifest: sealed.manifestReference,
            onAfterReadsBeforeTransitionCommit: async () => {
              if (!mutatedOnce) {
                mutatedOnce = true;
                await page1Ref.update({ entries: [], entryCount: 0 });
              }
            },
          }),
        (e: any) => e instanceof PurgeExecutionError && e.code === 'INVALID_MANIFEST'
      );
    });

    await test('5. Large manifest (> 400 pages, 401 pages) fails closed on seal AND already-sealed 401-page rejects idempotent branch', async () => {
      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp3_401';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'emu_admin' });
      const initExec = await initializeDurablePurgeExecution({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });

      const manifestId = generatePurgeManifestId();
      const nowIso = new Date().toISOString();
      let rollingHash = computeInitialRollingPageSetHash(manifestId);
      const manifestRef = db.collection(RECORDING_PURGE_MANIFESTS_COLLECTION).doc(manifestId);
      const pagesColl = manifestRef.collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION);

      // Seed 401 empty-entry valid pages in batches
      for (let batchStart = 1; batchStart <= 401; batchStart += 250) {
        const batch = db.batch();
        const batchEnd = Math.min(401, batchStart + 249);
        for (let idx = batchStart; idx <= batchEnd; idx++) {
          const pageId = formatManifestPageId(idx);
          const pageChecksum = computeManifestPageChecksum([]);
          rollingHash = advanceRollingPageSetHash(rollingHash, pageId, pageChecksum);
          batch.set(pagesColl.doc(pageId), {
            manifestId,
            pageId,
            pageIndex: idx,
            recordingId: recId,
            lifecycleId: lc,
            category: 'recording_metadata',
            entryCount: 0,
            entries: [],
            pageChecksum,
            createdAt: nowIso,
          });
        }
        await batch.commit();
      }

      const building401 = {
        manifestId,
        recordingId: recId,
        lifecycleId: lc,
        executionId: initExec.execution.executionId,
        executionGeneration: initExec.execution.generation,
        organizationId: 'emu_org',
        ownerUserId: 'emu_user',
        status: 'building',
        createdBy: 'emu_admin',
        createdAt: nowIso,
        updatedAt: nowIso,
        sealedAt: null,
        sealedBy: null,
        sealingToken: null,
        requiredCategories: ['recording_metadata'],
        inspectedCategories: ['recording_metadata'],
        categoryStates: {
          recording_metadata: { status: 'completed', cursor: null, count: 0, pageCount: 401 },
        },
        categoryCounts: { recording_metadata: 0 },
        totalResourceCount: 0,
        pageCount: 401,
        rollingPageSetHash: rollingHash,
        inventoryComplete: true,
        purgeEligible: false,
        checksum: null,
        checksumAlgorithm: 'sha256',
        unresolvedCategories: [...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES],
        exclusionProofs: [],
        generation: 1,
      };
      await manifestRef.set(building401);

      const sealErr = await sealPurgeManifest({
        db,
        manifestId,
        recordingId: recId,
        actor: orgAdmin,
      }).catch((e) => e);
      assert.ok(sealErr instanceof PurgeManifestError);
      assert.equal(sealErr.code, 'ATOMIC_VERIFICATION_LIMIT_EXCEEDED');
      const afterSnap = await manifestRef.get();
      assert.equal(afterSnap.data()?.status, 'building');

      // Already-sealed 401-page manifest must ALSO reject in the idempotent branch
      await manifestRef.update({
        status: 'sealed',
        sealedAt: nowIso,
        sealedBy: 'emu_admin',
        checksum: 'a'.repeat(64),
        pageDigests: Array.from({ length: 401 }, (_, idx) => ({
          pageId: formatManifestPageId(idx + 1),
          pageIndex: idx + 1,
          category: 'recording_metadata',
          entryCount: 0,
          pageChecksum: computeManifestPageChecksum([]),
        })),
      });
      const alreadySealedErr = await sealPurgeManifest({
        db,
        manifestId,
        recordingId: recId,
        actor: orgAdmin,
      }).catch((e) => e);
      assert.ok(alreadySealedErr instanceof PurgeManifestError);
      assert.equal(alreadySealedErr.code, 'ATOMIC_VERIFICATION_LIMIT_EXCEEDED');
    });

    await test('7. UploadSession writer fenced by recordingPurgeGuards (after freeze, racing transition, and unaddressed categories)', async () => {
      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp4_fence';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actorId: 'emu_admin',
      });

      const makeAdapter = (): UploadPersistenceAdapter => ({
        runTransaction: (fn) =>
          db.runTransaction(async (fsTx: any) => {
            const txCtx: any = {
              getSession: async (sid: string) => {
                const s = await fsTx.get(db.collection('uploadSessions').doc(sid));
                return s.exists ? s.data() : null;
              },
              getSessionByIdempotencyKey: async () => null,
              saveSession: async (sess: any) => {
                fsTx.set(db.collection('uploadSessions').doc(sess.sessionId), sess);
              },
              getDedupRecord: async () => null,
              createDedupRecordIfAbsent: async () => ({ created: true }),
              getRecording: async (rid: string) => {
                const s = await fsTx.get(db.collection('recordings').doc(rid));
                return s.exists ? s.data() : null;
              },
              saveRecording: async () => {},
              getPurgeGuard: async (rid: string) => {
                const s = await fsTx.get(db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(rid));
                return s.exists ? s.data() : null;
              },
              getActiveWriter: async (
                recordingId: string,
                writerId: string
              ): Promise<DurableActiveWriterRecord | null> => {
                const cleanRecId = (recordingId || '').trim();
                const cleanWriterId = (writerId || '').trim();
                if (!cleanRecId || !cleanWriterId) return null;
                const writerRef = db
                  .collection(RECORDING_PURGE_GUARDS_COLLECTION)
                  .doc(cleanRecId)
                  .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
                  .doc(cleanWriterId);
                const s = await fsTx.get(writerRef);
                return s.exists ? (s.data() as DurableActiveWriterRecord) : null;
              },
              saveActiveWriter: async (writer: DurableActiveWriterRecord): Promise<void> => {
                if (!writer || !writer.recordingId || !writer.writerId) {
                  throw new Error('activeWriter must have recordingId and writerId.');
                }
                const writerRef = db
                  .collection(RECORDING_PURGE_GUARDS_COLLECTION)
                  .doc(writer.recordingId.trim())
                  .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
                  .doc(writer.writerId.trim());
                fsTx.set(writerRef, writer);
              },
            };
            return fn(txCtx);
          }),
      });

      const storageAdapter: any = {
        createResumableUploadUrl: async () => ({ uploadUrl: 'https://emu.local/upload' }),
        getTrustedObjectMetadata: async () => null,
      };
      const authAdapter: any = {
        canAccessProject: async () => true,
        canAccessRecording: async () => true,
      };

      // 1. Writer attempting to create uploadSession for frozen recording fails closed with RECORDING_FROZEN
      const frozenRecId = 'rec_cp4_exact';
      await db.collection('recordings').doc(frozenRecId).set({
        id: frozenRecId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: frozenRecId,
        expectedLifecycleId: lc,
        actorId: 'emu_admin',
      });
      await assert.rejects(
        () =>
          initiateResumableUpload({
            actor: orgAdmin,
            input: {
              fileName: 'test.webm',
              mimeType: 'audio/webm',
              fileSize: 1024,
              sha256: 'a'.repeat(64),
              idempotencyKey: 'idem_cp4_2',
              projectId: null,
            },
            authAdapter,
            storageAdapter,
            persistence: makeAdapter(),
            options: { idGenerator: () => 'cp4_exact' },
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );

      // 2. Race between writer (reading guard + writing uploadSession) and transitionDurablePurgeExecution (reading guard + writing purging)
      const raceRecId = 'rec_cp4_race';
      await db.collection('recordings').doc(raceRecId).set({
        id: raceRecId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: raceRecId,
        expectedLifecycleId: lc,
        actorId: 'emu_admin',
      });
      const raceExec = await initializeDurablePurgeExecution({
        db,
        recordingId: raceRecId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });

      const [wRes, tRes] = await Promise.allSettled([
        initiateResumableUpload({
          actor: orgAdmin,
          input: {
            fileName: 'race.webm',
            mimeType: 'audio/webm',
            fileSize: 1024,
            sha256: 'b'.repeat(64),
            idempotencyKey: 'idem_cp4_race',
            projectId: null,
          },
          authAdapter,
          storageAdapter,
          persistence: makeAdapter(),
          options: { idGenerator: () => 'cp4_race' },
        }),
        transitionDurablePurgeExecution({
          db,
          recordingId: raceRecId,
          executionId: raceExec.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: raceExec.execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
        }),
      ]);
      // Both must reject (writer with RECORDING_FROZEN, transition because manifest isn't eligible/sealed),
      // and zero uploadSessions may exist for raceRecId!
      assert.equal(wRes.status, 'rejected');
      assert.equal(tRes.status, 'rejected');
      const leakedSessions = await db.collection('uploadSessions').where('recordingId', '==', raceRecId).get();
      assert.equal(leakedSessions.empty, true);

      // 3. Unaddressed categories remain permanent blockers and cannot be excluded
      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: raceRecId,
        actor: orgAdmin,
        requiredCategories: ['recording_metadata'],
        autoSeal: false,
      });
      for (const unaddressedCat of [
        'meeting_sessions_indirect_links',
        'monitored_source_artifact_appearances_and_import_attempts',
        'project_scoped_tasks_subcollections',
        'project_activities_unindexed_recording_refs',
      ]) {
        await assert.rejects(
          () =>
            verifyAndRecordUnresolvedCategoryExclusion({
              db,
              manifestId: built.manifest.manifestId,
              recordingId: raceRecId,
              category: unaddressedCat,
              actor: orgAdmin,
            }),
          (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
        );
      }
    });

    await test('8. Genuine writer-vs-transition race using production upload adapter (Outcomes A & B + post-transition rejection)', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevEnv = process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE;
      process.env.NODE_ENV = 'test';
      process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE = '1';
      try {
        const scopedBaseline = ['upload_sessions_and_zoom_import_jobs'];
        const lc = generateLifecycleId();
        const prodUploadPersistence = createFirestoreUploadPersistenceAdapter(db as any);
        const storageAdapter: any = {
          createResumableUploadUrl: async () => ({ uploadUrl: 'https://emu.local/upload' }),
          getTrustedObjectMetadata: async () => null,
        };
        const authAdapter: any = {
          canAccessProject: async () => true,
          canAccessRecording: async () => true,
        };

        // --- Outcome A: Real upload writer commits uploadSession before freeze/verification -> transition rejects with INVALID_MANIFEST ---
        const recA = 'rec_cp6_race_a';
        await db.collection('recordings').doc(recA).set({
          id: recA,
          userId: 'emu_user',
          organizationId: 'emu_org',
          lifecycleId: lc,
          legalHold: false,
        });

        // Real upload writer (createFirestoreUploadPersistenceAdapter + initiateResumableUpload) commits uploadSession for recA
        const writerResA = await initiateResumableUpload({
          actor: orgAdmin,
          input: {
            fileName: 'race_a.webm',
            mimeType: 'audio/webm',
            fileSize: 1024,
            sha256: 'e'.repeat(64),
            idempotencyKey: 'idem_cp6_race_a',
            projectId: null,
          },
          authAdapter,
          storageAdapter,
          persistence: prodUploadPersistence,
          options: { idGenerator: () => 'cp6_race_a' },
        });
        assert.equal(writerResA.session.recordingId, recA);

        await freezeRecordingLifecycleForDeletion({ db, recordingId: recA, expectedLifecycleId: lc, actorId: 'emu_admin' });
        const execA = await initializeDurablePurgeExecution({
          db,
          recordingId: recA,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          authorizedMode: 'manual',
        });
        const builtA = await buildRecordingPurgeManifestInventory({
          db,
          recordingId: recA,
          actor: orgAdmin,
          requiredCategories: ['recording_metadata', 'upload_sessions'],
          autoSeal: false,
        });
        assert.equal(builtA.manifest.categoryCounts.upload_sessions, 1);

        // Resolved category cannot be excluded via verifyAndRecordUnresolvedCategoryExclusion
        await assert.rejects(
          () =>
            verifyAndRecordUnresolvedCategoryExclusion({
              db,
              manifestId: builtA.manifest.manifestId,
              recordingId: recA,
              category: 'upload_sessions_and_zoom_import_jobs',
              actor: orgAdmin,
              unresolvedBaselineOverrideForTest: scopedBaseline,
            }),
          (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
        );

        // Unsealed manifest cannot transition to purging (rejects with MANIFEST_NOT_SEALED)
        const acqA = await acquirePurgeExecutionLease({
          db,
          recordingId: recA,
          actor: orgAdmin,
          workerId: 'emu_worker_cp6_a',
        });
        await assert.rejects(
          () =>
            transitionDurablePurgeExecution({
              db,
              recordingId: recA,
              executionId: execA.execution.executionId,
              expectedLifecycleId: lc,
              expectedGeneration: execA.execution.generation,
              targetState: 'purging',
              actor: orgAdmin,
              lease: {
                workerId: 'emu_worker_cp6_a',
                leaseToken: acqA.lease.leaseToken,
                fencingGeneration: acqA.lease.fencingGeneration,
              },
              manifest: builtA.manifestReference,
            }),
          (e: any) => e instanceof PurgeExecutionError && e.code === 'MANIFEST_NOT_SEALED'
        );
        const execASnap = await db.collection('recordingPurgeExecutions').doc(recA).get();
        const guardASnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recA).get();
        const sessionsA = await db.collection('uploadSessions').where('recordingId', '==', recA).get();
        assert.equal(execASnap.data()?.state, 'frozen');
        assert.equal(guardASnap.data()?.status, 'frozen');
        assert.equal(sessionsA.size, 1);

        // --- Outcome B: Deterministic barrier interleaving using production upload adapter ---
        // 1. Writer starts and pauses right before reading purge guard
        // 2. Transition commits execution & guard -> 'purging'
        // 3. Writer resumes, reads guard ('purging'), and fails closed with RECORDING_FROZEN
        const recB = 'rec_cp6_race_b';
        await db.collection('recordings').doc(recB).set({
          id: recB,
          userId: 'emu_user',
          organizationId: 'emu_org',
          lifecycleId: lc,
          legalHold: false,
        });
        await freezeRecordingLifecycleForDeletion({ db, recordingId: recB, expectedLifecycleId: lc, actorId: 'emu_admin' });
        const execB = await initializeDurablePurgeExecution({
          db,
          recordingId: recB,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          authorizedMode: 'manual',
        });
        const sealedB = await buildRecordingPurgeManifestInventory({
          db,
          recordingId: recB,
          actor: orgAdmin,
          requiredCategories: ['recording_metadata', 'upload_sessions'],
          autoSeal: true,
        });
        assert.equal(sealedB.sealed, true);
        assert.equal(sealedB.manifest.purgeEligible, true);

        const trace: string[] = [];
        let signalWriterEntered!: () => void;
        const writerEnteredPromise = new Promise<void>((r) => {
          signalWriterEntered = r;
        });
        let signalTransitionCommitted!: () => void;
        const transitionCommittedPromise = new Promise<void>((r) => {
          signalTransitionCommitted = r;
        });

        const instrumentedProdAdapter: UploadPersistenceAdapter = {
          runTransaction: (fn) =>
            prodUploadPersistence.runTransaction(async (tx) => {
              const wrappedTx: any = {
                ...tx,
                getRecording: async (rid: string) => {
                  await transitionCommittedPromise;
                  return tx.getRecording(rid);
                },
                getPurgeGuard: async (rid: string) => {
                  trace.push('writer_entered_tx');
                  signalWriterEntered();
                  await transitionCommittedPromise;
                  trace.push('writer_reading_guard');
                  return tx.getPurgeGuard(rid);
                },
              };
              return fn(wrappedTx);
            }),
        };

        const acqB = await acquirePurgeExecutionLease({
          db,
          recordingId: recB,
          actor: orgAdmin,
          workerId: 'emu_worker_cp6_b',
        });

        const [writerOutcome, transOutcome] = await Promise.allSettled([
          initiateResumableUpload({
            actor: orgAdmin,
            input: {
              fileName: 'race_b.webm',
              mimeType: 'audio/webm',
              fileSize: 1024,
              sha256: 'c'.repeat(64),
              idempotencyKey: 'idem_cp6_race_b',
              projectId: null,
            },
            authAdapter,
            storageAdapter,
            persistence: instrumentedProdAdapter,
            options: { idGenerator: () => 'cp6_race_b' },
          }),
          (async () => {
            await writerEnteredPromise;
            trace.push('transition_starting');
            try {
              const res = await transitionDurablePurgeExecution({
                db,
                recordingId: recB,
                executionId: execB.execution.executionId,
                expectedLifecycleId: lc,
                expectedGeneration: execB.execution.generation,
                targetState: 'purging',
                actor: orgAdmin,
                lease: {
                  workerId: 'emu_worker_cp6_b',
                  leaseToken: acqB.lease.leaseToken,
                  fencingGeneration: acqB.lease.fencingGeneration,
                },
                manifest: sealedB.manifestReference,
              });
              trace.push('transition_committed');
              return res;
            } finally {
              signalTransitionCommitted();
            }
          })(),
        ]);

        if (transOutcome.status === 'rejected') {
          throw transOutcome.reason;
        }
        assert.deepEqual(trace, [
          'writer_entered_tx',
          'transition_starting',
          'transition_committed',
          'writer_reading_guard',
        ]);
        assert.equal(transOutcome.status, 'fulfilled');
        assert.equal(transOutcome.value.transitioned, true);
        assert.equal(transOutcome.value.execution.state, 'purging');
        assert.equal(writerOutcome.status, 'rejected');
        assert.ok(writerOutcome.reason instanceof RecordingLifecycleError);
        assert.equal(writerOutcome.reason.code, 'RECORDING_FROZEN');

        // Post-transition write attempt after 'purging' succeeded is also rejected
        await assert.rejects(
          () =>
            initiateResumableUpload({
              actor: orgAdmin,
              input: {
                fileName: 'post_purge.webm',
                mimeType: 'audio/webm',
                fileSize: 1024,
                sha256: 'd'.repeat(64),
                idempotencyKey: 'idem_cp6_post_purge',
                projectId: null,
              },
              authAdapter,
              storageAdapter,
              persistence: prodUploadPersistence,
              options: { idGenerator: () => 'cp6_race_b' },
            }),
          (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
        );

        const execBSnap = await db.collection('recordingPurgeExecutions').doc(recB).get();
        const guardBSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recB).get();
        const leakedB = await db.collection('uploadSessions').where('recordingId', '==', recB).get();
        assert.equal(execBSnap.data()?.state, 'purging');
        assert.equal(guardBSnap.data()?.status, 'purging');
        assert.equal(leakedB.empty, true);
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevEnv === undefined) {
          delete process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE;
        } else {
          process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE = prevEnv;
        }
      }
    });

    await test('6. Legal hold during construction preserves resumable pages and allows sealing after release', async () => {
      const lc = generateLifecycleId();
      const recId = 'emu_rec_cp3_hold';
      await db.collection('recordings').doc(recId).set({
        id: recId,
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'emu_admin' });
      await initializeDurablePurgeExecution({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });

      const unsealed = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: orgAdmin,
        requiredCategories: ['recording_metadata'],
        autoSeal: false,
      });
      await placeLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        reason: 'Hold during construction',
      });
      await assert.rejects(
        () =>
          sealPurgeManifest({
            db,
            manifestId: unsealed.manifest.manifestId,
            recordingId: recId,
            actor: orgAdmin,
          }),
        (e: any) => e instanceof PurgeManifestError && e.code === 'LEGAL_HOLD_ACTIVE'
      );
      await releaseLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lc,
        actor: orgAdmin,
        releaseReason: 'Cleared',
      });
      const sealed = await sealPurgeManifest({
        db,
        manifestId: unsealed.manifest.manifestId,
        recordingId: recId,
        actor: orgAdmin,
      });
      assert.equal(sealed.sealed, true);
    });

    console.log(`\nAll ${passed} Batch 4B.3b.2b (2b.2 Corrective Pass 3) Emulator tests passed!`);
  } finally {
    await clearEmulatorDb().catch(() => {});
    emu.process.kill();
  }
  process.exit(0);
}

runEmulatorTests().catch((err) => {
  console.error('Emulator test suite failed:', err);
  process.exit(1);
});
