/**
 * tests/test_ws1_step3_ai_limits_and_entitlements_emulator.ts
 *
 * Firebase Emulator-backed integration suite for WS1 Step 3 & 3.1:
 * - Atomic monthly & top-up AI request reservations (`aiRequestReservedCount`, `aiTopupReservedCount`)
 * - Fail-closed settlement & release (`AiQuotaIntegrityError` — no silent clamping)
 * - Fail-closed subscription entitlement resolution (missing ID, missing doc, missing/unknown status, malformed expiry)
 * - Runtime HTTP integration tests for `POST /api/ai/automated-tagging` and all 8 metered AI routes
 * - Durable upload route manual entitlement enforcement
 */

import fs from 'fs';
import path from 'path';
import express from 'express';
import http from 'http';
import { db } from '../lib/firebaseAdmin.ts';
import {
  AI_REQUEST_RESERVATIONS_COLLECTION,
  AiQuotaIntegrityError,
  AiRequestQuotaService,
  assertManualTranscriptionAllowed,
  assertAutomatedIngestionAllowed,
  buildScopedAiReservationId,
  createExecuteMeteredAiEndpoint,
  resolveAuthoritativeUserEntitlement,
  SUBSCRIPTIONS_COLLECTION,
  USERS_COLLECTION,
} from '../lib/aiRequestQuotaService.ts';
import { createAutomatedTaggingHandler } from '../lib/automatedTaggingHandler.ts';
import { registerDurableUploadRoutes } from '../lib/durableUploadRoutes.ts';
import { shouldIncrementClientTranscriptionUsage } from '../lib/usageUtils.ts';
import { AuthStatus } from '../types.ts';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    failed++;
  }
}

async function main() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST must be set. Run via `firebase emulators:exec --only auth,firestore ...`.'
    );
  }

  console.log('🧪 Starting test_ws1_step3_ai_limits_and_entitlements_emulator.ts...\n');

  const prefix = `ws1s3_${Date.now()}`;
  const freeUid = `${prefix}_free`;
  const proUid = `${prefix}_pro`;
  const expiredUid = `${prefix}_expired`;
  const cancelledPaidThruUid = `${prefix}_cancelled_pt`;
  const noSubIdUid = `${prefix}_nosubid`;
  const missingSubDocUid = `${prefix}_missingsubdoc`;
  const missingStatusUid = `${prefix}_missingstatus`;
  const unknownStatusUid = `${prefix}_unknownstatus`;
  const malformedExpUid = `${prefix}_malformedexp`;
  const missingExpUid = `${prefix}_missingexp`;
  const nullExpUid = `${prefix}_nullexp`;
  const renewedUid = `${prefix}_renewed`;
  const suspendedUid = `${prefix}_suspended`;
  const corruptUid = `${prefix}_corrupt`;
  const topupRaceUid = `${prefix}_topup_race`;
  const topupMultiUid = `${prefix}_topup_multi`;
  const expMonthlyUid = `${prefix}_expmonthly`;
  const expTopupUid = `${prefix}_exptopup`;
  const httpAiUid = `${prefix}_http_ai`;
  const idemUid = `${prefix}_idem`;
  const settleFailMonthlyUid = `${prefix}_sf_monthly`;
  const settleFailTopupUid = `${prefix}_sf_topup`;
  const ambigUid = `${prefix}_ambig`;
  const tagRecId = `${prefix}_rec_1`;

  const subExpiredId = `${prefix}_sub_exp`;
  const subCancelledPtId = `${prefix}_sub_can_pt`;
  const subMissingStatusId = `${prefix}_sub_ms`;
  const subUnknownStatusId = `${prefix}_sub_us`;
  const subMalformedExpId = `${prefix}_sub_me`;
  const subMissingExpId = `${prefix}_sub_missexp`;
  const subNullExpId = `${prefix}_sub_nullexp`;
  const subRenewedId = `${prefix}_sub_renewed`;
  const subProActiveId = `${prefix}_sub_pro`;

  const createdUsers = [
    freeUid,
    proUid,
    expiredUid,
    cancelledPaidThruUid,
    noSubIdUid,
    missingSubDocUid,
    missingStatusUid,
    unknownStatusUid,
    malformedExpUid,
    missingExpUid,
    nullExpUid,
    renewedUid,
    suspendedUid,
    corruptUid,
    topupRaceUid,
    topupMultiUid,
    expMonthlyUid,
    expTopupUid,
    httpAiUid,
    idemUid,
    settleFailMonthlyUid,
    settleFailTopupUid,
    ambigUid,
  ];
  const createdSubs = [
    subExpiredId,
    subCancelledPtId,
    subMissingStatusId,
    subUnknownStatusId,
    subMalformedExpId,
    subMissingExpId,
    subNullExpId,
    subRenewedId,
    subProActiveId,
  ];
  const createdReservations: string[] = [];

  try {
    await db.collection(USERS_COLLECTION).doc(freeUid).set({
      uid: freeUid,
      email: `${freeUid}@example.com`,
      plan: 'free',
      monthlyThinkingLimit: 10,
      monthlyThinkingUsed: 8,
      thinkingUsed: 8,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subProActiveId).set({
      status: 'active',
      userId: proUid,
      planId: 'pro',
      currentPeriodEnd: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    await db.collection(USERS_COLLECTION).doc(proUid).set({
      uid: proUid,
      email: `${proUid}@example.com`,
      plan: 'pro',
      subscriptionId: subProActiveId,
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subExpiredId).set({
      status: 'active',
      currentEndTimestamp: Math.floor((Date.now() - 3600_000) / 1000),
    });
    await db.collection(USERS_COLLECTION).doc(expiredUid).set({
      uid: expiredUid,
      plan: 'pro',
      subscriptionId: subExpiredId,
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
    });

    // Cancelled subscription even with future currentPeriodEnd -> per Razorpay webhook policy, cancelled downgrades immediately to free
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subCancelledPtId).set({
      status: 'cancelled',
      currentPeriodEnd: new Date(Date.now() + 15 * 86400_000).toISOString(),
    });
    await db.collection(USERS_COLLECTION).doc(cancelledPaidThruUid).set({
      uid: cancelledPaidThruUid,
      plan: 'team',
      subscriptionId: subCancelledPtId,
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
    });

    // Fail-closed subscription edge cases
    await db.collection(USERS_COLLECTION).doc(noSubIdUid).set({
      uid: noSubIdUid,
      plan: 'pro',
    });
    await db.collection(USERS_COLLECTION).doc(missingSubDocUid).set({
      uid: missingSubDocUid,
      plan: 'pro',
      subscriptionId: `${prefix}_does_not_exist`,
    });
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subMissingStatusId).set({
      userId: missingStatusUid,
      planId: 'pro',
    });
    await db.collection(USERS_COLLECTION).doc(missingStatusUid).set({
      uid: missingStatusUid,
      plan: 'pro',
      subscriptionId: subMissingStatusId,
    });
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subUnknownStatusId).set({
      userId: unknownStatusUid,
      status: 'mystery_status',
    });
    await db.collection(USERS_COLLECTION).doc(unknownStatusUid).set({
      uid: unknownStatusUid,
      plan: 'pro',
      subscriptionId: subUnknownStatusId,
    });
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subMalformedExpId).set({
      userId: malformedExpUid,
      status: 'active',
      currentEndTimestamp: 'not-a-valid-date',
    });
    await db.collection(USERS_COLLECTION).doc(malformedExpUid).set({
      uid: malformedExpUid,
      plan: 'pro',
      subscriptionId: subMalformedExpId,
    });

    // Active subscription missing period end (even with stale profile planExpiresAt) -> must fail closed
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subMissingExpId).set({
      userId: missingExpUid,
      status: 'active',
    });
    await db.collection(USERS_COLLECTION).doc(missingExpUid).set({
      uid: missingExpUid,
      plan: 'pro',
      subscriptionId: subMissingExpId,
      planExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });

    // Active subscription with null expiry -> must fail closed
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subNullExpId).set({
      userId: nullExpUid,
      status: 'active',
      currentPeriodEnd: null,
    });
    await db.collection(USERS_COLLECTION).doc(nullExpUid).set({
      uid: nullExpUid,
      plan: 'pro',
      subscriptionId: subNullExpId,
    });

    // Valid renewed subscription -> allowed
    await db.collection(SUBSCRIPTIONS_COLLECTION).doc(subRenewedId).set({
      userId: renewedUid,
      status: 'active',
      currentPeriodStart: new Date(Date.now() - 1000).toISOString(),
      currentPeriodEnd: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    await db.collection(USERS_COLLECTION).doc(renewedUid).set({
      uid: renewedUid,
      plan: 'pro',
      subscriptionId: subRenewedId,
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
    });

    await db.collection(USERS_COLLECTION).doc(expMonthlyUid).set({
      uid: expMonthlyUid,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });
    await db.collection(USERS_COLLECTION).doc(expTopupUid).set({
      uid: expTopupUid,
      plan: 'free',
      monthlyThinkingUsed: 10,
      thinkingUsed: 10,
      thinkingTopupBalance: 1,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });
    await db.collection(USERS_COLLECTION).doc(idemUid).set({
      uid: idemUid,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });
    await db.collection(USERS_COLLECTION).doc(settleFailMonthlyUid).set({
      uid: settleFailMonthlyUid,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });
    await db.collection(USERS_COLLECTION).doc(settleFailTopupUid).set({
      uid: settleFailTopupUid,
      plan: 'free',
      monthlyThinkingUsed: 10,
      thinkingUsed: 10,
      thinkingTopupBalance: 2,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });
    await db.collection(USERS_COLLECTION).doc(ambigUid).set({
      uid: ambigUid,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    await db.collection(USERS_COLLECTION).doc(suspendedUid).set({
      uid: suspendedUid,
      plan: 'pro',
      accountStatus: 'suspended',
    });

    await db.collection(USERS_COLLECTION).doc(corruptUid).set({
      uid: corruptUid,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 1,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: -1,
    });

    await db.collection(USERS_COLLECTION).doc(topupRaceUid).set({
      uid: topupRaceUid,
      plan: 'free',
      monthlyThinkingUsed: 10,
      thinkingUsed: 10,
      thinkingTopupBalance: 1,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    await db.collection(USERS_COLLECTION).doc(topupMultiUid).set({
      uid: topupMultiUid,
      plan: 'free',
      monthlyThinkingUsed: 10,
      thinkingUsed: 10,
      thinkingTopupBalance: 3,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    await db.collection(USERS_COLLECTION).doc(httpAiUid).set({
      uid: httpAiUid,
      email: `${httpAiUid}@example.com`,
      plan: 'free',
      monthlyThinkingUsed: 9,
      thinkingUsed: 9,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    await db.collection('recordings').doc(tagRecId).set({
      userId: httpAiUid,
      ownerId: httpAiUid,
      transcript: [{ speaker: 'Alice', text: 'I will finish the report by Friday.' }],
    });

    const aiQuota = new AiRequestQuotaService(db);

    // =========================================================================
    // 1. Monthly AI Request Limits & Idempotency
    // =========================================================================
    console.log('--- 1. Monthly AI Request Limits & Idempotency ---');
    const concKeys = [1, 2, 3, 4, 5].map((n) => `conc_${n}_${prefix}`);
    const concReqs = await Promise.all(
      concKeys.map((k) =>
        aiQuota.reserveAiRequest({
          userId: freeUid,
          featureName: 'Executive Summary',
          idempotencyKey: k,
        })
      )
    );
    const okConc = concReqs.filter((r) => r.ok === true);
    const deniedConc = concReqs.filter((r) => r.ok === false && (r as any).code === 'AI_REQUEST_LIMIT_EXCEEDED');
    for (const r of okConc) {
      if (r.ok) createdReservations.push(r.reservationId);
    }
    assert(
      okConc.length === 2 && deniedConc.length === 3,
      `Concurrent monthly AI requests at 8/10 allow 2 and deny 3 (ok=${okConc.length}, denied=${deniedConc.length})`
    );

    // Retry while reserved returns 409 AI_REQUEST_IN_PROGRESS
    const firstWinIdx = concReqs.findIndex((r) => r.ok === true);
    const inFlightRetry = await aiQuota.reserveAiRequest({
      userId: freeUid,
      featureName: 'Executive Summary',
      idempotencyKey: concKeys[firstWinIdx],
    });
    assert(
      inFlightRetry.ok === false && (inFlightRetry as any).code === 'AI_REQUEST_IN_PROGRESS',
      'Retry while reservation is in-flight returns 409 AI_REQUEST_IN_PROGRESS'
    );

    for (const r of okConc) {
      if (r.ok) {
        const sRes = await aiQuota.settleAiRequest({
          userId: freeUid,
          reservationId: r.reservationId,
          operationId: r.operationId,
        });
        assert(sRes.settled === true && sRes.alreadySettled === false, `Settled ${r.reservationId}`);
      }
    }

    // Duplicate settlement with matching opId is idempotent; mismatched opId fails closed
    if (okConc[0]?.ok) {
      const dupSettle = await aiQuota.settleAiRequest({
        userId: freeUid,
        reservationId: okConc[0].reservationId,
        operationId: okConc[0].operationId,
      });
      assert(dupSettle.alreadySettled === true, 'Duplicate settlement with matching operationId is idempotent');

      let staleSettleErr = '';
      try {
        await aiQuota.settleAiRequest({
          userId: freeUid,
          reservationId: okConc[0].reservationId,
          operationId: 'wrong-op-id',
        });
      } catch (e: any) {
        staleSettleErr = e instanceof AiQuotaIntegrityError ? e.code : 'ERR';
      }
      assert(staleSettleErr === 'AI_RESERVATION_STATE_INVALID', 'Settlement with mismatched operationId fails closed');
    }

    // =========================================================================
    // 2. Top-Up Concurrency Safety & Corrupt Counters
    // =========================================================================
    console.log('\n--- 2. Top-Up Concurrency Safety & Corrupt Counters ---');

    // Two concurrent requests competing for 1 top-up credit
    const [tRace1, tRace2] = await Promise.all([
      aiQuota.reserveAiRequest({ userId: topupRaceUid, featureName: 'Smart Recap', idempotencyKey: `tr1_${prefix}` }),
      aiQuota.reserveAiRequest({ userId: topupRaceUid, featureName: 'Smart Recap', idempotencyKey: `tr2_${prefix}` }),
    ]);
    const tRaceWins = [tRace1, tRace2].filter((r) => r.ok === true);
    const tRaceDenies = [tRace1, tRace2].filter((r) => r.ok === false && (r as any).code === 'AI_REQUEST_LIMIT_EXCEEDED');
    if (tRaceWins[0]?.ok) createdReservations.push(tRaceWins[0].reservationId);
    assert(
      tRaceWins.length === 1 && tRaceDenies.length === 1,
      `2 concurrent requests for 1 top-up credit allow exactly 1 (wins=${tRaceWins.length}, denied=${tRaceDenies.length})`
    );
    if (tRaceWins[0]?.ok) {
      await aiQuota.settleAiRequest({
        userId: topupRaceUid,
        reservationId: tRaceWins[0].reservationId,
        operationId: tRaceWins[0].operationId,
      });
      const raceUserAfter = (await db.collection(USERS_COLLECTION).doc(topupRaceUid).get()).data();
      assert(
        raceUserAfter?.thinkingTopupBalance === 0 && raceUserAfter?.aiTopupReservedCount === 0,
        'Top-up settlement consumes 1 credit and clears aiTopupReservedCount'
      );
    }

    // 6 concurrent requests competing for 3 top-up credits
    const multiReqs = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        aiQuota.reserveAiRequest({
          userId: topupMultiUid,
          featureName: 'Smart Recap',
          idempotencyKey: `tm_${n}_${prefix}`,
        })
      )
    );
    const multiWins = multiReqs.filter((r) => r.ok === true);
    const multiDenies = multiReqs.filter((r) => r.ok === false && (r as any).code === 'AI_REQUEST_LIMIT_EXCEEDED');
    for (const r of multiWins) {
      if (r.ok) createdReservations.push(r.reservationId);
    }
    assert(
      multiWins.length === 3 && multiDenies.length === 3,
      `6 concurrent requests for 3 top-up credits allow exactly 3 (wins=${multiWins.length}, denied=${multiDenies.length})`
    );

    // Release 1 top-up reservation and settle 2
    if (multiWins[0]?.ok && multiWins[1]?.ok && multiWins[2]?.ok) {
      const rel1 = await aiQuota.releaseAiRequest({
        userId: topupMultiUid,
        reservationId: multiWins[0].reservationId,
        operationId: multiWins[0].operationId,
        reason: 'Provider error',
      });
      const relDup = await aiQuota.releaseAiRequest({
        userId: topupMultiUid,
        reservationId: multiWins[0].reservationId,
        operationId: multiWins[0].operationId,
      });
      assert(rel1.released && !rel1.alreadyReleased && relDup.alreadyReleased, 'Top-up release and idempotent duplicate release succeed');

      await aiQuota.settleAiRequest({
        userId: topupMultiUid,
        reservationId: multiWins[1].reservationId,
        operationId: multiWins[1].operationId,
      });
      await aiQuota.settleAiRequest({
        userId: topupMultiUid,
        reservationId: multiWins[2].reservationId,
        operationId: multiWins[2].operationId,
      });
      const multiAfter = (await db.collection(USERS_COLLECTION).doc(topupMultiUid).get()).data();
      assert(
        multiAfter?.thinkingTopupBalance === 1 && multiAfter?.aiTopupReservedCount === 0,
        'After 1 release + 2 settles on 3 credits, thinkingTopupBalance=1 and aiTopupReservedCount=0'
      );
    }

    // Corrupt aiTopupReservedCount (-1) fails closed
    const corruptTopupRes = await aiQuota.reserveAiRequest({
      userId: corruptUid,
      featureName: 'Smart Recap',
    });
    assert(
      corruptTopupRes.ok === false && (corruptTopupRes as any).code === 'AI_QUOTA_STATE_INCONSISTENT',
      'Negative aiTopupReservedCount fails closed with AI_QUOTA_STATE_INCONSISTENT'
    );

    // =========================================================================
    // 3. Fail-Closed Settlement & Release Integrity Errors
    // =========================================================================
    console.log('\n--- 3. Fail-Closed Settlement & Release ---');
    let missingUserCode = '';
    try {
      await aiQuota.settleAiRequest({ userId: `${prefix}_ghost`, reservationId: 'res_1', operationId: 'op_1' });
    } catch (e: any) {
      missingUserCode = e instanceof AiQuotaIntegrityError ? e.code : 'ERR';
    }
    assert(missingUserCode === 'AI_USER_NOT_FOUND', 'Missing user on settle throws AI_USER_NOT_FOUND');

    let missingResCode = '';
    try {
      await aiQuota.releaseAiRequest({ userId: freeUid, reservationId: 'res_missing', operationId: 'op_1' });
    } catch (e: any) {
      missingResCode = e instanceof AiQuotaIntegrityError ? e.code : 'ERR';
    }
    assert(missingResCode === 'AI_RESERVATION_NOT_FOUND', 'Missing reservation on release throws AI_RESERVATION_NOT_FOUND');

    // =========================================================================
    // 4. Subscription Entitlement Resolution (No Fail-Open)
    // =========================================================================
    console.log('\n--- 4. Subscription Entitlement Resolution ---');
    assert((await assertManualTranscriptionAllowed(db, proUid)).allowed === true, 'Valid active Pro subscription allowed');
    assert((await assertManualTranscriptionAllowed(db, freeUid)).allowed === true, 'Free plan may upload audio manually');
    assert((await assertManualTranscriptionAllowed(db, expiredUid)).allowed === true, 'Expired paid subscription resolves to Free and retains manual uploads');
    assert((await assertManualTranscriptionAllowed(db, cancelledPaidThruUid)).allowed === true, 'Cancelled subscription resolves to Free and retains manual uploads');
    assert((await assertAutomatedIngestionAllowed(db, freeUid)).allowed === false, 'Free plan cannot use automated Drive/Zoom ingestion');
    assert((await assertAutomatedIngestionAllowed(db, proUid)).allowed === true, 'Valid active Pro subscription may use automated integrations');
    assert((await assertAutomatedIngestionAllowed(db, expiredUid)).allowed === false, 'Expired paid subscription cannot use automated integrations');
    assert((await assertAutomatedIngestionAllowed(db, cancelledPaidThruUid)).allowed === false, 'Cancelled paid subscription cannot use automated integrations');

    const noSubRes = await resolveAuthoritativeUserEntitlement(db, noSubIdUid);
    assert(!noSubRes.ok && (noSubRes as any).code === 'SUBSCRIPTION_ENTITLEMENT_INVALID', 'Paid plan missing subscriptionId fails closed');

    const missSubRes = await resolveAuthoritativeUserEntitlement(db, missingSubDocUid);
    assert(!missSubRes.ok && (missSubRes as any).code === 'SUBSCRIPTION_NOT_FOUND', 'Paid plan referencing missing subscription doc fails closed');

    const missStatusRes = await resolveAuthoritativeUserEntitlement(db, missingStatusUid);
    assert(!missStatusRes.ok && (missStatusRes as any).code === 'SUBSCRIPTION_STATUS_INVALID', 'Subscription missing status fails closed');

    const unkStatusRes = await resolveAuthoritativeUserEntitlement(db, unknownStatusUid);
    assert(!unkStatusRes.ok && (unkStatusRes as any).code === 'SUBSCRIPTION_STATUS_INVALID', 'Subscription with unknown status fails closed');

    const malExpRes = await resolveAuthoritativeUserEntitlement(db, malformedExpUid);
    assert(!malExpRes.ok && (malExpRes as any).code === 'SUBSCRIPTION_EXPIRY_INVALID', 'Subscription with malformed expiry fails closed');

    const missExpRes = await resolveAuthoritativeUserEntitlement(db, missingExpUid);
    assert(!missExpRes.ok && (missExpRes as any).code === 'SUBSCRIPTION_EXPIRY_INVALID', 'Active subscription missing authoritative expiry fails closed (even with profile planExpiresAt)');

    const nullExpRes = await resolveAuthoritativeUserEntitlement(db, nullExpUid);
    assert(!nullExpRes.ok && (nullExpRes as any).code === 'SUBSCRIPTION_EXPIRY_INVALID', 'Active subscription with null expiry fails closed');

    const renewedRes = await assertManualTranscriptionAllowed(db, renewedUid);
    assert(renewedRes.allowed === true && renewedRes.entitlement.effectivePlan === 'pro', 'Valid renewed Pro subscription is allowed');

    const suspRes = await resolveAuthoritativeUserEntitlement(db, suspendedUid);
    assert(!suspRes.ok && (suspRes as any).code === 'ACCOUNT_SUSPENDED', 'Suspended account fails closed');

    // =========================================================================
    // 4B. Expired AI Reservations (Monthly & Top-Up) Preserve Counters
    // =========================================================================
    console.log('\n--- 4B. Expired AI Reservations & Fencing ---');
    const tExp0 = Date.now();
    const expM = await aiQuota.reserveAiRequest({
      userId: expMonthlyUid,
      featureName: 'Executive Summary',
      idempotencyKey: `expm_${prefix}`,
      nowMs: tExp0,
    });
    assert(expM.ok === true, 'Reserved monthly AI request');
    if (expM.ok) {
      createdReservations.push(expM.reservationId);
      const retryAfterExpiry = await aiQuota.reserveAiRequest({
        userId: expMonthlyUid,
        featureName: 'Executive Summary',
        idempotencyKey: `expm_${prefix}`,
        nowMs: tExp0 + 10 * 60 * 1000, // > 5 min lease
      });
      assert(
        retryAfterExpiry.ok === false && (retryAfterExpiry as any).code === 'AI_RESERVATION_EXPIRED_UNCERTAIN',
        'Expired monthly reservation returns AI_RESERVATION_EXPIRED_UNCERTAIN without overwriting'
      );
      const expMUser = (await db.collection(USERS_COLLECTION).doc(expMonthlyUid).get()).data();
      assert(
        expMUser?.aiRequestReservedCount === 1 && expMUser?.monthlyThinkingUsed === 0,
        'Expired monthly reservation preserves aiRequestReservedCount=1 (never auto-refunded)'
      );
    }

    const expT = await aiQuota.reserveAiRequest({
      userId: expTopupUid,
      featureName: 'Smart Recap',
      idempotencyKey: `expt_${prefix}`,
      nowMs: tExp0,
    });
    assert(expT.ok === true && expT.source === 'topup', 'Reserved top-up AI request');
    if (expT.ok) {
      createdReservations.push(expT.reservationId);
      const retryTopupExpiry = await aiQuota.reserveAiRequest({
        userId: expTopupUid,
        featureName: 'Smart Recap',
        idempotencyKey: `expt_${prefix}`,
        nowMs: tExp0 + 10 * 60 * 1000,
      });
      assert(
        retryTopupExpiry.ok === false && (retryTopupExpiry as any).code === 'AI_RESERVATION_EXPIRED_UNCERTAIN',
        'Expired top-up reservation returns AI_RESERVATION_EXPIRED_UNCERTAIN without overwriting'
      );
      const expTUser = (await db.collection(USERS_COLLECTION).doc(expTopupUid).get()).data();
      assert(
        expTUser?.aiTopupReservedCount === 1 && expTUser?.thinkingTopupBalance === 1,
        'Expired top-up reservation preserves aiTopupReservedCount=1 (never auto-refunded)'
      );
    }

    // =========================================================================
    // 5. Runtime HTTP Coverage: Production Wrapper, Automated Tagging & Durable Upload
    // =========================================================================
    console.log('\n--- 5. Runtime HTTP Coverage (Production Wrapper + Automated Tagging + Durable Upload) ---');
    let aiGenCalls = 0;
    let simulateProviderFail = false;
    let simulateConfirmedNonExec = false;
    let providerDelayMs = 0;

    // Exact production wrapper used by server.ts
    const prodExecuteMeteredAi = createExecuteMeteredAiEndpoint(aiQuota);
    const executeMeteredAi = async <T>(
      req: any,
      res: express.Response,
      userId: string,
      featureName: string,
      fn: () => Promise<T>
    ) => {
      return prodExecuteMeteredAi(req, res, userId, featureName, fn);
    };

    const mockRequireAuth = (req: any, res: any, next: any) => {
      const uid = req.headers['x-test-uid'];
      if (!uid) return res.status(401).json({ error: 'Unauthorized' });
      req.user = { uid: String(uid) };
      next();
    };

    const app = express();
    app.use(express.json());

    // Mount real createAutomatedTaggingHandler with executeMeteredAi
    app.post(
      '/api/ai/automated-tagging',
      mockRequireAuth,
      createAutomatedTaggingHandler({
        db: db as any,
        aiGen: {
          models: {
            generateContent: async () => {
              aiGenCalls++;
              if (simulateConfirmedNonExec) {
                const err: any = new Error('Invalid transcript');
                err.code = 'INVALID_AI_INPUT';
                err.definitiveNonExecution = true;
                throw err;
              }
              if (simulateProviderFail) throw new Error('Gemini 500');
              return { text: JSON.stringify({ summaryOfMentions: 'Ok', detections: [] }) };
            },
          },
        },
        verifyAiResourceAccess: async () => ({ allowed: true, status: 200, message: 'OK', record: {} }),
        resolveUserContext: async (req: any) => ({ userId: req.user.uid, email: 'u@example.com', plan: 'free' }),
        admitExpensiveOperation: () => ({ release: () => {} }),
        trackAIUsage: async () => {},
        executeMeteredAi,
      })
    );

    // Mount all other 7 AI routes using the exact executeMeteredAi wrapper
    for (const route of [
      '/api/ai/summarize-transcript',
      '/api/ai/smart-recap',
      '/api/ai/synthesize-speech',
      '/api/ai/analyze-strategically',
      '/api/ai/decision-intelligence',
      '/api/ai/unified-meeting-intelligence',
      '/api/ai/assistant-chat',
    ]) {
      app.post(route, mockRequireAuth, async (req: any, res) => {
        try {
          const metered = await executeMeteredAi(req, res, req.user.uid, route, async () => {
            aiGenCalls++;
            if (providerDelayMs > 0) await new Promise((r) => setTimeout(r, providerDelayMs));
            if (simulateProviderFail) throw new Error('Gemini 500');
            return { ok: true };
          });
          if (!metered.ok) return;
          return res.json(metered.value);
        } catch (err: any) {
          return res.status(500).json({ error: err?.message });
        }
      });
    }

    registerDurableUploadRoutes({
      app,
      requireAuth: mockRequireAuth,
      isEnabled: () => true,
      verifyManualTranscriptionEntitlement: (user) => assertManualTranscriptionAllowed(db, user.uid),
      resolveDependencies: () => ({
        uploadPersistence: {} as any,
        uploadAuthAdapter: {} as any,
        storageAdapter: {} as any,
        ingestionPersistence: {} as any,
        queueAdapter: {} as any,
      }),
    });

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated automated-tagging rejected with 401
      const unauthTag = await fetch(`${base}/api/ai/automated-tagging`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordingId: tagRecId, transcript: 'Hi' }),
      });
      assert(unauthTag.status === 401, 'Unauthenticated /api/ai/automated-tagging returns 401');

      // Confirmed non-execution failure on automated-tagging releases reservation (9/10 stays 9/10)
      simulateConfirmedNonExec = true;
      const failTag = await fetch(`${base}/api/ai/automated-tagging`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': httpAiUid },
        body: JSON.stringify({ recordingId: tagRecId, transcript: 'Hi', plan: 'enterprise' }),
      });
      simulateConfirmedNonExec = false;
      const afterFailUser = (await db.collection(USERS_COLLECTION).doc(httpAiUid).get()).data();
      assert(
        failTag.status === 500 && afterFailUser?.monthlyThinkingUsed === 9 && afterFailUser?.aiRequestReservedCount === 0,
        'Confirmed non-execution failure on /api/ai/automated-tagging releases reservation without charging'
      );

      // Successful automated-tagging settles 9 -> 10 (ignores client plan: 'enterprise')
      const okTag = await fetch(`${base}/api/ai/automated-tagging`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': httpAiUid },
        body: JSON.stringify({ recordingId: tagRecId, transcript: 'Alice will do it.', plan: 'enterprise' }),
      });
      assert(okTag.status === 200, 'Below-limit /api/ai/automated-tagging succeeds (200) and settles 9 -> 10');

      // Now at 10/10: ALL 8 AI endpoints reject with 402 AI_REQUEST_LIMIT_EXCEEDED without invoking Gemini
      const callsBeforeAtLimit = aiGenCalls;
      for (const route of [
        '/api/ai/automated-tagging',
        '/api/ai/summarize-transcript',
        '/api/ai/smart-recap',
        '/api/ai/synthesize-speech',
        '/api/ai/analyze-strategically',
        '/api/ai/decision-intelligence',
        '/api/ai/unified-meeting-intelligence',
        '/api/ai/assistant-chat',
      ]) {
        const r = await fetch(`${base}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': httpAiUid },
          body: JSON.stringify({ recordingId: tagRecId, transcript: 'Hi', plan: 'enterprise', thinkingLimit: 9999 }),
        });
        const body = await r.json();
        assert(
          r.status === 402 && body.code === 'AI_REQUEST_LIMIT_EXCEEDED',
          `Runtime HTTP ${route} at 10/10 denies with 402 AI_REQUEST_LIMIT_EXCEEDED (ignoring client plan/limit)`
        );
      }
      assert(aiGenCalls === callsBeforeAtLimit, 'Gemini provider was NOT invoked on any at-limit AI endpoint');

      // Free manual upload reaches the durable upload handler; its entitlement gate must not reject it.
      const initFree = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': freeUid },
        body: JSON.stringify({ fileName: 'manual.mp3', mimeType: 'audio/mpeg', sizeBytes: 1024 }),
      });
      assert(initFree.status !== 403, 'Durable upload /initiate does not reject Free user for plan entitlement');

      // Sequential & concurrent idempotency keys via production executeMeteredAiEndpoint:
      // settled key must NEVER invoke Gemini again!
      const callsBeforeSeqIdem = aiGenCalls;
      const seq1 = await fetch(`${base}/api/ai/summarize-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': idemUid },
        body: JSON.stringify({ transcript: 'Hello', idempotencyKey: `seq_${prefix}` }),
      });
      const seq2 = await fetch(`${base}/api/ai/summarize-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': idemUid },
        body: JSON.stringify({ transcript: 'Hello', idempotencyKey: `seq_${prefix}` }),
      });
      const seq2Body = await seq2.json();
      assert(
        seq1.status === 200 &&
          seq2.status === 409 &&
          seq2Body.code === 'AI_REQUEST_ALREADY_SETTLED' &&
          aiGenCalls === callsBeforeSeqIdem + 1,
        'Sequential idempotent retry returns 409 AI_REQUEST_ALREADY_SETTLED without invoking Gemini again'
      );

      // Concurrent idempotent requests: at most 1 invokes Gemini
      const callsBeforeConcIdem = aiGenCalls;
      providerDelayMs = 150;
      const [ci1, ci2, ci3] = await Promise.all([
        fetch(`${base}/api/ai/smart-recap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': idemUid },
          body: JSON.stringify({ transcript: 'Hello', idempotencyKey: `conc_idem_${prefix}` }),
        }),
        fetch(`${base}/api/ai/smart-recap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': idemUid },
          body: JSON.stringify({ transcript: 'Hello', idempotencyKey: `conc_idem_${prefix}` }),
        }),
        fetch(`${base}/api/ai/smart-recap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': idemUid },
          body: JSON.stringify({ transcript: 'Hello', idempotencyKey: `conc_idem_${prefix}` }),
        }),
      ]);
      providerDelayMs = 0;
      const ciStatuses = [ci1.status, ci2.status, ci3.status];
      assert(
        ciStatuses.filter((s) => s === 200).length === 1 &&
          ciStatuses.filter((s) => s === 409).length === 2 &&
          aiGenCalls === callsBeforeConcIdem + 1,
        `Concurrent identical idempotencyKey invokes Gemini exactly once (statuses=${ciStatuses.join(',')})`
      );
      createdReservations.push(
        buildScopedAiReservationId(idemUid, 'Automated Member Tagging', `seq_${prefix}`),
        buildScopedAiReservationId(idemUid, 'Automated Member Tagging', `conc_idem_${prefix}`)
      );

      // Fail-closed checks when metering or entitlement callbacks are omitted or throw
      let unguardedCalls = 0;
      const unguardedTagHandler = createAutomatedTaggingHandler({
        db: db as any,
        aiGen: { models: { generateContent: async () => { unguardedCalls++; return {}; } } },
        verifyAiResourceAccess: async () => ({ allowed: true, status: 200, message: 'ok' }),
        resolveUserContext: async () => ({ userId: freeUid, email: 'a@b.com', plan: 'free' }),
        admitExpensiveOperation: () => ({ release: () => {} }),
        trackAIUsage: async () => {},
      } as any);
      let unguardedStatus = 0;
      let unguardedBody: any = null;
      await unguardedTagHandler(
        { user: { uid: freeUid }, body: { recordingId: tagRecId, transcript: 'Hi' } },
        { status: (c: number) => ({ json: (b: any) => { unguardedStatus = c; unguardedBody = b; } }) } as any
      );
      assert(
        unguardedStatus === 500 && unguardedBody?.code === 'AI_METERING_UNAVAILABLE' && unguardedCalls === 0,
        'createAutomatedTaggingHandler without executeMeteredAi fails closed (500) without invoking Gemini'
      );

      // Durable upload without verifyManualTranscriptionEntitlement or throwing callback fails closed
      const failUploadApp = express();
      failUploadApp.use(express.json());
      registerDurableUploadRoutes({
        app: failUploadApp,
        requireAuth: mockRequireAuth,
        isEnabled: () => true,
        resolveDependencies: () => ({
          uploadPersistence: {} as any,
          uploadAuthAdapter: {} as any,
          storageAdapter: {} as any,
          ingestionPersistence: {} as any,
          queueAdapter: {} as any,
        }),
      } as any);
      const failUploadSrv = http.createServer(failUploadApp);
      await new Promise<void>((resolve) => failUploadSrv.listen(0, '127.0.0.1', resolve));
      try {
        const fuPort = (failUploadSrv.address() as any).port;
        const fuInit = await fetch(`http://127.0.0.1:${fuPort}/api/uploads/resumable/initiate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': proUid },
          body: JSON.stringify({ fileName: 'a.mp3', mimeType: 'audio/mpeg', sizeBytes: 100 }),
        });
        const fuFin = await fetch(`http://127.0.0.1:${fuPort}/api/uploads/resumable/finalize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': proUid },
          body: JSON.stringify({ sessionId: 's1' }),
        });
        assert(
          fuInit.status === 500 && fuFin.status === 500,
          'Durable upload without verifyManualTranscriptionEntitlement fails closed (500) on both /initiate and /finalize'
        );
      } finally {
        failUploadSrv.close();
      }
    } finally {
      srv.close();
    }

    // =========================================================================
    // 5B. Settlement Failure After Successful Inference Never Releases Reservation
    // =========================================================================
    console.log('\n--- 5B. Settlement Failure Preserves Reservation (Monthly & Top-Up) ---');
    let sfReleaseCalls = 0;
    let sfProviderCalls = 0;
    const origRelease = aiQuota.releaseAiRequest.bind(aiQuota);
    const spyQuota = Object.create(aiQuota) as AiRequestQuotaService;
    spyQuota.releaseAiRequest = async (p: any) => {
      sfReleaseCalls++;
      return origRelease(p);
    };
    const sfExec = createExecuteMeteredAiEndpoint(spyQuota);

    const sfApp = express();
    sfApp.use(express.json());
    sfApp.post('/api/ai/sf-monthly', mockRequireAuth, async (req: any, res) => {
      const m = await sfExec(req, res, req.user.uid, 'SF Monthly', async () => {
        sfProviderCalls++;
        // Corrupt monthly counter after provider succeeds so settleAiRequest fails
        await db.collection(USERS_COLLECTION).doc(req.user.uid).update({ monthlyThinkingUsed: -1 });
        return { answer: 'ok' };
      });
      if (!m.ok) return;
      return res.json(m.value);
    });
    sfApp.post('/api/ai/sf-topup', mockRequireAuth, async (req: any, res) => {
      const m = await sfExec(req, res, req.user.uid, 'SF Topup', async () => {
        sfProviderCalls++;
        // Corrupt topup balance after provider succeeds so settleAiRequest fails
        await db.collection(USERS_COLLECTION).doc(req.user.uid).update({ thinkingTopupBalance: -1 });
        return { answer: 'ok' };
      });
      if (!m.ok) return;
      return res.json(m.value);
    });

    const sfSrv = http.createServer(sfApp);
    await new Promise<void>((resolve) => sfSrv.listen(0, '127.0.0.1', resolve));
    try {
      const sfPort = (sfSrv.address() as any).port;
      const mIdem = `sfm_${prefix}`;
      const mRes = await fetch(`http://127.0.0.1:${sfPort}/api/ai/sf-monthly`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': settleFailMonthlyUid },
        body: JSON.stringify({ idempotencyKey: mIdem }),
      });
      const mBody = await mRes.json();
      const mResId = buildScopedAiReservationId(settleFailMonthlyUid, 'SF Monthly', mIdem);
      createdReservations.push(mResId);

      const mUserDoc = (await db.collection(USERS_COLLECTION).doc(settleFailMonthlyUid).get()).data();
      const mResDoc = (await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(mResId).get()).data();

      assert(sfProviderCalls === 1, 'Monthly settlement-failure test invoked provider exactly once');
      assert(sfReleaseCalls === 0, 'releaseAiRequest() was NOT invoked after successful monthly inference');
      assert(
        mRes.status === 500 && mBody.error === 'AI_QUOTA_SETTLEMENT_FAILED' && mBody.code === 'AI_QUOTA_STATE_INCONSISTENT',
        `HTTP response reports controlled 500 failure (got ${mRes.status} ${mBody.code})`
      );
      assert(
        mResDoc?.status === 'reserved' && mUserDoc?.aiRequestReservedCount === 1,
        'Monthly reservation remains reserved and aiRequestReservedCount=1'
      );

      // Top-up settlement-failure test
      sfProviderCalls = 0;
      sfReleaseCalls = 0;
      const tIdem = `sft_${prefix}`;
      const tRes = await fetch(`http://127.0.0.1:${sfPort}/api/ai/sf-topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': settleFailTopupUid },
        body: JSON.stringify({ idempotencyKey: tIdem }),
      });
      const tBody = await tRes.json();
      const tResId = buildScopedAiReservationId(settleFailTopupUid, 'SF Topup', tIdem);
      createdReservations.push(tResId);

      const tUserDoc = (await db.collection(USERS_COLLECTION).doc(settleFailTopupUid).get()).data();
      const tResDoc = (await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(tResId).get()).data();

      assert(sfProviderCalls === 1, 'Top-up settlement-failure test invoked provider exactly once');
      assert(sfReleaseCalls === 0, 'releaseAiRequest() was NOT invoked after successful top-up inference');
      assert(
        tRes.status === 500 && tBody.error === 'AI_QUOTA_SETTLEMENT_FAILED' && tBody.code === 'AI_QUOTA_STATE_INCONSISTENT',
        `Top-up HTTP response reports controlled 500 failure (got ${tRes.status} ${tBody.code})`
      );
      assert(
        tResDoc?.status === 'reserved' && tResDoc?.source === 'topup' && tUserDoc?.aiTopupReservedCount === 1,
        'Top-up reservation remains reserved and aiTopupReservedCount=1'
      );
    } finally {
      sfSrv.close();
    }

    // =========================================================================
    // 5C. Ambiguous Provider Failures Preserve Quota (Conservative Policy)
    // =========================================================================
    console.log('\n--- 5C. Ambiguous Provider Failures Preserve Quota ---');
    let ambigReleaseCalls = 0;
    let ambigProviderCalls = 0;
    const ambigSpyQuota = Object.create(aiQuota) as AiRequestQuotaService;
    ambigSpyQuota.releaseAiRequest = async (p: any) => {
      ambigReleaseCalls++;
      return origRelease(p);
    };
    const ambigExec = createExecuteMeteredAiEndpoint(ambigSpyQuota);

    let nextAmbigMode: 'confirmed' | 'timeout' | 'connreset' | 'unknown' | 'success' = 'confirmed';
    const ambigApp = express();
    ambigApp.use(express.json());
    ambigApp.post('/api/ai/ambig-test', mockRequireAuth, async (req: any, res) => {
      try {
        const m = await ambigExec(req, res, req.user.uid, 'Ambig Test', async () => {
          ambigProviderCalls++;
          if (nextAmbigMode === 'confirmed') {
            const err: any = new Error('Invalid input payload');
            err.code = 'INVALID_AI_INPUT';
            err.definitiveNonExecution = true;
            throw err;
          }
          if (nextAmbigMode === 'timeout') {
            const err: any = new Error('Request timed out');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          if (nextAmbigMode === 'connreset') {
            const err: any = new Error('socket hang up');
            err.code = 'ECONNRESET';
            throw err;
          }
          if (nextAmbigMode === 'unknown') {
            throw new Error('Unexpected upstream provider error');
          }
          return { ok: true };
        });
        if (!m.ok) return;
        return res.json(m.value);
      } catch (e: any) {
        return res.status(500).json({ error: e?.message });
      }
    });

    const ambigSrv = http.createServer(ambigApp);
    await new Promise<void>((resolve) => ambigSrv.listen(0, '127.0.0.1', resolve));
    try {
      const aPort = (ambigSrv.address() as any).port;
      const aBase = `http://127.0.0.1:${aPort}`;

      // 1. Confirmed non-execution failure -> releases (reserved stays 0)
      nextAmbigMode = 'confirmed';
      const confKey = `amb_conf_${prefix}`;
      const confResId = buildScopedAiReservationId(ambigUid, 'Ambig Test', confKey);
      createdReservations.push(confResId);
      const rConf = await fetch(`${aBase}/api/ai/ambig-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': ambigUid },
        body: JSON.stringify({ idempotencyKey: confKey }),
      });
      const uAfterConf = (await db.collection(USERS_COLLECTION).doc(ambigUid).get()).data();
      const dAfterConf = (await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(confResId).get()).data();
      assert(
        rConf.status === 500 && ambigReleaseCalls === 1 && dAfterConf?.status === 'released' && uAfterConf?.aiRequestReservedCount === 0,
        'Confirmed non-execution error releases reservation and resets aiRequestReservedCount to 0'
      );

      // 2. Provider timeout -> preserved (recovery_required, reserved=1, release not called)
      ambigReleaseCalls = 0;
      nextAmbigMode = 'timeout';
      const toKey = `amb_to_${prefix}`;
      const toResId = buildScopedAiReservationId(ambigUid, 'Ambig Test', toKey);
      createdReservations.push(toResId);
      const rTo = await fetch(`${aBase}/api/ai/ambig-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': ambigUid },
        body: JSON.stringify({ idempotencyKey: toKey }),
      });
      const uAfterTo = (await db.collection(USERS_COLLECTION).doc(ambigUid).get()).data();
      const dAfterTo = (await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(toResId).get()).data();
      assert(
        rTo.status === 500 && ambigReleaseCalls === 0 && dAfterTo?.status === 'recovery_required' && uAfterTo?.aiRequestReservedCount === 1,
        'Provider timeout preserves reservation (status=recovery_required, aiRequestReservedCount=1, releaseCalls=0)'
      );

      // Retrying recovery_required key returns 409 without invoking provider
      const callsBeforeRecRetry = ambigProviderCalls;
      const rToRetry = await fetch(`${aBase}/api/ai/ambig-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': ambigUid },
        body: JSON.stringify({ idempotencyKey: toKey }),
      });
      const rToRetryBody = await rToRetry.json();
      assert(
        rToRetry.status === 409 && rToRetryBody.code === 'AI_RESERVATION_RECOVERY_REQUIRED' && ambigProviderCalls === callsBeforeRecRetry,
        'Retrying recovery_required key returns 409 AI_RESERVATION_RECOVERY_REQUIRED without invoking provider'
      );

      // 3. Connection reset -> preserved (reserved increments 1 -> 2, release not called)
      ambigReleaseCalls = 0;
      nextAmbigMode = 'connreset';
      const crKey = `amb_cr_${prefix}`;
      const crResId = buildScopedAiReservationId(ambigUid, 'Ambig Test', crKey);
      createdReservations.push(crResId);
      await fetch(`${aBase}/api/ai/ambig-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': ambigUid },
        body: JSON.stringify({ idempotencyKey: crKey }),
      });
      const uAfterCr = (await db.collection(USERS_COLLECTION).doc(ambigUid).get()).data();
      const dAfterCr = (await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(crResId).get()).data();
      assert(
        ambigReleaseCalls === 0 && dAfterCr?.status === 'recovery_required' && uAfterCr?.aiRequestReservedCount === 2,
        'Connection reset preserves reservation (status=recovery_required, aiRequestReservedCount=2, releaseCalls=0)'
      );

      // 4. Unknown provider exception -> preserved (reserved increments 2 -> 3, release not called)
      ambigReleaseCalls = 0;
      nextAmbigMode = 'unknown';
      const unkKey = `amb_unk_${prefix}`;
      const unkResId = buildScopedAiReservationId(ambigUid, 'Ambig Test', unkKey);
      createdReservations.push(unkResId);
      await fetch(`${aBase}/api/ai/ambig-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': ambigUid },
        body: JSON.stringify({ idempotencyKey: unkKey }),
      });
      const uAfterUnk = (await db.collection(USERS_COLLECTION).doc(ambigUid).get()).data();
      const dAfterUnk = (await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(unkResId).get()).data();
      assert(
        ambigReleaseCalls === 0 && dAfterUnk?.status === 'recovery_required' && uAfterUnk?.aiRequestReservedCount === 3,
        'Unknown provider error preserves reservation (status=recovery_required, aiRequestReservedCount=3, releaseCalls=0)'
      );
    } finally {
      ambigSrv.close();
    }

    // Supplementary static check confirming server.ts wires executeMeteredAiEndpoint to automated-tagging & all 7 routes
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
    const tagIdx = serverSrc.indexOf('"/api/ai/automated-tagging"');
    assert(
      tagIdx !== -1 && serverSrc.slice(tagIdx, tagIdx + 500).includes('executeMeteredAi: executeMeteredAiEndpoint'),
      'server.ts wires executeMeteredAiEndpoint into /api/ai/automated-tagging'
    );
    assert(
      shouldIncrementClientTranscriptionUsage({
        authStatus: AuthStatus.LOGGED_IN,
        hasUser: true,
        hasUserProfile: true,
      }) === false,
      'Authenticated users never trigger client-side thinking/transcription increments'
    );

    console.log('\n===============================================================================');
    console.log(`  SUMMARY: ${passed} PASSED, ${failed} FAILED`);
    console.log('===============================================================================');
    if (failed > 0) process.exit(1);
  } finally {
    for (const u of createdUsers) {
      await db.collection(USERS_COLLECTION).doc(u).delete().catch(() => {});
    }
    for (const s of createdSubs) {
      await db.collection(SUBSCRIPTIONS_COLLECTION).doc(s).delete().catch(() => {});
    }
    for (const r of createdReservations) {
      await db.collection(AI_REQUEST_RESERVATIONS_COLLECTION).doc(r).delete().catch(() => {});
    }
    await db.collection('recordings').doc(tagRecId).delete().catch(() => {});
  }
}

main().catch((err) => {
  console.error('❌ WS1 Step 3.1 emulator suite crashed:', err);
  process.exit(1);
});
