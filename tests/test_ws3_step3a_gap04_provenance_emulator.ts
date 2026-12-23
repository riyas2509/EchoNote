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
import { freezeRecordingLifecycleForDeletion } from '../lib/recordingLifecycleService.js';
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
import type { RetentionActorContext } from '../lib/retentionPolicyService.js';
import type { PurgeManifestEntry } from '../types.js';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'org_gap04_test';
const OWNER_ID = 'user_gap04_owner';
const ADMIN_ID = 'user_gap04_admin';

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

async function seedFrozenRecording(
  db: any,
  recordingId: string,
  extraRecFields: Record<string, any> = {},
  overrides: { ownerId?: string; orgId?: string | null } = {}
) {
  const lifecycleId = crypto.randomUUID();
  const ownerId = overrides.ownerId ?? OWNER_ID;
  const orgId = overrides.orgId === undefined ? ORG_ID : overrides.orgId;
  await db.collection('recordings').doc(recordingId).set({
    id: recordingId,
    lifecycleId,
    userId: ownerId,
    ...(orgId ? { organizationId: orgId } : {}),
    storagePath: `${orgId ? `orgs/${orgId}` : `users/${ownerId}`}/recordings/${recordingId}/audio.mp3`,
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extraRecFields,
  });

  const actorId = orgId ? ADMIN_ID : ownerId;
  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actorId,
    reason: 'GAP-04 emulator test freeze',
  });

  const execRes = await initializeDurablePurgeExecution({
    db,
    recordingId,
    actor: {
      uid: actorId,
      ...(orgId ? { orgId, orgRole: 'org_admin' as const } : {}),
    },
    authorizedMode: 'manual',
    now: '2026-02-01T00:00:00.000Z',
  });

  return { lifecycleId, executionId: execRes.execution.executionId };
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

    const collectionsToClear = [
      'recordings',
      'recordingPurgeGuards',
      'recordingPurgeExecutions',
      'recordingPurgeManifests',
      'meetingSessions',
      'meetingProvenanceManifests',
    ];

    // =========================================================================
    // 1. Multi-path bounded discovery, indirect manifests, deduplication & pagination
    // =========================================================================
    console.log('\n[1] Testing GAP-04 Multi-Path Discovery, Pagination & Deduplication...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_gap04_multi_1';
      await seedFrozenRecording(db, recId, {
        meetingSessionId: 'ms_direct_rec',
        provenanceManifestId: 'mpm_direct_rec',
      });

      // Session 1: via recordingId (also overlaps recData.meetingSessionId!)
      await db.collection('meetingSessions').doc('ms_direct_rec').set({
        id: 'ms_direct_rec',
        provider: 'zoom',
        externalMeetingId: 'zm_1',
        title: 'Session 1',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: recId,
        provenanceManifestId: 'mpm_via_sess1_prop',
        participants: [{ name: 'Alice', email: 'alice@example.com', role: 'host' }],
        participantEmails: ['alice@example.com'],
      });

      // Session 2: via defensive sourceRecordingId
      await db.collection('meetingSessions').doc('ms_source_rec').set({
        id: 'ms_source_rec',
        provider: 'zoom',
        externalMeetingId: 'zm_2',
        title: 'Session 2',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        sourceRecordingId: recId,
        participants: [],
      });

      // Session 3: second recordingId session to verify multi-page session pagination
      await db.collection('meetingSessions').doc('ms_z_rec2').set({
        id: 'ms_z_rec2',
        provider: 'zoom',
        externalMeetingId: 'zm_3',
        title: 'Session 3',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: recId,
        participants: [],
      });

      // Manifests:
      // - mpm_via_sess1_prop (referenced by ms_direct_rec.provenanceManifestId AND meetingSessionId)
      await db.collection('meetingProvenanceManifests').doc('mpm_via_sess1_prop').set({
        manifestId: 'mpm_via_sess1_prop',
        meetingSessionId: 'ms_direct_rec',
        externalMeetingId: 'zm_1',
        provider: 'zoom',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        participants: [],
      });
      // - mpm_via_sess2 (indirectly linked via ms_source_rec!)
      await db.collection('meetingProvenanceManifests').doc('mpm_via_sess2').set({
        manifestId: 'mpm_via_sess2',
        meetingSessionId: 'ms_source_rec',
        externalMeetingId: 'zm_2',
        provider: 'zoom',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        participants: [],
      });
      // - mpm_via_sess3 (indirectly linked via ms_z_rec2)
      await db.collection('meetingProvenanceManifests').doc('mpm_via_sess3').set({
        manifestId: 'mpm_via_sess3',
        meetingSessionId: 'ms_z_rec2',
        externalMeetingId: 'zm_3',
        provider: 'zoom',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        participants: [],
      });
      // - mpm_direct_rec (direct recData.provenanceManifestId)
      await db.collection('meetingProvenanceManifests').doc('mpm_direct_rec').set({
        manifestId: 'mpm_direct_rec',
        meetingSessionId: 'ms_direct_rec',
        externalMeetingId: 'zm_1',
        provider: 'zoom',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        participants: [],
      });

      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['meeting_sessions', 'meeting_provenance_manifests'],
        pageSize: 1, // Forces multi-page deterministic discovery
        autoSeal: true,
      });

      assert.equal(built.sealed, true);
      const entries = await collectManifestEntries(db, built.manifest.manifestId);
      const sessionIds = entries
        .filter((e) => e.category === 'meeting_sessions')
        .map((e) => e.resourceId)
        .sort();
      const manifestIds = entries
        .filter((e) => e.category === 'meeting_provenance_manifests')
        .map((e) => e.resourceId)
        .sort();

      assert.deepEqual(sessionIds, ['ms_direct_rec', 'ms_source_rec', 'ms_z_rec2']);
      assert.deepEqual(manifestIds, [
        'mpm_direct_rec',
        'mpm_via_sess1_prop',
        'mpm_via_sess2',
        'mpm_via_sess3',
      ]);
      // Confirm no duplicate resourcePaths
      assert.equal(new Set(entries.map((e) => e.entryKey)).size, entries.length);
      console.log('  PASS: 1. Multi-path discovery, pagination, and deduplication passed');
    }

    // =========================================================================
    // 2. Maximum-bound exhaustion fails closed
    // =========================================================================
    console.log('\n[2] Testing Maximum-Bound Exhaustion Fail-Closed...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_gap04_bound_1';
      await seedFrozenRecording(db, recId);
      for (const sid of ['ms_b_1', 'ms_b_2', 'ms_b_3']) {
        await db.collection('meetingSessions').doc(sid).set({
          id: sid,
          provider: 'zoom',
          externalMeetingId: `zm_${sid}`,
          title: `Bound ${sid}`,
          userId: OWNER_ID,
          organizationId: ORG_ID,
          recordingId: recId,
          participants: [],
        });
      }

      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            recordingId: recId,
            actor: adminActor,
            requiredCategories: ['meeting_sessions'],
            pageSize: 1,
            maxPagesPerCategory: 2,
            autoSeal: true,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'ATOMIC_VERIFICATION_LIMIT_EXCEEDED'
      );
      console.log('  PASS: 2. Maximum-bound exhaustion failed closed with ATOMIC_VERIFICATION_LIMIT_EXCEEDED');
    }

    // =========================================================================
    // 3. Conflicting recording identity & tenant mismatch fail closed
    // =========================================================================
    console.log('\n[3] Testing Conflicting Recording Identity & Tenant Mismatch...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_gap04_conflict_1';
      await seedFrozenRecording(db, recId, { meetingSessionId: 'ms_conflict' });
      await db.collection('meetingSessions').doc('ms_conflict').set({
        id: 'ms_conflict',
        provider: 'zoom',
        externalMeetingId: 'zm_c1',
        title: 'Conflict Session',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: 'rec_OTHER_999',
        participants: [],
      });

      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            recordingId: recId,
            actor: adminActor,
            requiredCategories: ['meeting_sessions'],
            autoSeal: true,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'LIFECYCLE_MISMATCH'
      );

      const recId2 = 'rec_gap04_tenant_1';
      await seedFrozenRecording(db, recId2, { meetingSessionId: 'ms_tenant_bad' });
      await db.collection('meetingSessions').doc('ms_tenant_bad').set({
        id: 'ms_tenant_bad',
        provider: 'zoom',
        externalMeetingId: 'zm_c2',
        title: 'Tenant Mismatch Session',
        userId: OWNER_ID,
        organizationId: 'org_FOREIGN_999',
        recordingId: recId2,
        participants: [],
      });

      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            recordingId: recId2,
            actor: adminActor,
            requiredCategories: ['meeting_sessions'],
            autoSeal: true,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
      );
      console.log('  PASS: 3. Conflicting recording identity and tenant mismatch failed closed');
    }

    // =========================================================================
    // 4. Tombstone verification: importedRecordingArtifact.uri, rawArtifacts, sourceRecordingId & idempotency
    // =========================================================================
    console.log('\n[4] Testing GAP-04 Tombstone Verification & Idempotent Retry...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_gap04_tomb_1';
      await seedFrozenRecording(db, recId);

      await db.collection('meetingSessions').doc('ms_tomb_1').set({
        id: 'ms_tomb_1',
        provider: 'zoom',
        externalMeetingId: 'zm_tomb_1',
        title: 'Tombstone Session',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: recId,
        sourceRecordingId: recId,
        participants: [{ name: 'Alice', email: 'alice@example.com', role: 'host' }],
        participantEmails: ['alice@example.com'],
      });

      await db.collection('meetingProvenanceManifests').doc('mpm_tomb_1').set({
        manifestId: 'mpm_tomb_1',
        meetingSessionId: 'ms_tomb_1',
        externalMeetingId: 'zm_tomb_1',
        provider: 'zoom',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        rawArtifacts: [
          { artifactId: 'a_rec', type: 'recording', uri: `gs://bucket/orgs/${ORG_ID}/recordings/${recId}/audio.mp3` },
          { artifactId: 'a_trim', type: 'trimmed_recording', uri: `gs://bucket/orgs/${ORG_ID}/recordings/${recId}/trim.mp3` },
          { artifactId: 'a_chat', type: 'chat', uri: 'zoom://chat/zm_tomb_1' },
        ],
        importedRecordingArtifact: {
          artifactId: 'zf_1',
          type: 'recording',
          uri: `gs://bucket/orgs/${ORG_ID}/recordings/${recId}/audio.mp3`,
          contentHash: 'sha256_abc',
        },
        participants: [{ name: 'Alice', email: 'alice@example.com', role: 'host' }],
        participantEmails: ['alice@example.com'],
      });

      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['meeting_sessions', 'meeting_provenance_manifests'],
        autoSeal: true,
      });
      const entries = await collectManifestEntries(db, built.manifest.manifestId);
      const sessEntry = entries.find((e) => e.category === 'meeting_sessions')!;
      const provEntry = entries.find((e) => e.category === 'meeting_provenance_manifests')!;

      // A. Unredacted importedRecordingArtifact.uri MUST fail
      const manifestDocRef = db.collection('meetingProvenanceManifests').doc('mpm_tomb_1');
      await manifestDocRef.update({
        recordingId: null,
        recordingLifecycleId: null,
        recordingPurged: true,
        rawArtifacts: [
          { artifactId: 'a_rec', type: 'recording', uri: '[REDACTED]' },
          { artifactId: 'a_trim', type: 'trimmed_recording', uri: '[REDACTED]' },
          { artifactId: 'a_chat', type: 'chat', uri: 'zoom://chat/zm_tomb_1' },
        ],
        // importedRecordingArtifact.uri still unredacted!
      });
      const unredactedImportedRes = await verifyFirestoreEntryNonDestructively({ db, entry: provEntry });
      assert.equal(unredactedImportedRes.verified, false);

      // B. Redact importedRecordingArtifact.uri while preserving contentHash & unrelated chat URI -> PASS
      await manifestDocRef.update({
        'importedRecordingArtifact.uri': '[REDACTED]',
      });
      const validProvRes1 = await verifyFirestoreEntryNonDestructively({ db, entry: provEntry });
      const validProvRes2 = await verifyFirestoreEntryNonDestructively({ db, entry: provEntry });
      assert.equal(validProvRes1.verified, true);
      assert.equal(validProvRes2.verified, true);

      // C. Unrelated artifact URI preserved
      const savedProv = (await manifestDocRef.get()).data();
      assert.equal(savedProv.rawArtifacts[2].uri, 'zoom://chat/zm_tomb_1');
      assert.equal(savedProv.importedRecordingArtifact.contentHash, 'sha256_abc');

      // D. Session sourceRecordingId matching targetRecordingId MUST fail if still set
      const sessDocRef = db.collection('meetingSessions').doc('ms_tomb_1');
      await sessDocRef.update({
        recordingId: null,
        recordingPurged: true,
        // sourceRecordingId still equals recId!
      });
      const unredactedSourceRes = await verifyFirestoreEntryNonDestructively({ db, entry: sessEntry });
      assert.equal(unredactedSourceRes.verified, false);

      // E. Unrelated sourceRecordingId (not equal to recId) is NOT erased and passes
      await sessDocRef.update({ sourceRecordingId: 'rec_unrelated_other' });
      const unrelatedSourceRes = await verifyFirestoreEntryNonDestructively({ db, entry: sessEntry });
      assert.equal(unrelatedSourceRes.verified, true);

      // F. Detached sourceRecordingId (null) is idempotent
      await sessDocRef.update({ sourceRecordingId: null });
      const detachedRes1 = await verifyFirestoreEntryNonDestructively({ db, entry: sessEntry });
      const detachedRes2 = await verifyFirestoreEntryNonDestructively({ db, entry: sessEntry });
      assert.equal(detachedRes1.verified, true);
      assert.equal(detachedRes2.verified, true);

      // G. Concurrent modification / missing document fails closed
      const missingRes = evaluateOperationRecoveryContract({ entry: provEntry, exists: false, data: null });
      assert.equal(missingRes.verified, false);
      const tamperedRes = evaluateOperationRecoveryContract({
        entry: provEntry,
        exists: true,
        data: { ...savedProv, externalMeetingId: 'tampered_concurrent_id' },
      });
      assert.equal(tamperedRes.verified, false);

      console.log('  PASS: 4. Tombstone verification, URI redaction, sourceRecordingId, and idempotency passed');
    }

    // =========================================================================
    // 5. Identity Validation Closure: Lifecycle & Tenant Matrix (10 cases)
    // =========================================================================
    console.log('\n[5] Testing GAP-04 Identity Validation Closure (Lifecycle & Tenant Matrix)...');
    {
      // 5.1 Both lifecycle fields match authoritative lifecycle -> PASS
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_both_match';
        const { lifecycleId } = await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_both_match').set({
          id: 'ms_both_match',
          provider: 'zoom',
          externalMeetingId: 'zm_id_1',
          title: 'Both Match',
          userId: OWNER_ID,
          organizationId: ORG_ID,
          recordingId: recId,
          recordingLifecycleId: lifecycleId,
          lifecycleId,
          participants: [],
        });
        const built = await buildRecordingPurgeManifestInventory({
          db,
          recordingId: recId,
          actor: adminActor,
          requiredCategories: ['meeting_sessions'],
          autoSeal: true,
        });
        assert.equal(built.sealed, true);
      }

      // 5.2 recordingLifecycleId matches, lifecycleId conflicts -> LIFECYCLE_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_lc_conflict';
        const { lifecycleId } = await seedFrozenRecording(db, recId);
        const otherLifecycle = crypto.randomUUID();
        await db.collection('meetingSessions').doc('ms_lc_conflict').set({
          id: 'ms_lc_conflict',
          provider: 'zoom',
          externalMeetingId: 'zm_id_2',
          title: 'LC Conflict',
          userId: OWNER_ID,
          organizationId: ORG_ID,
          recordingId: recId,
          recordingLifecycleId: lifecycleId,
          lifecycleId: otherLifecycle,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'LIFECYCLE_MISMATCH'
        );
      }

      // 5.3 lifecycleId matches, recordingLifecycleId conflicts -> LIFECYCLE_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_rlc_conflict';
        const { lifecycleId } = await seedFrozenRecording(db, recId);
        const otherLifecycle = crypto.randomUUID();
        await db.collection('meetingSessions').doc('ms_rlc_conflict').set({
          id: 'ms_rlc_conflict',
          provider: 'zoom',
          externalMeetingId: 'zm_id_3',
          title: 'RLC Conflict',
          userId: OWNER_ID,
          organizationId: ORG_ID,
          recordingId: recId,
          recordingLifecycleId: otherLifecycle,
          lifecycleId,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'LIFECYCLE_MISMATCH'
        );
      }

      // 5.4 Both lifecycle fields conflict -> LIFECYCLE_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_both_conflict';
        await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_both_conflict').set({
          id: 'ms_both_conflict',
          provider: 'zoom',
          externalMeetingId: 'zm_id_4',
          title: 'Both Conflict',
          userId: OWNER_ID,
          organizationId: ORG_ID,
          recordingId: recId,
          recordingLifecycleId: crypto.randomUUID(),
          lifecycleId: crypto.randomUUID(),
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'LIFECYCLE_MISMATCH'
        );
      }

      // 5.5 One lifecycle field malformed while the other matches -> LIFECYCLE_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_malformed_lc';
        const { lifecycleId } = await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_malformed_lc').set({
          id: 'ms_malformed_lc',
          provider: 'zoom',
          externalMeetingId: 'zm_id_5',
          title: 'Malformed LC',
          userId: OWNER_ID,
          organizationId: ORG_ID,
          recordingId: recId,
          recordingLifecycleId: lifecycleId,
          lifecycleId: 'not-a-valid-uuid',
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'LIFECYCLE_MISMATCH'
        );
      }

      // 5.6 Organization-scoped record with conflicting organizationId -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_org_conflict';
        await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_org_conflict').set({
          id: 'ms_org_conflict',
          provider: 'zoom',
          externalMeetingId: 'zm_id_6',
          title: 'Org Conflict',
          userId: OWNER_ID,
          organizationId: 'org_WRONG',
          recordingId: recId,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.7 Conflicting organizationId and orgId (even when organizationId matches) -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_org_dual_conflict';
        await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_org_dual_conflict').set({
          id: 'ms_org_dual_conflict',
          provider: 'zoom',
          externalMeetingId: 'zm_id_7',
          title: 'Org Dual Conflict',
          userId: OWNER_ID,
          organizationId: ORG_ID,
          orgId: 'org_CONFLICTING_OTHER',
          recordingId: recId,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.8 Organization-scoped record missing tenant identity -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_org_missing';
        await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_org_missing').set({
          id: 'ms_org_missing',
          provider: 'zoom',
          externalMeetingId: 'zm_id_8',
          title: 'Org Missing Tenant',
          recordingId: recId,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.9 User-scoped record with conflicting userId -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_user_conflict';
        await seedFrozenRecording(db, recId, {}, { ownerId: OWNER_ID, orgId: null });
        await db.collection('meetingSessions').doc('ms_user_conflict').set({
          id: 'ms_user_conflict',
          provider: 'zoom',
          externalMeetingId: 'zm_id_9',
          title: 'User Conflict',
          userId: 'user_OTHER_999',
          recordingId: recId,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: { uid: OWNER_ID },
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.10 Valid legacy org-scoped provenance manifest missing organizationId but matching owner userId -> PASS
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_legacy_valid';
        await seedFrozenRecording(db, recId, { provenanceManifestId: 'mpm_legacy_valid' });
        await db.collection('meetingProvenanceManifests').doc('mpm_legacy_valid').set({
          manifestId: 'mpm_legacy_valid',
          meetingSessionId: 'ms_legacy_valid',
          externalMeetingId: 'zm_id_10',
          provider: 'zoom',
          userId: OWNER_ID,
          participants: [],
        });
        const built = await buildRecordingPurgeManifestInventory({
          db,
          recordingId: recId,
          actor: adminActor,
          requiredCategories: ['meeting_provenance_manifests'],
          autoSeal: true,
        });
        assert.equal(built.sealed, true);
        const entries = await collectManifestEntries(db, built.manifest.manifestId);
        assert.equal(entries.length, 1);
        assert.equal(entries[0].resourceId, 'mpm_legacy_valid');
      }

      // 5.11 Organization-scoped meeting_session missing organizationId even with matching owner -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_ms_missing_org';
        await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc('ms_missing_org_with_owner').set({
          id: 'ms_missing_org_with_owner',
          provider: 'zoom',
          externalMeetingId: 'zm_id_11',
          title: 'Session Missing Org With Owner',
          userId: OWNER_ID,
          recordingId: recId,
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.12 Organization-scoped provenance manifest missing organizationId with different userId -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_mpm_diff_owner';
        await seedFrozenRecording(db, recId, { provenanceManifestId: 'mpm_diff_owner' });
        await db.collection('meetingProvenanceManifests').doc('mpm_diff_owner').set({
          manifestId: 'mpm_diff_owner',
          meetingSessionId: 'ms_diff_owner',
          externalMeetingId: 'zm_id_12',
          provider: 'zoom',
          userId: 'user_OTHER_OWNER',
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_provenance_manifests'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.13 Organization-scoped provenance manifest missing both organizationId and userId -> TENANT_MISMATCH
      await clearCollections(db, collectionsToClear);
      {
        const recId = 'rec_id_mpm_missing_both';
        await seedFrozenRecording(db, recId, { provenanceManifestId: 'mpm_missing_both' });
        await db.collection('meetingProvenanceManifests').doc('mpm_missing_both').set({
          manifestId: 'mpm_missing_both',
          meetingSessionId: 'ms_missing_both',
          externalMeetingId: 'zm_id_13',
          provider: 'zoom',
          participants: [],
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_provenance_manifests'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'TENANT_MISMATCH'
        );
      }

      // 5.14–5.18 Malformed tenant values (empty, whitespace-only, non-string) -> MALFORMED_MANIFEST
      const malformedTenantPayloads: Array<{ label: string; patch: Record<string, any> }> = [
        { label: 'empty organizationId', patch: { organizationId: '', userId: OWNER_ID } },
        { label: 'whitespace organizationId', patch: { organizationId: '   ', userId: OWNER_ID } },
        { label: 'empty orgId', patch: { orgId: '', userId: OWNER_ID } },
        { label: 'whitespace orgId', patch: { orgId: '  \t ', userId: OWNER_ID } },
        { label: 'empty userId', patch: { organizationId: ORG_ID, userId: '' } },
        { label: 'whitespace userId', patch: { organizationId: ORG_ID, userId: '   ' } },
        { label: 'non-string organizationId', patch: { organizationId: 12345, userId: OWNER_ID } },
      ];
      for (let idx = 0; idx < malformedTenantPayloads.length; idx++) {
        const { label, patch } = malformedTenantPayloads[idx];
        await clearCollections(db, collectionsToClear);
        const recId = `rec_id_malformed_tenant_${idx}`;
        await seedFrozenRecording(db, recId);
        await db.collection('meetingSessions').doc(`ms_malformed_tenant_${idx}`).set({
          id: `ms_malformed_tenant_${idx}`,
          provider: 'zoom',
          externalMeetingId: `zm_mal_${idx}`,
          title: `Malformed ${label}`,
          recordingId: recId,
          participants: [],
          ...patch,
        });
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['meeting_sessions'],
              autoSeal: true,
            }),
          (err: any) => err instanceof PurgeManifestError && err.code === 'MALFORMED_MANIFEST',
          `Expected MALFORMED_MANIFEST for ${label}`
        );
      }

      console.log('  PASS: 5. All GAP-04 identity validation closure cases (5.1-5.18) passed');
    }

    console.log('\nALL GAP-04 EMULATOR TESTS PASSED!');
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
  console.error('Test failed:', err);
  process.exit(1);
});
