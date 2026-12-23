import assert from 'node:assert/strict';
import {
  buildRecordingPurgePlan,
  executeRecordingPurgePlan,
  isIndependentTtsRecord,
  type PurgeStepExecutor,
} from '../lib/recordingPurgeService';
import {
  RetentionGovernanceError,
  applyRetentionPolicyToRecording,
  createOrganizationRetentionPolicy,
  evaluateRecordingRetention,
  placeLegalHold,
  preserveLegalHoldOnRecordingEdit,
  releaseLegalHold,
  remediateIncompleteRetentionRecord,
  updateOrganizationRetentionPolicy,
  type RetentionActorContext,
  type RetentionRecordContext,
} from '../lib/retentionPolicyService';
import type { PurgePlanStep } from '../types';

const orgOwner: RetentionActorContext = {
  uid: 'user-owner',
  orgId: 'org-1',
  orgRole: 'owner',
};

const orgAdmin: RetentionActorContext = {
  uid: 'user-admin',
  orgId: 'org-1',
  orgRole: 'org_admin',
};

const platformAdmin: RetentionActorContext = {
  uid: 'user-platform',
  platform_admin: true,
};

const orgMember: RetentionActorContext = {
  uid: 'user-member',
  orgId: 'org-1',
  orgRole: 'member',
};

const otherOrgAdmin: RetentionActorContext = {
  uid: 'user-other-admin',
  orgId: 'org-2',
  orgRole: 'org_admin',
};

function makeRecording(overrides: Partial<RetentionRecordContext> = {}): RetentionRecordContext {
  return {
    id: 'rec-1',
    userId: 'user-member',
    organizationId: 'org-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    legalHold: false,
    ...overrides,
  };
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

async function run() {
  console.log('Running Step 2.1.2 Retention, Legal-Hold & Cascade-Purge Tests...');

  await test('1. Organization policy creation and validation', () => {
    const policy = createOrganizationRetentionPolicy({
      policyId: 'pol-1',
      organizationId: 'org-1',
      retentionDays: 90,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
      now: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(policy.version, 1);
    assert.equal(policy.retentionDays, 90);
    assert.equal(policy.enabled, true);
    assert.equal(policy.createdBy, 'user-owner');

    assert.throws(
      () =>
        createOrganizationRetentionPolicy({
          policyId: 'pol-bad',
          organizationId: 'org-1',
          retentionDays: 0,
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          actor: orgOwner,
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'INVALID_POLICY'
    );
  });

  await test('2. No-policy behaviour and disabled automatic purge', () => {
    const rec = makeRecording();
    const noPolicyEval = evaluateRecordingRetention({
      recording: rec,
      policy: null,
      now: '2035-01-01T00:00:00.000Z',
    });
    assert.equal(noPolicyEval.eligibleForAutoPurge, false);
    assert.equal(noPolicyEval.status, 'unmanaged_no_policy');

    const disabledPolicy = createOrganizationRetentionPolicy({
      policyId: 'pol-disabled',
      organizationId: 'org-1',
      retentionDays: 30,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      enabled: false,
      actor: orgAdmin,
    });
    const disabledEval = evaluateRecordingRetention({
      recording: rec,
      policy: disabledPolicy,
      now: '2035-01-01T00:00:00.000Z',
    });
    assert.equal(disabledEval.eligibleForAutoPurge, false);
    assert.equal(disabledEval.status, 'policy_disabled');
  });

  await test('3. Retention eligibility before, at, and after the retention deadline', () => {
    const policy = createOrganizationRetentionPolicy({
      policyId: 'pol-30',
      organizationId: 'org-1',
      retentionDays: 30,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });
    const rec = makeRecording({ createdAt: '2026-01-01T00:00:00.000Z' });

    const before = evaluateRecordingRetention({
      recording: rec,
      policy,
      now: '2026-01-30T23:59:59.999Z',
    });
    assert.equal(before.eligibleForAutoPurge, false);
    assert.equal(before.status, 'retained');

    const atDeadline = evaluateRecordingRetention({
      recording: rec,
      policy,
      now: '2026-01-31T00:00:00.000Z',
    });
    assert.equal(atDeadline.eligibleForAutoPurge, true);
    assert.equal(atDeadline.status, 'eligible_for_purge');

    const after = evaluateRecordingRetention({
      recording: rec,
      policy,
      now: '2026-02-15T00:00:00.000Z',
    });
    assert.equal(after.eligibleForAutoPurge, true);
    assert.equal(after.status, 'eligible_for_purge');
  });

  await test('4. Invalid or missing timestamps fail closed', () => {
    const policy = createOrganizationRetentionPolicy({
      policyId: 'pol-30',
      organizationId: 'org-1',
      retentionDays: 30,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });

    const missingCreated = evaluateRecordingRetention({
      recording: makeRecording({ createdAt: undefined, date: undefined }),
      policy,
      now: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(missingCreated.eligibleForAutoPurge, false);
    assert.equal(missingCreated.status, 'fail_closed_invalid_data');

    const malformedCreated = evaluateRecordingRetention({
      recording: makeRecording({ createdAt: 'not-a-date' }),
      policy,
      now: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(malformedCreated.eligibleForAutoPurge, false);
    assert.equal(malformedCreated.status, 'fail_closed_invalid_data');

    const preEffective = evaluateRecordingRetention({
      recording: makeRecording({ createdAt: '2025-12-01T00:00:00.000Z' }),
      policy,
      now: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(preEffective.eligibleForAutoPurge, false);
    assert.equal(preEffective.status, 'pre_effective_date_unmanaged');
  });

  await test('5. Policy changes protect against silently shortening existing retention', () => {
    const policy = createOrganizationRetentionPolicy({
      policyId: 'pol-1',
      organizationId: 'org-1',
      retentionDays: 180,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });

    assert.throws(
      () =>
        updateOrganizationRetentionPolicy({
          existing: policy,
          actor: orgOwner,
          retentionDays: 30,
        }),
      (e: unknown) =>
        e instanceof RetentionGovernanceError && e.code === 'POLICY_SHORTENING_FORBIDDEN'
    );

    const optInUpdated = updateOrganizationRetentionPolicy({
      existing: policy,
      actor: orgOwner,
      retentionDays: 30,
      allowShorterForNewRecordingsOnly: true,
    });
    assert.equal(optInUpdated.version, 2);

    // Existing recording with prior historical decision keeps its longer retention floor
    const existingRec = makeRecording({
      createdAt: '2026-01-01T00:00:00.000Z',
      retentionPolicyId: 'pol-1',
      retentionPolicyVersion: 1,
      retentionUntil: '2026-06-30T00:00:00.000Z',
    });
    const evalExisting = evaluateRecordingRetention({
      recording: existingRec,
      policy: optInUpdated,
      now: '2026-02-15T00:00:00.000Z',
    });
    assert.equal(evalExisting.eligibleForAutoPurge, false);
    assert.equal(evalExisting.effectiveRetentionUntil, '2026-06-30T00:00:00.000Z');
  });

  await test('6. Legal hold creation, validation, edit preservation, and release', () => {
    const rec = makeRecording();
    assert.throws(
      () =>
        placeLegalHold({
          recording: rec,
          actor: orgAdmin,
          reason: '   ',
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'INVALID_LEGAL_HOLD'
    );

    const placed = placeLegalHold({
      recording: rec,
      actor: orgAdmin,
      reason: 'Pending litigation Matter #42',
      now: '2026-01-10T00:00:00.000Z',
    });
    assert.equal(placed.legalHoldUpdate.legalHold, true);
    assert.equal(placed.auditEvent.action, 'LEGAL_HOLD_PLACED');

    const heldRec: RetentionRecordContext = { ...rec, ...placed.legalHoldUpdate };
    const edited = preserveLegalHoldOnRecordingEdit(heldRec, {
      projectId: 'proj-99',
      legalHold: false, // attempted silent clear
    });
    assert.equal(edited.legalHold, true);
    assert.equal(edited.legalHoldReason, 'Pending litigation Matter #42');

    const released = releaseLegalHold({
      recording: heldRec,
      actor: platformAdmin,
      releaseReason: 'Matter #42 closed',
      now: '2026-03-01T00:00:00.000Z',
    });
    assert.equal(released.legalHoldUpdate.legalHold, false);
    assert.equal(released.auditEvent.action, 'LEGAL_HOLD_RELEASED');
    assert.equal(released.auditEvent.previousReason, 'Pending litigation Matter #42');
  });

  await test('7. Legal holds block both automatic and manual purge', () => {
    const policy = createOrganizationRetentionPolicy({
      policyId: 'pol-1',
      organizationId: 'org-1',
      retentionDays: 10,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });
    const heldRec = makeRecording({
      legalHold: true,
      legalHoldReason: 'Audit',
      legalHoldSetBy: 'user-owner',
      legalHoldSetAt: '2026-01-05T00:00:00.000Z',
    });

    const evalHeld = evaluateRecordingRetention({
      recording: heldRec,
      policy,
      now: '2026-12-01T00:00:00.000Z',
    });
    assert.equal(evalHeld.eligibleForAutoPurge, false);
    assert.equal(evalHeld.blockedByLegalHold, true);

    assert.throws(
      () =>
        buildRecordingPurgePlan({
          recording: heldRec,
          linkedResources: {},
          mode: 'manual',
          actor: orgOwner,
          actorCanDelete: true,
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'LEGAL_HOLD_ACTIVE'
    );
  });

  await test('8. Tenant isolation blocks cross-org administration, purge, and skips cross-tenant linked resources', () => {
    const rec = makeRecording({ organizationId: 'org-1' });
    assert.throws(
      () =>
        placeLegalHold({
          recording: rec,
          actor: otherOrgAdmin,
          reason: 'Cross-tenant attempt',
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'TENANT_MISMATCH'
    );

    assert.throws(
      () =>
        buildRecordingPurgePlan({
          recording: rec,
          linkedResources: {},
          mode: 'manual',
          actor: otherOrgAdmin,
          actorCanDelete: true,
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'TENANT_MISMATCH'
    );

    const plan = buildRecordingPurgePlan({
      recording: rec,
      linkedResources: {
        tasks: [{ id: 'task-other-org', organizationId: 'org-2' }],
      },
      mode: 'manual',
      actor: orgOwner,
      actorCanDelete: true,
    });
    const crossStep = plan.steps.find((s) => s.resourceId === 'task-other-org');
    assert.equal(crossStep?.action, 'skip_cross_tenant');
  });

  await test('9. Purge-plan completeness for recording-owned resources', () => {
    const rec = makeRecording();
    const plan = buildRecordingPurgePlan({
      recording: rec,
      linkedResources: {
        audioObjectPaths: ['orgs/org-1/recordings/rec-1/audio.webm'],
        transcriptVersionIds: ['v1'],
        transcriptChunkPaths: ['v1/chunk-0'],
        transcriptChangeManifestIds: ['m1'],
        translationVersionIds: ['tr1'],
        translationChunkPaths: ['tr1/chunk-0'],
        playbackTokenIds: ['tok-1'],
        transcriptionDocs: [{ id: 'rec-1', organizationId: 'org-1', transcript: [] }],
        decisionHistoryDocs: [{ id: 'dec-rec-only', organizationId: 'org-1' }],
      },
      mode: 'manual',
      actor: orgOwner,
    });

    const deletedTypes = new Set(
      plan.steps.filter((s) => s.action === 'delete').map((s) => s.resourceType)
    );
    assert.ok(deletedTypes.has('audio_object'));
    assert.ok(deletedTypes.has('transcript_version'));
    assert.ok(deletedTypes.has('transcript_chunk'));
    assert.ok(deletedTypes.has('transcript_change_manifest'));
    assert.ok(deletedTypes.has('translation_version'));
    assert.ok(deletedTypes.has('translation_chunk'));
    assert.ok(deletedTypes.has('playback_token'));
    assert.ok(deletedTypes.has('transcription_record'));
    assert.ok(deletedTypes.has('decision_history'));
    assert.ok(deletedTypes.has('recording_metadata'));
    assert.equal(plan.steps[plan.steps.length - 1].resourceType, 'recording_metadata');
  });

  await test('10 & 11. Independent tasks, comments, meetingSessions, projectActivities, and project decisions are preserved and redacted/detached', () => {
    const rec = makeRecording();
    const plan = buildRecordingPurgePlan({
      recording: rec,
      linkedResources: {
        meetingSessions: [{ id: 'sess-1', organizationId: 'org-1' }],
        projectActivities: [{ id: 'act-1', organizationId: 'org-1' }],
        comments: [{ id: 'cmt-1', organizationId: 'org-1' }],
        tasks: [{ id: 'task-1', organizationId: 'org-1' }],
        decisionHistoryDocs: [
          { id: 'dec-proj', organizationId: 'org-1', projectId: 'proj-1' },
        ],
      },
      mode: 'manual',
      actor: orgOwner,
    });

    for (const id of ['sess-1', 'act-1', 'cmt-1', 'task-1', 'dec-proj']) {
      const step = plan.steps.find((s) => s.resourceId === id);
      assert.equal(step?.action, 'redact_and_detach');
    }
  });

  await test('12. Independent TTS records are not mistaken for recording transcripts', () => {
    const ttsDoc = {
      id: 'tts-1',
      organizationId: 'org-1',
      fullText: 'Hello world',
      audioUrl: 'https://example.com/tts.mp3',
      gender: 'female',
    };
    assert.equal(isIndependentTtsRecord(ttsDoc), true);

    const plan = buildRecordingPurgePlan({
      recording: makeRecording(),
      linkedResources: {
        transcriptionDocs: [
          ttsDoc,
          { id: 'rec-1', organizationId: 'org-1', transcript: [{ text: 'hi' }] },
        ],
      },
      mode: 'manual',
      actor: orgOwner,
    });

    const ttsStep = plan.steps.find((s) => s.resourceId === 'tts-1');
    const recStep = plan.steps.find((s) => s.resourceId === 'rec-1' && s.resourceType === 'transcription_record');
    assert.equal(ttsStep?.action, 'preserve');
    assert.equal(recStep?.action, 'delete');
  });

  await test('13 & 14. Idempotent purge-plan generation, partial failure, and retry recovery', async () => {
    const rec = makeRecording();
    const linked = {
      audioObjectPaths: ['audio/rec-1.webm'],
      playbackTokenIds: ['tok-1'],
    };
    const plan1 = buildRecordingPurgePlan({
      recording: rec,
      linkedResources: linked,
      mode: 'manual',
      actor: orgOwner,
      now: '2026-04-01T00:00:00.000Z',
    });
    const plan2 = buildRecordingPurgePlan({
      recording: rec,
      linkedResources: linked,
      mode: 'manual',
      actor: orgOwner,
      now: '2026-04-01T00:00:00.000Z',
    });
    assert.deepEqual(plan1, plan2);

    const executedStepIds: string[] = [];
    let failPlaybackOnce = true;
    const flakyExecutor: PurgeStepExecutor = {
      async executeStep(step: PurgePlanStep) {
        executedStepIds.push(step.stepId);
        if (step.resourceType === 'playback_token' && failPlaybackOnce) {
          failPlaybackOnce = false;
          throw new Error('Transient Firestore timeout');
        }
      },
    };

    const firstAttempt = await executeRecordingPurgePlan({
      plan: plan1,
      recording: rec,
      auth: { mode: 'manual', actor: orgOwner },
      executor: flakyExecutor,
      now: '2026-04-01T00:01:00.000Z',
    });
    assert.equal(firstAttempt.state, 'failed');
    assert.equal(firstAttempt.attempts, 1);
    assert.equal(firstAttempt.failedSteps.length, 1);
    assert.ok(firstAttempt.completedStepIds.includes('delete:audio_object:audio/rec-1.webm'));

    executedStepIds.length = 0;
    const retryAttempt = await executeRecordingPurgePlan({
      plan: plan1,
      recording: rec,
      auth: { mode: 'manual', actor: orgOwner },
      executor: flakyExecutor,
      previousRecord: firstAttempt,
      now: '2026-04-01T00:02:00.000Z',
    });
    assert.equal(retryAttempt.state, 'purged');
    assert.equal(retryAttempt.attempts, 2);
    assert.equal(retryAttempt.failedSteps.length, 0);
    // Audio step was already completed and must not be re-executed on retry
    assert.equal(executedStepIds.includes('delete:audio_object:audio/rec-1.webm'), false);
    assert.equal(executedStepIds.includes('delete:playback_token:tok-1'), true);

    // Calling again after purged is a no-op
    executedStepIds.length = 0;
    const idempotentRepeat = await executeRecordingPurgePlan({
      plan: plan1,
      recording: rec,
      auth: { mode: 'manual', actor: orgOwner },
      executor: flakyExecutor,
      previousRecord: retryAttempt,
    });
    assert.equal(idempotentRepeat.state, 'purged');
    assert.equal(executedStepIds.length, 0);
  });

  await test('15. Unauthorized purge and legal-hold operations are rejected', () => {
    const rec = makeRecording();
    assert.throws(
      () =>
        placeLegalHold({
          recording: rec,
          actor: orgMember,
          reason: 'Unauthorized member',
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'UNAUTHORIZED'
    );

    assert.throws(
      () =>
        buildRecordingPurgePlan({
          recording: rec,
          linkedResources: {},
          mode: 'manual',
          actor: orgMember,
          actorCanDelete: false,
        }),
      (e: unknown) => e instanceof RetentionGovernanceError && e.code === 'UNAUTHORIZED'
    );
  });

  await test('16. Step 2.1.2A: Existing governed recording deadline remains unchanged after policy extension', () => {
    const v1Policy = createOrganizationRetentionPolicy({
      policyId: 'pol-hist',
      organizationId: 'org-1',
      retentionDays: 30,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });
    const baseRec = makeRecording({ id: 'rec-hist-ext', createdAt: '2026-01-01T00:00:00.000Z' });
    const decision = applyRetentionPolicyToRecording({ recording: baseRec, policy: v1Policy });
    assert.equal(decision.retentionPolicyId, 'pol-hist');
    assert.equal(decision.retentionPolicyVersion, 1);
    assert.equal(decision.retentionUntil, '2026-01-31T00:00:00.000Z');

    const governedRec: RetentionRecordContext = { ...baseRec, ...decision };
    const extendedPolicy = updateOrganizationRetentionPolicy({
      existing: v1Policy,
      actor: orgOwner,
      retentionDays: 365,
    });
    const evalAfterExtend = evaluateRecordingRetention({
      recording: governedRec,
      policy: extendedPolicy,
      now: '2026-02-01T00:00:00.000Z',
    });
    assert.equal(evalAfterExtend.effectiveRetentionUntil, '2026-01-31T00:00:00.000Z');
    assert.equal(evalAfterExtend.eligibleForAutoPurge, true);
  });

  await test('17. Step 2.1.2A: Existing governed recording deadline remains unchanged after policy shortening for new recordings', () => {
    const v1Policy = createOrganizationRetentionPolicy({
      policyId: 'pol-short',
      organizationId: 'org-1',
      retentionDays: 180,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });
    const oldRec = makeRecording({ id: 'rec-old', createdAt: '2026-01-01T00:00:00.000Z' });
    const oldDecision = applyRetentionPolicyToRecording({ recording: oldRec, policy: v1Policy });
    const governedOldRec: RetentionRecordContext = { ...oldRec, ...oldDecision };

    const v2ShortPolicy = updateOrganizationRetentionPolicy({
      existing: v1Policy,
      actor: orgOwner,
      retentionDays: 15,
      effectiveFrom: '2026-03-01T00:00:00.000Z',
      allowShorterForNewRecordingsOnly: true,
    });

    const evalOld = evaluateRecordingRetention({
      recording: governedOldRec,
      policy: v2ShortPolicy,
      now: '2026-04-01T00:00:00.000Z',
    });
    assert.equal(evalOld.eligibleForAutoPurge, false);
    assert.equal(evalOld.effectiveRetentionUntil, oldDecision.retentionUntil);

    // New recording governed under v2 receives the new v2 deadline
    const newRec = makeRecording({ id: 'rec-new', createdAt: '2026-03-01T00:00:00.000Z' });
    const newDecision = applyRetentionPolicyToRecording({ recording: newRec, policy: v2ShortPolicy });
    assert.equal(newDecision.retentionPolicyVersion, 2);
    assert.equal(newDecision.retentionUntil, '2026-03-16T00:00:00.000Z');
    const evalNew = evaluateRecordingRetention({
      recording: { ...newRec, ...newDecision },
      policy: v2ShortPolicy,
      now: '2026-04-01T00:00:00.000Z',
    });
    assert.equal(evalNew.eligibleForAutoPurge, true);
    assert.equal(evalNew.effectiveRetentionUntil, '2026-03-16T00:00:00.000Z');
  });

  await test('18. Step 2.1.2A: Recording with policyId but missing historical deadline or version fails closed and requires explicit remediation', () => {
    const v2ShortPolicy = createOrganizationRetentionPolicy({
      policyId: 'pol-1',
      organizationId: 'org-1',
      retentionDays: 10,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      actor: orgOwner,
    });

    const missingUntil = makeRecording({
      id: 'rec-missing-until',
      createdAt: '2026-01-01T00:00:00.000Z',
      retentionPolicyId: 'pol-1',
      retentionPolicyVersion: 1,
      retentionUntil: null,
    });
    const evalMissingUntil = evaluateRecordingRetention({
      recording: missingUntil,
      policy: v2ShortPolicy,
      now: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(evalMissingUntil.eligibleForAutoPurge, false);
    assert.equal(evalMissingUntil.status, 'fail_closed_invalid_data');

    const missingVersion = makeRecording({
      id: 'rec-missing-version',
      createdAt: '2026-01-01T00:00:00.000Z',
      retentionPolicyId: 'pol-1',
      retentionPolicyVersion: null,
      retentionUntil: '2026-06-30T00:00:00.000Z',
    });
    const evalMissingVersion = evaluateRecordingRetention({
      recording: missingVersion,
      policy: v2ShortPolicy,
      now: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(evalMissingVersion.eligibleForAutoPurge, false);
    assert.equal(evalMissingVersion.status, 'fail_closed_invalid_data');

    // Explicit auditable remediation resolves the incomplete record
    const remediated = remediateIncompleteRetentionRecord({
      recording: missingUntil,
      policy: v2ShortPolicy,
      actor: orgOwner,
      reason: 'Backfilled missing retentionUntil after audit review',
      now: '2026-05-01T00:00:00.000Z',
    });
    assert.equal(remediated.auditEvent.action, 'RETENTION_DECISION_REMEDIATED');
    assert.equal(remediated.retentionUpdate.retentionPolicyVersion, 1);
  });

  console.log(`All ${passed} Step 2.1.2 / 2.1.2A tests passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

