/**
 * Workstream 2, Phase 5C.4 — Deterministic Continuity Intelligence Integration Tests
 */

import assert from 'node:assert/strict';
import {
  collectProjectContinuitySources,
  buildProjectContinuitySection,
  buildPortfolioContinuitySection,
  ExecutionIntelligenceValidationError,
  type ContinuitySourceName,
  type ProjectContinuitySources,
} from '../lib/reportExecutionIntelligence.ts';
import { validateIntelligenceSectionContract } from '../lib/reportIntelligenceContracts.ts';
import {
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
} from '../services/reportService.ts';
import type { ManagementReviewData } from '../types.ts';

function emptySources(overrides: Partial<ProjectContinuitySources> = {}): ProjectContinuitySources {
  return {
    exceptions: [],
    continuityResolutions: [],
    priorFollowUpMeetings: [],
    meetingSessions: [],
    recommendations: [],
    truncatedSources: false,
    warnings: [],
    ...overrides,
  };
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5C.4: CONTINUITY INTELLIGENCE TESTS ===');
  const refDate = '2026-12-10';
  const dateRange = { startDate: '2026-11-10', endDate: '2026-12-10' };

  const rec1 = {
    id: 'rec-1',
    projectId: 'proj-a',
    fileName: 'Architecture Sync.mp3',
    date: '2026-12-01',
    unifiedIntelligence: {
      unresolvedTopics: [
        { id: 'topic-1', topic: 'Multi-region failover SLA', reasonUnresolved: 'Awaiting cost approval' },
        { id: 'topic-1', topic: 'Multi-region failover SLA', reasonUnresolved: 'Duplicate topic entry' },
      ],
    },
    summary: { decisions: [] },
  };
  const recUnauth = {
    id: 'rec-unauth',
    projectId: 'proj-a',
    fileName: 'Unauthorized Recording.mp3',
    date: '2026-12-02',
    unifiedIntelligence: {
      unresolvedTopics: [{ id: 'topic-unauth', topic: 'Secret Unauthorized Topic' }],
    },
  };

  const tasksProjA = [
    // 1. Verified task_source_recording
    {
      id: 't-rec-linked',
      projectId: 'proj-a',
      title: 'Finalize Failover Runbook',
      status: 'in_progress',
      priority: 'high',
      dueDate: '2026-12-01',
      sourceRecordingId: 'rec-1',
      assigneeEmail: 'alice@acme.com',
      createdAt: '2026-11-20T10:00:00.000Z',
    },
    // 2. Verified continuity_resolution
    {
      id: 't-cr-linked',
      projectId: 'proj-a',
      title: 'Audit KMS Key Rotation',
      status: 'pending',
      priority: 'high',
      dueDate: '2026-12-02',
      assigneeEmail: 'bob@acme.com',
      createdAt: '2026-11-22T10:00:00.000Z',
    },
    // 3. Verified follow_up_conversion
    {
      id: 't-fu-linked',
      projectId: 'proj-a',
      title: 'Review Vendor Contract',
      status: 'pending',
      priority: 'medium',
      dueDate: '2026-12-03',
      assigneeEmail: 'carol@acme.com',
      createdAt: '2026-11-25T10:00:00.000Z',
    },
    // 4. Unverified task (no sourceRecordingId, no continuityResolution, no followUpMeeting)
    {
      id: 't-unverified',
      projectId: 'proj-a',
      title: 'Update Onboarding Docs',
      status: 'pending',
      priority: 'low',
      dueDate: '2026-12-04',
      assigneeEmail: 'Unassigned',
      createdAt: '2026-11-26T10:00:00.000Z',
    },
    // 5. Unauthorized task (omitted from authorizedScope.taskIds)
    {
      id: 't-unauth',
      projectId: 'proj-a',
      title: 'Unauthorized Task',
      status: 'pending',
      dueDate: '2026-12-01',
      createdAt: '2026-11-20T10:00:00.000Z',
    },
    // 6. Cross-project task
    {
      id: 't-cross-proj',
      projectId: 'proj-b',
      title: 'Cross-Project Task',
      status: 'pending',
      dueDate: '2026-12-01',
      createdAt: '2026-11-20T10:00:00.000Z',
    },
  ];

  const sourcesProjA = emptySources({
    continuityResolutions: [
      { id: 'cr-1', projectId: 'proj-a', taskId: 't-cr-linked', itemId: 'topic-1', outcome: 'deferred', deferralCount: 2 },
      { id: 'cr-cross', projectId: 'proj-b', taskId: 't-cross-proj', itemId: 'topic-b', outcome: 'deferred' },
    ],
    priorFollowUpMeetings: [
      {
        id: 'fm-1',
        projectId: 'proj-a',
        relatedTaskIds: ['t-fu-linked'],
        relatedExceptionIds: [],
        title: 'Follow-up Sync',
        purpose: 'Review',
        generatedAgenda: '',
        reason: 'Follow-up',
        proposedParticipants: [],
        proposedStartTime: '2026-12-05T10:00:00.000Z',
        proposedEndTime: '2026-12-05T10:30:00.000Z',
        timezone: 'UTC',
        status: 'proposed',
        provider: 'none',
        history: [],
        createdBy: 'u1',
        creatorName: 'Alice',
        creatorEmail: 'alice@acme.com',
        createdAt: '2026-12-04T10:00:00.000Z',
        updatedAt: '2026-12-04T10:00:00.000Z',
      },
    ],
  });

  const scopeA = {
    projectIds: ['proj-a'],
    taskIds: ['t-rec-linked', 't-cr-linked', 't-fu-linked', 't-unverified'],
    recordingIds: ['rec-1'],
  };

  // Group 1: Continuity findings, verified links (all 3 types), unverified fallback, deduplication, & unauthorized exclusion
  {
    const res = buildProjectContinuitySection({
      projectId: 'proj-a',
      tasks: tasksProjA,
      recordings: [rec1, recUnauth],
      continuitySources: sourcesProjA,
      isTruncated: false,
      dateRange,
      referenceDate: refDate,
      authorizedScope: scopeA,
    });

    const sec = res.section;
    assert.equal(sec.status, 'complete');
    assert.equal(sec.period.observationMode, 'period_bounded_evaluation');
    assert.ok(sec.structuredAgendaRef, 'Expected structuredAgendaRef for single-project Management Review');
    assert.equal(sec.structuredAgendaRef.projectId, 'proj-a');

    // Verified task_source_recording
    const fRec = sec.findings.find((f) => f.sourceTaskId === 't-rec-linked');
    assert.ok(fRec, 'Expected finding for t-rec-linked');
    assert.equal(fRec.hasVerifiedExecutionLink, true);
    assert.equal(fRec.verifiedExecutionLink?.relationshipType, 'task_source_recording');
    assert.equal(fRec.verifiedExecutionLink?.sourceRecordId, 'rec-1');

    // Verified continuity_resolution
    const fCr = sec.findings.find((f) => f.sourceTaskId === 't-cr-linked');
    assert.ok(fCr, 'Expected finding for t-cr-linked');
    assert.equal(fCr.hasVerifiedExecutionLink, true);
    assert.equal(fCr.verifiedExecutionLink?.relationshipType, 'continuity_resolution');
    assert.equal(fCr.verifiedExecutionLink?.sourceRecordId, 'cr-1');

    // Verified follow_up_conversion
    const fFu = sec.findings.find((f) => f.sourceTaskId === 't-fu-linked');
    assert.ok(fFu, 'Expected finding for t-fu-linked');
    assert.equal(fFu.hasVerifiedExecutionLink, true);
    assert.equal(fFu.verifiedExecutionLink?.relationshipType, 'follow_up_conversion');
    assert.equal(fFu.verifiedExecutionLink?.sourceRecordId, 'fm-1');

    // Unverified task remains unverified
    const fUnv = sec.findings.find((f) => f.sourceTaskId === 't-unverified');
    assert.ok(fUnv, 'Expected finding for t-unverified');
    assert.equal(fUnv.hasVerifiedExecutionLink, false);
    assert.equal(fUnv.verifiedExecutionLink, undefined);

    // Deferred topic present and deduplicated
    const topicFindings = sec.findings.filter((f) => f.title.includes('Multi-region failover SLA'));
    assert.equal(topicFindings.length, 1, 'Duplicate topic entries must be deduplicated');
    assert.equal(topicFindings[0].hasVerifiedExecutionLink, false);

    // Unauthorized & cross-project items excluded
    assert.ok(!sec.findings.some((f) => f.sourceTaskId === 't-unauth'), 'Unauthorized task must be excluded');
    assert.ok(!sec.findings.some((f) => f.sourceTaskId === 't-cross-proj'), 'Cross-project task must be excluded');
    assert.ok(!sec.findings.some((f) => f.title.includes('Secret Unauthorized Topic')), 'Unauthorized recording must be excluded');
    console.log('PASS 1: Verified links (all 3 types), unverified fallback, deduplication, and authorization exclusions verified');
  }

  // Group 2: Insufficient data, malformed sources, & agenda truncation disclosures
  {
    const emptyRes = buildProjectContinuitySection({
      projectId: 'proj-empty',
      tasks: [],
      recordings: [],
      continuitySources: emptySources(),
      isTruncated: false,
      dateRange,
      referenceDate: refDate,
      authorizedScope: { projectIds: ['proj-empty'], taskIds: [], recordingIds: [] },
    });
    assert.equal(emptyRes.section.status, 'insufficient_data');
    assert.equal(emptyRes.section.findings.length, 0);
    assert.ok(emptyRes.section.limitations.length >= 1);

    const truncRes = buildProjectContinuitySection({
      projectId: 'proj-a',
      tasks: tasksProjA.slice(0, 4),
      recordings: [rec1],
      continuitySources: emptySources({ truncatedSources: true, warnings: ['Continuity source limit reached'] }),
      isTruncated: false,
      dateRange,
      referenceDate: refDate,
      maxAgendaItems: 1,
      authorizedScope: scopeA,
    });
    assert.equal(truncRes.section.status, 'truncated');
    assert.equal(truncRes.section.findings.length, 1);
    assert.ok(truncRes.section.unresolvedItemsCount > 1);
    assert.equal(truncRes.section.structuredAgendaRef?.truncated, true);
    assert.ok(truncRes.section.limitations.some((l) => /limit|omitted|truncat/i.test(l)));
    console.log('PASS 2: Insufficient data, agenda truncation, and source limitation disclosures verified');
  }

  // Group 3: Portfolio isolation & forged relationship fail-closed validation
  {
    const tasksProjB = [
      {
        id: 't-b1',
        projectId: 'proj-b',
        title: 'Tenant B Commitment',
        status: 'pending',
        dueDate: '2026-12-01',
        assigneeEmail: 'b@other.com',
        createdAt: '2026-11-20T10:00:00.000Z',
      },
    ];
    const portfolioScope = {
      projectIds: ['proj-a', 'proj-b'],
      taskIds: ['t-rec-linked', 't-b1'],
      recordingIds: ['rec-1'],
    };
    const portSec = buildPortfolioContinuitySection({
      perProjectInputs: [
        { projectId: 'proj-a', tasks: [tasksProjA[0]], recordings: [rec1], continuitySources: emptySources() },
        { projectId: 'proj-b', tasks: tasksProjB, recordings: [], continuitySources: emptySources() },
      ],
      isTruncated: false,
      dateRange,
      referenceDate: refDate,
      authorizedScope: portfolioScope,
    });
    assert.equal(portSec.status, 'complete');
    assert.equal(portSec.structuredAgendaRef, null);
    assert.ok(portSec.findings.some((f) => f.projectId === 'proj-a' && f.sourceTaskId === 't-rec-linked'));
    assert.ok(portSec.findings.some((f) => f.projectId === 'proj-b' && f.sourceTaskId === 't-b1'));

    // Forged relationship must fail contract validation
    const forgedValidation = validateIntelligenceSectionContract(
      {
        ...portSec,
        findings: [
          {
            itemId: 'forged-1',
            category: 'unresolved_commitments',
            projectId: 'proj-a',
            title: 'Forged Link',
            reason: 'Forged',
            sourceTaskId: 't-rec-linked',
            sourceRecordingIds: ['rec-1'],
            hasVerifiedExecutionLink: true,
            verifiedExecutionLink: {
              linkedTaskId: 't-rec-linked',
              relationshipType: 'task_source_recording',
              sourceRecordId: 'rec-1',
              projectId: 'proj-a',
            },
          },
        ],
        unresolvedItemsCount: 1,
      },
      {
        authorizedScope: portfolioScope,
        trustedSourceResolutionAvailable: true,
        authoritativeExecutionLinks: [], // Empty authoritative links -> forged link rejected!
        continuityResolutionIds: [],
        followUpMeetingIds: [],
      }
    );
    assert.equal(forgedValidation.valid, false, 'Forged verified relationship must fail contract validation');

    assert.throws(
      () =>
        buildProjectContinuitySection({
          projectId: 'proj-a',
          tasks: [tasksProjA[0]],
          recordings: [rec1],
          isTruncated: false,
          referenceDate: '2026-02-30', // invalid date triggers fail-closed error
          authorizedScope: scopeA,
        }),
      (err) => err instanceof ExecutionIntelligenceValidationError
    );
    console.log('PASS 3: Portfolio isolation, forged relationship rejection, and fail-closed validation verified');
  }

  // Group 4: XLSX/PPTX Management Review report compatibility
  {
    const continuityRes = buildProjectContinuitySection({
      projectId: 'proj-a',
      tasks: tasksProjA.slice(0, 4),
      recordings: [rec1],
      continuitySources: sourcesProjA,
      isTruncated: false,
      dateRange,
      referenceDate: refDate,
      authorizedScope: scopeA,
    });
    const sampleMgmt: ManagementReviewData = {
      projectId: 'proj-a',
      projectName: 'Project A',
      reportingPeriod: dateRange,
      generatedAt: `${refDate}T00:00:00.000Z`,
      executiveSummary: ['Summary'],
      metrics: {
        totalTasks: 4,
        completedTasks: 0,
        inProgressTasks: 1,
        pendingTasks: 3,
        overdueTasks: 4,
        tasksWithoutDeadline: 0,
        tasksDueNext7Days: 0,
        blockedTasks: 0,
      },
      majorMilestones: [],
      keyDecisions: [],
      blockersAndRisks: [],
      overdueCommitments: [],
      sourceMeetings: [],
      deterministicIntelligence: {
        continuity: continuityRes.section,
      },
    };
    assert.ok((await generateManagementReviewExcel(sampleMgmt)).length > 0);
    assert.ok((await generateManagementReviewPowerPoint(sampleMgmt)).length > 0);
    console.log('PASS 4: Management Review XLSX & PPTX compatibility with continuity section verified');
  }

  // Group 5: Continuity source collection failure transparency (empty vs failed vs partial vs portfolio)
  {
    const makeControlledDb = (failSource?: ContinuitySourceName, withValidData = false) => ({
      collection: (colName: string) => {
        if (colName === 'projects') {
          return {
            doc: () => ({
              collection: (subName: string) => {
                if (subName === 'followUpRecommendations') {
                  return {
                    limit: () => ({
                      get: async () => {
                        if (failSource === 'recommendations') {
                          throw new Error('SENSITIVE_INTERNAL_DB_ERROR_SECRET');
                        }
                        return { docs: [] };
                      },
                    }),
                  };
                }
                return { limit: () => ({ get: async () => ({ docs: [] }) }) };
              },
            }),
          };
        }
        return {
          where: () => ({
            limit: () => ({
              get: async () => {
                if (colName === failSource) {
                  throw new Error('SENSITIVE_INTERNAL_DB_ERROR_SECRET');
                }
                if (withValidData && colName === 'continuityResolutions') {
                  return {
                    docs: [
                      {
                        id: 'cr-ok',
                        data: () => ({ projectId: 'proj-a', taskId: 't-cr-linked', itemId: 'topic-1', outcome: 'deferred' }),
                      },
                    ],
                  };
                }
                return { docs: [] };
              },
            }),
          }),
        };
      },
    });

    // 5a. Successful empty query is NOT reported as a failure
    const emptyCollected = await collectProjectContinuitySources(makeControlledDb(undefined), 'proj-a');
    assert.deepEqual(emptyCollected.failedSources, []);
    assert.equal(emptyCollected.warnings.length, 0);
    assert.equal(emptyCollected.limitations?.length, 0);
    for (const s of ['taskExceptions', 'continuityResolutions', 'followUpMeetings', 'meetingSessions', 'recommendations'] as const) {
      assert.equal(emptyCollected.sourceStatuses?.[s]?.status, 'ok');
      assert.equal(emptyCollected.sourceStatuses?.[s]?.count, 0);
    }

    // 5b. Each source failure is independently tracked without exposing sensitive details, and other sources remain usable
    for (const src of ['taskExceptions', 'continuityResolutions', 'followUpMeetings', 'meetingSessions', 'recommendations'] as const) {
      const failedCol = await collectProjectContinuitySources(makeControlledDb(src, true), 'proj-a');
      assert.deepEqual(failedCol.failedSources, [src]);
      assert.equal(failedCol.sourceStatuses?.[src]?.status, 'failed');
      assert.ok(failedCol.warnings.some((w) => w.includes(src) && !w.includes('SENSITIVE_INTERNAL_DB_ERROR_SECRET')));
      assert.ok(failedCol.limitations?.some((l) => l.includes(src) && !l.includes('SENSITIVE_INTERNAL_DB_ERROR_SECRET')));
      if (src !== 'continuityResolutions') {
        assert.equal(failedCol.continuityResolutions.length, 1, `Other sources must remain usable when ${src} fails`);
        assert.equal(failedCol.sourceStatuses?.continuityResolutions?.status, 'ok');
      }

      // Partial source failure cannot produce status: 'complete'
      const partialRes = buildProjectContinuitySection({
        projectId: 'proj-a',
        tasks: tasksProjA.slice(0, 4),
        recordings: [rec1],
        continuitySources: failedCol,
        isTruncated: false,
        dateRange,
        referenceDate: refDate,
        authorizedScope: scopeA,
      });
      assert.equal(partialRes.section.status, 'partial', `Source failure (${src}) must not produce complete status`);
      assert.ok(partialRes.section.limitations.some((l) => l.includes(src)));

      // Portfolio preserves failure disclosure and status: 'partial'
      const partialPort = buildPortfolioContinuitySection({
        perProjectInputs: [
          { projectId: 'proj-a', tasks: tasksProjA.slice(0, 4), recordings: [rec1], continuitySources: failedCol },
        ],
        isTruncated: false,
        dateRange,
        referenceDate: refDate,
        authorizedScope: scopeA,
      });
      assert.equal(partialPort.status, 'partial', `Portfolio must not produce complete status when ${src} fails`);
      assert.ok(partialPort.limitations.some((l) => l.includes(src)));
    }
    console.log('PASS 5: Continuity source failure transparency (empty vs failed, all 5 sources, partial & portfolio) verified');
  }

  console.log('=== ALL WS2 PHASE 5C.4 CONTINUITY INTELLIGENCE TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
