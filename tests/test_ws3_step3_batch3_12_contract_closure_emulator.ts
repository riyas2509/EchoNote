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
} from '../lib/recordingLifecycleService.js';
import {
  initializeDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.js';
import {
  assertGcsDeletePreconditionContract,
  buildRecordingPurgeManifestInventory,
  DEFAULT_REQUIRED_MANIFEST_CATEGORIES,
  isValidGcsGenerationString,
  isValidPurgeManifestEntry,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
  VALID_REDACT_DETACH_MODES_BY_CATEGORY,
  verifyDurableManifestPagesAndChecksum,
} from '../lib/recordingPurgeManifestService.js';
import {
  evaluateOperationRecoveryContract,
} from '../lib/recordingPurgeCleanupService.js';
import {
  placeLegalHoldTransactionally,
  releaseLegalHoldTransactionally,
  RetentionGovernanceError,
} from '../lib/retentionPolicyService.js';
import type { RetentionActorContext } from '../lib/retentionPolicyService.js';
import type { PurgeManifestEntry, PurgeManifestResourceCategory } from '../types.js';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'org_b312_test';
const OWNER_ID = 'user_b312_owner';
const ADMIN_ID = 'user_b312_admin';
const BUCKET_NAME = 'test-b312-bucket';

const adminActor: RetentionActorContext = {
  uid: ADMIN_ID,
  orgId: ORG_ID,
  orgRole: 'org_admin',
};

function createMockGcsBucket(
  files: Array<{ path: string; generation?: string | null; omitMetadata?: boolean }>
) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const sortedPaths = files.map((f) => f.path).sort();
  return {
    name: BUCKET_NAME,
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

function makeManifestEntry(
  overrides: Partial<PurgeManifestEntry> & {
    category: PurgeManifestResourceCategory;
    action: PurgeManifestEntry['action'];
  }
): PurgeManifestEntry {
  return {
    entryKey: `${overrides.category}:${overrides.storageSystem ?? 'firestore'}:${overrides.resourcePath ?? 'col/doc1'}`,
    storageSystem: 'firestore',
    collectionOrBucket: 'col',
    resourceId: 'doc1',
    resourcePath: 'col/doc1',
    lifecycleId: crypto.randomUUID(),
    lifecycleVerification: 'direct_match',
    ownerUserId: OWNER_ID,
    organizationId: ORG_ID,
    ...overrides,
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
    projectId: opts?.projectId ?? 'proj_b312',
    lifecycleId,
    purgeState: 'none',
    contentHash: '1'.repeat(64),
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

  console.log('Starting local Firestore Emulator for Batch 3.12 verification...');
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
    // 1. PROJECT ACTIVITIES (OPTION C1) — MANIFEST DISCOVERY & SEALING
    // =========================================================================
    console.log('\n[1] Testing Project Activities Manifest Integration (Option C1)...');

    // 1a. Unresolved baseline cleared & category registered
    assert.deepEqual([...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES], []);
    assert.ok(DEFAULT_REQUIRED_MANIFEST_CATEGORIES.includes('project_activities'));
    assert.equal(
      VALID_REDACT_DETACH_MODES_BY_CATEGORY.project_activities,
      'project_activity_recording_ref_detach'
    );

    // 1b. Multi-page discovery + no free-text matching
    {
      const recId = 'rec_b312_act_multi';
      await seedFrozenRecording(db, recId, { projectId: 'proj_b312_1' });
      const now = new Date().toISOString();

      // 3 structured matches across 2 pages (pageSize: 2)
      for (let i = 1; i <= 3; i++) {
        await db.collection('projectActivities').doc(`act_match_${i}`).set({
          projectId: 'proj_b312_1',
          organizationId: ORG_ID,
          userId: 'user_commenter_1',
          userEmail: 'commenter@example.com',
          userName: 'Commenter',
          actionType: 'comment_added',
          description: `Commenter added a comment on recording "My Call ${recId}"`,
          recordingId: recId,
          commentId: `c_${i}`,
          createdAt: now,
        });
      }
      // Free-text mention WITHOUT structured recordingId — MUST NOT be discovered
      await db.collection('projectActivities').doc('act_freetext_only').set({
        projectId: 'proj_b312_1',
        organizationId: ORG_ID,
        userId: 'user_commenter_1',
        actionType: 'meeting_note',
        description: `Discussed recording ${recId} in standup`,
        createdAt: now,
      });

      const bucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, generation: '1700000000000001' },
      ]);
      const built = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: adminActor,
        pageSize: 2,
        autoSeal: true,
        requireGcsGeneration: true,
      });

      assert.equal(built.sealed, true);
      assert.equal(built.manifest.purgeEligible, true);
      assert.deepEqual(built.manifest.unresolvedCategories, []);
      assert.equal(built.manifest.categoryCounts.project_activities, 3);
      assert.equal(built.manifest.categoryCounts.audio_storage_objects, 1);

      const pagesSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .where('category', '==', 'project_activities')
        .get();
      const actEntries = pagesSnap.docs.flatMap((d) => d.data().entries as PurgeManifestEntry[]);
      assert.equal(actEntries.length, 3);
      for (const e of actEntries) {
        assert.equal(e.action, 'redact_and_detach');
        assert.equal(e.metadata?.detachMode, 'project_activity_recording_ref_detach');
      }
      assert.ok(!actEntries.some((e) => e.resourceId === 'act_freetext_only'));
      console.log('  PASS: 1a-1b. Multi-page projectActivities discovery, sealing, and no free-text matching');
    }

    // 1c. No-match case seals with purgeEligible: true
    {
      const recId = 'rec_b312_act_none';
      await seedFrozenRecording(db, recId, { projectId: 'proj_b312_none' });
      const bucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, generation: '1700000000000002' },
      ]);
      const built = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: adminActor,
        autoSeal: true,
        requireGcsGeneration: true,
      });
      assert.equal(built.sealed, true);
      assert.equal(built.manifest.purgeEligible, true);
      assert.equal(built.manifest.categoryCounts.project_activities, 0);
      console.log('  PASS: 1c. No-match projectActivities seals cleanly with purgeEligible=true');
    }

    // 1d. Fail-closed negative cases: missing identity, project mismatch, malformed schema, inaccessible query
    {
      const runFailCase = async (
        suffix: string,
        activityDoc: Record<string, any> | null,
        expectedCode: string,
        useBrokenDb = false
      ) => {
        const recId = `rec_b312_act_fail_${suffix}`;
        await seedFrozenRecording(db, recId, { projectId: 'proj_b312_expected' });
        if (activityDoc) {
          await db.collection('projectActivities').doc(`act_fail_${suffix}`).set({
            ...activityDoc,
            recordingId: recId,
          });
        }
        const targetDb = useBrokenDb
          ? {
              collection: (name: string) =>
                name === 'projectActivities'
                  ? { where: () => ({ orderBy: () => ({ limit: () => ({ get: async () => { throw new Error('Permission denied'); } }) }) }) }
                  : db.collection(name),
              collectionGroup: (name: string) => db.collectionGroup(name),
              runTransaction: (fn: any) => db.runTransaction(fn),
            }
          : db;
        await assert.rejects(
          () =>
            buildRecordingPurgeManifestInventory({
              db: targetDb,
              recordingId: recId,
              actor: adminActor,
              requiredCategories: ['project_activities'],
            }),
          (err: any) => err?.code === expectedCode
        );
      };

      await runFailCase(
        'missing_proj',
        { organizationId: ORG_ID, userId: 'u1', actionType: 'comment_added', description: 'hi' },
        'MALFORMED_MANIFEST'
      );
      await runFailCase(
        'proj_mismatch',
        { projectId: 'proj_OTHER', organizationId: ORG_ID, userId: 'u1', actionType: 'comment_added', description: 'hi' },
        'TENANT_MISMATCH'
      );
      await runFailCase(
        'org_mismatch',
        { projectId: 'proj_b312_expected', organizationId: 'org_OTHER', userId: 'u1', actionType: 'comment_added', description: 'hi' },
        'TENANT_MISMATCH'
      );
      await runFailCase(
        'bad_desc',
        { projectId: 'proj_b312_expected', organizationId: ORG_ID, userId: 'u1', actionType: 'comment_added', description: 12345 },
        'MALFORMED_MANIFEST'
      );
      await runFailCase('inaccessible', null, 'RESOURCE_CATEGORY_INACCESSIBLE', true);
      console.log('  PASS: 1d. Fail-closed projectActivities negative cases verified');
    }

    // =========================================================================
    // 2. RECOVERY CONTRACT MATRIX & PARTICIPANT PII PRESERVATION
    // =========================================================================
    console.log('\n[2] Testing All redact_and_detach Recovery Contracts & Participant PII...');

    const recoveryCases: Array<{
      label: string;
      entry: PurgeManifestEntry;
      validData: Record<string, any>;
      invalidMutations: Array<{ desc: string; data: Record<string, any> }>;
    }> = [
      {
        label: 'upload_sessions (duplicate_linked_session_detach)',
        entry: makeManifestEntry({
          category: 'upload_sessions',
          action: 'redact_and_detach',
          resourcePath: 'uploadSessions/sess_1',
          metadata: { detachMode: 'duplicate_linked_session_detach' },
        }),
        validData: {
          id: 'sess_1',
          userId: OWNER_ID,
          status: 'completed',
          linkedCanonicalRecordingId: null,
          recordingId: null,
          recordingPurged: true,
        },
        invalidMutations: [
          { desc: 'surviving linkedCanonicalRecordingId', data: { userId: OWNER_ID, status: 'completed', linkedCanonicalRecordingId: 'rec_1', recordingPurged: true } },
          { desc: 'missing tombstone', data: { userId: OWNER_ID, status: 'completed', linkedCanonicalRecordingId: null } },
          { desc: 'missing userId', data: { status: 'completed', linkedCanonicalRecordingId: null, recordingPurged: true } },
        ],
      },
      {
        label: 'upload_idempotency_index (idempotency_tombstone)',
        entry: makeManifestEntry({
          category: 'upload_idempotency_index',
          action: 'redact_and_detach',
          resourcePath: 'uploadIdempotencyIndex/idx_1',
          metadata: { detachMode: 'idempotency_tombstone' },
        }),
        validData: {
          actorScopeKey: 'org:org_1',
          idempotencyKey: 'k_1',
          sessionId: null,
          recordingId: null,
          linkedCanonicalRecordingId: null,
          tombstoneState: 'purged_recording',
          purgedRecordingId: 'rec_1',
        },
        invalidMutations: [
          { desc: 'only recordingPurged=true without tombstoneState', data: { actorScopeKey: 'org:org_1', idempotencyKey: 'k_1', sessionId: null, recordingPurged: true } },
          { desc: 'surviving sessionId', data: { actorScopeKey: 'org:org_1', idempotencyKey: 'k_1', sessionId: 'sess_1', tombstoneState: 'purged_recording', purgedRecordingId: 'rec_1' } },
          { desc: 'missing purgedRecordingId', data: { actorScopeKey: 'org:org_1', idempotencyKey: 'k_1', sessionId: null, tombstoneState: 'purged_recording' } },
        ],
      },
      {
        label: 'zoom_import_jobs (zoom_job_tombstone + hostEmail PII preserved)',
        entry: makeManifestEntry({
          category: 'zoom_import_jobs',
          action: 'redact_and_detach',
          resourcePath: 'zoom_import_jobs/job_1',
          metadata: { detachMode: 'zoom_job_tombstone' },
          preservationEvidence: {
            kind: 'zoom_import_job',
            externalMeetingId: 'zm_123',
            fileId: 'zf_456',
            meetingSessionId: null,
            userId: null,
            organizationId: null,
            hostEmail: 'host@example.com',
            hostId: null,
          },
        }),
        validData: {
          status: 'completed',
          recordingPurged: true,
          recordingId: null,
          storagePath: null,
          downloadUrl: null,
          externalMeetingId: 'zm_123',
          fileId: 'zf_456',
          metadata: { hostEmail: 'host@example.com' },
        },
        invalidMutations: [
          { desc: 'wrong status', data: { status: 'failed', recordingPurged: true, externalMeetingId: 'zm_123', fileId: 'zf_456' } },
          { desc: 'surviving storagePath', data: { status: 'completed', recordingPurged: true, storagePath: 'orgs/o/recordings/r/a.mp3', externalMeetingId: 'zm_123', fileId: 'zf_456' } },
          { desc: 'surviving downloadUrl', data: { status: 'completed', recordingPurged: true, downloadUrl: 'https://zoom.us/rec/1', externalMeetingId: 'zm_123', fileId: 'zf_456' } },
        ],
      },
      {
        label: 'tasks_and_mirrors (task_recording_refs, detachDecision=true)',
        entry: makeManifestEntry({
          category: 'tasks_and_mirrors',
          action: 'redact_and_detach',
          resourcePath: 'tasks/task_1',
          metadata: { detachMode: 'task_recording_refs', detachDecision: true },
        }),
        validData: {
          title: 'Follow up with client',
          sourceRecordingId: null,
          recordingId: null,
          sourceDecisionId: null,
          recordingPurged: true,
        },
        invalidMutations: [
          { desc: 'surviving sourceRecordingId', data: { title: 'Follow up', sourceRecordingId: 'rec_1', recordingPurged: true } },
          { desc: 'surviving sourceDecisionId when detachDecision=true', data: { title: 'Follow up', sourceRecordingId: null, sourceDecisionId: 'dec_1', recordingPurged: true } },
          { desc: 'missing task title/text', data: { sourceRecordingId: null, sourceDecisionId: null, recordingPurged: true } },
        ],
      },
      {
        label: 'meeting_sessions (meeting_session_recording_refs + participant PII preserved)',
        entry: makeManifestEntry({
          category: 'meeting_sessions',
          action: 'redact_and_detach',
          resourcePath: 'meetingSessions/ms_1',
          metadata: { detachMode: 'meeting_session_recording_refs' },
          preservationEvidence: {
            kind: 'meeting_session',
            provider: 'zoom',
            externalMeetingId: 'zm_123',
            title: 'Weekly Sync',
            userId: null,
            organizationId: null,
            provenanceManifestId: null,
            participants: [
              {
                id: null,
                externalUserId: 'zoom_u1',
                name: 'Alice',
                email: 'alice@example.com',
                role: 'host',
                joinedAt: null,
                leftAt: null,
              },
            ],
            participantEmails: ['alice@example.com'],
          },
        }),
        validData: {
          provider: 'zoom',
          externalMeetingId: 'zm_123',
          title: 'Weekly Sync',
          recordingId: null,
          recordingStoragePath: null,
          transcriptId: null,
          recordingPurged: true,
          participants: [
            { name: 'Alice', email: 'alice@example.com', externalUserId: 'zoom_u1', role: 'host' },
          ],
          participantEmails: ['alice@example.com'],
        },
        invalidMutations: [
          { desc: 'surviving recordingStoragePath', data: { provider: 'zoom', externalMeetingId: 'zm_123', title: 'Weekly Sync', recordingStoragePath: 'recordings/a.mp3', recordingPurged: true } },
          { desc: 'surviving transcriptId', data: { provider: 'zoom', externalMeetingId: 'zm_123', title: 'Weekly Sync', transcriptId: 'tr_1', recordingPurged: true } },
          { desc: 'missing title', data: { provider: 'zoom', externalMeetingId: 'zm_123', recordingPurged: true } },
        ],
      },
      {
        label: 'meeting_provenance_manifests (provenance_tombstone + participant PII preserved)',
        entry: makeManifestEntry({
          category: 'meeting_provenance_manifests',
          action: 'redact_and_detach',
          resourcePath: 'meetingProvenanceManifests/mpm_1',
          metadata: { detachMode: 'provenance_tombstone' },
          preservationEvidence: {
            kind: 'meeting_provenance_manifest',
            manifestId: 'mpm_1',
            meetingSessionId: 'ms_1',
            provider: null,
            externalMeetingId: 'zm_123',
            participants: [
              {
                id: null,
                externalUserId: null,
                name: 'Alice',
                email: 'alice@example.com',
                role: 'host',
                joinedAt: null,
                leftAt: null,
              },
            ],
            participantEmails: ['alice@example.com'],
          },
        }),
        validData: {
          manifestId: 'mpm_1',
          meetingSessionId: 'ms_1',
          externalMeetingId: 'zm_123',
          recordingId: null,
          recordingLifecycleId: null,
          recordingPurged: true,
          rawArtifacts: [{ artifactId: 'a1', type: 'recording', uri: '[REDACTED]' }],
          participants: [{ name: 'Alice', email: 'alice@example.com', role: 'host' }],
          participantEmails: ['alice@example.com'],
        },
        invalidMutations: [
          { desc: 'unredacted recording artifact URI', data: { meetingSessionId: 'ms_1', externalMeetingId: 'zm_123', recordingPurged: true, rawArtifacts: [{ artifactId: 'a1', type: 'recording', uri: 'gs://bucket/a.mp3' }] } },
          { desc: 'surviving recordingId', data: { meetingSessionId: 'ms_1', externalMeetingId: 'zm_123', recordingId: 'rec_1', recordingPurged: true } },
        ],
      },
      {
        label: 'monitored_source_import_attempts (import_tombstone)',
        entry: makeManifestEntry({
          category: 'monitored_source_import_attempts',
          action: 'redact_and_detach',
          resourcePath: 'monitoredSourceImportAttempts/imp_1',
          metadata: { detachMode: 'import_tombstone' },
        }),
        validData: {
          sourceId: 'src_1',
          providerArtifactId: 'art_1',
          canonicalRecordingId: null,
          recordingId: null,
          storagePath: null,
          errorMessage: null,
          recordingPurged: true,
        },
        invalidMutations: [
          { desc: 'surviving canonicalRecordingId', data: { sourceId: 'src_1', providerArtifactId: 'art_1', canonicalRecordingId: 'rec_1', recordingPurged: true } },
          { desc: 'surviving errorMessage', data: { sourceId: 'src_1', providerArtifactId: 'art_1', errorMessage: 'raw path', recordingPurged: true } },
        ],
      },
      {
        label: 'project_activities (project_activity_recording_ref_detach)',
        entry: makeManifestEntry({
          category: 'project_activities',
          action: 'redact_and_detach',
          resourcePath: 'projectActivities/act_1',
          metadata: { detachMode: 'project_activity_recording_ref_detach' },
          preservationEvidence: {
            kind: 'project_activity',
            resourcePath: 'projectActivities/act_1',
            projectId: 'proj_1',
            userId: 'u_1',
            actionType: 'comment_added',
            description: 'Alice added a comment on recording "Q4 Review"',
            commentId: 'c_1',
            createdAt: null,
            userEmail: null,
            userName: null,
            organizationId: null,
            preservedFields: {
              actionType: 'comment_added',
              commentId: 'c_1',
              description: 'Alice added a comment on recording "Q4 Review"',
              projectId: 'proj_1',
              userId: 'u_1',
            },
          },
        }),
        validData: {
          projectId: 'proj_1',
          userId: 'u_1',
          actionType: 'comment_added',
          description: 'Alice added a comment on recording "Q4 Review"',
          commentId: 'c_1',
          recordingId: null,
          recordingPurged: true,
        },
        invalidMutations: [
          { desc: 'recordingId undefined instead of null', data: { projectId: 'proj_1', userId: 'u_1', actionType: 'comment_added', description: 'Alice added a comment', recordingPurged: true } },
          { desc: 'recordingId still set', data: { projectId: 'proj_1', userId: 'u_1', actionType: 'comment_added', description: 'Alice added a comment', recordingId: 'rec_1', recordingPurged: true } },
          { desc: 'description wiped', data: { projectId: 'proj_1', userId: 'u_1', actionType: 'comment_added', description: '', recordingId: null, recordingPurged: true } },
          { desc: 'missing recordingPurged', data: { projectId: 'proj_1', userId: 'u_1', actionType: 'comment_added', description: 'Alice added a comment', recordingId: null } },
        ],
      },
    ];

    for (const tc of recoveryCases) {
      const passRes = evaluateOperationRecoveryContract({
        entry: tc.entry,
        exists: true,
        data: tc.validData,
      });
      assert.equal(passRes.verified, true, `${tc.label} should pass valid final state`);

      const absentRes = evaluateOperationRecoveryContract({
        entry: tc.entry,
        exists: false,
      });
      assert.equal(absentRes.verified, false, `${tc.label} must fail when absent`);

      for (const inv of tc.invalidMutations) {
        const failRes = evaluateOperationRecoveryContract({
          entry: tc.entry,
          exists: true,
          data: inv.data,
        });
        assert.equal(failRes.verified, false, `${tc.label} must fail on: ${inv.desc}`);
      }

      const wrongModeEntry: PurgeManifestEntry = {
        ...tc.entry,
        metadata: { detachMode: 'wrong_mode' },
      };
      const wrongModeRes = evaluateOperationRecoveryContract({
        entry: wrongModeEntry,
        exists: true,
        data: tc.validData,
      });
      assert.equal(wrongModeRes.verified, false, `${tc.label} must fail on wrong detachMode`);
    }

    // Generic fallback rejection for unsupported category/mode
    const unsupportedEntry = makeManifestEntry({
      category: 'recording_metadata',
      action: 'redact_and_detach',
      resourcePath: 'recordings/rec_1',
      metadata: { detachMode: 'invented_mode' },
    });
    assert.equal(
      evaluateOperationRecoveryContract({
        entry: unsupportedEntry,
        exists: true,
        data: { recordingPurged: true, redacted: true },
      }).verified,
      false
    );
    console.log('  PASS: 2. All 8 new/closed redact_and_detach contracts & PII preservation verified');

    // =========================================================================
    // 3. GCS GENERATION INTEGRITY CONTRACTS
    // =========================================================================
    console.log('\n[3] Testing GCS Generation Integrity Contracts...');

    assert.equal(isValidGcsGenerationString('1700000000000001'), true);
    assert.equal(isValidGcsGenerationString('0'), false);
    assert.equal(isValidGcsGenerationString('-1'), false);
    assert.equal(isValidGcsGenerationString('abc'), false);
    assert.equal(isValidGcsGenerationString(''), false);

    const validGcsEntry = makeManifestEntry({
      category: 'audio_storage_objects',
      storageSystem: 'gcs',
      collectionOrBucket: BUCKET_NAME,
      resourceId: `orgs/${ORG_ID}/recordings/rec_g1/audio.mp3`,
      resourcePath: `orgs/${ORG_ID}/recordings/rec_g1/audio.mp3`,
      action: 'delete',
      gcsGeneration: '1700000000000099',
      metadata: {
        gcsBucket: BUCKET_NAME,
        gcsObjectPath: `orgs/${ORG_ID}/recordings/rec_g1/audio.mp3`,
        gcsGeneration: '1700000000000099',
      },
    });
    assert.equal(isValidPurgeManifestEntry(validGcsEntry), true);
    assert.deepEqual(
      assertGcsDeletePreconditionContract({
        entry: validGcsEntry,
        bucketName: BUCKET_NAME,
        objectPath: `orgs/${ORG_ID}/recordings/rec_g1/audio.mp3`,
      }),
      { ifGenerationMatch: '1700000000000099' }
    );

    // Missing / malformed / mismatched generation & bucket/path
    assert.throws(
      () =>
        assertGcsDeletePreconditionContract({
          entry: { ...validGcsEntry, gcsGeneration: null, metadata: undefined },
          bucketName: BUCKET_NAME,
          objectPath: `orgs/${ORG_ID}/recordings/rec_g1/audio.mp3`,
        }),
      (err: any) => err?.code === 'MALFORMED_MANIFEST'
    );
    assert.equal(isValidPurgeManifestEntry({ ...validGcsEntry, gcsGeneration: '0' }), false);
    assert.equal(
      isValidPurgeManifestEntry({
        ...validGcsEntry,
        metadata: { ...validGcsEntry.metadata, gcsBucket: 'other-bucket' },
      }),
      false
    );
    assert.throws(
      () =>
        assertGcsDeletePreconditionContract({
          entry: validGcsEntry,
          bucketName: 'other-bucket',
          objectPath: `orgs/${ORG_ID}/recordings/rec_g1/audio.mp3`,
        }),
      (err: any) => err?.code === 'TENANT_MISMATCH'
    );

    // Missing generation during discovery fails closed when requireGcsGeneration=true
    {
      const recId = 'rec_b312_gcs_missing';
      await seedFrozenRecording(db, recId);
      const missingGenBucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, omitMetadata: true },
      ]);
      await assert.rejects(
        () =>
          buildRecordingPurgeManifestInventory({
            db,
            bucket: missingGenBucket,
            recordingId: recId,
            actor: adminActor,
            requiredCategories: ['audio_storage_objects'],
            requireGcsGeneration: true,
          }),
        (err: any) => err?.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
      );
    }

    // Sealed manifest generation cannot be silently refreshed (checksum fails closed)
    {
      const recId = 'rec_b312_gcs_seal';
      await seedFrozenRecording(db, recId);
      const bucket = createMockGcsBucket([
        { path: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`, generation: '1700000000000111' },
      ]);
      const built = await buildRecordingPurgeManifestInventory({
        db,
        bucket,
        recordingId: recId,
        actor: adminActor,
        requiredCategories: ['audio_storage_objects'],
        autoSeal: true,
        requireGcsGeneration: true,
      });
      const pagesSnap = await db
        .collection(RECORDING_PURGE_MANIFESTS_COLLECTION)
        .doc(built.manifest.manifestId)
        .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
        .get();
      const pageDoc = pagesSnap.docs[0];
      const tamperedEntries = pageDoc.data().entries.map((e: PurgeManifestEntry) => ({
        ...e,
        gcsGeneration: '1700000000000222',
        metadata: {
          ...(e.metadata ?? {}),
          gcsGeneration: '1700000000000222',
        },
      }));
      await pageDoc.ref.update({ entries: tamperedEntries });
      await assert.rejects(
        () =>
          verifyDurableManifestPagesAndChecksum({
            db,
            manifest: built.manifest,
          }),
        (err: any) => err?.code === 'CHECKSUM_MISMATCH'
      );
    }
    console.log('  PASS: 3. GCS generation capture, validation, precondition contract, and seal immutability verified');

    // =========================================================================
    // 4. DESIGN A COMMIT-LOCK BOUNDARY REGRESSION CHECKS (NO PURGING TRANSITION)
    // =========================================================================
    console.log('\n[4] Testing Design A Commit-Lock Boundary Invariants...');
    {
      const recId = 'rec_b312_commit_lock';
      const { lifecycleId } = await seedFrozenRecording(db, recId);

      // Place & release a real legal hold first (pre-commit)
      await placeLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: adminActor,
        reason: 'Pre-commit hold',
      });
      await releaseLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: adminActor,
        releaseReason: 'Hold lifted before commit',
      });

      // Simulate an already-committed lock (isolated fixture only; no transition to purging/purged)
      const committedExecId = `purge_${crypto.randomUUID()}`;
      await db.collection('recordingPurgeCommitLocks').doc(recId).set({
        recordingId: recId,
        lifecycleId,
        lastHoldGeneration: 2,
        committedExecutionId: committedExecId,
        committedExecutionGeneration: 2,
        committedAt: new Date().toISOString(),
        lockVersion: 3,
        updatedAt: new Date().toISOString(),
      });

      // Placing a legal hold after commitment MUST fail with PURGE_ALREADY_COMMITTED
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recId,
            expectedLifecycleId: lifecycleId,
            actor: adminActor,
            reason: 'Late hold after commitment',
          }),
        (err: unknown) =>
          err instanceof RetentionGovernanceError && err.code === 'PURGE_ALREADY_COMMITTED'
      );

      const lockSnap = await db.collection('recordingPurgeCommitLocks').doc(recId).get();
      assert.equal(lockSnap.data()?.committedExecutionId, committedExecId);
      console.log('  PASS: 4. Design A commit-lock rejects post-commit holds and preserves committedExecutionId');
    }

    console.log('\nALL BATCH 3.12 EMULATOR TESTS PASSED!');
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
  console.error('BATCH 3.12 EMULATOR TEST FAILED:', err);
  process.exit(1);
});
