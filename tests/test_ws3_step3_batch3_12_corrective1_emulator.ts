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
import { freezeRecordingLifecycleForDeletion, RECORDING_PURGE_GUARDS_COLLECTION } from '../lib/recordingLifecycleService.js';
import {
  initializeDurablePurgeExecution,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
} from '../lib/recordingPurgeExecutionService.js';
import {
  assertGcsDeletePreconditionContract,
  buildRecordingPurgeManifestInventory,
  isValidGcsGenerationString,
  isValidPurgeManifestEntry,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  verifyDurableManifestPagesAndChecksum,
} from '../lib/recordingPurgeManifestService.js';
import { evaluateOperationRecoveryContract } from '../lib/recordingPurgeCleanupService.js';
import {
  placeLegalHoldTransactionally,
  RetentionGovernanceError,
} from '../lib/retentionPolicyService.js';
import type { RetentionActorContext } from '../lib/retentionPolicyService.js';
import type { PurgeManifestEntry } from '../types.js';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'org_b312_c1_test';
const OWNER_ID = 'user_b312_c1_owner';
const ADMIN_ID = 'user_b312_c1_admin';
const BUCKET_NAME = 'test-b312-c1-bucket';

const adminActor: RetentionActorContext = {
  uid: ADMIN_ID,
  orgId: ORG_ID,
  orgRole: 'org_admin',
};

function createMockGcsBucket(
  files: Array<{ path: string; generation?: string | null; omitMetadata?: boolean }>,
  bucketName: string = BUCKET_NAME
) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const sortedPaths = files.map((f) => f.path).sort();
  return {
    name: bucketName,
    file: (p: string) => ({
      exists: async () => [byPath.has(p)],
      getMetadata: async () => {
        const item = byPath.get(p);
        if (!item) throw new Error(`404 Not Found: ${p}`);
        if (item.omitMetadata) return [{}];
        return [{ generation: item.generation ?? undefined }];
      },
    }),
    getFiles: async (qOpts: { prefix: string; maxResults?: number; pageToken?: string }) => {
      const matching = sortedPaths.filter((p) => p.startsWith(qOpts.prefix));
      const startIdx = qOpts.pageToken ? Number(qOpts.pageToken) : 0;
      const max = qOpts.maxResults ?? 100;
      const slice = matching.slice(startIdx, startIdx + max).map((name) => {
        const item = byPath.get(name)!;
        if (item.omitMetadata) {
          return { name };
        }
        return {
          name,
          metadata: item.generation !== undefined ? { generation: item.generation } : {},
        };
      });
      const nextIdx = startIdx + slice.length;
      const nextQuery = nextIdx < matching.length ? { pageToken: String(nextIdx) } : undefined;
      return [slice, nextQuery];
    },
  };
}

async function seedFrozenRecording(
  db: any,
  recordingId: string,
  opts?: { projectId?: string; storagePath?: string }
): Promise<{ lifecycleId: string; executionId: string }> {
  const lifecycleId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.collection('recordings').doc(recordingId).set({
    id: recordingId,
    userId: OWNER_ID,
    organizationId: ORG_ID,
    projectId: opts?.projectId ?? 'proj_b312_c1',
    lifecycleId,
    purgeState: 'none',
    contentHash: '3'.repeat(64),
    storagePath: opts?.storagePath ?? `orgs/${ORG_ID}/recordings/${recordingId}/audio.mp3`,
    createdAt: now,
    updatedAt: now,
  });
  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId,
    actorId: ADMIN_ID,
  });
  const exec = await initializeDurablePurgeExecution({
    db,
    recordingId,
    actor: adminActor,
    authorizedMode: 'manual',
  });
  return { lifecycleId, executionId: exec.execution.executionId };
}

async function runTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Missing cached Firestore Emulator JAR at ${DEFAULT_JAR_PATH}`);
  }

  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;

  console.log('Starting local Firestore Emulator for Batch 3.12 Corrective Pass 1...');
  const emu = await startLocalEmulator();
  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
  process.env.GOOGLE_CLOUD_PROJECT = DEMO_PROJECT_ID;
  process.env.GCLOUD_PROJECT = DEMO_PROJECT_ID;
  resetFirebaseAdminInstancesForTesting();
  if (admin.apps.length === 0) {
    admin.initializeApp({ projectId: DEMO_PROJECT_ID });
  }
  const db = admin.firestore();

  try {
    // =========================================================================
    // 1. PROJECT ACTIVITIES (C1) — IMMUTABLE PRESERVATION EVIDENCE & TAMPERING
    // =========================================================================
    console.log('\n[1] Testing Project Activities (C1) Immutable Preservation Evidence...');
    {
      const recId = 'rec_c1_evidence';
      await seedFrozenRecording(db, recId, { projectId: 'proj_c1_ev' });
      const createdAt = '2026-12-01T10:15:30.000Z';
      const origDoc = {
        id: 'act_ev_1',
        projectId: 'proj_c1_ev',
        organizationId: ORG_ID,
        userId: 'user_alice',
        userEmail: 'alice@example.com',
        userName: 'Alice',
        actionType: 'comment_added',
        description: `Alice commented on recording ${recId} ("Board Sync")`,
        commentId: 'comment_99',
        decisionId: 'dec_88',
        timestamp: createdAt,
        metadata: {
          source: 'web',
          priority: 2,
          tags: ['q4', 'board'],
        },
        recordingId: recId,
        createdAt,
      };
      await db.collection('projectActivities').doc('act_ev_1').set(origDoc);

      const bucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, generation: '1700000001000001' },
      ]);

      const built = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: adminActor,
        autoSeal: true,
      });
      assert.equal(built.sealed, true);
      assert.equal(built.manifest.purgeEligible, true);

      const pagesSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .where('category', '==', 'project_activities')
        .get();
      const entry = pagesSnap.docs[0].data().entries[0] as PurgeManifestEntry;

      assert.equal(entry.preservationEvidence?.kind, 'project_activity');
      assert.equal(entry.preservationEvidence?.resourcePath, 'projectActivities/act_ev_1');
      assert.equal(entry.preservationEvidence?.description, origDoc.description);
      assert.equal(entry.preservationEvidence?.commentId, 'comment_99');
      assert.equal(entry.preservationEvidence?.projectId, 'proj_c1_ev');
      assert.equal(entry.preservationEvidence?.userId, 'user_alice');
      assert.equal(entry.preservationEvidence?.actionType, 'comment_added');
      assert.equal(entry.preservationEvidence?.createdAt, createdAt);
      assert.deepEqual(entry.preservationEvidence?.preservedFields.metadata, origDoc.metadata);
      assert.equal(entry.preservationEvidence?.preservedFields.decisionId, 'dec_88');
      assert.equal(entry.preservationEvidence?.preservedFields.timestamp, createdAt);
      assert.equal('recordingId' in (entry.preservationEvidence?.preservedFields ?? {}), false);

      // Valid detached post-operation state passes
      const detachedDoc = {
        ...origDoc,
        recordingId: null,
        recordingPurged: true,
      };
      assert.equal(
        evaluateOperationRecoveryContract({ entry, exists: true, data: detachedDoc }).verified,
        true
      );

      // Negative cases
      const c1Mutations: Array<{ label: string; data: Record<string, any> }> = [
        { label: 'changed description', data: { ...detachedDoc, description: 'Alice commented on [REDACTED]' } },
        { label: 'removed commentId', data: { ...detachedDoc, commentId: null } },
        { label: 'altered commentId', data: { ...detachedDoc, commentId: 'comment_other' } },
        { label: 'altered projectId', data: { ...detachedDoc, projectId: 'proj_other' } },
        { label: 'altered userId', data: { ...detachedDoc, userId: 'user_bob' } },
        { label: 'altered actionType', data: { ...detachedDoc, actionType: 'upload_file' } },
        { label: 'altered createdAt', data: { ...detachedDoc, createdAt: '2026-12-02T00:00:00.000Z' } },
        { label: 'replaced document id', data: { ...detachedDoc, id: 'act_other_doc' } },
        { label: 'removed unrelated decisionId', data: (() => { const { decisionId: _, ...rest } = detachedDoc; return rest; })() },
        { label: 'removed unrelated metadata', data: (() => { const { metadata: _, ...rest } = detachedDoc; return rest; })() },
        { label: 'changed unrelated metadata.priority', data: { ...detachedDoc, metadata: { ...origDoc.metadata, priority: 99 } } },
        { label: 'changed unrelated decisionId', data: { ...detachedDoc, decisionId: 'dec_other' } },
        { label: 'added unexpected top-level audit field', data: { ...detachedDoc, unexpectedAuditFlag: true } },
        { label: 'added unexpected nested metadata field', data: { ...detachedDoc, metadata: { ...origDoc.metadata, injected: 'bad' } } },
      ];
      for (const m of c1Mutations) {
        assert.equal(
          evaluateOperationRecoveryContract({ entry, exists: true, data: m.data }).verified,
          false,
          `project_activities must fail on ${m.label}`
        );
      }

      // Resource path mismatch on evidence fails closed
      if (entry.preservationEvidence?.kind === 'project_activity') {
        const mismatchedPathEntry: PurgeManifestEntry = {
          ...entry,
          preservationEvidence: {
            ...entry.preservationEvidence,
            resourcePath: 'projectActivities/act_other',
          },
        };
        assert.equal(isValidPurgeManifestEntry(mismatchedPathEntry), false);
        assert.equal(
          evaluateOperationRecoveryContract({ entry: mismatchedPathEntry, exists: true, data: detachedDoc }).verified,
          false
        );
      }

      // Missing preservationEvidence fails closed
      const entryWithoutEvidence: PurgeManifestEntry = { ...entry, preservationEvidence: undefined };
      assert.equal(isValidPurgeManifestEntry(entryWithoutEvidence), false);
      assert.equal(
        evaluateOperationRecoveryContract({ entry: entryWithoutEvidence, exists: true, data: detachedDoc }).verified,
        false
      );

      // Tampering with preservationEvidence after sealing fails checksum verification
      const pageDoc = pagesSnap.docs[0];
      const tampered = pageDoc.data().entries.map((e: PurgeManifestEntry) => ({
        ...e,
        preservationEvidence: e.preservationEvidence
          ? { ...e.preservationEvidence, description: 'Tampered description' }
          : undefined,
      }));
      await pageDoc.ref.update({ entries: tampered });
      await assert.rejects(
        () => verifyDurableManifestPagesAndChecksum({ db, manifest: built.manifest }),
        (err: any) => err?.code === 'CHECKSUM_MISMATCH'
      );
      console.log('  PASS: 1. Project activities (C1) immutable evidence, negative matrix, and tamper detection verified');
    }

    // =========================================================================
    // 2. MEETING SESSIONS — PARTICIPANT PII IMMUTABLE EVIDENCE
    // =========================================================================
    console.log('\n[2] Testing Meeting Sessions Immutable Participant PII Evidence...');
    {
      const recId = 'rec_ms_evidence';
      await seedFrozenRecording(db, recId, { projectId: 'proj_ms_ev' });
      const origMs = {
        id: 'ms_ev_1',
        provider: 'zoom',
        externalMeetingId: 'zm_ms_1',
        title: 'Architecture Review',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        provenanceManifestId: 'mpm_ev_1',
        recordingId: recId,
        recordingStoragePath: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`,
        transcriptId: 'tr_ms_1',
        participants: [
          {
            id: 'p_1',
            externalUserId: 'zoom_ext_1',
            name: 'Alice Host',
            email: 'alice@example.com',
            role: 'host',
          },
          {
            id: 'p_2',
            externalUserId: 'zoom_ext_2',
            name: 'Bob Guest',
            email: 'bob@example.com',
            role: 'participant',
          },
        ],
        participantEmails: ['alice@example.com', 'bob@example.com'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await db.collection('meetingSessions').doc('ms_ev_1').set(origMs);

      const bucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, generation: '1700000001000002' },
      ]);
      const built = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['meeting_sessions', 'audio_storage_objects'],
        autoSeal: true,
      });
      assert.equal(built.sealed, true);
      assert.equal(built.manifest.purgeEligible, true);

      const pagesSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .where('category', '==', 'meeting_sessions')
        .get();
      const entry = pagesSnap.docs[0].data().entries[0] as PurgeManifestEntry;

      const detachedMs = {
        ...origMs,
        recordingId: null,
        recordingStoragePath: null,
        transcriptId: null,
        recordingPurged: true,
      };
      assert.equal(
        evaluateOperationRecoveryContract({ entry, exists: true, data: detachedMs }).verified,
        true
      );

      const msMutations: Array<{ label: string; data: Record<string, any> }> = [
        { label: 'removed participants', data: { ...detachedMs, participants: [] } },
        { label: 'removed participantEmails', data: { ...detachedMs, participantEmails: [] } },
        {
          label: 'altered participant name',
          data: {
            ...detachedMs,
            participants: [
              { ...origMs.participants[0], name: 'Redacted User' },
              origMs.participants[1],
            ],
          },
        },
        {
          label: 'altered participant email',
          data: {
            ...detachedMs,
            participants: [
              { ...origMs.participants[0], email: 'other@example.com' },
              origMs.participants[1],
            ],
          },
        },
        {
          label: 'altered externalUserId',
          data: {
            ...detachedMs,
            participants: [
              { ...origMs.participants[0], externalUserId: 'zoom_other' },
              origMs.participants[1],
            ],
          },
        },
        { label: 'altered participantEmails list', data: { ...detachedMs, participantEmails: ['alice@example.com'] } },
      ];
      for (const m of msMutations) {
        assert.equal(
          evaluateOperationRecoveryContract({ entry, exists: true, data: m.data }).verified,
          false,
          `meeting_sessions must fail on ${m.label}`
        );
      }

      const missingEvEntry: PurgeManifestEntry = { ...entry, preservationEvidence: null };
      assert.equal(isValidPurgeManifestEntry(missingEvEntry), false);
      assert.equal(
        evaluateOperationRecoveryContract({ entry: missingEvEntry, exists: true, data: detachedMs }).verified,
        false
      );
      console.log('  PASS: 2. Meeting sessions immutable participant PII verification and negative matrix passed');
    }

    // =========================================================================
    // 3. MEETING PROVENANCE MANIFESTS — PARTICIPANT PII + URI REDACTION
    // =========================================================================
    console.log('\n[3] Testing Meeting Provenance Manifests Immutable Evidence...');
    {
      const recId = 'rec_mpm_evidence';
      const { lifecycleId } = await seedFrozenRecording(db, recId, { projectId: 'proj_mpm_ev' });
      const origMpm = {
        id: 'mpm_ev_1',
        manifestId: 'mpm_ev_1',
        meetingSessionId: 'ms_mpm_1',
        provider: 'google_meet',
        externalMeetingId: 'gm_123',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: recId,
        recordingLifecycleId: lifecycleId,
        rawArtifacts: [
          { artifactId: 'a1', type: 'recording', uri: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3` },
        ],
        participants: [
          { id: 'gp_1', externalUserId: 'g_u1', name: 'Carol', email: 'carol@example.com', role: 'organizer' },
        ],
        participantEmails: ['carol@example.com'],
      };
      await db.collection('meetingSessions').doc('ms_mpm_1').set({
        id: 'ms_mpm_1',
        provider: 'google_meet',
        externalMeetingId: 'gm_123',
        title: 'Product Sync',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: recId,
        participants: origMpm.participants,
        participantEmails: origMpm.participantEmails,
      });
      await db.collection('meetingProvenanceManifests').doc('mpm_ev_1').set(origMpm);

      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['meeting_provenance_manifests'],
        autoSeal: true,
      });
      const pagesSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .where('category', '==', 'meeting_provenance_manifests')
        .get();
      const entry = pagesSnap.docs[0].data().entries[0] as PurgeManifestEntry;

      const validTombstone = {
        ...origMpm,
        recordingId: null,
        recordingLifecycleId: null,
        recordingPurged: true,
        rawArtifacts: [{ artifactId: 'a1', type: 'recording', uri: '[REDACTED]' }],
      };
      assert.equal(
        evaluateOperationRecoveryContract({ entry, exists: true, data: validTombstone }).verified,
        true
      );

      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...validTombstone, participants: [] },
        }).verified,
        false
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...validTombstone, participantEmails: [] },
        }).verified,
        false
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: {
            ...validTombstone,
            rawArtifacts: [{ artifactId: 'a1', type: 'recording', uri: 'gs://bucket/raw.mp3' }],
          },
        }).verified,
        false
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, preservationEvidence: undefined },
          exists: true,
          data: validTombstone,
        }).verified,
        false
      );
      console.log('  PASS: 3. Meeting provenance manifests participant PII & URI redaction verified');
    }

    // =========================================================================
    // 4. ZOOM IMPORT JOBS — HOST IDENTITY IMMUTABLE EVIDENCE
    // =========================================================================
    console.log('\n[4] Testing Zoom Import Jobs Host Identity Immutable Evidence...');
    {
      const recId = 'rec_zoom_evidence';
      await seedFrozenRecording(db, recId, { projectId: 'proj_zoom_ev' });
      const origJob = {
        id: 'zjob_ev_1',
        meetingSessionId: 'ms_zoom_1',
        externalMeetingId: 'zm_job_99',
        fileId: 'zf_99',
        status: 'completed',
        userId: OWNER_ID,
        organizationId: ORG_ID,
        recordingId: recId,
        storagePath: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`,
        downloadUrl: 'https://zoom.us/rec/download/secret',
        metadata: {
          hostEmail: 'zoom.host@example.com',
          hostId: 'z_host_42',
          unrelatedField: 'can_change_if_not_host',
        },
      };
      await db.collection('zoom_import_jobs').doc('zjob_ev_1').set(origJob);

      const built = await buildRecordingPurgeManifestInventory({
        db,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['zoom_import_jobs'],
        autoSeal: true,
      });
      const pagesSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .where('category', '==', 'zoom_import_jobs')
        .get();
      const entry = pagesSnap.docs[0].data().entries[0] as PurgeManifestEntry;

      const validZoomTombstone = {
        ...origJob,
        recordingId: null,
        storagePath: null,
        downloadUrl: null,
        recordingPurged: true,
      };
      assert.equal(
        evaluateOperationRecoveryContract({ entry, exists: true, data: validZoomTombstone }).verified,
        true
      );

      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...validZoomTombstone, metadata: { hostId: 'z_host_42' } },
        }).verified,
        false
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...validZoomTombstone, metadata: { hostEmail: 'tampered@example.com', hostId: 'z_host_42' } },
        }).verified,
        false
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry,
          exists: true,
          data: { ...validZoomTombstone, metadata: { hostEmail: 'zoom.host@example.com', hostId: 'wrong_host' } },
        }).verified,
        false
      );
      assert.equal(
        evaluateOperationRecoveryContract({
          entry: { ...entry, preservationEvidence: undefined },
          exists: true,
          data: validZoomTombstone,
        }).verified,
        false
      );
      console.log('  PASS: 4. Zoom host identity preservation & negative tests passed');
    }

    // =========================================================================
    // 5. MANDATORY GCS GENERATION EVIDENCE (CANNOT BYPASS BY OMITTING FLAG)
    // =========================================================================
    console.log('\n[5] Testing Mandatory GCS Generation Evidence...');
    {
      // 5a. Omitting requireGcsGeneration still captures & enforces generation
      const recValid = 'rec_gcs_mand_valid';
      await seedFrozenRecording(db, recValid);
      const validBucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recValid}/audio.mp3`, generation: '1700000009999999' },
      ]);
      const validBuilt = await buildRecordingPurgeManifestInventory({
        db,
        bucket: validBucket,
        recordingId: recValid,
        actor: adminActor,
        requiredCategories: ['audio_storage_objects'],
        autoSeal: true,
        // Intentionally omit requireGcsGeneration!
      });
      assert.equal(validBuilt.sealed, true);
      assert.equal(validBuilt.manifest.purgeEligible, true);
      const gcsPages = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(validBuilt.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .get();
      const gcsEntry = gcsPages.docs[0].data().entries[0] as PurgeManifestEntry;
      assert.deepEqual(
        assertGcsDeletePreconditionContract({
          entry: gcsEntry,
          bucketName: BUCKET_NAME,
          objectPath: `orgs/${ORG_ID}/recordings/${recValid}/audio.mp3`,
        }),
        { ifGenerationMatch: '1700000009999999' }
      );

      // 5b. Missing generation fails EVEN WHEN requireGcsGeneration is omitted or false
      const recMissing = 'rec_gcs_mand_missing';
      await seedFrozenRecording(db, recMissing);
      const missingGenBucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recMissing}/audio.mp3`, omitMetadata: true },
      ]);
      for (const flagVal of [undefined, false] as const) {
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              bucket: missingGenBucket,
              recordingId: recMissing,
              actor: adminActor,
              requiredCategories: ['audio_storage_objects'],
              ...(flagVal !== undefined ? { requireGcsGeneration: flagVal } : {}),
            }),
          (err: any) => err?.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
        );
      }

      // 5c. Malformed, zero, negative, and non-decimal generations fail
      for (const badGen of ['0', '-5', 'abc', '12.34', '']) {
        assert.equal(isValidGcsGenerationString(badGen), false);
        const recBad = `rec_gcs_bad_${badGen.replace(/[^a-z0-9]/gi, 'x') || 'empty'}`;
        await seedFrozenRecording(db, recBad);
        const badBucket = createMockGcsBucket([
          { path: `orgs/${ORG_ID}/recordings/${recBad}/audio.mp3`, generation: badGen },
        ]);
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db,
              bucket: badBucket,
              recordingId: recBad,
              actor: adminActor,
              requiredCategories: ['audio_storage_objects'],
            }),
          (err: any) => err?.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
        );
      }

      // 5d. Missing bucket name fails closed
      const recNoBucket = 'rec_gcs_no_bucket';
      await seedFrozenRecording(db, recNoBucket);
      const noNameBucket = createMockGcsBucket(
        [{ path: `orgs/${ORG_ID}/recordings/${recNoBucket}/audio.mp3`, generation: '1700000000000555' }],
        ''
      );
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            bucket: noNameBucket,
            recordingId: recNoBucket,
            actor: adminActor,
            requiredCategories: ['audio_storage_objects'],
          }),
        (err: any) => err?.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
      );

      // 5e. Bucket/path mismatch & missing metadata fail isValidPurgeManifestEntry
      assert.equal(isValidPurgeManifestEntry({ ...gcsEntry, gcsGeneration: undefined }), false);
      assert.equal(
        isValidPurgeManifestEntry({ ...gcsEntry, metadata: { gcsBucket: BUCKET_NAME } }),
        false
      );
      assert.equal(
        isValidPurgeManifestEntry({ ...gcsEntry, resourceId: 'other/path' }),
        false
      );

      // 5f. Sealed bucket/path/generation tampering fails checksum verification
      const pageDoc = gcsPages.docs[0];
      await pageDoc.ref.update({
        entries: pageDoc.data().entries.map((e: PurgeManifestEntry) => ({
          ...e,
          collectionOrBucket: 'tampered-bucket',
          metadata: { ...(e.metadata ?? {}), gcsBucket: 'tampered-bucket' },
        })),
      });
      await assert.rejects(
        () => verifyDurableManifestPagesAndChecksum({ db, manifest: validBuilt.manifest }),
        (err: any) => err?.code === 'CHECKSUM_MISMATCH'
      );

      // 5g. Empty GCS inventory remains a valid empty case
      const recEmptyGcs = 'rec_gcs_empty_ok';
      await seedFrozenRecording(db, recEmptyGcs);
      const emptyBucket = createMockGcsBucket([]);
      const emptyBuilt = await buildRecordingPurgeManifestInventory({
        db,
        bucket: emptyBucket,
        recordingId: recEmptyGcs,
        actor: adminActor,
        requiredCategories: ['audio_storage_objects'],
        autoSeal: true,
      });
      assert.equal(emptyBuilt.sealed, true);
      assert.equal(emptyBuilt.manifest.purgeEligible, true);
      assert.equal(emptyBuilt.manifest.categoryCounts.audio_storage_objects, 0);
      console.log('  PASS: 5. Mandatory GCS generation evidence & all negative checks verified');
    }

    // =========================================================================
    // 6. DESIGN A COMMIT-LOCK & NO-DESTRUCTION INVARIANTS
    // =========================================================================
    console.log('\n[6] Verifying Design A Commit-Lock & No-Destruction Invariants...');
    {
      const recId = 'rec_b312_c1_design_a';
      const { lifecycleId, executionId } = await seedFrozenRecording(db, recId);
      const bucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, generation: '1700000000000777' },
      ]);
      const built = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: adminActor,
        autoSeal: true,
      });
      assert.equal(built.manifest.purgeEligible, true);

      // Simulate an already-committed lock (isolated fixture; no transition to purging/purged)
      await db.collection('recordingPurgeCommitLocks').doc(recId).set({
        recordingId: recId,
        lifecycleId,
        lastHoldGeneration: 1,
        committedExecutionId: executionId,
        committedExecutionGeneration: 2,
        committedAt: new Date().toISOString(),
        lockVersion: 2,
        updatedAt: new Date().toISOString(),
      });

      // Post-commit legal hold must still reject with PURGE_ALREADY_COMMITTED
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recId,
            expectedLifecycleId: lifecycleId,
            actor: adminActor,
            reason: 'Late legal hold',
          }),
        (err: any) => err instanceof RetentionGovernanceError && err.code === 'PURGE_ALREADY_COMMITTED'
      );

      // Confirm no transition to purging/purged occurred
      const guardSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get();
      const execSnap = await db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get();
      assert.equal(guardSnap.data().status, 'frozen');
      assert.notEqual(execSnap.data().state, 'purging');
      assert.notEqual(execSnap.data().state, 'purged');
      console.log('  PASS: 6. Design A commit-lock & non-destructive invariants preserved');
    }

    console.log('\nALL BATCH 3.12 CORRECTIVE PASS 1 EMULATOR TESTS PASSED!');
  } finally {
    try {
      await admin.app().delete();
    } catch {
      // ignore
    }
    emu.process.kill();
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Batch 3.12 Corrective Pass 1 test failed:', err);
  process.exit(1);
});
