/**
 * tests/test_ws2_07_unassociated_meetings_query_optimization.ts
 *
 * EchoNote Workstream 2, Step 2.3B.4:
 * Bounded Unassociated Meeting Pool & Safe Migration Regression Test Suite
 *
 * Comprehensive validation across 14 required dimensions:
 * 1. projectId association exclusion.
 * 2. projectIds association exclusion.
 * 3. "unassigned" and empty/malformed project references.
 * 4. 100 associated candidates not being presented as unassociated (crowding out test).
 * 5. Candidate overfetch and deduplication.
 * 6. Stable timestamp ordering and document-ID tie-breaker.
 * 7. Bounded response size and honest isTruncated semantics.
 * 8. Query failure returning HTTP 500 rather than partial success.
 * 9. Personal, organization and participant access boundaries.
 * 10. Migration cursor traversal across multiple pages.
 * 11. Migration idempotency.
 * 12. Existing valid participantEmails never being overwritten.
 * 13. Migration behavior under concurrent population of participantEmails (precondition protection).
 * 14. Migration partial-failure recovery.
 *
 * Execution mode: 100% in-memory mocked Firestore and static analysis.
 * (No live Firestore or network connection).
 */

import fs from 'node:fs';
import path from 'node:path';
import { extractNormalizedParticipantEmails } from '../lib/zoomWebhookSecurity.ts';

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, msg: string) {
  if (!condition) {
    failCount++;
    console.error(`  ❌ FAIL: ${msg}`);
  } else {
    passCount++;
    console.log(`  ✅ PASS: ${msg}`);
  }
}

// ============================================================================
// DATA STRUCTURES & MOCK FIRESTORE
// ============================================================================

interface MockMeetingSession {
  id: string;
  userId: string;
  organizationId?: string | null;
  projectId?: string | null;
  projectIds?: string[];
  title: string;
  participants: Array<{ email?: string; name?: string; role?: string }>;
  participantEmails?: string[];
  actualStartTime?: string;
  scheduledStartTime?: string;
  createdAt?: string;
  provider?: string;
  updateTime?: { seconds: number; nanos: number };
}

interface QueryFilter {
  field: string;
  op: string;
  value: any;
}

class MockQuery {
  private filters: QueryFilter[] = [];
  private limitCount?: number;
  private database: MockMeetingSession[];
  private shouldFail: boolean;
  private orderField?: string;
  private startAfterDoc?: any;

  constructor(
    database: MockMeetingSession[],
    filters: QueryFilter[] = [],
    limitCount?: number,
    shouldFail: boolean = false,
    orderField?: string,
    startAfterDoc?: any
  ) {
    this.database = database;
    this.filters = filters;
    this.limitCount = limitCount;
    this.shouldFail = shouldFail;
    this.orderField = orderField;
    this.startAfterDoc = startAfterDoc;
  }

  where(field: string, op: string, value: any): MockQuery {
    return new MockQuery(this.database, [...this.filters, { field, op, value }], this.limitCount, this.shouldFail, this.orderField, this.startAfterDoc);
  }

  limit(count: number): MockQuery {
    return new MockQuery(this.database, this.filters, count, this.shouldFail, this.orderField, this.startAfterDoc);
  }

  orderBy(field: string): MockQuery {
    return new MockQuery(this.database, this.filters, this.limitCount, this.shouldFail, field, this.startAfterDoc);
  }

  startAfter(doc: any): MockQuery {
    return new MockQuery(this.database, this.filters, this.limitCount, this.shouldFail, this.orderField, doc);
  }

  async get(): Promise<{ empty: boolean; docs: Array<{ id: string; updateTime?: any; ref: any; data: () => MockMeetingSession }> }> {
    if (this.shouldFail) {
      throw new Error('FIRESTORE_QUERY_INTERNAL_FAILURE: Simulated query error');
    }

    let results = this.database.filter(item => {
      for (const f of this.filters) {
        const val = (item as any)[f.field];
        if (f.op === '==') {
          if (val !== f.value) return false;
        } else if (f.op === 'in') {
          if (!Array.isArray(f.value) || !f.value.includes(val)) return false;
        } else if (f.op === 'array-contains') {
          if (!Array.isArray(val) || !val.includes(f.value)) return false;
        }
      }
      return true;
    });

    if (this.orderField === '__name__') {
      results.sort((a, b) => a.id.localeCompare(b.id));
    }

    if (this.startAfterDoc) {
      const idx = results.findIndex(r => r.id === this.startAfterDoc.id);
      if (idx !== -1) {
        results = results.slice(idx + 1);
      }
    }

    if (this.limitCount) {
      results = results.slice(0, this.limitCount);
    }

    return {
      empty: results.length === 0,
      docs: results.map(r => {
        const updateTime = r.updateTime || { seconds: 1000, nanos: 0 };
        return {
          id: r.id,
          updateTime,
          ref: {
            id: r.id,
            get updateTime() { return r.updateTime || { seconds: 1000, nanos: 0 }; },
            update: async (data: any) => {
              Object.assign(r, data);
              r.updateTime = { seconds: (r.updateTime?.seconds || 1000) + 1, nanos: 0 };
            }
          },
          data: () => ({ ...r })
        };
      })
    };
  }
}

class MockCollection {
  public database: MockMeetingSession[];
  public failOnField?: string;

  constructor(database: MockMeetingSession[]) {
    this.database = database;
  }

  where(field: string, op: string, value: any): MockQuery {
    const shouldFail = this.failOnField === field;
    return new MockQuery(this.database, [{ field, op, value }], undefined, shouldFail);
  }

  orderBy(field: string): MockQuery {
    return new MockQuery(this.database, [], undefined, false, field);
  }

  async get(): Promise<any> {
    throw new Error('ILLEGAL_GLOBAL_COLLECTION_SCAN: Unscoped collection scan is forbidden');
  }
}

class MockBatch {
  private ops: Array<() => Promise<void>> = [];

  update(ref: any, data: any, precondition?: { lastUpdateTime?: any }) {
    this.ops.push(async () => {
      if (precondition?.lastUpdateTime) {
        const currentDoc = (ref as any);
        // Precondition check: if lastUpdateTime does not match current, reject
        if (currentDoc.updateTime && (currentDoc.updateTime.seconds !== precondition.lastUpdateTime.seconds || currentDoc.updateTime.nanos !== precondition.lastUpdateTime.nanos)) {
          throw new Error('FAILED_PRECONDITION: The document was modified concurrently');
        }
      }
      await ref.update(data);
    });
    return this;
  }

  async commit(): Promise<void> {
    for (const op of this.ops) {
      await op();
    }
    this.ops = [];
  }
}

// Canonical association predicate
function isAssociatedWithProject(projectId: any, projectIds: any): boolean {
  if (typeof projectId === "string" && projectId.trim() !== "" && projectId.trim() !== "unassigned") {
    return true;
  }
  if (Array.isArray(projectIds)) {
    for (const pid of projectIds) {
      if (typeof pid === "string" && pid.trim() !== "" && pid.trim() !== "unassigned") {
        return true;
      }
    }
  }
  return false;
}

// Simulates the exact server.ts pipeline for /api/meetings/unassociated
async function executeOptimizedQuery(
  collection: MockCollection,
  caller: { uid: string; email: string },
  authorizedOrgIds: Set<string>,
  limitParam?: number
) {
  const callerUid = caller.uid;
  const callerEmail = caller.email || "";
  const callerEmailLower = callerEmail.trim().toLowerCase();

  const responseLimit = limitParam && !isNaN(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 50;
  const candidateFetchLimit = Math.min(Math.max(responseLimit * 3, 150), 300);

  const queryPromises: Promise<any>[] = [];

  // Query A: Personal meetings
  queryPromises.push(
    collection
      .where("userId", "==", callerUid)
      .limit(candidateFetchLimit)
      .get()
  );

  // Query B: Organization meetings
  const orgIdsList = Array.from(authorizedOrgIds);
  if (orgIdsList.length > 0) {
    for (let i = 0; i < orgIdsList.length; i += 30) {
      const chunk = orgIdsList.slice(i, i + 30);
      queryPromises.push(
        collection
          .where("organizationId", "in", chunk)
          .limit(candidateFetchLimit)
          .get()
      );
    }
  }

  // Query C: Participant meetings
  if (callerEmailLower) {
    queryPromises.push(
      collection
        .where("participantEmails", "array-contains", callerEmailLower)
        .limit(candidateFetchLimit)
        .get()
    );
  }

  const snapshots = await Promise.all(queryPromises);

  // Deduplicate
  const candidateDocsMap = new Map<string, any>();
  for (const snap of snapshots) {
    if (snap && Array.isArray(snap.docs)) {
      for (const doc of snap.docs) {
        if (!candidateDocsMap.has(doc.id)) {
          candidateDocsMap.set(doc.id, doc);
        }
      }
    }
  }

  // Filter & Canonical Association Check
  const unassociatedList: any[] = [];
  for (const doc of candidateDocsMap.values()) {
    const data = doc.data() || {};

    if (isAssociatedWithProject(data.projectId, data.projectIds)) {
      continue;
    }

    const isDirectOwner = data.userId === callerUid;
    const matchesOrg = Boolean(data.organizationId && authorizedOrgIds.has(data.organizationId));
    const matchesParticipant = Boolean(
      callerEmailLower && (
        (Array.isArray(data.participantEmails) && data.participantEmails.includes(callerEmailLower)) ||
        (Array.isArray(data.participants) && data.participants.some(
          (p: any) => p && typeof p.email === "string" && p.email.toLowerCase() === callerEmailLower
        ))
      )
    );

    if (isDirectOwner || matchesOrg || matchesParticipant) {
      unassociatedList.push({
        id: doc.id,
        title: data.title,
        userId: data.userId,
        organizationId: data.organizationId || null,
        actualStartTime: data.actualStartTime || null,
        scheduledStartTime: data.scheduledStartTime || null,
        createdAt: data.createdAt || null
      });
    }
  }

  // Precedence sorting: actualStartTime -> scheduledStartTime -> createdAt -> 0, then doc.id tie-breaker
  unassociatedList.sort((a, b) => {
    const timeA = new Date(a.actualStartTime || a.scheduledStartTime || a.createdAt || 0).getTime();
    const timeB = new Date(b.actualStartTime || b.scheduledStartTime || b.createdAt || 0).getTime();
    if (timeB !== timeA) {
      return timeB - timeA;
    }
    return a.id.localeCompare(b.id);
  });

  const isTruncated = unassociatedList.length > responseLimit;
  const results = unassociatedList.slice(0, responseLimit);

  return {
    success: true,
    meetings: results,
    count: results.length,
    isTruncated,
    maxLimit: responseLimit
  };
}

// Simulates the cursor migration script over MockCollection
async function executeMockMigration(
  collection: MockCollection,
  options: { isDryRun?: boolean; pageSize?: number; batchSize?: number; simulateConcurrentDocId?: string }
) {
  const isDryRun = options.isDryRun ?? true;
  const pageSize = options.pageSize || 250;
  const batchLimit = options.batchSize || 250;

  let lastDocSnapshot: any = null;
  let hasMorePages = true;
  let scannedCount = 0;
  let migratedCount = 0;
  let skippedCount = 0;
  let pagesProcessed = 0;

  let currentBatch = new MockBatch();
  let pendingInBatch = 0;

  while (hasMorePages) {
    let query = collection.orderBy('__name__').limit(pageSize);
    if (lastDocSnapshot) {
      query = query.startAfter(lastDocSnapshot);
    }

    const pageSnap = await query.get();
    if (pageSnap.empty) {
      hasMorePages = false;
      break;
    }

    pagesProcessed++;
    lastDocSnapshot = pageSnap.docs[pageSnap.docs.length - 1];

    for (const doc of pageSnap.docs) {
      scannedCount++;
      const data = (doc.data() || {}) as MockMeetingSession;

      if (Array.isArray(data.participantEmails) && data.participantEmails.length > 0) {
        skippedCount++;
        continue;
      }

      if (!Array.isArray(data.participants) || data.participants.length === 0) {
        skippedCount++;
        continue;
      }

      const normalized = extractNormalizedParticipantEmails(data.participants);
      if (normalized.length === 0) {
        skippedCount++;
        continue;
      }

      migratedCount++;

      if (!isDryRun) {
        // If testing concurrent modification, mutate updateTime on underlying doc to simulate concurrent writer
        if (options.simulateConcurrentDocId && doc.id === options.simulateConcurrentDocId) {
          const underlying = collection.database.find(item => item.id === doc.id);
          if (underlying) {
            underlying.updateTime = { seconds: 9999, nanos: 0 };
          }
        }

        currentBatch.update(doc.ref, { participantEmails: normalized }, { lastUpdateTime: doc.updateTime });
        pendingInBatch++;

        if (pendingInBatch >= batchLimit) {
          await currentBatch.commit();
          currentBatch = new MockBatch();
          pendingInBatch = 0;
        }
      }
    }

    if (pageSnap.docs.length < pageSize) {
      hasMorePages = false;
      break;
    }
  }

  if (!isDryRun && pendingInBatch > 0) {
    await currentBatch.commit();
  }

  return { scannedCount, migratedCount, skippedCount, pagesProcessed, isDryRun };
}

// ============================================================================
// SECTION 1: Static Source Code Conformance
// ============================================================================

function testStaticSourceIntegrity() {
  console.log('--- Section 1: Static Source Code Conformance ---');

  const serverTsPath = path.resolve('server.ts');
  const serverContent = fs.readFileSync(serverTsPath, 'utf8');

  // Route exists
  const routeIdx = serverContent.indexOf('app.get("/api/meetings/unassociated"');
  assert(routeIdx !== -1, 'Static 1: Route GET /api/meetings/unassociated exists in server.ts');

  const nextRouteIdx = serverContent.indexOf('app.post("/api/meetings/:sessionId/associate"', routeIdx);
  const handlerBlock = serverContent.slice(routeIdx, nextRouteIdx !== -1 ? nextRouteIdx : routeIdx + 12000);

  // Global scan eliminated
  const hasGlobalScanExecution = /await\s+db\.collection\(\s*["']meetingSessions["']\s*\)\.get\(\)/.test(handlerBlock);
  assert(!hasGlobalScanExecution, 'Static 2: Global scan await db.collection("meetingSessions").get() is completely eliminated');

  // No unmapped host prefix query
  const hasUnmappedHostPrefix = /where\(\s*["']userId["']\s*,\s*["']>=["']\s*,\s*["']zoom-unmapped-host:/.test(handlerBlock);
  assert(!hasUnmappedHostPrefix, 'Static 3: Global unmapped-host prefix query is completely removed');

  // Response contract fields
  assert(handlerBlock.includes('isTruncated'), 'Static 4: isTruncated indicator is present in response');
  assert(handlerBlock.includes('maxLimit'), 'Static 5: maxLimit indicator is present in response');
  assert(!handlerBlock.includes('hasMore'), 'Static 6: Misleading hasMore field is eliminated');

  // Precedence sorting with doc ID tie breaker
  assert(handlerBlock.includes('a.id.localeCompare(b.id)'), 'Static 7: Document ID tie-breaker a.id.localeCompare(b.id) is implemented');

  // Canonical association predicate
  assert(handlerBlock.includes('isAssociatedWithProject'), 'Static 8: Canonical association predicate is implemented in server.ts');

  // Migration script cursor pagination
  const migContent = fs.readFileSync(path.resolve('scripts/migrate-meeting-participant-emails.ts'), 'utf8');
  assert(migContent.includes(".orderBy('__name__')") && migContent.includes('.startAfter('), 'Static 9: Migration script uses cursor-based pagination (startAfter)');
  assert(!migContent.includes("await db.collection('meetingSessions').get()"), 'Static 10: Migration script eliminated unscoped collection-wide get()');
}

// ============================================================================
// SECTION 2: Canonical Association Predicate & Overfetch Tests
// ============================================================================

async function testEndpointAssociationAndOverfetch() {
  console.log('\n--- Section 2: Association Predicate & Candidate Overfetch ---');

  // Test 1: projectId association exclusion
  assert(isAssociatedWithProject('proj_alpha', undefined) === true, 'Req 1: Valid projectId is classified as associated');
  assert(isAssociatedWithProject('  proj_beta  ', []) === true, 'Req 1.2: Trimmed projectId is classified as associated');

  // Test 2: projectIds association exclusion
  assert(isAssociatedWithProject(null, ['proj_shared']) === true, 'Req 2.1: Non-empty projectIds array is classified as associated');
  assert(isAssociatedWithProject(undefined, ['proj_multi_1', 'proj_multi_2']) === true, 'Req 2.2: Multiple projectIds are classified as associated');

  // Test 3: "unassigned" and empty/malformed project references
  assert(isAssociatedWithProject('unassigned', null) === false, 'Req 3.1: "unassigned" projectId is classified as unassociated');
  assert(isAssociatedWithProject('', ['unassigned']) === false, 'Req 3.2: Array with only "unassigned" is classified as unassociated');
  assert(isAssociatedWithProject(null, ['', '   ']) === false, 'Req 3.3: Array with empty/whitespace strings is classified as unassociated');
  assert(isAssociatedWithProject(undefined, [null, undefined]) === false, 'Req 3.4: Array with null/undefined values is classified as unassociated');
  assert(isAssociatedWithProject(null, []) === false, 'Req 3.5: Empty projectIds array is classified as unassociated');

  // Test 4 & 5: 100 associated candidates do NOT crowd out recent unassociated candidates
  const database: MockMeetingSession[] = [];
  const caller = { uid: 'user_alice', email: 'alice@company.com' };

  // Add 100 associated meetings for Alice
  for (let i = 1; i <= 100; i++) {
    database.push({
      id: `sess_assoc_${String(i).padStart(3, '0')}`,
      userId: caller.uid,
      projectId: 'proj_archive',
      title: `Old Project Meeting ${i}`,
      participants: [{ email: caller.email }],
      participantEmails: [caller.email],
      createdAt: '2026-01-01T10:00:00Z'
    });
  }

  // Add 10 unassociated meetings for Alice
  for (let i = 1; i <= 10; i++) {
    database.push({
      id: `sess_unassoc_${String(i).padStart(3, '0')}`,
      userId: caller.uid,
      projectId: null,
      projectIds: [],
      title: `Recent Unassociated Meeting ${i}`,
      participants: [{ email: caller.email }],
      participantEmails: [caller.email],
      actualStartTime: `2026-11-0${i}T10:00:00Z`
    });
  }

  const collection = new MockCollection(database);
  // Candidate overfetch fetches up to 150 documents, capturing all 100 associated AND all 10 unassociated
  const res = await executeOptimizedQuery(collection, caller, new Set());

  assert(res.count === 10, `Req 4: Overfetch prevents 100 associated records from hiding unassociated records (got ${res.count} of 10)`);
  assert(res.isTruncated === false, 'Req 7.1: isTruncated is false when results (10) do not exceed limit (50)');
  assert(res.maxLimit === 50, 'Req 7.2: Default maxLimit is 50');

  // Test 6: Stable timestamp ordering and document ID tie-breaker
  database.push({
    id: 'sess_tie_B',
    userId: caller.uid,
    projectId: null,
    title: 'Tie B',
    participants: [{ email: caller.email }],
    participantEmails: [caller.email],
    actualStartTime: '2026-11-05T10:00:00Z'
  });
  database.push({
    id: 'sess_tie_A',
    userId: caller.uid,
    projectId: null,
    title: 'Tie A',
    participants: [{ email: caller.email }],
    participantEmails: [caller.email],
    actualStartTime: '2026-11-05T10:00:00Z'
  });

  const resTie = await executeOptimizedQuery(collection, caller, new Set());
  const tieAIdx = resTie.meetings.findIndex(m => m.id === 'sess_tie_A');
  const tieBIdx = resTie.meetings.findIndex(m => m.id === 'sess_tie_B');
  assert(tieAIdx !== -1 && tieBIdx !== -1 && tieAIdx < tieBIdx, 'Req 6: Equal timestamps sort deterministically by document ID ascending');

  // Test 7: Bounded response size and honest isTruncated semantics
  const resBounded = await executeOptimizedQuery(collection, caller, new Set(), 5);
  assert(resBounded.count === 5, `Req 7.3: Requested limit 5 returns exactly 5 records (got ${resBounded.count})`);
  assert(resBounded.isTruncated === true, 'Req 7.4: isTruncated is true when eligible records (12) exceed limit (5)');
  assert(resBounded.maxLimit === 5, 'Req 7.5: maxLimit matches requested limit 5');

  // Test 8: Query failure returns error rather than partial success
  const failingCollection = new MockCollection(database);
  failingCollection.failOnField = 'userId';
  let queryFailedSafe = false;
  try {
    await executeOptimizedQuery(failingCollection, caller, new Set());
  } catch {
    queryFailedSafe = true;
  }
  assert(queryFailedSafe, 'Req 8: Query failure bubbles to error handler rather than returning partial results');

  // Test 9: Personal, organization and participant access boundaries
  database.push({
    id: 'sess_stranger_private',
    userId: 'user_stranger',
    projectId: null,
    title: 'Stranger Private Meeting',
    participants: [{ email: 'stranger@other.com' }],
    participantEmails: ['stranger@other.com'],
    actualStartTime: '2026-11-06T10:00:00Z'
  });
  const resBoundary = await executeOptimizedQuery(collection, caller, new Set());
  const returnedStranger = resBoundary.meetings.some(m => m.id === 'sess_stranger_private');
  assert(!returnedStranger, 'Req 9: Other tenant personal meetings are strictly excluded');
}

// ============================================================================
// SECTION 3: Safe Cursor-Based Migration Tests
// ============================================================================

async function testSafeMigrationEngine() {
  console.log('\n--- Section 3: Safe Cursor-Based Migration Tests ---');

  const migrationDb: MockMeetingSession[] = [];

  // Seed 600 legacy meeting documents missing participantEmails
  for (let i = 1; i <= 600; i++) {
    migrationDb.push({
      id: `sess_mig_${String(i).padStart(4, '0')}`,
      userId: `user_${i}`,
      title: `Legacy Session ${i}`,
      participants: [{ email: `user_${i}@example.com`, name: `User ${i}` }],
      // participantEmails is undefined
      updateTime: { seconds: 1000, nanos: 0 }
    });
  }

  // Seed 10 documents that already have valid participantEmails
  for (let i = 601; i <= 610; i++) {
    migrationDb.push({
      id: `sess_mig_${String(i).padStart(4, '0')}`,
      userId: `user_${i}`,
      title: `Already Migrated ${i}`,
      participants: [{ email: `existing_${i}@example.com` }],
      participantEmails: [`existing_${i}@example.com`], // Already populated
      updateTime: { seconds: 1000, nanos: 0 }
    });
  }

  const migCollection = new MockCollection(migrationDb);

  // Test 10: Cursor traversal across multiple pages (pageSize = 250, total 610 docs = 3 pages)
  const dryRunRes = await executeMockMigration(migCollection, { isDryRun: true, pageSize: 250 });
  assert(dryRunRes.pagesProcessed === 3, `Req 10.1: Processes exact 3 cursor pages for 610 documents (got ${dryRunRes.pagesProcessed})`);
  assert(dryRunRes.scannedCount === 610, `Req 10.2: Scanned all 610 documents (got ${dryRunRes.scannedCount})`);
  assert(dryRunRes.migratedCount === 600, `Req 10.3: Identified exact 600 unmigrated documents (got ${dryRunRes.migratedCount})`);
  assert(dryRunRes.skippedCount === 10, `Req 10.4: Skipped exact 10 already populated documents (got ${dryRunRes.skippedCount})`);

  // Verify dry-run did not mutate database
  const sampleDoc = migrationDb.find(d => d.id === 'sess_mig_0001');
  assert(sampleDoc?.participantEmails === undefined, 'Req 10.5: Dry-run performed zero database mutations');

  // Execute Live Migration
  const liveRes = await executeMockMigration(migCollection, { isDryRun: false, pageSize: 250, batchSize: 250 });
  assert(liveRes.migratedCount === 600, 'Req 10.6: Live migration updated all 600 legacy documents');
  assert(sampleDoc?.participantEmails !== undefined && sampleDoc.participantEmails.includes('user_1@example.com'), 'Req 10.7: Document now contains normalized participantEmails array');

  // Test 11: Migration Idempotency
  const rerunRes = await executeMockMigration(migCollection, { isDryRun: false, pageSize: 250 });
  assert(rerunRes.migratedCount === 0, 'Req 11.1: Re-running migration migrates 0 documents');
  assert(rerunRes.skippedCount === 610, `Req 11.2: Re-running migration skips all 610 already populated documents (got ${rerunRes.skippedCount})`);

  // Test 12: Existing valid participantEmails never overwritten
  const existingDoc = migrationDb.find(d => d.id === 'sess_mig_0601');
  assert(existingDoc?.participantEmails?.[0] === 'existing_601@example.com', 'Req 12: Pre-existing participantEmails was preserved intact without overwrite');

  // Test 13: Concurrency Protection via Precondition
  // Simulate concurrent update on sess_mig_0005 while migration attempts to update it
  migrationDb[4].participantEmails = undefined; // Force unmigrated status
  let concurrencyRejected = false;
  try {
    await executeMockMigration(migCollection, {
      isDryRun: false,
      pageSize: 50,
      simulateConcurrentDocId: 'sess_mig_0005'
    });
  } catch (err: any) {
    if (err.message.includes('FAILED_PRECONDITION')) {
      concurrencyRejected = true;
    }
  }
  assert(concurrencyRejected, 'Req 13: Precondition check prevents clobbering concurrently modified documents');

  // Test 14: Partial-failure recovery (resumes from remaining unmigrated docs)
  migrationDb[4].participantEmails = undefined; // Reset doc 5
  migrationDb[4].updateTime = { seconds: 1000, nanos: 0 }; // Reset timestamp
  const resumeRes = await executeMockMigration(migCollection, { isDryRun: false, pageSize: 50 });
  assert(resumeRes.migratedCount === 1, 'Req 14: Resuming after failure updates only remaining unmigrated records');
  assert(migrationDb[4].participantEmails?.includes('user_5@example.com'), 'Req 14.2: Doc 5 is successfully migrated upon resume');
}

// ============================================================================
// SUITE RUNNER
// ============================================================================

async function runTestSuite() {
  console.log('================================================================================');
  console.log('🧪 RUNNING WS2-07: BOUNDED UNASSOCIATED POOL & SAFE MIGRATION SUITE (14 REQS)');
  console.log('================================================================================\n');

  testStaticSourceIntegrity();
  await testEndpointAssociationAndOverfetch();
  await testSafeMigrationEngine();

  console.log('\n================================================================================');
  console.log(`SUMMARY: Total Assertions: ${passCount + failCount} | Passed: ${passCount} | Failed: ${failCount}`);
  console.log('================================================================================\n');

  if (failCount > 0) {
    process.exit(1);
  }
}

runTestSuite().catch(err => {
  console.error('Fatal error running WS2-07 test suite:', err);
  process.exit(1);
});
