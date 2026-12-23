/**
 * tests/test_ws2_phase5f2_batch3_idempotency.ts
 *
 * EchoNote — Workstream 2, Phase 5F.2, Batch 3
 * Focused tests for collision-resistant, feature-scoped AI reservation identity,
 * legacy reservation compatibility, concurrent/settled/recovery/expired-uncertain
 * idempotency semantics, and report AI synthesis retry protection.
 */

import '../lib/bootstrapEnv.ts';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_REQUEST_RESERVATIONS_COLLECTION,
  AI_RESERVATION_LEASE_MS,
  AiRequestQuotaService,
  SUBSCRIPTIONS_COLLECTION,
  USERS_COLLECTION,
  buildLegacyAiReservationId,
  buildScopedAiReservationId,
} from '../lib/aiRequestQuotaService.ts';
import {
  AiSynthesisAccountingError,
  REPORT_AI_SYNTHESIS_FEATURE_NAME,
  synthesizeReportIntelligence,
} from '../lib/reportAiSynthesis.ts';

function createInMemoryQuotaDb(seed?: {
  users?: Record<string, Record<string, any>>;
  subscriptions?: Record<string, Record<string, any>>;
  reservations?: Record<string, Record<string, any>>;
}) {
  const store = new Map<string, Record<string, any>>();

  const seedCol = (col: string, entries?: Record<string, Record<string, any>>) => {
    if (!entries) return;
    for (const [id, data] of Object.entries(entries)) {
      store.set(`${col}/${id}`, structuredClone(data));
    }
  };

  seedCol(USERS_COLLECTION, seed?.users);
  seedCol(SUBSCRIPTIONS_COLLECTION, seed?.subscriptions);
  seedCol(AI_REQUEST_RESERVATIONS_COLLECTION, seed?.reservations);

  let txQueue = Promise.resolve();

  const makeDocRef = (path: string) => ({
    path,
    async get() {
      const data = store.get(path);
      return {
        exists: data !== undefined,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
  });

  return {
    store,
    collection(colName: string) {
      return {
        doc(docId: string) {
          return makeDocRef(`${colName}/${docId}`);
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = async () => {
        const stagedWrites = new Map<string, Record<string, any>>();
        const tx = {
          async get(ref: { path: string }) {
            if (stagedWrites.has(ref.path)) {
              const d = stagedWrites.get(ref.path);
              return { exists: true, data: () => structuredClone(d) };
            }
            const d = store.get(ref.path);
            return {
              exists: d !== undefined,
              data: () => (d !== undefined ? structuredClone(d) : undefined),
            };
          },
          set(ref: { path: string }, data: Record<string, any>) {
            stagedWrites.set(ref.path, structuredClone(data));
          },
          update(ref: { path: string }, patch: Record<string, any>) {
            const existing = stagedWrites.get(ref.path) ?? store.get(ref.path);
            if (!existing) {
              throw new Error(`Document not found for update: ${ref.path}`);
            }
            stagedWrites.set(ref.path, {
              ...structuredClone(existing),
              ...structuredClone(patch),
            });
          },
        };
        const result = await fn(tx);
        for (const [k, v] of stagedWrites.entries()) {
          store.set(k, v);
        }
        return result;
      };
      const next = txQueue.then(run, run);
      txQueue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
}

function makeProUserAndSub(userId = 'user_1') {
  return {
    users: {
      [userId]: {
        plan: 'pro',
        subscriptionId: 'sub_1',
        monthlyThinkingUsed: 0,
        aiRequestReservedCount: 0,
        thinkingTopupBalance: 0,
        aiTopupReservedCount: 0,
      },
    },
    subscriptions: {
      sub_1: {
        status: 'active',
        currentEndTimestamp: Date.now() + 86_400_000,
      },
    },
  };
}

function makeSynthesisInput(quotaService: AiRequestQuotaService, idempotencyKey: string, aiClient: any) {
  const period = {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    observationMode: 'current_state_snapshot' as const,
    referenceDate: '2026-01-31',
    timezone: 'UTC' as const,
    historicalComparisonSupported: false,
  };
  return {
    userId: 'user_1',
    includeAiSynthesis: true,
    reportType: 'project_status' as const,
    scopeId: 'proj_1',
    period,
    authorizedProjectIds: ['proj_1'],
    deterministicIntelligence: {
      executionSignals: {
        status: 'complete',
        period,
        totalSignals: 1,
        byType: {
          overdue_task: 1,
          due_soon_task: 0,
          blocked_task: 0,
          unassigned_task: 0,
          stale_task: 0,
          decision_without_follow_up_task: 0,
        },
        signals: [
          {
            signalId: 'sig_1',
            signalType: 'overdue_task',
            projectId: 'proj_1',
            sourceTaskId: 'task_1',
            title: 'Overdue deliverable',
            evidence: 'Task is overdue by 3 days.',
            severity: 'high',
            classification: 'deterministic_finding',
            reportingPeriod: period,
          },
        ],
        limitations: [],
        warnings: [],
      },
      riskEvaluation: {
        status: 'complete',
        period,
        totalRisks: 0,
        byType: {},
        bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
        risks: [],
        historicalDataLimitations: [],
        warnings: [],
      },
    } as any,
    provenance: {
      projectIds: ['proj_1'],
      recordingIds: ['rec_1'],
      taskIds: ['task_1'],
      decisionIds: [],
    } as any,
    isTruncated: false,
    warnings: [],
    idempotencyKey,
    aiClient,
    quotaService,
  };
}

describe('Workstream 2 Phase 5F.2 Batch 3 — Reservation Idempotency Contract', () => {
  it('1. different idempotency keys that normalize to the same sanitized value do not collide', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);

    const keyA = 'rep:alpha/beta?v=1';
    const keyB = 'rep_alpha_beta_v_1';
    assert.equal(
      buildLegacyAiReservationId('user_1', keyA),
      buildLegacyAiReservationId('user_1', keyB),
      'legacy sanitizer would have collided'
    );

    const resA = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: keyA,
    });
    const resB = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: keyB,
    });

    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    if (resA.ok && resB.ok) {
      assert.notEqual(resA.reservationId, resB.reservationId);
      assert.equal(resA.alreadySettled, false);
      assert.equal(resB.alreadySettled, false);
    }
    assert.equal(db.store.get(`${USERS_COLLECTION}/user_1`)?.aiRequestReservedCount, 2);
  });

  it('2. idempotency keys exceeding 96 chars with identical prefix do not collide', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);

    const prefix = 'a'.repeat(100);
    const keyA = `${prefix}_operation_one`;
    const keyB = `${prefix}_operation_two`;
    assert.equal(
      buildLegacyAiReservationId('user_1', keyA),
      buildLegacyAiReservationId('user_1', keyB),
      'legacy 96-char truncation would have collided'
    );

    const resA = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: keyA,
    });
    const resB = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: keyB,
    });

    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    if (resA.ok && resB.ok) {
      assert.notEqual(resA.reservationId, resB.reservationId);
    }
    assert.equal(db.store.get(`${USERS_COLLECTION}/user_1`)?.aiRequestReservedCount, 2);
  });

  it('3. identical idempotency keys across different feature names do not collide', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);
    const sharedKey = 'client-op-12345';

    const resReport = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: sharedKey,
    });
    const resRecap = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: 'Smart Recap',
      idempotencyKey: sharedKey,
    });

    assert.equal(resReport.ok, true);
    assert.equal(resRecap.ok, true);
    if (resReport.ok && resRecap.ok) {
      assert.notEqual(resReport.reservationId, resRecap.reservationId);
      assert.equal(resReport.alreadySettled, false);
      assert.equal(resRecap.alreadySettled, false);
    }
    assert.equal(db.store.get(`${USERS_COLLECTION}/user_1`)?.aiRequestReservedCount, 2);
  });

  it('4. concurrent requests with the same logical identity allow only one active reservation', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);
    const key = 'concurrent-report-op-1';

    const [r1, r2] = await Promise.all([
      quota.reserveAiRequest({
        userId: 'user_1',
        featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
        idempotencyKey: key,
      }),
      quota.reserveAiRequest({
        userId: 'user_1',
        featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
        idempotencyKey: key,
      }),
    ]);

    const successes = [r1, r2].filter((r) => r.ok === true);
    const conflicts = [r1, r2].filter((r) => r.ok === false);
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 1);
    const conflict = conflicts[0];
    if (conflict.ok === false) {
      assert.equal(conflict.status, 409);
      assert.equal(conflict.code, 'AI_REQUEST_IN_PROGRESS');
    }
    assert.equal(db.store.get(`${USERS_COLLECTION}/user_1`)?.aiRequestReservedCount, 1);
  });

  it('5. retry after successful settlement returns alreadySettled and blocks second AI provider invocation', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);
    let generateCalls = 0;

    const aiClient = {
      models: {
        async generateContent() {
          generateCalls += 1;
          return {
            text: JSON.stringify({
              conclusions: [],
              recommendations: [],
            }),
          };
        },
      },
    };

    const key = 'settled-retry-op-1';
    const first = await synthesizeReportIntelligence(makeSynthesisInput(quota, key, aiClient));
    assert.equal(first.attempted, true);
    assert.equal(generateCalls, 1);

    await assert.rejects(
      () => synthesizeReportIntelligence(makeSynthesisInput(quota, key, aiClient)),
      (err: any) => {
        assert.ok(err instanceof AiSynthesisAccountingError);
        assert.equal(err.code, 'AI_REQUEST_ALREADY_SETTLED');
        assert.equal(err.status, 409);
        return true;
      }
    );
    assert.equal(generateCalls, 1, 'provider must not be invoked a second time after settlement');
  });

  it('6. retry after ambiguous provider failure fails closed with AI_RESERVATION_RECOVERY_REQUIRED and never re-invokes provider', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);
    let generateCalls = 0;

    const aiClient = {
      models: {
        async generateContent() {
          generateCalls += 1;
          const err: any = new Error('ECONNRESET');
          err.code = 'ECONNRESET';
          throw err;
        },
      },
    };

    const key = 'ambiguous-retry-op-1';
    const first = await synthesizeReportIntelligence(makeSynthesisInput(quota, key, aiClient));
    assert.equal(first.attempted, true);
    assert.equal(first.outcomeReason, 'provider_error');
    assert.equal(first.quotaOutcome, 'recovery_required');
    assert.equal(generateCalls, 1);

    await assert.rejects(
      () => synthesizeReportIntelligence(makeSynthesisInput(quota, key, aiClient)),
      (err: any) => {
        assert.ok(err instanceof AiSynthesisAccountingError);
        assert.equal(err.code, 'AI_RESERVATION_RECOVERY_REQUIRED');
        assert.equal(err.status, 409);
        return true;
      }
    );
    assert.equal(generateCalls, 1, 'provider must not be invoked after ambiguous failure');
    assert.equal(db.store.get(`${USERS_COLLECTION}/user_1`)?.aiRequestReservedCount, 1);
  });

  it('7. expired uncertain reservation preserves counter and rejects retry with AI_RESERVATION_EXPIRED_UNCERTAIN', async () => {
    const db = createInMemoryQuotaDb(makeProUserAndSub());
    const quota = new AiRequestQuotaService(db);
    const t0 = 1_700_000_000_000;
    const key = 'expired-uncertain-op-1';

    const r1 = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: key,
      nowMs: t0,
    });
    assert.equal(r1.ok, true);

    const r2 = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: key,
      nowMs: t0 + AI_RESERVATION_LEASE_MS + 1000,
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) {
      assert.equal(r2.status, 409);
      assert.equal(r2.code, 'AI_RESERVATION_EXPIRED_UNCERTAIN');
    }
    assert.equal(db.store.get(`${USERS_COLLECTION}/user_1`)?.aiRequestReservedCount, 1);
  });

  it('8. legacy reservation records remain compatible for matching feature and isolated from other features', async () => {
    const legacyKey = 'legacy-op-key-1';
    const legacyId = buildLegacyAiReservationId('user_1', legacyKey);
    const scopedId = buildScopedAiReservationId('user_1', REPORT_AI_SYNTHESIS_FEATURE_NAME, legacyKey);
    assert.notEqual(legacyId, scopedId);

    const db = createInMemoryQuotaDb({
      ...makeProUserAndSub(),
      reservations: {
        [legacyId]: {
          reservationId: legacyId,
          userId: 'user_1',
          featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
          operationId: 'legacy_op_1',
          source: 'monthly',
          status: 'settled',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    const quota = new AiRequestQuotaService(db);

    const sameFeatureRetry = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey: legacyKey,
    });
    assert.equal(sameFeatureRetry.ok, true);
    if (sameFeatureRetry.ok) {
      assert.equal(sameFeatureRetry.alreadySettled, true);
      assert.equal(sameFeatureRetry.reservationId, legacyId);
      assert.equal(sameFeatureRetry.operationId, 'legacy_op_1');
    }

    const otherFeature = await quota.reserveAiRequest({
      userId: 'user_1',
      featureName: 'Smart Recap',
      idempotencyKey: legacyKey,
    });
    assert.equal(otherFeature.ok, true);
    if (otherFeature.ok) {
      assert.equal(otherFeature.alreadySettled, false);
      assert.notEqual(otherFeature.reservationId, legacyId);
    }
  });
});
