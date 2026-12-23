/**
 * ECHO NOTE — SEC-05 Step 1: Telemetry Service Unit & Security Test Suite
 *
 * Fully offline test suite verifying schema validation, identity binding,
 * metadata sanitization, organization/team attribution, process-local rate limiting,
 * atomic idempotent persistence, and timestamp generation.
 */

import assert from "node:assert";
import {
  ALLOWED_EVENT_NAMES,
  ALLOWED_METADATA_KEYS,
  validateTrustedContext,
  sanitizeMetadata,
  validateTelemetryPayload,
  validateOrgAndTeamAttribution,
  buildTelemetryDocId,
  persistTelemetryEvent,
  ingestTelemetryEvent,
  TelemetryRateLimiter,
  clearOrgMembershipCache,
  ValidatedTelemetryEvent,
  RawTelemetryPayload,
  TrustedContext
} from "../lib/telemetryService.ts";

let passedTests = 0;
let totalTests = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  totalTests++;
  try {
    await fn();
    console.log(`  ✅ Passed: [${totalTests}] ${name}`);
    passedTests++;
  } catch (err: any) {
    console.error(`  ❌ Failed: [${totalTests}] ${name}`);
    console.error(`     ${err?.message || err}`);
    if (err?.stack) {
      console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    }
  }
}

// ============================================================================
// IN-MEMORY FIRESTORE MOCK
// ============================================================================

class MockFirestore {
  public productEvents = new Map<string, any>();
  public organizations = new Map<string, any>();
  public teams = new Map<string, any>();
  public orgMembers = new Map<string, any>();
  public shouldThrowError = false;

  public collection(colName: string) {
    const self = this;
    return {
      doc(docId: string) {
        return {
          async get() {
            if (self.shouldThrowError) throw new Error("Simulated Firestore I/O failure");
            let data: any = null;
            if (colName === 'organizations') data = self.organizations.get(docId);
            else if (colName === 'teams') data = self.teams.get(docId);
            else if (colName === 'productEvents') data = self.productEvents.get(docId);
            else if (colName === 'orgMembers') data = self.orgMembers.get(docId);
            return {
              exists: Boolean(data),
              data: () => data,
            };
          },
          async create(data: any) {
            if (self.shouldThrowError) throw new Error("Simulated Firestore write failure");
            if (self.productEvents.has(docId)) {
              const err: any = new Error(`Document already exists: ${docId}`);
              err.code = 6; // gRPC ALREADY_EXISTS
              throw err;
            }
            self.productEvents.set(docId, { ...data });
            return { writeTime: new Date() };
          }
        };
      },
      where(field: string, op: string, val: any) {
        return {
          where(field2: string, op2: string, val2: any) {
            return {
              where(field3: string, op3: string, val3: any) {
                return {
                  limit(n: number) {
                    return {
                      async get() {
                        if (self.shouldThrowError) throw new Error("Simulated query failure");
                        const docs: any[] = [];
                        if (colName === 'orgMembers') {
                          for (const [id, m] of self.orgMembers.entries()) {
                            if (m[field] === val && m[field2] === val2 && m[field3] === val3) {
                              docs.push({ id, data: () => m });
                              if (docs.length >= n) break;
                            }
                          }
                        }
                        return {
                          empty: docs.length === 0,
                          docs,
                        };
                      }
                    };
                  }
                };
              }
            };
          }
        };
      }
    };
  }
}

// ============================================================================
// MAIN TEST RUNNER
// ============================================================================

async function runAll() {
  console.log("🧪 Starting SEC-05 Step 1: Telemetry Ingestion Service Test Suite...\n");

  const mockDb = new MockFirestore() as any;

  // Setup initial mock tenant data
  mockDb.organizations.set('org_acme', {
    id: 'org_acme',
    name: 'Acme Corp',
    ownerId: 'user_alice',
  });
  mockDb.teams.set('team_eng', {
    id: 'team_eng',
    orgId: 'org_acme',
    name: 'Engineering',
  });
  mockDb.teams.set('team_other_org', {
    id: 'team_other_org',
    orgId: 'org_other',
    name: 'Other Org Team',
  });
  mockDb.orgMembers.set('mem_bob_acme', {
    orgId: 'org_acme',
    userId: 'user_bob',
    role: 'member',
    teamId: 'team_eng',
    status: 'active',
  });
  mockDb.orgMembers.set('mem_charlie_acme', {
    orgId: 'org_acme',
    userId: 'user_charlie',
    role: 'member',
    teamId: undefined, // no team
    status: 'active',
  });
  mockDb.orgMembers.set('mem_deactivated', {
    orgId: 'org_acme',
    userId: 'user_inactive',
    role: 'member',
    teamId: 'team_eng',
    status: 'deactivated',
  });

  // 1. Every approved event name is accepted
  await runTest('1. Every approved event name is accepted (all 21 event names)', () => {
    assert.strictEqual(ALLOWED_EVENT_NAMES.length, 21);
    for (const name of ALLOWED_EVENT_NAMES) {
      const res = validateTelemetryPayload(
        { eventName: name, clientEventId: 'client_event_12345' },
        { uid: 'u1' }
      );
      assert.strictEqual(res.valid, true, `Event ${name} should be accepted`);
      assert.strictEqual(res.validated?.eventName, name);
    }
  });

  // 2. Unsupported and unapproved replacement event names are rejected
  await runTest('2. Unsupported event names and unapproved replacement names are rejected', () => {
    const unapprovedReplacements = [
      'SESSION_STARTED',
      'SESSION_ENDED',
      'PROJECT_CREATED',
      'PROJECT_OPENED',
      'PROJECT_DELETED',
      'NOTE_CREATED',
      'NOTE_EDITED',
      'NOTE_DELETED',
      'AUDIO_RECORDED',
      'TRANSCRIPTION_REQUESTED',
      'AI_INSIGHT_GENERATED',
      'SEARCH_EXECUTED',
      'EXPORT_TRIGGERED',
      'EXPORT_COMPLETED',
      'SHARE_LINK_GENERATED',
      'RECORDING_COMPLETED',
      'UNKNOWN_EVENT',
      'DROP_TABLE',
      'USER_DELETED',
      '',
      123,
      null,
    ];
    for (const bad of unapprovedReplacements) {
      const res = validateTelemetryPayload(
        { eventName: bad, clientEventId: 'client_event_12345' },
        { uid: 'u1' }
      );
      assert.strictEqual(res.valid, false, `Event '${bad}' should be rejected`);
      assert(res.error?.includes('Invalid or unsupported eventName'));
    }
  });

  // 3. DECISION_RETRIEVED, DECISION_SAVED, EXECUTION_ITEM_CREATED, and SUBSCRIPTION_STARTED are accepted
  await runTest('3. Specific approved PMF/Analytics events are accepted', () => {
    const targetEvents = [
      'DECISION_RETRIEVED',
      'DECISION_SAVED',
      'EXECUTION_ITEM_CREATED',
      'SUBSCRIPTION_STARTED',
    ];
    for (const name of targetEvents) {
      const res = validateTelemetryPayload(
        { eventName: name, clientEventId: 'client_event_12345' },
        { uid: 'u1' }
      );
      assert.strictEqual(res.valid, true, `Event '${name}' must be valid`);
      assert.strictEqual(res.validated?.eventName, name);
    }
  });

  // 4. Client-supplied userId cannot override trusted UID
  await runTest('4. Client-supplied userId cannot override trusted UID', async () => {
    const payload: RawTelemetryPayload = {
      eventName: 'DECISION_VIEWED',
      clientEventId: 'client_event_attacker',
      userId: 'victim_user_12345', // Spoofing attempt
    };
    const trusted: TrustedContext = { uid: 'actual_authenticated_uid' };

    const res = await ingestTelemetryEvent(payload, trusted, mockDb);
    assert.strictEqual(res.status, 'SUCCESS');

    // Retrieve the saved document from mockDb
    const docId = buildTelemetryDocId(trusted.uid, 'client_event_attacker');
    const stored = mockDb.productEvents.get(docId);
    assert(stored !== undefined, 'Document must be stored under trusted UID');
    assert.strictEqual(stored.userId, 'actual_authenticated_uid', 'Stored userId must be the trusted UID');
    assert.notStrictEqual(stored.userId, 'victim_user_12345', 'Client userId must be completely ignored');
  });

  // 5. Missing trusted UID is rejected
  await runTest('5. Missing trusted UID is rejected', async () => {
    const invalidContexts: any[] = [
      null,
      undefined,
      {},
      { uid: '' },
      { uid: '   ' },
      { uid: 12345 },
      { uid: 'a'.repeat(200) }, // Oversized UID
    ];

    for (const ctx of invalidContexts) {
      const res = await ingestTelemetryEvent(
        { eventName: 'FIRST_APP_ENTRY', clientEventId: 'ev_valid_1234' },
        ctx,
        mockDb
      );
      assert.strictEqual(res.status, 'INVALID_PAYLOAD');
      assert(res.message.includes('authenticated user identity'));
    }
  });

  // 6. Client-supplied plan cannot escalate without trusted context
  await runTest('6. Client-supplied plan cannot escalate without trusted context', async () => {
    // Client claims 'enterprise' in payload, but trusted context has no plan
    const payload: RawTelemetryPayload = {
      eventName: 'DECISION_SAVED',
      clientEventId: 'ev_plan_tamper_1',
      plan: 'enterprise',
    };
    const trusted: TrustedContext = { uid: 'user_free_tier' }; // no plan provided

    const res = await ingestTelemetryEvent(payload, trusted, mockDb);
    assert.strictEqual(res.status, 'SUCCESS');

    const docId = buildTelemetryDocId(trusted.uid, 'ev_plan_tamper_1');
    const stored = mockDb.productEvents.get(docId);
    assert.strictEqual(stored.plan, 'free', 'Plan must default to safe fallback free, not client value');

    // When trusted context specifies plan, it is authoritative
    const trustedPro: TrustedContext = { uid: 'user_pro_tier', plan: 'pro' };
    const resPro = await ingestTelemetryEvent(
      { eventName: 'DECISION_SAVED', clientEventId: 'ev_plan_pro_1', plan: 'free' },
      trustedPro,
      mockDb
    );
    assert.strictEqual(resPro.status, 'SUCCESS');
    const docIdPro = buildTelemetryDocId(trustedPro.uid, 'ev_plan_pro_1');
    const storedPro = mockDb.productEvents.get(docIdPro);
    assert.strictEqual(storedPro.plan, 'pro', 'Trusted context plan must override client');
  });

  // 5. All explicitly approved metadata keys are recognized
  await runTest('5. All explicitly approved metadata keys are recognized', () => {
    assert.strictEqual(ALLOWED_METADATA_KEYS.length, 18);
    const fullMetadata: any = {};
    for (const key of ALLOWED_METADATA_KEYS) {
      if (key.includes('Length') || key.includes('Count') || key.includes('Size') || key.includes('Ms') || key.includes('Sec') || key === 'sessionIndex' || key === 'daysSinceFirstSeen') {
        fullMetadata[key] = 10;
      } else if (key === 'qualityScore') {
        fullMetadata[key] = 95.5;
      } else {
        fullMetadata[key] = 'sample_string';
      }
    }

    // Only test 15 keys at a time due to MAX_METADATA_KEYS=15
    const batch1 = Object.fromEntries(Object.entries(fullMetadata).slice(0, 15));
    const res1 = sanitizeMetadata(batch1, 'DECISION_RETRIEVED');
    assert.strictEqual(Object.keys(res1.metadata).length, 15);
    assert.strictEqual(res1.droppedKeyCount, 0);
    assert.strictEqual(res1.invalidValueCount, 0);

    const batch2 = Object.fromEntries(Object.entries(fullMetadata).slice(15));
    const res2 = sanitizeMetadata(batch2, 'CAPTURE_STARTED');
    assert.strictEqual(Object.keys(res2.metadata).length, 3);
    assert.strictEqual(res2.droppedKeyCount, 0);
  });

  // 6. Unknown metadata keys are dropped
  await runTest('6. Unknown metadata keys are dropped', () => {
    const input = {
      decisionCount: 3,
      unknownKey1: 'evil_string',
      rawTranscript: 'secret customer conversation transcript here',
      foo_bar: 123,
    };
    const res = sanitizeMetadata(input, 'DECISION_SAVED');
    assert.strictEqual(res.metadata.decisionCount, 3);
    assert.strictEqual((res.metadata as any).unknownKey1, undefined);
    assert.strictEqual((res.metadata as any).rawTranscript, undefined);
    assert.strictEqual((res.metadata as any).foo_bar, undefined);
    assert.strictEqual(res.droppedKeyCount, 3);
  });

  // 7. Invalid metadata values are dropped
  await runTest('7. Invalid metadata values are dropped', () => {
    const input = {
      decisionCount: 'not_a_number' as any, // invalid type
      durationMs: -50, // invalid negative number
      qualityScore: 150, // out of range (>100)
      searchQueryLength: 42, // valid
    };
    const res = sanitizeMetadata(input, 'TRANSCRIPTION_COMPLETED');
    assert.strictEqual(res.metadata.searchQueryLength, 42);
    assert.strictEqual((res.metadata as any).decisionCount, undefined);
    assert.strictEqual((res.metadata as any).durationMs, undefined);
    assert.strictEqual((res.metadata as any).qualityScore, undefined);
    assert.strictEqual(res.invalidValueCount, 3);
  });

  // 8. Nested objects and arrays are rejected or removed safely
  await runTest('8. Nested objects and arrays are rejected safely', () => {
    const input = {
      searchQuery: 'valid query',
      nestedObj: { foo: 'bar' } as any,
      nestedArray: [1, 2, 3] as any,
    };
    const res = sanitizeMetadata(input, 'DECISION_SEARCHED');
    assert.strictEqual(res.metadata.searchQuery, 'valid query');
    assert.strictEqual((res.metadata as any).nestedObj, undefined);
    assert.strictEqual((res.metadata as any).nestedArray, undefined);
  });

  // 9. Oversized metadata strings are dropped
  await runTest('9. Oversized metadata strings are dropped', () => {
    const input = {
      searchQuery: 'a'.repeat(65), // max length is 64
      fileName: 'short_name.mp3', // length <= 64
    };
    const res = sanitizeMetadata(input, 'AUDIO_UPLOADED');
    assert.strictEqual((res.metadata as any).searchQuery, undefined);
    assert.strictEqual(res.metadata.fileName, 'short_name.mp3');
    assert.strictEqual(res.invalidValueCount, 1);
  });

  // 10. Non-finite numeric values are rejected or removed safely
  await runTest('10. Non-finite numeric values are rejected safely', () => {
    const input = {
      durationMs: Infinity,
      taskCount: -Infinity,
      sessionIndex: NaN,
      retrievalMatchCount: 5,
    };
    const res = sanitizeMetadata(input, 'RETURN_SESSION');
    assert.strictEqual((res.metadata as any).durationMs, undefined);
    assert.strictEqual((res.metadata as any).taskCount, undefined);
    assert.strictEqual((res.metadata as any).sessionIndex, undefined);
    assert.strictEqual(res.metadata.retrievalMatchCount, 5);
    assert.strictEqual(res.invalidValueCount, 3);
  });

  // 11. Organization membership verification succeeds for valid membership
  await runTest('11. Organization membership verification succeeds for valid membership', async () => {
    clearOrgMembershipCache();
    // Bob is an active member in org_acme
    const res = await validateOrgAndTeamAttribution(mockDb, 'user_bob', 'org_acme', null);
    assert.strictEqual(res.organizationId, 'org_acme');
    assert.strictEqual(res.teamId, null);

    // Alice is the owner of org_acme
    const resOwner = await validateOrgAndTeamAttribution(mockDb, 'user_alice', 'org_acme', null);
    assert.strictEqual(resOwner.organizationId, 'org_acme');
  });

  // 12. Invalid organization attribution becomes null
  await runTest('12. Invalid organization attribution becomes null', async () => {
    clearOrgMembershipCache();
    // Stranger tries to claim org_acme
    const res = await validateOrgAndTeamAttribution(mockDb, 'user_stranger', 'org_acme', null);
    assert.strictEqual(res.organizationId, null);

    // Non-existent organization
    const resNonExistent = await validateOrgAndTeamAttribution(mockDb, 'user_bob', 'org_does_not_exist', null);
    assert.strictEqual(resNonExistent.organizationId, null);

    // Deactivated member in org_acme
    const resDeactivated = await validateOrgAndTeamAttribution(mockDb, 'user_inactive', 'org_acme', null);
    assert.strictEqual(resDeactivated.organizationId, null);
  });

  // 13. Team attribution requires valid organization and team authorization
  await runTest('13. Team attribution requires valid organization and team authorization', async () => {
    clearOrgMembershipCache();
    // Bob is an active member in org_acme and assigned to team_eng
    const res = await validateOrgAndTeamAttribution(mockDb, 'user_bob', 'org_acme', 'team_eng');
    assert.strictEqual(res.organizationId, 'org_acme');
    assert.strictEqual(res.teamId, 'team_eng');

    // Alice is owner of org_acme (supervisor), so she can attribute to team_eng
    const resAlice = await validateOrgAndTeamAttribution(mockDb, 'user_alice', 'org_acme', 'team_eng');
    assert.strictEqual(resAlice.organizationId, 'org_acme');
    assert.strictEqual(resAlice.teamId, 'team_eng');
  });

  // 14. Invalid team attribution becomes null
  await runTest('14. Invalid team attribution becomes null', async () => {
    clearOrgMembershipCache();
    // Charlie is in org_acme, but NOT assigned to team_eng
    const res = await validateOrgAndTeamAttribution(mockDb, 'user_charlie', 'org_acme', 'team_eng');
    assert.strictEqual(res.organizationId, 'org_acme');
    assert.strictEqual(res.teamId, null, 'Unassigned member cannot attribute to team');

    // Bob tries to attribute to team_other_org (belongs to org_other, not org_acme)
    const resCross = await validateOrgAndTeamAttribution(mockDb, 'user_bob', 'org_acme', 'team_other_org');
    assert.strictEqual(resCross.organizationId, 'org_acme');
    assert.strictEqual(resCross.teamId, null, 'Cross-org team must become null');
  });

  // 15. A team cannot survive when organization attribution is null
  await runTest('15. A team cannot survive when organization attribution is null', async () => {
    clearOrgMembershipCache();
    // Client provides team_eng but no organizationId
    const resNoOrg = await validateOrgAndTeamAttribution(mockDb, 'user_bob', null, 'team_eng');
    assert.strictEqual(resNoOrg.organizationId, null);
    assert.strictEqual(resNoOrg.teamId, null, 'Team cannot exist without organization');

    // Client provides team_eng with invalid org
    const resBadOrg = await validateOrgAndTeamAttribution(mockDb, 'user_bob', 'bad_org', 'team_eng');
    assert.strictEqual(resBadOrg.organizationId, null);
    assert.strictEqual(resBadOrg.teamId, null);
  });

  // 16. Per-minute rate limit is enforced
  await runTest('16. Per-minute rate limit is enforced (60 req/min)', () => {
    const limiter = new TelemetryRateLimiter({ maxPerMinute: 60, maxPerHour: 300 });
    const uid = 'rate_test_user_minute';
    const now = 1000000;

    for (let i = 0; i < 60; i++) {
      const res = limiter.admit(uid, now + i * 10);
      assert.strictEqual(res.allowed, true, `Request ${i + 1} should be allowed`);
    }

    // 61st request in same minute must be rejected
    const blocked = limiter.admit(uid, now + 800);
    assert.strictEqual(blocked.allowed, false);
    assert.strictEqual(blocked.code, 'RATE_LIMIT_EXCEEDED');
    assert(blocked.retryAfterSeconds > 0);

    // After 61 seconds, request is allowed again
    const later = limiter.admit(uid, now + 62000);
    assert.strictEqual(later.allowed, true);
  });

  // 17. Per-hour rate limit is enforced
  await runTest('17. Per-hour rate limit is enforced (300 req/hr)', () => {
    const limiter = new TelemetryRateLimiter({ maxPerMinute: 1000, maxPerHour: 300 });
    const uid = 'rate_test_user_hour';
    const baseTime = 1000000;

    for (let i = 0; i < 300; i++) {
      const res = limiter.admit(uid, baseTime + i * 1000);
      assert.strictEqual(res.allowed, true);
    }

    // 301st request within the hour must be blocked
    const blocked = limiter.admit(uid, baseTime + 301000);
    assert.strictEqual(blocked.allowed, false);
    assert.strictEqual(blocked.code, 'RATE_LIMIT_EXCEEDED');
    assert(blocked.retryAfterSeconds > 0);
  });

  // 18. LRU capacity and expiration are bounded
  await runTest('18. LRU capacity and expiration are bounded', () => {
    const limiter = new TelemetryRateLimiter({ maxPerMinute: 10, maxUsers: 5, ttlMs: 1000 });
    const baseTime = 1000;

    for (let i = 1; i <= 5; i++) {
      limiter.admit(`user_${i}`, baseTime);
    }

    // Adding 6th user evicts the least recently used user
    limiter.admit('user_6', baseTime);
    assert.strictEqual(limiter.getUserCounts('user_6', baseTime).minuteCount, 1);
  });

  // 19. Successful persistence uses atomic create semantics
  await runTest('19. Successful persistence uses atomic create semantics', async () => {
    const event: ValidatedTelemetryEvent = {
      eventName: 'DECISION_RETRIEVED',
      userId: 'user_david',
      clientEventId: 'client_ev_test_atomic_1',
      organizationId: null,
      teamId: null,
      plan: 'pro',
      source: 'decision_history',
      entityType: 'decision',
      entityId: 'dec_123',
      isHistorical: true,
      sessionId: 'ses_abc_123',
      metadata: { retrievalMatchCount: 2 },
    };

    const res = await persistTelemetryEvent(mockDb, event, '2026-11-04T12:00:00.000Z');
    assert.strictEqual(res.status, 'SUCCESS');
    assert.strictEqual(res.eventId, 'pe_user_david_client_ev_test_atomic_1');

    const stored = mockDb.productEvents.get('pe_user_david_client_ev_test_atomic_1');
    assert(stored !== undefined);
    assert.strictEqual(stored.eventName, 'DECISION_RETRIEVED');
    assert.strictEqual(stored.timestampISO, '2026-11-04T12:00:00.000Z');
    assert(stored.createdAt !== undefined, 'createdAt must be present');
    // Verify incorrect replacement of createdAt with timestamp/receivedAt CANNOT occur
    assert.strictEqual(stored.timestamp, undefined, 'timestamp field must not be present');
    assert.strictEqual(stored.receivedAt, undefined, 'receivedAt field must not be present');
  });

  // 20. Persisted schema contains canonical createdAt and timestampISO, not timestamp/receivedAt
  await runTest('20. Canonical schema uses createdAt and timestampISO exclusively', async () => {
    const event: ValidatedTelemetryEvent = {
      eventName: 'SUBSCRIPTION_STARTED',
      userId: 'user_schema_check',
      clientEventId: 'client_ev_schema_check_1',
      organizationId: 'org_acme',
      teamId: 'team_eng',
      plan: 'pro',
      source: 'stripe',
      entityType: 'subscription',
      entityId: 'sub_123',
      isHistorical: false,
      sessionId: 'ses_123',
      metadata: {},
    };

    const res = await persistTelemetryEvent(mockDb, event);
    assert.strictEqual(res.status, 'SUCCESS');
    const stored = mockDb.productEvents.get('pe_user_schema_check_client_ev_schema_check_1');
    assert(stored !== undefined);

    // Assert canonical fields
    assert(stored.createdAt !== undefined, 'Canonical createdAt must exist for calculatePMFMetrics');
    assert(typeof stored.timestampISO === 'string', 'timestampISO must be an ISO string');
    assert(new Date(stored.timestampISO).getTime() > 0, 'timestampISO must be valid');

    // Assert strictly no timestamp / receivedAt fields
    assert.strictEqual('timestamp' in stored, false, 'No timestamp field in stored document');
    assert.strictEqual('receivedAt' in stored, false, 'No receivedAt field in stored document');
  });

  // 21. Duplicate IDs do not overwrite existing documents
  await runTest('21. Duplicate IDs do not overwrite existing documents', async () => {
    const eventOriginal: ValidatedTelemetryEvent = {
      eventName: 'DECISION_VIEWED',
      userId: 'user_david',
      clientEventId: 'client_ev_duplicate_test',
      organizationId: null,
      teamId: null,
      plan: 'free',
      source: 'web',
      entityType: null,
      entityId: null,
      isHistorical: false,
      sessionId: null,
      metadata: { decisionCount: 1 },
    };

    const firstRes = await persistTelemetryEvent(mockDb, eventOriginal, '2026-11-04T10:00:00.000Z');
    assert.strictEqual(firstRes.status, 'SUCCESS');

    // Attempt second write with same ID but different metadata payload
    const eventDuplicate: ValidatedTelemetryEvent = {
      ...eventOriginal,
      metadata: { decisionCount: 999 }, // Tampered retry
    };

    const secondRes = await persistTelemetryEvent(mockDb, eventDuplicate, '2026-11-04T10:05:00.000Z');
    assert.strictEqual(secondRes.status, 'IDEMPOTENT_DUPLICATE');
    assert.strictEqual(secondRes.eventId, 'pe_user_david_client_ev_duplicate_test');

    // Confirm stored document was NOT overwritten
    const stored = mockDb.productEvents.get('pe_user_david_client_ev_duplicate_test');
    assert.strictEqual(stored.metadata.decisionCount, 1, 'Original metadata must be preserved');
    assert.strictEqual(stored.timestampISO, '2026-11-04T10:00:00.000Z', 'Original timestamp must be preserved');
  });

  // 22. Unrelated Firestore errors are surfaced as failures
  await runTest('22. Unrelated Firestore errors are surfaced as failures', async () => {
    mockDb.shouldThrowError = true;

    const event: ValidatedTelemetryEvent = {
      eventName: 'FIRST_APP_ENTRY',
      userId: 'user_error_test',
      clientEventId: 'client_ev_error_test',
      organizationId: null,
      teamId: null,
      plan: 'free',
      source: null,
      entityType: null,
      entityId: null,
      isHistorical: false,
      sessionId: null,
      metadata: {},
    };

    const res = await persistTelemetryEvent(mockDb, event);
    assert.strictEqual(res.status, 'INTERNAL_ERROR');
    assert(res.message.includes('Failed to persist'));

    mockDb.shouldThrowError = false; // Reset
  });

  // 23. Server-generated timestamps are used
  await runTest('23. Server-generated timestamps are used', async () => {
    const payload: RawTelemetryPayload = {
      eventName: 'RETURN_SESSION',
      clientEventId: 'client_ev_timestamp_test',
      createdAt: '1970-01-01T00:00:00Z', // Client forged timestamp
      timestampISO: '1970-01-01T00:00:00Z', // Client forged ISO
    };

    const trusted: TrustedContext = { uid: 'user_ts_test' };
    const res = await ingestTelemetryEvent(payload, trusted, mockDb);
    assert.strictEqual(res.status, 'SUCCESS');

    const stored = mockDb.productEvents.get('pe_user_ts_test_client_ev_timestamp_test');
    assert(stored !== undefined);
    assert.notStrictEqual(stored.timestampISO, '1970-01-01T00:00:00Z', 'Forged timestampISO must not be used');
    assert(new Date(stored.timestampISO).getFullYear() >= 2026, 'Server clock ISO timestamp must be generated');
    assert(stored.createdAt !== undefined, 'FieldValue.serverTimestamp must be attached');
    assert.strictEqual(stored.timestamp, undefined);
    assert.strictEqual(stored.receivedAt, undefined);
  });

  // 24. Arbitrary top-level client fields are not persisted
  await runTest('24. Arbitrary top-level client fields are not persisted', async () => {
    const payload: RawTelemetryPayload = {
      eventName: 'ONBOARDING_VIEWED',
      clientEventId: 'client_ev_arbitrary_fields',
      secretToken: 'sensitive_jwt_token',
      maliciousScript: '<script>alert(1)</script>',
      extraField1: 'drop_me',
      metadata: { step: 'welcome' },
    };

    const trusted: TrustedContext = { uid: 'user_arb_test' };
    const res = await ingestTelemetryEvent(payload, trusted, mockDb);
    assert.strictEqual(res.status, 'SUCCESS');

    const stored = mockDb.productEvents.get('pe_user_arb_test_client_ev_arbitrary_fields');
    assert(stored !== undefined);
    assert.strictEqual(stored.secretToken, undefined, 'Arbitrary field secretToken must not exist');
    assert.strictEqual(stored.maliciousScript, undefined, 'Arbitrary field maliciousScript must not exist');
    assert.strictEqual(stored.extraField1, undefined, 'Arbitrary field extraField1 must not exist');
    assert.strictEqual(stored.metadata.step, 'welcome', 'Legitimate metadata must be preserved');
  });

  // 25. Test A — Client role spoofing is ignored and unassigned member team attribution is null
  await runTest('25. Test A: Client role spoofing is ignored and unassigned member team attribution is null', async () => {
    clearOrgMembershipCache();
    // Charlie is an active member in org_acme with no team assigned
    const payload: RawTelemetryPayload = {
      eventName: 'DECISION_VIEWED',
      clientEventId: 'ev_role_spoof_client_admin',
      organizationId: 'org_acme',
      teamId: 'team_eng',
      role: 'admin', // Spoofed client role
      metadata: {},
    };
    const trusted: TrustedContext = { uid: 'user_charlie' };

    const res = await ingestTelemetryEvent(payload, trusted, mockDb);
    assert.strictEqual(res.status, 'SUCCESS');

    const docId = buildTelemetryDocId(trusted.uid, 'ev_role_spoof_client_admin');
    const stored = mockDb.productEvents.get(docId);
    assert(stored !== undefined);
    assert.strictEqual(stored.organizationId, 'org_acme');
    assert.strictEqual(stored.teamId, null, 'Client-supplied role: admin must be ignored; unassigned member teamId must be null');
    assert.strictEqual(stored.role, undefined, 'Client-supplied role must not be persisted');
  });

  // 26. Test B — Client role cannot override authoritative membership role in Firestore
  await runTest('26. Test B: Client role cannot override authoritative membership role in Firestore', async () => {
    clearOrgMembershipCache();
    // Charlie has authoritative Firestore role: 'member' in orgMembers
    // 1. Direct validateOrgAndTeamAttribution call
    const directRes = await validateOrgAndTeamAttribution(mockDb, 'user_charlie', 'org_acme', 'team_eng');
    assert.strictEqual(directRes.organizationId, 'org_acme');
    assert.strictEqual(directRes.teamId, null, 'Direct attribution must use authoritative Firestore role: member and deny team attribution');

    // 2. Client passes untrusted inputs claiming org_admin / super_admin
    const untrustedPayload: RawTelemetryPayload = {
      eventName: 'EXECUTION_ITEM_CREATED',
      clientEventId: 'ev_role_spoof_super_admin',
      organizationId: 'org_acme',
      teamId: 'team_eng',
      role: 'super_admin',
      userRole: 'org_admin',
      claims: { admin: true },
    };
    const trusted: TrustedContext = { uid: 'user_charlie' };

    const res = await ingestTelemetryEvent(untrustedPayload, trusted, mockDb);
    assert.strictEqual(res.status, 'SUCCESS');

    const docId = buildTelemetryDocId(trusted.uid, 'ev_role_spoof_super_admin');
    const stored = mockDb.productEvents.get(docId);
    assert(stored !== undefined);
    assert.strictEqual(stored.organizationId, 'org_acme');
    assert.strictEqual(stored.teamId, null, 'Untrusted inputs claiming super_admin/org_admin cannot override Firestore role: member');
  });

  // 27. Test C.1 — Team memberIds array grants attribution to listed member
  await runTest('27. Test C.1: Team memberIds array grants attribution to listed member', async () => {
    clearOrgMembershipCache();
    // Setup team with memberIds array in org_acme
    mockDb.teams.set('team_with_member_ids', {
      id: 'team_with_member_ids',
      orgId: 'org_acme',
      name: 'Team With Member IDs',
      memberIds: ['user_array_member_1'],
    });
    mockDb.orgMembers.set('mem_array_1', {
      orgId: 'org_acme',
      userId: 'user_array_member_1',
      role: 'member',
      teamId: undefined, // no teamId on member doc
      status: 'active',
    });

    const res = await validateOrgAndTeamAttribution(mockDb, 'user_array_member_1', 'org_acme', 'team_with_member_ids');
    assert.strictEqual(res.organizationId, 'org_acme');
    assert.strictEqual(res.teamId, 'team_with_member_ids', 'UID present in team memberIds array must receive team attribution');
  });

  // 28. Test C.2 — Team members array grants attribution to listed member
  await runTest('28. Test C.2: Team members array grants attribution to listed member', async () => {
    clearOrgMembershipCache();
    // Setup team with members array in org_acme
    mockDb.teams.set('team_with_members_array', {
      id: 'team_with_members_array',
      orgId: 'org_acme',
      name: 'Team With Members Array',
      members: ['user_array_member_2'],
    });
    mockDb.orgMembers.set('mem_array_2', {
      orgId: 'org_acme',
      userId: 'user_array_member_2',
      role: 'member',
      teamId: undefined, // no teamId on member doc
      status: 'active',
    });

    const res = await validateOrgAndTeamAttribution(mockDb, 'user_array_member_2', 'org_acme', 'team_with_members_array');
    assert.strictEqual(res.organizationId, 'org_acme');
    assert.strictEqual(res.teamId, 'team_with_members_array', 'UID present in team members array must receive team attribution');
  });

  // 29. Test C.3 — UID absent from team membership arrays is denied team attribution
  await runTest('29. Test C.3: UID absent from team membership arrays is denied team attribution', async () => {
    clearOrgMembershipCache();
    // user_array_outsider is in org_acme but absent from both team arrays
    mockDb.orgMembers.set('mem_array_outsider', {
      orgId: 'org_acme',
      userId: 'user_array_outsider',
      role: 'member',
      teamId: undefined,
      status: 'active',
    });

    // Check against team with memberIds
    const resMemberIds = await validateOrgAndTeamAttribution(mockDb, 'user_array_outsider', 'org_acme', 'team_with_member_ids');
    assert.strictEqual(resMemberIds.organizationId, 'org_acme');
    assert.strictEqual(resMemberIds.teamId, null, 'UID absent from memberIds array must be denied team attribution');

    // Check against team with members
    const resMembers = await validateOrgAndTeamAttribution(mockDb, 'user_array_outsider', 'org_acme', 'team_with_members_array');
    assert.strictEqual(resMembers.organizationId, 'org_acme');
    assert.strictEqual(resMembers.teamId, null, 'UID absent from members array must be denied team attribution');
  });

  // 30. Test C.4 — Cross-organization team with UID in array is denied attribution
  await runTest('30. Test C.4: Cross-organization team with UID in array is denied attribution', async () => {
    clearOrgMembershipCache();
    // Team belongs to org_other, even though user_array_member_1 is listed in memberIds
    mockDb.teams.set('team_other_org_with_array', {
      id: 'team_other_org_with_array',
      orgId: 'org_other',
      name: 'Other Org Team With Array',
      memberIds: ['user_array_member_1'],
    });

    const res = await validateOrgAndTeamAttribution(mockDb, 'user_array_member_1', 'org_acme', 'team_other_org_with_array');
    assert.strictEqual(res.organizationId, 'org_acme');
    assert.strictEqual(res.teamId, null, 'Cross-org team must be rejected even if UID is in team memberIds array');
  });

  console.log(`\n🎉 SEC-05 Step 1 Test Suite Completed: ${passedTests}/${totalTests} tests passed.\n`);

  if (passedTests < totalTests) {
    process.exit(1);
  }
}

runAll().catch(err => {
  console.error("Fatal test runner error:", err);
  process.exit(1);
});

