import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import { resetFirebaseAdminInstancesForTesting } from '../lib/firebaseAdmin.ts';
import {
  freezeRecordingLifecycleForDeletion,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.js';
import { initializeDurablePurgeExecution } from '../lib/recordingPurgeExecutionService.js';
import {
  buildRecordingPurgeManifestInventory,
  PurgeManifestError,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
} from '../lib/recordingPurgeManifestService.js';
import {
  evaluateOperationRecoveryContract,
  verifyFirestoreEntryNonDestructively,
} from '../lib/recordingPurgeCleanupService.js';
import {
  deriveReservationKey,
  FirestoreTranscriptionReservationStore,
  MAX_RESERVATION_LIFETIME_MS,
  MemoryTranscriptionReservationStore,
  type TranscriptionReservationStore,
} from '../lib/transcriptionReservationService.js';
import type { RetentionActorContext } from '../lib/retentionPolicyService.js';
import type { PurgeManifestEntry } from '../types.js';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'org_gap01_test';
const OWNER_ID = 'user_gap01_owner';
const ADMIN_ID = 'user_gap01_admin';

const adminActor: RetentionActorContext = {
  uid: ADMIN_ID,
  orgId: ORG_ID,
  orgRole: 'org_admin',
};

async function clearCollections(db: any, names: string[]) {
  for (const name of names) {
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) {
      const subcollections = await doc.ref.listCollections();
      for (const sub of subcollections) {
        const subSnap = await sub.get();
        for (const sDoc of subSnap.docs) {
          await sDoc.ref.delete();
        }
      }
      await doc.ref.delete();
    }
  }
}

async function seedRecording(
  db: any,
  recordingId: string,
  options: { freeze?: boolean; contentHash?: string | null } = {}
) {
  const lifecycleId = crypto.randomUUID();
  await db.collection('recordings').doc(recordingId).set({
    id: recordingId,
    lifecycleId,
    userId: OWNER_ID,
    organizationId: ORG_ID,
    ...(options.contentHash ? { contentHash: options.contentHash } : {}),
    storagePath: `orgs/${ORG_ID}/recordings/${recordingId}/audio.mp3`,
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  if (options.freeze !== false) {
    await freezeRecordingLifecycleForDeletion({
      db,
      recordingId,
      expectedLifecycleId: lifecycleId,
      actorId: ADMIN_ID,
      reason: 'GAP-01 emulator test freeze',
    });

    await initializeDurablePurgeExecution({
      db,
      recordingId,
      actor: adminActor,
      authorizedMode: 'manual',
      now: '2026-02-01T00:00:00.000Z',
    });
  }

  return { lifecycleId };
}

async function collectManifestEntries(db: any, manifestId: string): Promise<PurgeManifestEntry[]> {
  const pagesSnap = await db
    .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
    .doc(manifestId)
    .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
    .get();
  const entries: PurgeManifestEntry[] = [];
  for (const doc of pagesSnap.docs) {
    const page = doc.data();
    if (Array.isArray(page.entries)) {
      entries.push(...page.entries);
    }
  }
  return entries;
}

async function runTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    console.error(`Firestore emulator JAR not found at ${DEFAULT_JAR_PATH}`);
    process.exit(1);
  }

  let emulatorHandle: Awaited<ReturnType<typeof startLocalEmulator>> | null = null;
  try {
    emulatorHandle = await startLocalEmulator();
    process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
    process.env.GCLOUD_PROJECT = DEMO_PROJECT_ID;
    process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE = '1';

    resetFirebaseAdminInstancesForTesting();
    if (admin.apps.length === 0) {
      admin.initializeApp({ projectId: DEMO_PROJECT_ID });
    }
    const db = admin.firestore();
    const store = new FirestoreTranscriptionReservationStore();

    const collectionsToClear = [
      'recordings',
      'recordingPurgeGuards',
      'recordingPurgeExecutions',
      'recordingPurgeManifests',
      'transcription_reservations',
    ];

    // =========================================================================
    // 1. Discovery: Direct-key, indexed, dedup, pagination, missing hash, no-op
    // =========================================================================
    console.log('\n[1] Testing GAP-01 Discovery, Dedup & Pagination...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_gap01_disc_1';
      const hash1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const hash2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      await seedRecording(db, recId, { freeze: true, contentHash: hash1 });

      const key1 = deriveReservationKey(OWNER_ID, hash1);
      const key2 = deriveReservationKey(OWNER_ID, hash2);

      // Found by BOTH Phase 0 (direct-key) and Phase 1 (indexed metadata.recordingId)
      await db.collection('transcription_reservations').doc(key1).set({
        reservationId: key1,
        operationId: crypto.randomUUID(),
        userId: OWNER_ID,
        contentHash: hash1,
        status: 'completed',
        createdAt: 1000,
        leaseExpiresAt: 1500,
        completedAt: 1500,
        metadata: { recordingId: recId, transcriptionId: 'tr_1', customNote: 'keep_me' },
      });

      // Found by Phase 1 (indexed metadata.recordingId) to test multi-page pagination
      await db.collection('transcription_reservations').doc(key2).set({
        reservationId: key2,
        operationId: crypto.randomUUID(),
        userId: OWNER_ID,
        contentHash: hash2,
        status: 'failed',
        createdAt: 2000,
        leaseExpiresAt: 0,
        failedAt: 2100,
        metadata: { recordingId: recId },
      });

      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['transcription_reservations'],
        pageSize: 1, // Force multi-page pagination
        autoSeal: true,
      });
      assert.equal(built.sealed, true);
      const entries = await collectManifestEntries(db, built.manifest.manifestId);
      assert.equal(entries.length, 2);
      assert.deepEqual(entries.map((e) => e.resourceId).sort(), [key1, key2].sort());
      assert.equal(new Set(entries.map((e) => e.entryKey)).size, 2);

      // 1b. Missing contentHash on recording still finds via indexed query
      await clearCollections(db, collectionsToClear);
      const recNoHash = 'rec_gap01_nohash';
      await seedRecording(db, recNoHash, { freeze: true, contentHash: null });
      const keyNoHash = deriveReservationKey(OWNER_ID, hash2);
      await db.collection('transcription_reservations').doc(keyNoHash).set({
        reservationId: keyNoHash,
        operationId: crypto.randomUUID(),
        userId: OWNER_ID,
        contentHash: hash2,
        status: 'completed',
        createdAt: 1000,
        leaseExpiresAt: 1500,
        metadata: { recordingId: recNoHash },
      });
      const builtNoHash = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recNoHash,
        actor: adminActor,
        requiredCategories: ['transcription_reservations'],
        autoSeal: true,
      });
      const noHashEntries = await collectManifestEntries(db, builtNoHash.manifest.manifestId);
      assert.equal(noHashEntries.length, 1);
      assert.equal(noHashEntries[0].resourceId, keyNoHash);

      // 1c. Direct-key reservation with absent metadata.recordingId -> NOT claimed (no-op)
      await clearCollections(db, collectionsToClear);
      const recManual = 'rec_gap01_manual_noop';
      await seedRecording(db, recManual, { freeze: true, contentHash: hash1 });
      await db.collection('transcription_reservations').doc(key1).set({
        reservationId: key1,
        operationId: crypto.randomUUID(),
        userId: OWNER_ID,
        contentHash: hash1,
        status: 'completed',
        createdAt: 1000,
        leaseExpiresAt: 1500,
        metadata: { qualityScore: 95, mainTopic: 'Manual Note' },
      });
      const builtManual = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recManual,
        actor: adminActor,
        requiredCategories: ['transcription_reservations'],
        autoSeal: true,
      });
      const manualEntries = await collectManifestEntries(db, builtManual.manifest.manifestId);
      assert.equal(manualEntries.length, 0);

      console.log('  PASS: 1. Discovery, dedup, pagination, missing hash, and absent recordingId no-op passed');
    }

    // =========================================================================
    // 2. Fail-closed validation: conflicting owner, malformed fields, in_flight
    // =========================================================================
    console.log('\n[2] Testing GAP-01 Fail-Closed Owner, Malformed & In-Flight Blocking...');
    {
      const hash = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

      // 2a. Conflicting owner on indexed query -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      const recIdOwner = 'rec_gap01_owner_mismatch';
      await seedRecording(db, recIdOwner, { freeze: true, contentHash: null });
      const foreignKey = deriveReservationKey('user_FOREIGN', hash);
      await db.collection('transcription_reservations').doc(foreignKey).set({
        reservationId: foreignKey,
        operationId: crypto.randomUUID(),
        userId: 'user_FOREIGN',
        contentHash: hash,
        status: 'completed',
        createdAt: 1000,
        leaseExpiresAt: 1500,
        metadata: { recordingId: recIdOwner },
      });
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            recordingId: recIdOwner,
            actor: adminActor,
            requiredCategories: ['transcription_reservations'],
            autoSeal: true,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
      );

      // 2b. Malformed fields -> MALFORMED_MANIFEST
      const badPayloads: Array<{ label: string; doc: Record<string, any> }> = [
        {
          label: 'invalid status',
          doc: {
            reservationId: deriveReservationKey(OWNER_ID, hash),
            operationId: 'op_1',
            userId: OWNER_ID,
            contentHash: hash,
            status: 'unknown_status',
            createdAt: 1000,
            leaseExpiresAt: 2000,
            metadata: { recordingId: 'rec_mal' },
          },
        },
        {
          label: 'missing operationId',
          doc: {
            reservationId: deriveReservationKey(OWNER_ID, hash),
            operationId: '',
            userId: OWNER_ID,
            contentHash: hash,
            status: 'completed',
            createdAt: 1000,
            leaseExpiresAt: 2000,
            metadata: { recordingId: 'rec_mal' },
          },
        },
        {
          label: 'non-numeric createdAt',
          doc: {
            reservationId: deriveReservationKey(OWNER_ID, hash),
            operationId: 'op_1',
            userId: OWNER_ID,
            contentHash: hash,
            status: 'completed',
            createdAt: '2026-01-01',
            leaseExpiresAt: 2000,
            metadata: { recordingId: 'rec_mal' },
          },
        },
        {
          label: 'array metadata',
          doc: {
            reservationId: deriveReservationKey(OWNER_ID, hash),
            operationId: 'op_1',
            userId: OWNER_ID,
            contentHash: hash,
            status: 'completed',
            createdAt: 1000,
            leaseExpiresAt: 2000,
            metadata: ['bad'],
          },
        },
      ];
      for (let i = 0; i < badPayloads.length; i++) {
        await clearCollections(db, collectionsToClear);
        const rId = `rec_gap01_mal_${i}`;
        await seedRecording(db, rId, { freeze: true, contentHash: hash });
        const key = deriveReservationKey(OWNER_ID, hash);
        await db.collection('transcription_reservations').doc(key).set(badPayloads[i].doc);
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: rId,
              actor: adminActor,
              requiredCategories: ['transcription_reservations'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'MALFORMED_MANIFEST',
          `Expected MALFORMED_MANIFEST for ${badPayloads[i].label}`
        );
      }

      // 2c. Direct-key in_flight with absent recordingId blocks conservatively
      await clearCollections(db, collectionsToClear);
      const recInFlightDirect = 'rec_gap01_inflight_direct';
      await seedRecording(db, recInFlightDirect, { freeze: true, contentHash: hash });
      const keyDirect = deriveReservationKey(OWNER_ID, hash);
      await db.collection('transcription_reservations').doc(keyDirect).set({
        reservationId: keyDirect,
        operationId: crypto.randomUUID(),
        userId: OWNER_ID,
        contentHash: hash,
        status: 'in_flight',
        createdAt: Date.now() - MAX_RESERVATION_LIFETIME_MS - 60_000, // beyond MAX_RESERVATION_LIFETIME_MS!
        leaseExpiresAt: 1, // expired lease!
      });
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            recordingId: recInFlightDirect,
            actor: adminActor,
            requiredCategories: ['transcription_reservations'],
            autoSeal: true,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
      );

      console.log('  PASS: 2. Fail-closed owner, malformed, and in_flight (beyond max lifetime) blocking passed');
    }

    // =========================================================================
    // 3. Writer Fencing: Frozen recording blocks acquire/renew/finalize & token rotation
    // =========================================================================
    console.log('\n[3] Testing GAP-01 Writer Fencing & Concurrent Freeze Race...');
    {
      const hash = 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

      // 3a. Frozen recording rejects recording-associated acquireReservation
      await clearCollections(db, collectionsToClear);
      const recFrozen = 'rec_gap01_frozen_acq';
      const { lifecycleId: frozenLc } = await seedRecording(db, recFrozen, { freeze: true, contentHash: hash });
      await assert.rejects(
        () =>
          store.acquireReservation(OWNER_ID, hash, {
            recordingContext: { recordingId: recFrozen, expectedLifecycleId: frozenLc, db },
          }),
        (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
      );

      // 3b. Active recording acquires, then freeze blocks renew & finalize
      await clearCollections(db, collectionsToClear);
      const recActive = 'rec_gap01_freeze_race';
      const { lifecycleId: activeLc } = await seedRecording(db, recActive, { freeze: false, contentHash: hash });

      const acq = await store.acquireReservation(OWNER_ID, hash, {
        recordingContext: { recordingId: recActive, expectedLifecycleId: activeLc, db },
      });
      assert.equal(acq.acquired, true);
      const op1 = acq.operationId!;
      const resId = acq.reservationId!;

      // Stale operationId cannot renew or release or finalize
      const staleRenew = await store.renew(resId, 'stale_op_id', {
        recordingContext: { recordingId: recActive, expectedLifecycleId: activeLc, db },
      });
      assert.equal(staleRenew.renewed, false);
      assert.equal(staleRenew.code, 'STALE_TOKEN');
      assert.equal(await store.release(resId, 'stale_op_id', 'err'), false);
      assert.equal(
        await store.finalize(resId, 'stale_op_id', { recordingId: recActive }, {
          recordingContext: { recordingId: recActive, expectedLifecycleId: activeLc, db },
        }),
        false
      );

      // Now freeze the recording concurrently while reservation is in_flight
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: recActive,
        expectedLifecycleId: activeLc,
        actorId: ADMIN_ID,
        reason: 'Concurrent freeze during transcription',
      });

      // Renew must return RECORDING_FROZEN
      const frozenRenew = await store.renew(resId, op1, {
        recordingContext: { recordingId: recActive, expectedLifecycleId: activeLc, db },
      });
      assert.equal(frozenRenew.renewed, false);
      assert.equal(frozenRenew.code, 'RECORDING_FROZEN');

      // Finalize must reject with RECORDING_FROZEN and leave reservation NOT completed
      await assert.rejects(
        () =>
          store.finalize(resId, op1, { recordingId: recActive }, {
            recordingContext: { recordingId: recActive, expectedLifecycleId: activeLc, db },
          }),
        (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
      );
      const postFreezeSnap = await db.collection('transcription_reservations').doc(resId).get();
      assert.equal(postFreezeSnap.data()?.status, 'in_flight');

      // 3c. Unrelated manual reservation without recordingContext works independently
      const manualHash = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
      const manAcq = await store.acquireReservation(OWNER_ID, manualHash);
      assert.equal(manAcq.acquired, true);
      const manRenew = await store.renew(manAcq.reservationId!, manAcq.operationId!);
      assert.equal(manRenew.renewed, true);
      const manFin = await store.finalize(manAcq.reservationId!, manAcq.operationId!, {
        qualityScore: 90,
        mainTopic: 'Standalone',
      });
      assert.equal(manFin, true);

      console.log('  PASS: 3. Writer fencing, token rotation, concurrent freeze, and manual route isolation passed');
    }

    // =========================================================================
    // 4. Recovery Verification Contract
    // =========================================================================
    console.log('\n[4] Testing GAP-01 Recovery Verification Contract...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_gap01_recovery';
      const hash = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
      await seedRecording(db, recId, { freeze: true, contentHash: hash });
      const key = deriveReservationKey(OWNER_ID, hash);
      const opId = crypto.randomUUID();

      await db.collection('transcription_reservations').doc(key).set({
        reservationId: key,
        operationId: opId,
        userId: OWNER_ID,
        contentHash: hash,
        status: 'completed',
        createdAt: 1000,
        leaseExpiresAt: 1500,
        completedAt: 1500,
        metadata: { recordingId: recId, transcriptionId: 'tr_rec', preservedField: 'ok' },
      });

      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['transcription_reservations'],
        autoSeal: true,
      });
      const entries = await collectManifestEntries(db, built.manifest.manifestId);
      assert.equal(entries.length, 1);
      const entry = entries[0];

      // 4a. Target recordingId still present -> NOT verified
      const resStillPresent = await verifyFirestoreEntryNonDestructively({ db, entry });
      assert.equal(resStillPresent.verified, false);

      // 4b. Missing document -> NOT verified
      const resMissing = evaluateOperationRecoveryContract({ entry, exists: false, data: null });
      assert.equal(resMissing.verified, false);

      // 4c. in_flight -> NOT verified
      const resInFlight = evaluateOperationRecoveryContract({
        entry,
        exists: true,
        data: {
          reservationId: key,
          operationId: opId,
          userId: OWNER_ID,
          contentHash: hash,
          status: 'in_flight',
          metadata: {},
        },
      });
      assert.equal(resInFlight.verified, false);

      // 4d. Different recordingId -> NOT verified (not detached by this operation)
      const resDifferentRec = evaluateOperationRecoveryContract({
        entry,
        exists: true,
        data: {
          reservationId: key,
          operationId: opId,
          userId: OWNER_ID,
          contentHash: hash,
          status: 'completed',
          metadata: { recordingId: 'rec_OTHER_999' },
        },
      });
      assert.equal(resDifferentRec.verified, false);

      // 4e. Changed operationId -> NOT verified
      const resChangedOp = evaluateOperationRecoveryContract({
        entry,
        exists: true,
        data: {
          reservationId: key,
          operationId: 'different_op_id',
          userId: OWNER_ID,
          contentHash: hash,
          status: 'completed',
          metadata: { preservedField: 'ok' },
        },
      });
      assert.equal(resChangedOp.verified, false);

      // 4f. Only recordingId removed while transcriptionId remains -> NOT verified
      await db.collection('transcription_reservations').doc(key).update({
        'metadata.recordingId': admin.firestore.FieldValue.delete(),
      });
      const resStillHasTranscriptionId = await verifyFirestoreEntryNonDestructively({ db, entry });
      assert.equal(resStillHasTranscriptionId.verified, false);

      // 4g. Both recordingId and transcriptionId removed, unrelated metadata preserved -> VERIFIED
      await db.collection('transcription_reservations').doc(key).update({
        'metadata.transcriptionId': admin.firestore.FieldValue.delete(),
      });
      const resVerified = await verifyFirestoreEntryNonDestructively({ db, entry });
      assert.equal(resVerified.verified, true);
      const finalDoc = (await db.collection('transcription_reservations').doc(key).get()).data();
      assert.equal(finalDoc.metadata.preservedField, 'ok');

      // 4h. Defect B: Expected status enforcement
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, status: 'failed' },
        }).verified,
        false,
        'completed expected -> failed current must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, metadata: { ...entry.metadata, expectedStatus: 'failed' } },
          exists: true,
          data: { ...finalDoc, status: 'failed' },
        }).verified,
        true,
        'failed expected -> failed current must pass'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, metadata: { ...entry.metadata, expectedStatus: 'failed' } },
          exists: true,
          data: { ...finalDoc, status: 'completed' },
        }).verified,
        false,
        'failed expected -> completed current must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, metadata: { ...entry.metadata, expectedStatus: null } },
          exists: true,
          data: finalDoc,
        }).verified,
        false,
        'missing expectedStatus must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, metadata: { ...entry.metadata, expectedStatus: 'in_flight' } },
          exists: true,
          data: finalDoc,
        }).verified,
        false,
        'invalid expectedStatus must be rejected'
      );

      // 4i. Defect C: Unrelated metadata tampering, missing/malformed digest, malformed metadata
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, metadata: {} },
        }).verified,
        false,
        'unrelated metadata field removed must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, metadata: null },
        }).verified,
        false,
        'metadata wiped to null when original had unrelated fields must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, metadata: { preservedField: 'tampered' } },
        }).verified,
        false,
        'unrelated metadata field modified must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, metadata: { preservedField: 'ok', extraField: 'added' } },
        }).verified,
        false,
        'unrelated metadata field added must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, metadata: { ...entry.metadata, unrelatedMetadataDigest: null } },
          exists: true,
          data: finalDoc,
        }).verified,
        false,
        'missing unrelatedMetadataDigest must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, metadata: { ...entry.metadata, unrelatedMetadataDigest: 'not-a-sha256' } },
          exists: true,
          data: finalDoc,
        }).verified,
        false,
        'malformed unrelatedMetadataDigest must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, metadata: ['malformed_array'] },
        }).verified,
        false,
        'malformed array metadata must be rejected'
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...finalDoc, metadata: { preservedField: Number.NaN } },
        }).verified,
        false,
        'uncanonicalizable metadata (NaN) must be rejected'
      );

      // 4j. Original metadata had ONLY recordingId & transcriptionId (no unrelated fields)
      await clearCollections(db, collectionsToClear);
      const recOnlyRefs = 'rec_gap01_only_refs';
      const hashOnlyRefs = '1212121212121212121212121212121212121212121212121212121212121212';
      await seedRecording(db, recOnlyRefs, { freeze: true, contentHash: hashOnlyRefs });
      const keyOnlyRefs = deriveReservationKey(OWNER_ID, hashOnlyRefs);
      const opOnlyRefs = crypto.randomUUID();
      await db.collection('transcription_reservations').doc(keyOnlyRefs).set({
        reservationId: keyOnlyRefs,
        operationId: opOnlyRefs,
        userId: OWNER_ID,
        contentHash: hashOnlyRefs,
        status: 'failed',
        createdAt: 1000,
        leaseExpiresAt: 0,
        failedAt: 1100,
        metadata: { recordingId: recOnlyRefs, transcriptionId: 'tr_only' },
      });
      const builtOnlyRefs = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recOnlyRefs,
        actor: adminActor,
        requiredCategories: ['transcription_reservations'],
        autoSeal: true,
      });
      const onlyRefsEntry = (await collectManifestEntries(db, builtOnlyRefs.manifest.manifestId))[0];
      assert.equal(onlyRefsEntry.metadata?.hadUnrelatedMetadata, false);
      await db.collection('transcription_reservations').doc(keyOnlyRefs).update({
        metadata: {},
      });
      assert.equal((await verifyFirestoreEntryNonDestructively({ db, entry: onlyRefsEntry })).verified, true);
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: onlyRefsEntry,
          exists: true,
          data: {
            reservationId: keyOnlyRefs,
            operationId: opOnlyRefs,
            userId: OWNER_ID,
            contentHash: hashOnlyRefs,
            status: 'failed',
            metadata: null,
          },
        }).verified,
        true
      );

      console.log('  PASS: 4. Recovery verification contract (Defects B & C) passed');
    }

    // =========================================================================
    // 5. Defect A: Permanent In-Flight Blocking & Terminal-State Fencing (Memory & Firestore)
    // =========================================================================
    console.log('\n[5] Testing GAP-01 Defect A Permanent In-Flight Blocking & Terminal-State Fencing...');
    {
      const memStore = new MemoryTranscriptionReservationStore();
      const stores: Array<{ label: string; impl: TranscriptionReservationStore; isFirestore: boolean }> = [
        { label: 'MemoryStore', impl: memStore, isFirestore: false },
        { label: 'FirestoreStore', impl: store, isFirestore: true },
      ];

      for (const { label, impl, isFirestore } of stores) {
        if (isFirestore) {
          await clearCollections(db, collectionsToClear);
        } else {
          memStore.clear();
        }

        const hashActive = '2121212121212121212121212121212121212121212121212121212121212121';
        const keyActive = deriveReservationKey(OWNER_ID, hashActive);

        // 5a. Unexpired, expired, and >MAX_RESERVATION_LIFETIME_MS in_flight all block (even with allowDuplicate: true)
        const acq1 = await impl.acquireReservation(OWNER_ID, hashActive, { leaseDurationMs: 60_000 });
        assert.equal(acq1.acquired, true, `${label}: initial acquire succeeds`);
        const op1 = acq1.operationId!;

        // Unexpired block
        const blkUnexp = await impl.acquireReservation(OWNER_ID, hashActive, { allowDuplicate: true });
        assert.equal(blkUnexp.acquired, false);
        assert.equal(blkUnexp.status, 'in_progress');
        assert.equal(blkUnexp.operationId, op1);

        // Expire lease
        if (isFirestore) {
          await db.collection('transcription_reservations').doc(keyActive).update({
            leaseExpiresAt: Date.now() - 10_000,
          });
        } else {
          memStore.getRecord(keyActive)!.leaseExpiresAt = Date.now() - 10_000;
        }
        const blkExp = await impl.acquireReservation(OWNER_ID, hashActive, { allowDuplicate: true });
        assert.equal(blkExp.acquired, false, `${label}: expired in_flight blocks`);
        assert.equal(blkExp.status, 'in_progress');
        assert.equal(blkExp.operationId, op1);

        // Beyond MAX_RESERVATION_LIFETIME_MS
        const oldCreatedAt = Date.now() - MAX_RESERVATION_LIFETIME_MS - 60_000;
        if (isFirestore) {
          await db.collection('transcription_reservations').doc(keyActive).update({
            createdAt: oldCreatedAt,
            leaseExpiresAt: oldCreatedAt + 60_000,
          });
        } else {
          const r = memStore.getRecord(keyActive)!;
          r.createdAt = oldCreatedAt;
          r.leaseExpiresAt = oldCreatedAt + 60_000;
        }
        const blkMax = await impl.acquireReservation(OWNER_ID, hashActive, { allowDuplicate: true });
        assert.equal(blkMax.acquired, false, `${label}: >MAX_RESERVATION_LIFETIME_MS in_flight blocks`);
        assert.equal(blkMax.status, 'in_progress');
        assert.equal(blkMax.operationId, op1);

        // Verify operationId & status unchanged
        const curDoc1 = isFirestore
          ? (await db.collection('transcription_reservations').doc(keyActive).get()).data()
          : memStore.getRecord(keyActive);
        assert.equal(curDoc1?.operationId, op1);
        assert.equal(curDoc1?.status, 'in_flight');

        // 5b. Terminal-state fencing: completed cannot be released or re-finalized by same operationId
        assert.equal(await impl.finalize(keyActive, op1, { qualityScore: 88 }), true);
        const snapComp = isFirestore
          ? (await db.collection('transcription_reservations').doc(keyActive).get()).data()
          : { ...memStore.getRecord(keyActive) };
        assert.equal(await impl.release(keyActive, op1, 'late_err'), false, `${label}: release after completed rejected`);
        assert.equal(await impl.finalize(keyActive, op1, { qualityScore: 10 }), false, `${label}: re-finalize after completed rejected`);
        const renewComp = await impl.renew(keyActive, op1);
        assert.equal(renewComp.renewed, false);
        assert.equal(renewComp.code, 'NOT_IN_FLIGHT');
        const snapCompAfter = isFirestore
          ? (await db.collection('transcription_reservations').doc(keyActive).get()).data()
          : memStore.getRecord(keyActive);
        assert.equal(snapCompAfter?.status, 'completed');
        assert.equal(snapCompAfter?.completedAt, snapComp?.completedAt);
        assert.deepEqual(snapCompAfter?.metadata, { qualityScore: 88 });

        // 5c. Terminal-state fencing: failed cannot be finalized or re-released by same operationId
        const hashFail = '3131313131313131313131313131313131313131313131313131313131313131';
        const keyFail = deriveReservationKey(OWNER_ID, hashFail);
        const acqFail = await impl.acquireReservation(OWNER_ID, hashFail);
        const opFail = acqFail.operationId!;
        assert.equal(await impl.release(keyFail, opFail, 'original_err'), true);
        const snapFail = isFirestore
          ? (await db.collection('transcription_reservations').doc(keyFail).get()).data()
          : { ...memStore.getRecord(keyFail) };

        assert.equal(await impl.finalize(keyFail, opFail, { qualityScore: 99 }), false, `${label}: finalize after failed rejected`);
        assert.equal(await impl.release(keyFail, opFail, 'overwritten_err'), false, `${label}: release after failed rejected`);
        const renewFail = await impl.renew(keyFail, opFail);
        assert.equal(renewFail.renewed, false);
        assert.equal(renewFail.code, 'NOT_IN_FLIGHT');
        const snapFailAfter = isFirestore
          ? (await db.collection('transcription_reservations').doc(keyFail).get()).data()
          : memStore.getRecord(keyFail);
        assert.equal(snapFailAfter?.status, 'failed');
        assert.equal(snapFailAfter?.failedAt, snapFail?.failedAt);
        assert.equal(snapFailAfter?.errorMessage, 'original_err');

        // 5d. Terminal reservations allow retry with new operationId; old operationId cannot mutate new owner
        const acqRetry = await impl.acquireReservation(OWNER_ID, hashFail);
        assert.equal(acqRetry.acquired, true, `${label}: failed reservation can be reacquired`);
        assert.notEqual(acqRetry.operationId, opFail);
        assert.equal(await impl.finalize(keyFail, opFail, { stale: true }), false);
        assert.equal(await impl.release(keyFail, opFail, 'stale'), false);
        assert.equal((await impl.renew(keyFail, opFail)).code, 'STALE_TOKEN');

        const acqCompRetry = await impl.acquireReservation(OWNER_ID, hashActive);
        assert.equal(acqCompRetry.acquired, true, `${label}: completed reservation can be reacquired`);
        assert.notEqual(acqCompRetry.operationId, op1);
        assert.equal(await impl.finalize(keyActive, op1, { stale: true }), false);
        assert.equal(await impl.release(keyActive, op1, 'stale'), false);
        assert.equal((await impl.renew(keyActive, op1)).code, 'STALE_TOKEN');
      }

      console.log('  PASS: 5. Permanent in_flight blocking & terminal-state fencing (Memory & Firestore) passed');
    }

    console.log('\nALL GAP-01 EMULATOR TESTS PASSED!');
  } finally {
    try {
      await admin.app().delete();
    } catch {
      // ignore
    }
    if (emulatorHandle) {
      emulatorHandle.process.kill();
    }
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('GAP-01 emulator test failed:', err);
  process.exit(1);
});
