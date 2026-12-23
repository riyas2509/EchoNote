/**
 * tests/test_ws1_step1_guest_transcription_emulator.ts
 *
 * Firebase Emulator-backed integration suite for WS1 Step 1 Final Hardening:
 * - Real Express HTTP servers mounting `registerGuestTranscriptionRoutes` + `requireAuth`
 * - Real Firebase Firestore Emulator (`db` from `lib/firebaseAdmin.ts`)
 * - Mocked duration probe (`probeAudioDurationSeconds`), audio converter & Gemini inference
 *
 * Covers:
 * 1. Production signing-secret validation (missing/short secret fails in production, stable across instances).
 * 2. Durable multi-instance guest session issuance (`guest_ip_allowances` in Firestore):
 *    repeated creation, concurrent `Promise.all` issuance, process/instance restart, and exhausted-quota reset prevention.
 * 3. Guest conversion (`/api/guest/convert-opus`) and transcription (`/api/guest/transcribe-audio`).
 * 4. Per-file (5 min), total (15 min), replay (`409`), and failure release enforcement.
 * 5. Lease renewal heartbeat for long-running inference (> leaseDurationMs), concurrent duplicate blocking,
 *    lease loss -> `recoveryRequiredHashes` preservation (no auto-refund), stale operation fencing, and late settlement.
 * 6. Authenticated `requireAuth` protection & single-settlement `executeMeteredTranscription` in Firestore Emulator.
 */

import express from 'express';
import http from 'http';
import { db } from '../lib/firebaseAdmin.ts';
import { requireAuth } from '../middleware/auth.ts';
import { registerGuestTranscriptionRoutes } from '../lib/guestTranscriptionRoutes.ts';
import {
  deriveGuestIpHash,
  getGuestSigningSecret,
  GUEST_IP_ALLOWANCES_COLLECTION,
  GUEST_SESSIONS_COLLECTION,
  GuestQuotaIntegrityError,
  GuestTranscriptionService,
  MAX_RETAINED_RESOLVED_ARCHIVE_BUCKETS,
  signGuestSessionToken,
  validateGuestSigningSecretConfig,
  verifyGuestSessionToken,
} from '../lib/guestTranscriptionService.ts';
import {
  TranscriptionQuotaService,
  USERS_COLLECTION,
} from '../lib/transcriptionQuotaService.ts';
import { executeMeteredTranscription } from '../lib/transcriptionQuotaCoordinator.ts';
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

async function httpJson(
  baseUrl: string,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method || 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST must be set. Run via `firebase emulators:exec --only auth,firestore ...`.'
    );
  }

  console.log('🧪 Starting test_ws1_step1_guest_transcription_emulator.ts...\n');

  // =========================================================================
  // 1. Production Signing-Secret Safety
  // =========================================================================
  console.log('--- 1. Production Signing-Secret Safety ---');
  const prevNodeEnv = process.env.NODE_ENV;
  const prevGuestSecret = process.env.GUEST_SESSION_SECRET;
  const prevSessionSecret = process.env.SESSION_SECRET;

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.GUEST_SESSION_SECRET;
    delete process.env.SESSION_SECRET;

    let missingSecretThrew = false;
    try {
      validateGuestSigningSecretConfig();
    } catch {
      missingSecretThrew = true;
    }
    assert(missingSecretThrew, 'Production rejects missing GUEST_SESSION_SECRET / SESSION_SECRET');

    process.env.GUEST_SESSION_SECRET = 'too-short-secret';
    let shortSecretThrew = false;
    try {
      getGuestSigningSecret();
    } catch {
      shortSecretThrew = true;
    }
    assert(shortSecretThrew, 'Production rejects GUEST_SESSION_SECRET shorter than 32 chars');

    process.env.GUEST_SESSION_SECRET = 'prod-guest-secret-with-more-than-32-characters-123456';
    const tokenFromInstanceA = signGuestSessionToken('guest_instance_check');
    // Simulate second instance with same configured secret
    const verifiedOnInstanceB = verifyGuestSessionToken(tokenFromInstanceA);
    assert(
      verifiedOnInstanceB?.sid === 'guest_instance_check',
      'Token signed on instance A verifies on instance B with configured production secret'
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevGuestSecret === undefined) delete process.env.GUEST_SESSION_SECRET;
    else process.env.GUEST_SESSION_SECRET = prevGuestSecret;
    if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSessionSecret;
  }

  // Use a stable secret for emulator server tests
  process.env.GUEST_SESSION_SECRET = 'emulator-stable-guest-secret-32-chars-minimum-9999';

  let mockedDurationSeconds = 120;
  let inferenceCalls = 0;
  let shouldFailInference = false;
  let inferenceDelayMs = 0;

  const createTestServer = async (overrides: {
    leaseDurationMs?: number;
    heartbeatIntervalMs?: number;
    maxSessionsPerIpPerWindow?: number;
  } = {}) => {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json({ limit: '10mb' }));

    registerGuestTranscriptionRoutes(app, {
      db,
      probeAudioDurationSeconds: async () => ({ durationSeconds: mockedDurationSeconds }),
      normalizeAudioMimeType: (m?: string) => ({ containerMime: m || 'audio/webm' }),
      maxSessionsPerIpPerWindow: overrides.maxSessionsPerIpPerWindow,
      leaseDurationMs: overrides.leaseDurationMs,
      heartbeatIntervalMs: overrides.heartbeatIntervalMs,
      handleAudioConversion: async (req, res) => {
        if (!req.body?.base64Audio) {
          return res.status(400).json({ error: 'Missing base64Audio' });
        }
        return res.json({
          base64Audio: Buffer.from('converted-wav').toString('base64'),
          mimeType: 'audio/wav',
        });
      },
      runGuestInference: async () => {
        inferenceCalls++;
        if (inferenceDelayMs > 0) {
          await new Promise((r) => setTimeout(r, inferenceDelayMs));
        }
        if (shouldFailInference) {
          throw new Error('Simulated Gemini upstream error');
        }
        return {
          text: JSON.stringify({
            transcript: [{ speaker: 'Speaker 1', text: 'Guest test transcript', startTime: 0, endTime: 2 }],
            qualityScore: 92,
            summary: {
              mainTopic: 'Guest Test',
              keyPoints: ['Verified'],
              decisions: [],
              actionItems: [],
            },
          }),
        };
      },
    });

    app.post('/api/ai/transcribe-audio', requireAuth, (_req, res) => {
      res.json({ ok: true });
    });

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as any;
    return { server: srv, baseUrl: `http://127.0.0.1:${addr.port}` };
  };

  const createdGuestSessionIds: string[] = [];
  const trackedIps: string[] = [];
  const authUserId = `emu_auth_user_${Date.now()}`;

  const srv1 = await createTestServer({ maxSessionsPerIpPerWindow: 3 });
  const srv2 = await createTestServer({ maxSessionsPerIpPerWindow: 3 });

  try {
    // =========================================================================
    // 2. Durable Multi-Instance Guest Session Issuance & Quota Reset Prevention
    // =========================================================================
    console.log('\n--- 2. Durable Multi-Instance Guest Session Issuance ---');
    const abuseIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(abuseIp);

    // Concurrent issuance: 6 parallel requests from the same IP across two server instances
    const concurrentReqs = [
      httpJson(srv1.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': abuseIp } }),
      httpJson(srv2.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': abuseIp } }),
      httpJson(srv1.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': abuseIp } }),
      httpJson(srv2.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': abuseIp } }),
      httpJson(srv1.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': abuseIp } }),
      httpJson(srv2.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': abuseIp } }),
    ];
    const concurrentResults = await Promise.all(concurrentReqs);
    const issued = concurrentResults.filter((r) => r.status === 201);
    const rateLimited = concurrentResults.filter((r) => r.status === 429);
    for (const r of issued) {
      createdGuestSessionIds.push(r.data.guestSessionId);
    }
    assert(
      issued.length === 3 && rateLimited.length === 3,
      `Concurrent multi-instance session creation issued exactly 3 and rejected 3 with 429 (got ${issued.length} issued, ${rateLimited.length} 429)`
    );

    // Simulated process restart (new server instance srv3) still enforces Firestore IP allowance
    const srv3 = await createTestServer({ maxSessionsPerIpPerWindow: 3 });
    try {
      const postRestartRes = await httpJson(srv3.baseUrl, '/api/guest/session', {
        headers: { 'x-forwarded-for': abuseIp },
      });
      assert(
        postRestartRes.status === 429 && postRestartRes.data.code === 'GUEST_SESSION_RATE_LIMITED',
        'New server instance after simulated restart still blocks 4th guest session with 429'
      );
    } finally {
      srv3.server.close();
    }

    // Passing existing valid token to /api/guest/session returns existing usage without failing
    const existingToken = issued[0].data.guestToken;
    const reuseRes = await httpJson(srv2.baseUrl, '/api/guest/session', {
      headers: { 'x-forwarded-for': abuseIp, 'x-guest-token': existingToken },
    });
    assert(
      reuseRes.status === 200 && reuseRes.data.guestSessionId === issued[0].data.guestSessionId,
      'Re-validating existing guest token across instances returns existing session usage'
    );

    // =========================================================================
    // 2B. Aggregate Quota Across 3 Sessions, Concurrent Cross-Session & 24h Reset
    // =========================================================================
    console.log('\n--- 2B. Aggregate Quota Isolation Across Multiple Sessions ---');
    const aggIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(aggIp);

    // Create 3 sessions from the same quota identity
    const aggS1 = await httpJson(srv1.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': aggIp } });
    const aggS2 = await httpJson(srv2.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': aggIp } });
    const aggS3 = await httpJson(srv1.baseUrl, '/api/guest/session', { headers: { 'x-forwarded-for': aggIp } });
    assert(
      aggS1.status === 201 && aggS2.status === 201 && aggS3.status === 201,
      'Created 3 sessions for the same quota identity'
    );
    createdGuestSessionIds.push(
      aggS1.data.guestSessionId,
      aggS2.data.guestSessionId,
      aggS3.data.guestSessionId
    );

    // Consume all 15 minutes in the first session (5 + 5 + 5)
    mockedDurationSeconds = 300; // 5 min
    const c1 = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': aggS1.data.guestToken },
      body: { base64Data: Buffer.from('agg-1').toString('base64'), mimeType: 'audio/webm' },
    });
    const c2 = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': aggS1.data.guestToken },
      body: { base64Data: Buffer.from('agg-2').toString('base64'), mimeType: 'audio/webm' },
    });
    const c3 = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': aggS1.data.guestToken },
      body: { base64Data: Buffer.from('agg-3').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(
      c1.status === 200 && c2.status === 200 && c3.status === 200 && c3.data.guestUsage?.usedMinutes === 15,
      'Session 1 consumed all 15 aggregate minutes'
    );

    // Attempt transcription using Session 2 -> must be blocked (no fresh 15-min allowance)
    const callsBeforeS2 = inferenceCalls;
    mockedDurationSeconds = 60; // 1 min
    const s2Attempt = await httpJson(srv2.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': aggS2.data.guestToken },
      body: { base64Data: Buffer.from('agg-s2').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(
      s2Attempt.status === 402 && s2Attempt.data.code === 'GUEST_QUOTA_EXCEEDED',
      'Session 2 cannot bypass exhausted 15-min aggregate quota (402 GUEST_QUOTA_EXCEEDED)'
    );
    assert(inferenceCalls === callsBeforeS2, 'Gemini inference NOT invoked on Session 2 attempt');

    // Attempt transcription using Session 3 -> must be blocked (no fresh 15-min allowance)
    const s3Attempt = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': aggS3.data.guestToken },
      body: { base64Data: Buffer.from('agg-s3').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(
      s3Attempt.status === 402 && s3Attempt.data.code === 'GUEST_QUOTA_EXCEEDED',
      'Session 3 cannot bypass exhausted 15-min aggregate quota (402 GUEST_QUOTA_EXCEEDED)'
    );

    // Token renewal / replacement check reports usedMinutes: 15, remainingMinutes: 0
    const s2Renew = await httpJson(srv2.baseUrl, '/api/guest/session', {
      headers: { 'x-forwarded-for': aggIp, 'x-guest-token': aggS2.data.guestToken },
    });
    assert(
      s2Renew.status === 200 && s2Renew.data.usedMinutes === 15 && s2Renew.data.remainingMinutes === 0,
      'Session renewal/re-validation does not reset aggregate usage (still 15/15)'
    );

    // Concurrent reservations across separate sessions cannot exceed aggregate quota
    const concIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(concIp);
    const concSvc = new GuestTranscriptionService(db);
    const tBase = Date.now();
    const cs1 = await concSvc.createSession({ clientIp: concIp, nowMs: tBase });
    const cs2 = await concSvc.createSession({ clientIp: concIp, nowMs: tBase });
    assert(cs1.ok && cs2.ok, 'Created 2 sessions for concurrent cross-session quota test');
    if (cs1.ok && cs2.ok) {
      createdGuestSessionIds.push(cs1.usage.guestSessionId, cs2.usage.guestSessionId);
      // Pre-consume 10 minutes on session 1 (5 + 5)
      for (const h of ['conc_pre_1', 'conc_pre_2']) {
        const r = await concSvc.reserveGuestTranscription({
          guestSessionId: cs1.usage.guestSessionId,
          contentHash: h,
          audioDurationSeconds: 300,
          nowMs: tBase,
        });
        assert(r.ok === true, `Pre-reserved 5 min (${h})`);
        if (r.ok) {
          await concSvc.settleGuestTranscription({
            guestSessionId: cs1.usage.guestSessionId,
            contentHash: h,
            operationId: r.operationId,
            nowMs: tBase,
          });
        }
      }

      // Now 10/15 minutes are used (5 remaining). Fire 5-min reservations concurrently on Session 1 AND Session 2!
      const [cr1, cr2] = await Promise.all([
        concSvc.reserveGuestTranscription({
          guestSessionId: cs1.usage.guestSessionId,
          contentHash: 'conc_race_s1',
          audioDurationSeconds: 300,
          nowMs: tBase + 10,
        }),
        concSvc.reserveGuestTranscription({
          guestSessionId: cs2.usage.guestSessionId,
          contentHash: 'conc_race_s2',
          audioDurationSeconds: 300,
          nowMs: tBase + 10,
        }),
      ]);
      const okCount = [cr1, cr2].filter((r) => r.ok).length;
      const blockedCount = [cr1, cr2].filter((r) => !r.ok && (r as any).code === 'GUEST_QUOTA_EXCEEDED').length;
      assert(
        okCount === 1 && blockedCount === 1,
        `Concurrent cross-session reservations allow at most 1 (5 min) and block the other with GUEST_QUOTA_EXCEEDED (ok=${okCount}, blocked=${blockedCount})`
      );

      // Settle the winner so 15/15 is consumed
      const winner = cr1.ok
        ? { sid: cs1.usage.guestSessionId, hash: 'conc_race_s1', opId: cr1.operationId }
        : cr2.ok
          ? { sid: cs2.usage.guestSessionId, hash: 'conc_race_s2', opId: cr2.operationId }
          : null;
      if (winner) {
        await concSvc.settleGuestTranscription({
          guestSessionId: winner.sid,
          contentHash: winner.hash,
          operationId: winner.opId,
          nowMs: tBase + 20,
        });
      }

      // Verify allowance does NOT reset 1ms before 24h boundary, and DOES reset at 24h boundary
      const windowMs = 24 * 60 * 60 * 1000;
      const beforeReset = await concSvc.reserveGuestTranscription({
        guestSessionId: cs2.usage.guestSessionId,
        contentHash: 'before_reset_check',
        audioDurationSeconds: 60,
        windowMs,
        nowMs: tBase + windowMs - 1,
      });
      assert(
        beforeReset.ok === false && beforeReset.code === 'GUEST_QUOTA_EXCEEDED',
        'Allowance does NOT reset 1ms before the 24h window boundary'
      );

      const atReset = await concSvc.createSession({
        clientIp: concIp,
        windowMs,
        nowMs: tBase + windowMs,
      });
      assert(
        atReset.ok === true && atReset.usage.usedMinutes === 0 && atReset.usage.remainingMinutes === 15,
        'Allowance resets cleanly to 0/15 at the 24h reset boundary'
      );
      if (atReset.ok) {
        createdGuestSessionIds.push(atReset.usage.guestSessionId);
      }
    }

    // =========================================================================
    // 2C. 24-Hour Window Boundary Preservation & Cross-Boundary Isolation
    // =========================================================================
    console.log('\n--- 2C. 24-Hour Window Boundary Preservation ---');
    const bndIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(bndIp);
    const bndSvc = new GuestTranscriptionService(db);
    const bndWindowMs = 24 * 60 * 60 * 1000;
    const tStart = 1_700_000_000_000; // Deterministic base timestamp
    const tBoundary = tStart + bndWindowMs;

    const bSess1 = await bndSvc.createSession({ clientIp: bndIp, windowMs: bndWindowMs, nowMs: tStart });
    const bSess2 = await bndSvc.createSession({ clientIp: bndIp, windowMs: bndWindowMs, nowMs: tStart + 1000 });
    assert(bSess1.ok && bSess2.ok, 'Created 2 sessions in Window 1 for boundary tests');

    if (bSess1.ok && bSess2.ok) {
      const sid1 = bSess1.usage.guestSessionId;
      const sid2 = bSess2.usage.guestSessionId;
      createdGuestSessionIds.push(sid1, sid2);

      // Consume 5 min in Window 1 so Window 1 has usedMinutes=5
      const rPreUsed = await bndSvc.reserveGuestTranscription({
        guestSessionId: sid1,
        contentHash: 'bnd_w1_used',
        audioDurationSeconds: 300, // 5 min
        windowMs: bndWindowMs,
        nowMs: tStart + 2000,
      });
      assert(rPreUsed.ok === true && rPreUsed.windowGeneration === 1, 'Pre-boundary reservation assigned windowGeneration=1');
      if (rPreUsed.ok) {
        await bndSvc.settleGuestTranscription({
          guestSessionId: sid1,
          contentHash: 'bnd_w1_used',
          operationId: rPreUsed.operationId,
          nowMs: tStart + 3000,
        });
      }

      // Start 3 outstanding reservations across sessions just before boundary:
      // 1) Settle after boundary (3 min)
      // 2) Release after boundary (2 min)
      // 3) Become recovery_required before boundary and settle late afterward (4 min)
      const rSettleAfter = await bndSvc.reserveGuestTranscription({
        guestSessionId: sid1,
        contentHash: 'bnd_w1_settle_after',
        audioDurationSeconds: 180, // 3 min
        windowMs: bndWindowMs,
        nowMs: tBoundary - 50,
      });
      const rReleaseAfter = await bndSvc.reserveGuestTranscription({
        guestSessionId: sid2,
        contentHash: 'bnd_w1_release_after',
        audioDurationSeconds: 120, // 2 min
        windowMs: bndWindowMs,
        nowMs: tBoundary - 40,
      });
      const rRecoveryAfter = await bndSvc.reserveGuestTranscription({
        guestSessionId: sid2,
        contentHash: 'bnd_w1_recovery',
        audioDurationSeconds: 240, // 4 min
        leaseDurationMs: 10, // expires at tBoundary - 20
        windowMs: bndWindowMs,
        nowMs: tBoundary - 30,
      });
      assert(
        rSettleAfter.ok && rReleaseAfter.ok && rRecoveryAfter.ok,
        'Started 3 outstanding reservations across sessions in Window 1 just before boundary'
      );

      // Trigger recovery_required transition BEFORE boundary (at tBoundary - 5)
      const recCheck = await bndSvc.reserveGuestTranscription({
        guestSessionId: sid2,
        contentHash: 'bnd_w1_recovery',
        audioDurationSeconds: 240,
        windowMs: bndWindowMs,
        nowMs: tBoundary - 5,
      });
      assert(
        recCheck.ok === false && recCheck.code === 'GUEST_RESERVATION_IN_RECOVERY',
        'Old reservation transitioned to recovery_required before boundary'
      );

      // Rollover to Window 2 at tBoundary by creating a new session (with 9 min still outstanding in Window 1!)
      const bSessW2 = await bndSvc.createSession({
        clientIp: bndIp,
        windowMs: bndWindowMs,
        nowMs: tBoundary,
      });
      assert(bSessW2.ok === true && bSessW2.usage.usedMinutes === 0, 'Rollover creates Window 2 with 0 usedMinutes while preserving Window 1');
      if (bSessW2.ok) {
        const sidW2 = bSessW2.usage.guestSessionId;
        createdGuestSessionIds.push(sidW2);

        // getSessionUsage on still-valid session sid2 (created at tStart + 1000) at tBoundary reports active Window 2 usage (0), not stale Window 1 usage (5)
        const usageAtBoundary = await bndSvc.getSessionUsage(sid2, tBoundary);
        assert(
          usageAtBoundary?.usedMinutes === 0 && usageAtBoundary?.remainingMinutes === 15,
          `getSessionUsage reports active Window 2 aggregate usage (0/15) after rollover (got used=${usageAtBoundary?.usedMinutes})`
        );

        // Race a new-window reservation (5 min) with settlement of old-window reservation (3 min)
        if (rSettleAfter.ok && rReleaseAfter.ok && rRecoveryAfter.ok) {
          const [newWinRes, oldWinSettle] = await Promise.all([
            bndSvc.reserveGuestTranscription({
              guestSessionId: sidW2,
              contentHash: 'bnd_w2_race_1',
              audioDurationSeconds: 300, // 5 min
              windowMs: bndWindowMs,
              nowMs: tBoundary + 10,
            }),
            bndSvc.settleGuestTranscription({
              guestSessionId: sid1,
              contentHash: 'bnd_w1_settle_after',
              operationId: rSettleAfter.operationId,
              nowMs: tBoundary + 10,
            }),
          ]);
          assert(
            newWinRes.ok === true && newWinRes.windowGeneration === 2,
            'New-window reservation assigned windowGeneration=2 during concurrent old-window settlement'
          );
          assert(
            oldWinSettle.settled === true && oldWinSettle.settledWindowGeneration === 1,
            'Old-window reservation settled against windowGeneration=1'
          );

          // Release old-window reservation after boundary -> must NOT reduce Window 2's reservedMinutes (5)!
          await bndSvc.releaseGuestTranscription({
            guestSessionId: sid2,
            contentHash: 'bnd_w1_release_after',
            operationId: rReleaseAfter.operationId,
            nowMs: tBoundary + 20,
          });

          // Late settlement of recovery_required old-window reservation after boundary -> must settle into Window 1 only!
          const lateRecSettle = await bndSvc.settleGuestTranscription({
            guestSessionId: sid2,
            contentHash: 'bnd_w1_recovery',
            operationId: rRecoveryAfter.operationId,
            nowMs: tBoundary + 30,
          });
          assert(
            lateRecSettle.settled === true && lateRecSettle.settledWindowGeneration === 1,
            'Recovery-required old-window reservation settled late against windowGeneration=1'
          );

          // Inspect Firestore allowance doc directly:
          // Window 2: usedMinutes === 0, reservedMinutes === 5 (untouched by old-window settles/releases!)
          // Archived Window 1: usedMinutes === 5 + 3 + 4 = 12 (<= 15), reservedMinutes === 0
          const bndAllowance = (
            await db.collection(GUEST_IP_ALLOWANCES_COLLECTION).doc(deriveGuestIpHash(bndIp)).get()
          ).data();
          const archW1 = bndAllowance?.archivedWindows?.['1'];
          assert(
            bndAllowance?.currentWindowGeneration === 2 &&
              bndAllowance?.usedMinutes === 0 &&
              bndAllowance?.reservedMinutes === 5,
            `Window 2 counters completely isolated (gen=${bndAllowance?.currentWindowGeneration}, used=${bndAllowance?.usedMinutes}, reserved=${bndAllowance?.reservedMinutes})`
          );
          assert(
            archW1?.usedMinutes === 12 && archW1?.reservedMinutes === 0,
            `Archived Window 1 settled accurately (used=${archW1?.usedMinutes}, reserved=${archW1?.reservedMinutes})`
          );

          // Settle Window 2's 5-min reservation -> Window 2 becomes usedMinutes=5, reservedMinutes=0
          if (newWinRes.ok) {
            const w2Settle = await bndSvc.settleGuestTranscription({
              guestSessionId: sidW2,
              contentHash: 'bnd_w2_race_1',
              operationId: newWinRes.operationId,
              nowMs: tBoundary + 40,
            });
            assert(
              w2Settle.settled === true && w2Settle.usedMinutes === 5 && w2Settle.remainingMinutes === 10,
              'Window 2 settles its own 5 minutes cleanly (5/15 used, 10 remaining)'
            );
          }
        }
      }
    }

    // =========================================================================
    // 2D. Missing Archive Integrity & Bounded Archive Retention
    // =========================================================================
    console.log('\n--- 2D. Missing Archive Integrity & Bounded Retention ---');

    // 2D.1 & 2D.2: Old-generation settlement and release with missing archive bucket fail closed
    const missIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(missIp);
    const missSvc = new GuestTranscriptionService(db);
    const missWindowMs = 24 * 60 * 60 * 1000;
    const tMiss = 1_710_000_000_000;

    const missSess = await missSvc.createSession({ clientIp: missIp, windowMs: missWindowMs, nowMs: tMiss });
    assert(missSess.ok === true, 'Created session for missing archive integrity tests');
    if (missSess.ok) {
      const mSid = missSess.usage.guestSessionId;
      createdGuestSessionIds.push(mSid);

      const mResSettle = await missSvc.reserveGuestTranscription({
        guestSessionId: mSid,
        contentHash: 'miss_settle_hash',
        audioDurationSeconds: 120,
        windowMs: missWindowMs,
        nowMs: tMiss + 100,
      });
      const mResRelease = await missSvc.reserveGuestTranscription({
        guestSessionId: mSid,
        contentHash: 'miss_release_hash',
        audioDurationSeconds: 120,
        windowMs: missWindowMs,
        nowMs: tMiss + 200,
      });
      assert(mResSettle.ok && mResRelease.ok, 'Reserved 2 items in Window 1');

      // Roll over to Window 2, then intentionally corrupt/delete archivedWindows['1']
      const mRoll = await missSvc.createSession({ clientIp: missIp, windowMs: missWindowMs, nowMs: tMiss + missWindowMs });
      if (mRoll.ok) createdGuestSessionIds.push(mRoll.usage.guestSessionId);

      const missAllowanceRef = db.collection(GUEST_IP_ALLOWANCES_COLLECTION).doc(deriveGuestIpHash(missIp));
      await missAllowanceRef.update({ archivedWindows: {} });

      if (mResSettle.ok && mResRelease.ok) {
        let settleErrCode = '';
        try {
          await missSvc.settleGuestTranscription({
            guestSessionId: mSid,
            contentHash: 'miss_settle_hash',
            operationId: mResSettle.operationId,
            nowMs: tMiss + missWindowMs + 10,
          });
        } catch (err: any) {
          settleErrCode = err instanceof GuestQuotaIntegrityError ? err.code : err?.message || 'ERR';
        }
        assert(
          settleErrCode === 'GUEST_ARCHIVE_BUCKET_MISSING',
          `Old-gen settlement with missing archive bucket fails closed (${settleErrCode})`
        );

        let releaseErrCode = '';
        try {
          await missSvc.releaseGuestTranscription({
            guestSessionId: mSid,
            contentHash: 'miss_release_hash',
            operationId: mResRelease.operationId,
            nowMs: tMiss + missWindowMs + 20,
          });
        } catch (err: any) {
          releaseErrCode = err instanceof GuestQuotaIntegrityError ? err.code : err?.message || 'ERR';
        }
        assert(
          releaseErrCode === 'GUEST_ARCHIVE_BUCKET_MISSING',
          `Old-gen release with missing archive bucket fails closed (${releaseErrCode})`
        );

        const mSessDoc = (await db.collection(GUEST_SESSIONS_COLLECTION).doc(mSid).get()).data();
        assert(
          Boolean(mSessDoc?.inFlightHashes?.['miss_settle_hash']) &&
            Boolean(mSessDoc?.inFlightHashes?.['miss_release_hash']) &&
            !mSessDoc?.completedHashes?.['miss_settle_hash'],
          'Session reservations preserved and not marked completed when archive bucket is missing'
        );

        // 2D.3: Missing allowance document fails closed for both settle and release
        await missAllowanceRef.delete();
        let noDocSettleCode = '';
        try {
          await missSvc.settleGuestTranscription({
            guestSessionId: mSid,
            contentHash: 'miss_settle_hash',
            operationId: mResSettle.operationId,
            nowMs: tMiss + missWindowMs + 30,
          });
        } catch (err: any) {
          noDocSettleCode = err instanceof GuestQuotaIntegrityError ? err.code : 'ERR';
        }
        let noDocReleaseCode = '';
        try {
          await missSvc.releaseGuestTranscription({
            guestSessionId: mSid,
            contentHash: 'miss_release_hash',
            operationId: mResRelease.operationId,
            nowMs: tMiss + missWindowMs + 40,
          });
        } catch (err: any) {
          noDocReleaseCode = err instanceof GuestQuotaIntegrityError ? err.code : 'ERR';
        }
        assert(
          noDocSettleCode === 'GUEST_ALLOWANCE_NOT_FOUND' && noDocReleaseCode === 'GUEST_ALLOWANCE_NOT_FOUND',
          'Missing allowance document fails closed for both settlement and release'
        );
      }
    }

    // 2D.4 - 2D.7: Bounded archive retention across many rollovers
    const retIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(retIp);
    const retSvc = new GuestTranscriptionService(db);
    const retWindowMs = 24 * 60 * 60 * 1000;
    const tRet = 1_720_000_000_000;

    // Gen 1: holds an outstanding in-flight reservation (2 min) across 8 rollovers
    const g1Sess = await retSvc.createSession({ clientIp: retIp, windowMs: retWindowMs, nowMs: tRet });
    assert(g1Sess.ok === true, 'Created Gen 1 session for retention test');
    if (g1Sess.ok) {
      const g1Sid = g1Sess.usage.guestSessionId;
      createdGuestSessionIds.push(g1Sid);
      const g1Res = await retSvc.reserveGuestTranscription({
        guestSessionId: g1Sid,
        contentHash: 'ret_gen1_inflight',
        audioDurationSeconds: 120,
        leaseDurationMs: 100 * retWindowMs, // stays in-flight
        windowMs: retWindowMs,
        nowMs: tRet + 10,
      });
      assert(g1Res.ok === true && g1Res.windowGeneration === 1, 'Gen 1 reserved 2 min in-flight');

      // Gen 2: holds a recovery-required reservation (3 min) across 7 rollovers
      const g2Sess = await retSvc.createSession({ clientIp: retIp, windowMs: retWindowMs, nowMs: tRet + retWindowMs });
      if (g2Sess.ok) {
        const g2Sid = g2Sess.usage.guestSessionId;
        createdGuestSessionIds.push(g2Sid);
        const g2Res = await retSvc.reserveGuestTranscription({
          guestSessionId: g2Sid,
          contentHash: 'ret_gen2_recovery',
          audioDurationSeconds: 180,
          leaseDurationMs: 10,
          windowMs: retWindowMs,
          nowMs: tRet + retWindowMs + 10,
        });
        assert(g2Res.ok === true && g2Res.windowGeneration === 2, 'Gen 2 reserved 3 min');
        // Trigger transition to recovery_required
        await retSvc.reserveGuestTranscription({
          guestSessionId: g2Sid,
          contentHash: 'ret_gen2_recovery',
          audioDurationSeconds: 180,
          windowMs: retWindowMs,
          nowMs: tRet + retWindowMs + 50,
        });

        // Gens 3..8: each reserves & settles (fully resolved) across 6 more rollovers
        for (let gen = 3; gen <= 8; gen++) {
          const tGen = tRet + (gen - 1) * retWindowMs;
          const gs = await retSvc.createSession({ clientIp: retIp, windowMs: retWindowMs, nowMs: tGen });
          if (gs.ok) {
            createdGuestSessionIds.push(gs.usage.guestSessionId);
            const r = await retSvc.reserveGuestTranscription({
              guestSessionId: gs.usage.guestSessionId,
              contentHash: `ret_gen${gen}_resolved`,
              audioDurationSeconds: 60,
              windowMs: retWindowMs,
              nowMs: tGen + 10,
            });
            if (r.ok) {
              // Rollover first so bucket enters archivedWindows with reservedMinutes=1, then settle to resolved (reservedMinutes=0)
              const nextGs = await retSvc.createSession({ clientIp: retIp, windowMs: retWindowMs, nowMs: tGen + retWindowMs });
              if (nextGs.ok) createdGuestSessionIds.push(nextGs.usage.guestSessionId);
              await retSvc.settleGuestTranscription({
                guestSessionId: gs.usage.guestSessionId,
                contentHash: `ret_gen${gen}_resolved`,
                operationId: r.operationId,
                nowMs: tGen + retWindowMs + 10,
              });
            }
          }
        }

        const retAllowance = (
          await db.collection(GUEST_IP_ALLOWANCES_COLLECTION).doc(deriveGuestIpHash(retIp)).get()
        ).data();
        const archivedMap = retAllowance?.archivedWindows || {};
        const archivedKeys = Object.keys(archivedMap);
        const resolvedBuckets = archivedKeys.filter((k) => Number(archivedMap[k]?.reservedMinutes || 0) === 0);

        assert(
          archivedMap['1']?.reservedMinutes === 2,
          'Gen 1 bucket with outstanding in-flight reservation survives 8 rollovers'
        );
        assert(
          archivedMap['2']?.reservedMinutes === 3,
          'Gen 2 bucket with recovery-required reservation survives 7 rollovers'
        );
        assert(
          resolvedBuckets.length === MAX_RETAINED_RESOLVED_ARCHIVE_BUCKETS,
          `Resolved archive buckets bounded at ${MAX_RETAINED_RESOLVED_ARCHIVE_BUCKETS} after many rollovers (got ${resolvedBuckets.length}: ${resolvedBuckets.join(',')})`
        );
        assert(
          resolvedBuckets.includes('8') && resolvedBuckets.includes('7') && resolvedBuckets.includes('6') && !resolvedBuckets.includes('3'),
          'Most recent resolved generations (6,7,8) retained while oldest resolved generation (3) was pruned'
        );
      }
    }

    // =========================================================================
    // 2E. Missing Allowance Document Fail-Closed Reservation & Usage Retrieval
    // =========================================================================
    console.log('\n--- 2E. Missing Allowance Document Fail-Closed ---');
    const noAllowIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(noAllowIp);
    const noAllowSvc = new GuestTranscriptionService(db);

    const naSess = await httpJson(srv1.baseUrl, '/api/guest/session', {
      headers: { 'x-forwarded-for': noAllowIp },
    });
    assert(naSess.status === 201, 'Created guest session for missing-allowance regression test');
    const naToken = naSess.data.guestToken;
    const naSid = naSess.data.guestSessionId;
    createdGuestSessionIds.push(naSid);

    // Complete 1st clip (2 min), reserve 2nd clip in-flight (2 min), and put 3rd clip into recovery_required (3 min)
    mockedDurationSeconds = 120;
    const naDone = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': naToken },
      body: { base64Data: Buffer.from('na-completed').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(naDone.status === 200, 'Completed initial 2-min guest transcription');

    const tNa = Date.now();
    const naInFlight = await noAllowSvc.reserveGuestTranscription({
      guestSessionId: naSid,
      contentHash: 'na_inflight_hash',
      audioDurationSeconds: 120,
      leaseDurationMs: 60_000,
      nowMs: tNa,
    });
    const naRec = await noAllowSvc.reserveGuestTranscription({
      guestSessionId: naSid,
      contentHash: 'na_recovery_hash',
      audioDurationSeconds: 180,
      leaseDurationMs: 10,
      nowMs: tNa,
    });
    assert(naInFlight.ok && naRec.ok, 'Reserved in-flight and recovery-candidate items');

    // Trigger recovery_required transition
    await noAllowSvc.reserveGuestTranscription({
      guestSessionId: naSid,
      contentHash: 'na_recovery_hash',
      audioDurationSeconds: 180,
      nowMs: tNa + 50,
    });

    const beforeDelSess = (await db.collection(GUEST_SESSIONS_COLLECTION).doc(naSid).get()).data();

    // Delete authoritative allowance document
    const naAllowanceRef = db.collection(GUEST_IP_ALLOWANCES_COLLECTION).doc(deriveGuestIpHash(noAllowIp));
    await naAllowanceRef.delete();

    // 1. reserveGuestTranscription fails closed with GUEST_ALLOWANCE_NOT_FOUND
    const naRetryRes = await noAllowSvc.reserveGuestTranscription({
      guestSessionId: naSid,
      contentHash: 'na_new_attempt',
      audioDurationSeconds: 60,
      nowMs: tNa + 100,
    });
    assert(
      naRetryRes.ok === false && naRetryRes.code === 'GUEST_ALLOWANCE_NOT_FOUND',
      `reserveGuestTranscription fails closed with GUEST_ALLOWANCE_NOT_FOUND (got ${naRetryRes.ok ? 'ok' : (naRetryRes as any).code})`
    );

    // 2. Allowance document is NOT recreated
    const allowanceRecreated = (await naAllowanceRef.get()).exists;
    assert(allowanceRecreated === false, 'Deleted allowance document is NOT recreated by reserveGuestTranscription');

    // 3. Original inFlightHashes, recoveryRequiredHashes, and completedHashes remain unchanged
    const afterDelSess = (await db.collection(GUEST_SESSIONS_COLLECTION).doc(naSid).get()).data();
    assert(
      JSON.stringify(afterDelSess?.inFlightHashes) === JSON.stringify(beforeDelSess?.inFlightHashes) &&
        JSON.stringify(afterDelSess?.recoveryRequiredHashes) === JSON.stringify(beforeDelSess?.recoveryRequiredHashes) &&
        JSON.stringify(afterDelSess?.completedHashes) === JSON.stringify(beforeDelSess?.completedHashes),
      'Session inFlightHashes, recoveryRequiredHashes, and completedHashes remain unchanged'
    );

    // 4. getSessionUsage fails closed and does NOT fabricate 0/15
    let usageErrCode = '';
    try {
      await noAllowSvc.getSessionUsage(naSid, tNa + 100);
    } catch (err: any) {
      usageErrCode = err instanceof GuestQuotaIntegrityError ? err.code : 'ERR';
    }
    assert(
      usageErrCode === 'GUEST_ALLOWANCE_NOT_FOUND',
      `getSessionUsage fails closed with GUEST_ALLOWANCE_NOT_FOUND instead of returning 0/15 (got ${usageErrCode})`
    );

    // 5. HTTP /api/guest/transcribe-audio fails closed without invoking Gemini inference
    const callsBeforeNaHttp = inferenceCalls;
    const naHttpRes = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': naToken },
      body: { base64Data: Buffer.from('na-http-attempt').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(
      naHttpRes.status === 500 && naHttpRes.data.code === 'GUEST_ALLOWANCE_NOT_FOUND',
      `HTTP /api/guest/transcribe-audio fails closed with 500 GUEST_ALLOWANCE_NOT_FOUND (got ${naHttpRes.status} ${naHttpRes.data?.code})`
    );
    assert(
      inferenceCalls === callsBeforeNaHttp && (await naAllowanceRef.get()).exists === false,
      'Gemini inference NOT invoked and allowance doc NOT recreated on HTTP integrity failure'
    );

    // 6. HTTP /api/guest/session with existing token fails closed (500) rather than returning 0/15
    const naSessReuse = await httpJson(srv1.baseUrl, '/api/guest/session', {
      headers: { 'x-forwarded-for': noAllowIp, 'x-guest-token': naToken },
    });
    assert(
      naSessReuse.status === 500,
      `HTTP /api/guest/session with missing allowance fails closed with 500 (got ${naSessReuse.status})`
    );

    // =========================================================================
    // 3. Guest Conversion, Transcription, Limits & Replay Protection
    // =========================================================================
    console.log('\n--- 3. Guest Conversion, Transcription & Limits ---');
    const mainIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(mainIp);

    const sessRes = await httpJson(srv1.baseUrl, '/api/guest/session', {
      headers: { 'x-forwarded-for': mainIp },
    });
    assert(sessRes.status === 201, 'Fresh guest session issued (201)');
    const guestToken: string = sessRes.data.guestToken;
    const guestSessionId: string = sessRes.data.guestSessionId;
    createdGuestSessionIds.push(guestSessionId);

    // requireAuth remains strict
    const unauthRes = await httpJson(srv1.baseUrl, '/api/ai/transcribe-audio', {
      body: { base64Data: Buffer.from('audio').toString('base64') },
    });
    assert(unauthRes.status === 401, 'Unauthenticated /api/ai/transcribe-audio returns 401');

    const guestOnAuth = await httpJson(srv1.baseUrl, '/api/ai/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('audio').toString('base64') },
    });
    assert(guestOnAuth.status === 401, 'Guest token cannot access /api/ai/transcribe-audio (401)');

    // Guest opus conversion
    const convUnauth = await httpJson(srv1.baseUrl, '/api/guest/convert-opus', {
      body: { base64Audio: Buffer.from('opus').toString('base64') },
    });
    assert(convUnauth.status === 401, 'Missing token on /api/guest/convert-opus returns 401');

    const convOk = await httpJson(srv1.baseUrl, '/api/guest/convert-opus', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Audio: Buffer.from('opus').toString('base64') },
    });
    assert(convOk.status === 200 && convOk.data.mimeType === 'audio/wav', 'Guest /api/guest/convert-opus succeeds with valid token');

    // 2-min guest transcription (ignores client-supplied plan/estimatedMinutes)
    mockedDurationSeconds = 120;
    const tr1 = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: {
        base64Data: Buffer.from('clip-1').toString('base64'),
        mimeType: 'audio/webm',
        plan: 'enterprise',
        estimatedMinutes: 0,
      },
    });
    assert(tr1.status === 200 && tr1.data.guestUsage?.usedMinutes === 2, 'Guest transcription succeeds and debits authoritative 2 minutes');

    // Per-file limit (> 5 min)
    const callsBeforeFileLimit = inferenceCalls;
    mockedDurationSeconds = 301;
    const overFileRes = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('clip-too-long').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(overFileRes.status === 403 && overFileRes.data.code === 'GUEST_FILE_LIMIT_EXCEEDED', 'Audio > 5 min rejected with 403 GUEST_FILE_LIMIT_EXCEEDED');
    assert(inferenceCalls === callsBeforeFileLimit, 'Gemini inference skipped when per-file limit exceeded');

    // Replay blocked
    mockedDurationSeconds = 120;
    const replayRes = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('clip-1').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(replayRes.status === 409 && replayRes.data.code === 'GUEST_ALREADY_TRANSCRIBED', 'Replayed audio rejected with 409 GUEST_ALREADY_TRANSCRIBED');

    // Exhaust 15/15 min total limit
    mockedDurationSeconds = 300; // +5 => 7
    await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('clip-2').toString('base64'), mimeType: 'audio/webm' },
    });
    await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('clip-3').toString('base64'), mimeType: 'audio/webm' },
    });
    mockedDurationSeconds = 180; // +3 => 15
    const tr4 = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('clip-4').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(tr4.status === 200 && tr4.data.guestUsage?.usedMinutes === 15, 'Guest quota reaches 15/15 minutes');

    mockedDurationSeconds = 60;
    const blockedRes = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': guestToken },
      body: { base64Data: Buffer.from('clip-5').toString('base64'), mimeType: 'audio/webm' },
    });
    assert(blockedRes.status === 402 && blockedRes.data.code === 'GUEST_QUOTA_EXCEEDED', 'Further transcription rejected with 402 GUEST_QUOTA_EXCEEDED');

    // =========================================================================
    // 4. Lease Renewal Heartbeat, Fencing & Recovery
    // =========================================================================
    console.log('\n--- 4. Lease Renewal Heartbeat, Fencing & Recovery ---');
    const leaseIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(leaseIp);

    // Server configured with 500ms lease and 120ms heartbeat to test renewal during 900ms inference
    const srvLease = await createTestServer({
      leaseDurationMs: 500,
      heartbeatIntervalMs: 120,
      maxSessionsPerIpPerWindow: 3,
    });
    try {
      const leaseSess = await httpJson(srvLease.baseUrl, '/api/guest/session', {
        headers: { 'x-forwarded-for': leaseIp },
      });
      const leaseToken = leaseSess.data.guestToken;
      const leaseSid = leaseSess.data.guestSessionId;
      createdGuestSessionIds.push(leaseSid);

      mockedDurationSeconds = 120; // 2 min
      inferenceDelayMs = 900; // > 500ms lease!

      // Fire long-running transcription and concurrent duplicate while renewal is active
      const longReq = httpJson(srvLease.baseUrl, '/api/guest/transcribe-audio', {
        headers: { 'x-guest-token': leaseToken },
        body: { base64Data: Buffer.from('long-clip').toString('base64'), mimeType: 'audio/webm' },
      });
      await new Promise((r) => setTimeout(r, 250));
      const dupDuringRenewal = await httpJson(srvLease.baseUrl, '/api/guest/transcribe-audio', {
        headers: { 'x-guest-token': leaseToken },
        body: { base64Data: Buffer.from('long-clip').toString('base64'), mimeType: 'audio/webm' },
      });
      const longRes = await longReq;
      inferenceDelayMs = 0;

      assert(
        dupDuringRenewal.status === 409 && dupDuringRenewal.data.code === 'GUEST_DUPLICATE_IN_PROGRESS',
        `Concurrent duplicate submission during active renewal blocked with 409 GUEST_DUPLICATE_IN_PROGRESS (got ${dupDuringRenewal.status} ${dupDuringRenewal.data?.code})`
      );
      assert(
        longRes.status === 200 && longRes.data.guestUsage?.usedMinutes === 2,
        'Long-running inference exceeding initial lease duration renews via heartbeat and settles 2 minutes'
      );

      // Direct service test for lease loss -> recovery_required (no auto-refund), stale op fencing & late settlement
      const svc = new GuestTranscriptionService(db);
      const t0 = Date.now();
      const rLease = await svc.reserveGuestTranscription({
        guestSessionId: leaseSid,
        contentHash: 'hash_expired_lease_test',
        audioDurationSeconds: 180, // 3 min
        leaseDurationMs: 100,
        nowMs: t0,
      });
      assert(rLease.ok === true, 'Reserved 3 minutes for lease-expiry recovery test');

      // Simulate lease expiry + another request triggering reclamation
      const rAfterExpiry = await svc.reserveGuestTranscription({
        guestSessionId: leaseSid,
        contentHash: 'hash_expired_lease_test',
        audioDurationSeconds: 180,
        nowMs: t0 + 500,
      });
      assert(
        rAfterExpiry.ok === false && rAfterExpiry.code === 'GUEST_RESERVATION_IN_RECOVERY',
        'Expired lease transitions to recovery_required and blocks duplicate submission'
      );

      const sessionAfterExpiry = (await db.collection(GUEST_SESSIONS_COLLECTION).doc(leaseSid).get()).data();
      assert(
        sessionAfterExpiry?.reservedMinutes === 3 && sessionAfterExpiry?.usedMinutes === 2,
        'Reclaimed expired lease preserves reservedMinutes=3 (never auto-refunded)'
      );

      // Stale / wrong operationId cannot settle or release
      const staleSettle = await svc.settleGuestTranscription({
        guestSessionId: leaseSid,
        contentHash: 'hash_expired_lease_test',
        operationId: 'wrong-stale-op-id',
      });
      assert(
        staleSettle.settled === false && staleSettle.code === 'STALE_OPERATION',
        'Stale operationId cannot settle a reservation'
      );

      // Original operationId completing late settles preserved reservedMinutes so completed inference is never uncharged
      const lateSettle = await svc.settleGuestTranscription({
        guestSessionId: leaseSid,
        contentHash: 'hash_expired_lease_test',
        operationId: (rLease as any).operationId,
      });
      assert(
        lateSettle.settled === true && lateSettle.usedMinutes === 5,
        'Original operation completing after lease loss settles reservedMinutes (2 -> 5) without going uncharged'
      );
    } finally {
      inferenceDelayMs = 0;
      srvLease.server.close();
    }

    // =========================================================================
    // 5. Failed Guest Transcription Releases Reservation
    // =========================================================================
    console.log('\n--- 5. Failed Guest Transcription Releases Reservation ---');
    const failIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    trackedIps.push(failIp);
    const sessFail = await httpJson(srv1.baseUrl, '/api/guest/session', {
      headers: { 'x-forwarded-for': failIp },
    });
    createdGuestSessionIds.push(sessFail.data.guestSessionId);
    shouldFailInference = true;
    mockedDurationSeconds = 120;
    const failRes = await httpJson(srv1.baseUrl, '/api/guest/transcribe-audio', {
      headers: { 'x-guest-token': sessFail.data.guestToken },
      body: { base64Data: Buffer.from('clip-fail').toString('base64'), mimeType: 'audio/webm' },
    });
    shouldFailInference = false;
    assert(failRes.status === 500, 'Failed guest inference returns 500');
    const failDoc = (await db.collection(GUEST_SESSIONS_COLLECTION).doc(sessFail.data.guestSessionId).get()).data();
    assert(
      failDoc?.usedMinutes === 0 && failDoc?.reservedMinutes === 0,
      'Failed guest transcription releases reservation (usedMinutes=0, reservedMinutes=0)'
    );

    // =========================================================================
    // 6. Authenticated Accounting Unchanged (Single Settlement + Client No-Op)
    // =========================================================================
    console.log('\n--- 6. Authenticated Accounting Unchanged ---');
    await db.collection(USERS_COLLECTION).doc(authUserId).set({
      uid: authUserId,
      email: `${authUserId}@example.com`,
      plan: 'free',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 5,
      minutesUsed: 5,
      minuteTopupBalance: 0,
      extraMinutes: 0,
      reservedMinutes: 0,
    });

    const quotaService = new TranscriptionQuotaService(db as any);
    const authRes1 = await executeMeteredTranscription({
      quotaService,
      userId: authUserId,
      reservationId: `manual_emu_${Date.now()}`,
      audioDurationSeconds: 125, // 3 billable min
      runInference: async () => ({
        transcript: [{ speaker: 'Speaker 1', text: 'Auth test', startTime: 0, endTime: 1 }],
        qualityScore: 99,
        summary: { mainTopic: 'Auth', keyPoints: [], decisions: [], actionItems: [] },
      }),
    });
    const authUserDoc = await db.collection(USERS_COLLECTION).doc(authUserId).get();
    assert(authRes1.ok === true && authRes1.settledMinutes === 3, 'Authenticated metered transcription settles 3 minutes');
    assert(
      authUserDoc.data()?.monthlyMinutesUsed === 8 && authUserDoc.data()?.minutesUsed === 8,
      'Authenticated user Firestore usage increased once (5 -> 8)'
    );
    assert(
      shouldIncrementClientTranscriptionUsage({
        authStatus: AuthStatus.LOGGED_IN,
        hasUser: true,
        hasUserProfile: true,
      }) === false,
      'Client-side guest increment remains disabled for authenticated users'
    );

    console.log('\n===============================================================================');
    console.log(`  SUMMARY: ${passed} PASSED, ${failed} FAILED`);
    console.log('===============================================================================');
    if (failed > 0) process.exit(1);
  } finally {
    srv1.server.close();
    srv2.server.close();
    for (const sid of createdGuestSessionIds) {
      await db.collection(GUEST_SESSIONS_COLLECTION).doc(sid).delete().catch(() => {});
    }
    for (const ip of trackedIps) {
      await db.collection(GUEST_IP_ALLOWANCES_COLLECTION).doc(deriveGuestIpHash(ip)).delete().catch(() => {});
    }
    await db.collection(USERS_COLLECTION).doc(authUserId).delete().catch(() => {});
  }
}

main().catch((err) => {
  console.error('❌ Emulator test suite crashed:', err);
  process.exit(1);
});
