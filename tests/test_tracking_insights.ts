/**
 * Test Suite: Workstream 4 Step 4.2 — Tracking Insights Context & UI State Derivation
 *
 * Covers:
 * 1. Route handler authorization & validation (400 invalid ID, 404 missing, 403 viewer/tenant mismatch, 200 ok).
 * 2. Historical context supply to evaluateExecutionRisks across meetings, continuityResolutions,
 *    decisions (decisionHistory), and meetingSnapshots (top-level + project subcollection).
 * 3. Tenant & project isolation filtering out foreign org/project records.
 * 4. Explicit historicalDataLimitations reporting when sources are empty, fail, or hit scan caps.
 * 5. Pure UI state helper (deriveTrackingInsightsUiState) across loading, error, empty_with_limitations,
 *    empty_clean, and ready states without fabricating risks or overwriting incomplete context with clean.
 */

import { strict as assert } from 'assert';
import {
  MAX_TRACKING_SCAN_DOCS,
  deriveTrackingInsightsUiState,
  evaluateProjectTrackingInsights,
  createTrackingInsightsRouteHandler,
} from '../lib/trackingInsightsService.ts';

type CollectionRecord = { id: string; [key: string]: any };

class MockQuery {
  private docsData: CollectionRecord[];
  private filters: Array<{ field: string; op: string; val: any }> = [];
  private maxLimit: number | null = null;
  private shouldFail: boolean;

  constructor(
    docsData: CollectionRecord[],
    opts: { filters?: Array<{ field: string; op: string; val: any }>; maxLimit?: number | null; shouldFail?: boolean } = {}
  ) {
    this.docsData = docsData;
    this.filters = opts.filters || [];
    this.maxLimit = opts.maxLimit ?? null;
    this.shouldFail = Boolean(opts.shouldFail);
  }

  where(field: string, op: string, val: any): MockQuery {
    return new MockQuery(this.docsData, {
      filters: [...this.filters, { field, op, val }],
      maxLimit: this.maxLimit,
      shouldFail: this.shouldFail,
    });
  }

  limit(n: number): MockQuery {
    return new MockQuery(this.docsData, {
      filters: this.filters,
      maxLimit: n,
      shouldFail: this.shouldFail,
    });
  }

  async get() {
    if (this.shouldFail) {
      throw new Error('Simulated Firestore query failure');
    }
    let filtered = this.docsData.filter((doc) =>
      this.filters.every((f) => {
        const value = doc[f.field];
        if (f.op === '==') return value === f.val;
        if (f.op === 'array-contains') return Array.isArray(value) && value.includes(f.val);
        return false;
      })
    );
    if (typeof this.maxLimit === 'number') {
      filtered = filtered.slice(0, this.maxLimit);
    }
    const docs = filtered.map((d) => ({
      id: d.id,
      data: () => ({ ...d }),
    }));
    return {
      empty: docs.length === 0,
      docs,
    };
  }
}

class MockDb {
  private collections: Record<string, CollectionRecord[]>;
  private subCollections: Record<string, Record<string, Record<string, CollectionRecord[]>>>;
  private failingCollections: Set<string>;

  constructor(
    collections: Record<string, CollectionRecord[]> = {},
    subCollections: Record<string, Record<string, Record<string, CollectionRecord[]>>> = {},
    failingCollections: string[] = []
  ) {
    this.collections = collections;
    this.subCollections = subCollections;
    this.failingCollections = new Set(failingCollections);
  }

  collection(name: string) {
    const records = this.collections[name] || [];
    const shouldFail = this.failingCollections.has(name);
    const self = this;

    return {
      where(field: string, op: string, val: any) {
        return new MockQuery(records, { shouldFail }).where(field, op, val);
      },
      limit(n: number) {
        return new MockQuery(records, { shouldFail }).limit(n);
      },
      async get() {
        return new MockQuery(records, { shouldFail }).get();
      },
      doc(docId: string) {
        return {
          collection(subName: string) {
            const subRecords = self.subCollections?.[name]?.[docId]?.[subName] || [];
            const subFailing = self.failingCollections.has(`${name}/${subName}`);
            return {
              where(field: string, op: string, val: any) {
                return new MockQuery(subRecords, { shouldFail: subFailing }).where(field, op, val);
              },
              limit(n: number) {
                return new MockQuery(subRecords, { shouldFail: subFailing }).limit(n);
              },
              async get() {
                return new MockQuery(subRecords, { shouldFail: subFailing }).get();
              },
            };
          },
        };
      },
    };
  }
}

function createMockRes() {
  const result: { statusCode: number; body: any } = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      result.statusCode = code;
      return this;
    },
    json(payload: any) {
      result.body = payload;
      return this;
    },
  };
  return { res, result };
}

function legacyEvalStub(tasks: any[], exceptions: any[]) {
  return {
    metrics: {
      healthScore: 84,
      overdueTasksCount: tasks.filter((t) => t.status === 'pending').length,
      dueSoonTasksCount: 0,
      blockedTasksCount: 0,
      blockedByOverduePrereqCount: 0,
      openExceptionsCount: exceptions.length,
      evaluatedAt: '2026-11-11T10:00:00.000Z',
    },
    risks: [
      {
        taskId: tasks[0]?.id || 'legacy_task_1',
        taskTitle: tasks[0]?.title || 'Legacy Task',
        category: 'overdue',
        severity: 'high',
        details: 'Overdue task',
        detectedAt: '2026-11-11T10:00:00.000Z',
      },
    ],
  };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 4.2 — Tracking Insights Context & UI Integration Test Suite');
  console.log('================================================================================\n');

  const projectId = 'proj_track_42';
  const orgId = 'org_alpha';

  // 1. Authorization & validation checks on route handler
  {
    const db = new MockDb();
    const accessStub = async (_db: any, user: any, pid: string) => {
      if (pid === 'proj_missing') {
        return { hasAccess: false, notFound: true, permissions: { canView: false } };
      }
      if (!user || user.uid === 'outsider') {
        return { hasAccess: false, notFound: false, permissions: { canView: false } };
      }
      return {
        hasAccess: true,
        notFound: false,
        permissions: { canView: true },
        project: { id: pid, organizationId: orgId },
      };
    };

    const handler = createTrackingInsightsRouteHandler({
      db,
      resolveProjectAccess: accessStub,
      evaluateLegacyTasksRisk: legacyEvalStub,
    });

    // 400 invalid projectId
    const badReq: any = { params: { projectId: 'invalid id!' }, user: { uid: 'u1', organizationId: orgId } };
    const badRes = createMockRes();
    await handler(badReq, badRes.res);
    assert.equal(badRes.result.statusCode, 400, 'Invalid projectId should return 400');

    // 404 project not found
    const missingReq: any = { params: { projectId: 'proj_missing' }, user: { uid: 'u1', organizationId: orgId } };
    const missingRes = createMockRes();
    await handler(missingReq, missingRes.res);
    assert.equal(missingRes.result.statusCode, 404, 'Missing project should return 404');

    // 403 unauthorized viewer
    const deniedReq: any = { params: { projectId }, user: { uid: 'outsider', organizationId: orgId } };
    const deniedRes = createMockRes();
    await handler(deniedReq, deniedRes.res);
    assert.equal(deniedRes.result.statusCode, 403, 'Unauthorized viewer should return 403');

    // 403 cross-tenant caller org mismatch
    const crossTenantReq: any = { params: { projectId }, user: { uid: 'u1', organizationId: 'org_other' } };
    const crossTenantRes = createMockRes();
    await handler(crossTenantReq, crossTenantRes.res);
    assert.equal(crossTenantRes.result.statusCode, 403, 'Cross-tenant org caller should return 403');

    // 200 authorized viewer
    const okReq: any = { params: { projectId }, user: { uid: 'u1', organizationId: orgId } };
    const okRes = createMockRes();
    await handler(okReq, okRes.res);
    assert.equal(okRes.result.statusCode, 200, 'Authorized viewer should return 200');
    assert.equal(okRes.result.body.success, true);
    assert.equal(Array.isArray(okRes.result.body.deterministicRisks), true);
    assert.equal(Array.isArray(okRes.result.body.historicalDataLimitations), true);
    console.log('✅ Test 1 passed: Route handler enforces 400/404/403 authorization & tenant checks.');
  }

  // 2. Historical context aggregation (meetings, continuityResolutions, decisions, meetingSnapshots) + tenant filtering
  {
    const db = new MockDb(
      {
        tasks: [
          {
            id: 'task_drift_1',
            projectId,
            organizationId: orgId,
            title: 'Finalize SOC2 Evidence Pack',
            status: 'in_progress',
            progressPercentage: 40,
            createdAt: '2026-10-10T09:00:00Z',
            dueDate: '2026-11-20',
          },
          {
            id: 'task_foreign',
            projectId,
            organizationId: 'org_foreign',
            title: 'Cross-Tenant Leak Task',
            status: 'pending',
            createdAt: '2026-09-01T09:00:00Z',
          },
        ],
        taskExceptions: [
          {
            id: 'exc_1',
            projectId,
            organizationId: orgId,
            taskId: 'task_drift_1',
            status: 'open',
            severity: 'high',
          },
        ],
        recordings: [
          {
            id: 'rec_1',
            projectId,
            organizationId: orgId,
            title: 'Weekly Security Sync 1',
            createdAt: '2026-10-25T10:00:00Z',
          },
          {
            id: 'rec_shared',
            projectIds: [projectId],
            organizationId: orgId,
            title: 'Shared Cross-Team Sync',
            createdAt: '2026-11-01T10:00:00Z',
          },
          {
            id: 'rec_foreign',
            projectId,
            organizationId: 'org_foreign',
            title: 'Foreign Org Recording',
            createdAt: '2026-11-02T10:00:00Z',
          },
        ],
        meetingSessions: [
          {
            id: 'sess_1',
            projectId,
            organizationId: orgId,
            recordingId: 'rec_1',
            title: 'Weekly Security Sync 1',
            createdAt: '2026-10-25T10:00:00Z',
          },
          {
            id: 'sess_2',
            projectIds: [projectId],
            organizationId: orgId,
            title: 'Weekly Security Sync 2',
            createdAt: '2026-11-05T10:00:00Z',
          },
        ],
        continuityResolutions: [
          {
            id: 'cont_1',
            projectId,
            organizationId: orgId,
            taskId: 'task_drift_1',
            resolutionStatus: 'carryover',
            createdAt: '2026-11-05T10:30:00Z',
          },
        ],
        decisionHistory: [
          {
            id: 'dec_1',
            projectId,
            organizationId: orgId,
            title: 'Require quarterly SOC2 audit pack before GA',
            status: 'active',
            createdAt: '2026-10-20T12:00:00Z',
          },
          {
            id: 'dec_foreign',
            projectId,
            organizationId: 'org_foreign',
            title: 'Foreign Decision',
          },
        ],
        meetingSnapshots: [
          {
            id: 'snap_1',
            projectId,
            organizationId: orgId,
            meetingId: 'rec_1',
            recordingId: 'rec_1',
            timestamp: '2026-10-25T10:00:00Z',
            tasks: [
              {
                taskId: 'task_drift_1',
                title: 'Finalize SOC2 Evidence Pack',
                status: 'in_progress',
                progressPercentage: 65,
              },
            ],
          },
        ],
        trackingMonitoringJobs: [
          {
            id: 'job_1',
            projectId,
            status: 'completed',
            completedAt: new Date().toISOString(),
          },
        ],
      },
      {
        projects: {
          [projectId]: {
            meetingSnapshots: [
              {
                id: 'snap_2',
                projectId,
                organizationId: orgId,
                meetingId: 'sess_2',
                meetingSessionId: 'sess_2',
                timestamp: '2026-11-05T10:00:00Z',
                tasks: [
                  {
                    taskId: 'task_drift_1',
                    title: 'Finalize SOC2 Evidence Pack',
                    status: 'in_progress',
                    progressPercentage: 40,
                  },
                ],
              },
            ],
          },
        },
      }
    );

    const payload = await evaluateProjectTrackingInsights({
      db,
      projectId,
      organizationId: orgId,
      evaluateLegacyTasksRisk: legacyEvalStub,
      referenceDate: '2026-11-11',
    });

    assert.equal(payload.contextCoverage.tasksCount, 1, 'Foreign task should be filtered out');
    assert.equal(payload.contextCoverage.meetingsCount, 4, 'Should aggregate primary + shared recordings & sessions');
    assert.equal(payload.contextCoverage.continuityResolutionsCount, 1);
    assert.equal(payload.contextCoverage.decisionsCount, 1, 'Foreign decision should be filtered out');
    assert.equal(payload.contextCoverage.meetingSnapshotsCount, 2, 'Should merge top-level and subcollection snapshots');
    assert.equal(payload.metrics.monitoringStatus, 'healthy');

    const driftRisks = payload.deterministicRisks.filter((r) => r.riskType === 'progress_drift');
    assert.equal(driftRisks.length > 0, true, 'Comparable meetingSnapshots showing 65% -> 40% regression should emit progress_drift');
    assert.equal(
      payload.deterministicRisks.some((r) => r.title.includes('Cross-Tenant Leak Task')),
      false,
      'Foreign tenant tasks must never leak into risks'
    );
    console.log('✅ Test 2 passed: All 4 historical context collections supplied & tenant-isolated.');
  }

  // 3. Explicit limitations reporting on missing, failing, and truncated sources
  {
    // 3a: Empty history -> honest limitations, zero fabricated progress_drift
    const emptyDb = new MockDb({
      tasks: [
        {
          id: 'task_recent',
          projectId,
          organizationId: orgId,
          title: 'Recent Active Task',
          status: 'pending',
          createdAt: '2026-11-10T10:00:00Z',
        },
      ],
    });
    const emptyPayload = await evaluateProjectTrackingInsights({
      db: emptyDb,
      projectId,
      organizationId: orgId,
      evaluateLegacyTasksRisk: legacyEvalStub,
      referenceDate: '2026-11-11',
    });
    assert.equal(
      emptyPayload.deterministicRisks.filter((r) => r.riskType === 'progress_drift').length,
      0,
      'Empty snapshots must never fabricate progress_drift risks'
    );
    assert.equal(
      emptyPayload.historicalDataLimitations.length > 0,
      true,
      'Missing snapshot history must surface explicit historicalDataLimitations'
    );

    // 3b: Source failure & MAX_TRACKING_SCAN_DOCS truncation reporting
    const overLimitTasks: CollectionRecord[] = Array.from({ length: MAX_TRACKING_SCAN_DOCS + 5 }, (_, idx) => ({
      id: `t_${idx}`,
      projectId,
      organizationId: orgId,
      title: `Task ${idx}`,
      status: 'pending',
      createdAt: '2026-11-10T10:00:00Z',
    }));
    const degradedDb = new MockDb(
      { tasks: overLimitTasks },
      {},
      ['decisionHistory']
    );
    const degradedPayload = await evaluateProjectTrackingInsights({
      db: degradedDb,
      projectId,
      organizationId: orgId,
      evaluateLegacyTasksRisk: legacyEvalStub,
      referenceDate: '2026-11-11',
    });

    assert.equal(degradedPayload.contextCoverage.truncatedSources.includes('tasks'), true);
    assert.equal(degradedPayload.contextCoverage.failedSources.includes('decisionHistory'), true);
    assert.equal(
      degradedPayload.historicalDataLimitations.some((l) => l.includes('decisionHistory')),
      true,
      'Failed collection must emit explicit limitation message'
    );
    assert.equal(
      degradedPayload.historicalDataLimitations.some((l) => l.includes(`${MAX_TRACKING_SCAN_DOCS}`)),
      true,
      'Truncated collection must emit explicit scan-bound limitation message'
    );
    console.log('✅ Test 3 passed: Missing, failed, and scan-capped sources surface explicit limitations.');
  }

  // 4. UI state helper (deriveTrackingInsightsUiState) covers all states honestly
  {
    const loadingState = deriveTrackingInsightsUiState({
      loading: true,
      error: null,
      deterministicRisks: [],
      riskSummary: null,
      historicalDataLimitations: [],
    });
    assert.equal(loadingState.status, 'loading');

    const errorState = deriveTrackingInsightsUiState({
      loading: false,
      error: '503 Service Unavailable',
      deterministicRisks: [],
      riskSummary: null,
      historicalDataLimitations: [],
    });
    assert.equal(errorState.status, 'error');
    assert.equal(errorState.error, '503 Service Unavailable');

    const limitedEmptyState = deriveTrackingInsightsUiState({
      loading: false,
      error: null,
      deterministicRisks: [],
      riskSummary: null,
      historicalDataLimitations: ['No meeting snapshot pairs available to evaluate progress drift.'],
    });
    assert.equal(limitedEmptyState.status, 'empty_with_limitations');
    assert.equal(limitedEmptyState.hasLimitations, true);

    const cleanEmptyState = deriveTrackingInsightsUiState({
      loading: false,
      error: null,
      deterministicRisks: [],
      riskSummary: {
        totalRisks: 0,
        byType: {
          age_tier_escalation: 0,
          dependency_bottleneck: 0,
          repeated_deadline_slippage: 0,
          progress_drift: 0,
        },
        bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
      },
      historicalDataLimitations: [],
    });
    assert.equal(cleanEmptyState.status, 'empty_clean');

    const readyState = deriveTrackingInsightsUiState({
      loading: false,
      error: null,
      deterministicRisks: [
        {
          riskId: 'r1',
          riskType: 'progress_drift',
          severity: 'high',
          projectId,
          sourceEntityType: 'task',
          sourceTaskId: 't1',
          title: 'Regression detected',
          provenance: { sourceRecordingId: 'rec_1' },
          signalIds: ['s1'],
          evidence: 'Dropped from 65% to 40%',
          detectedAt: '2026-11-11T10:00:00Z',
          supportingRefs: { taskIds: ['t1'] },
          metrics: {},
        },
      ],
      riskSummary: {
        totalRisks: 1,
        byType: {
          age_tier_escalation: 0,
          dependency_bottleneck: 0,
          repeated_deadline_slippage: 0,
          progress_drift: 1,
        },
        bySeverity: { low: 0, medium: 0, high: 1, critical: 0 },
      },
      historicalDataLimitations: ['Some older recordings exceeded scan cap.'],
    });
    assert.equal(readyState.status, 'ready');
    assert.equal(readyState.hasDeterministicRisks, true);
    assert.equal(readyState.hasLimitations, true);
    assert.equal(readyState.totalDeterministicRisks, 1);
    assert.equal(readyState.summaryBySeverity.high, 1);
    assert.equal(readyState.summaryByType.progress_drift, 1);

    console.log('✅ Test 4 passed: deriveTrackingInsightsUiState handles loading, error, empty_with_limitations, empty_clean, and ready states.');
  }

  console.log('\n🎉 All Step 4.2 Tracking Insights tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});

