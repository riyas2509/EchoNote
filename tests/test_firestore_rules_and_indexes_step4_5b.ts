/**
 * EchoNote WS4 Step 4.5B — Hermetic Verification of Hardened Firestore Rules & Composite Indexes
 *
 * Covers static rule-block verification, deterministic policy evaluation helpers,
 * demo-identifier protection, protected user onboarding fields, server-only & legacy
 * dual-write denials, and composite index completeness/non-duplication.
 *
 * Note: This is an offline/hermetic static + policy test. Live/emulator rule execution
 * is deferred to Step 4.5C.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const RULES_PATH = path.resolve(ROOT_DIR, 'firestore.rules');
const INDEXES_PATH = path.resolve(ROOT_DIR, 'firestore.indexes.json');

const rulesContent = fs.readFileSync(RULES_PATH, 'utf-8');
const indexesRaw = fs.readFileSync(INDEXES_PATH, 'utf-8');
const indexesJson = JSON.parse(indexesRaw) as {
  indexes: Array<{
    collectionGroup: string;
    queryScope: string;
    fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }>;
  }>;
  fieldOverrides: unknown[];
};

let passed = 0;
let failed = 0;

function runTest(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`FAIL: ${name}`);
    console.error(`  ${err?.message || err}`);
    failed++;
  }
}

function extractMatchBlock(content: string, matchHeader: string): string {
  const startIdx = content.indexOf(matchHeader);
  assert.ok(startIdx !== -1, `Expected match block "${matchHeader}" to exist in firestore.rules`);
  const braceStart = content.indexOf('{', startIdx + matchHeader.length);
  assert.ok(braceStart !== -1, `Expected opening brace for "${matchHeader}"`);

  let depth = 0;
  for (let i = braceStart; i < content.length; i++) {
    const ch = content[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return content.slice(startIdx, i + 1);
      }
    }
  }
  throw new Error(`Unclosed brace in match block "${matchHeader}"`);
}

// Mirror of firestore.rules demo & ID guards for deterministic evaluation checks
function evalIsDemoValue(val: unknown): boolean {
  return typeof val === 'string' && /^demo([-_].*)?$/.test(val);
}

function evalIsValidId(id: unknown): boolean {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 128 &&
    /^[a-zA-Z0-9_\-]+$/.test(id) &&
    !evalIsDemoValue(id)
  );
}

function evalIsNotDemoRecord(docId: string, data: Record<string, any>): boolean {
  if (evalIsDemoValue(docId)) return false;
  if (data && data.isDemo === true) return false;
  for (const field of [
    'projectId',
    'organizationId',
    'orgId',
    'departmentId',
    'recordingId',
    'meetingSessionId',
    'taskId',
    'group',
    'sourceDecisionId',
    'sourceMeetingSessionId',
    'sourceRecordingId',
    'assigneeId',
    'acceptedBy',
    'createdBy',
  ]) {
    if (field in data && evalIsDemoValue(data[field])) return false;
  }
  return true;
}

function evalIsValidClientInitialProjectIds(data: Record<string, any>): boolean {
  if (!('projectIds' in data)) return true;
  if (!Array.isArray(data.projectIds)) return false;
  if (data.projectIds.length === 0) return true;
  if (
    data.projectIds.length === 1 &&
    typeof data.projectId === 'string' &&
    data.projectId.length > 0 &&
    data.projectIds[0] === data.projectId &&
    !evalIsDemoValue(data.projectIds[0])
  ) {
    return true;
  }
  return false;
}

function evalIsValidNonDemoIdListUpTo20(ids: unknown): boolean {
  if (!Array.isArray(ids) || ids.length > 20) return false;
  for (let i = 0; i < 20; i++) {
    if (i < ids.length) {
      const val = ids[i];
      if (typeof val !== 'string' || val.length === 0 || val.length > 128 || evalIsDemoValue(val)) {
        return false;
      }
    }
  }
  return true;
}

console.log('=== Step 4.5B Firestore Rules & Indexes Hermetic Suite ===');

// ---------------------------------------------------------------------------
// 1. Structural safety & non-overlapping rules
// ---------------------------------------------------------------------------
runTest('1. Rules v2 structure, balanced braces, and single default-deny wildcard', () => {
  assert.ok(rulesContent.includes("rules_version = '2';"), 'Must preserve rules_version = 2');
  let depth = 0;
  for (const ch of rulesContent) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    assert.ok(depth >= 0, 'Braces must never underflow');
  }
  assert.strictEqual(depth, 0, 'All braces in firestore.rules must balance');

  const wildcardMatches = rulesContent.match(/match\s+\/\{document=\*\*\}/g) || [];
  assert.strictEqual(wildcardMatches.length, 1, 'Exactly one wildcard catch-all match block allowed');

  const catchAllBlock = extractMatchBlock(rulesContent, 'match /{document=**}');
  assert.ok(catchAllBlock.includes('allow read, write: if false;'), 'Global wildcard must strictly deny read/write');
  assert.ok(!catchAllBlock.includes('if true') && !catchAllBlock.includes('isAuthenticated'), 'No permissive wildcard grants');
});

// ---------------------------------------------------------------------------
// 2. Area A: Notifications hardening
// ---------------------------------------------------------------------------
runTest('2. Notifications create rule requires project edit + task link or self-scoped personal target', () => {
  const notifBlock = extractMatchBlock(rulesContent, 'match /notifications/{notificationId}');
  assert.ok(notifBlock.includes('isNotDemoRecord(notificationId, request.resource.data)'), 'Blocks demo notification writes');
  assert.ok(notifBlock.includes('canEditProjectContent(request.resource.data.projectId)'), 'Project notifications require edit role');
  assert.ok(
    notifBlock.includes('exists(/databases/$(database)/documents/tasks/$(request.resource.data.taskId))'),
    'Project notifications require referenced task to exist'
  );
  assert.ok(
    notifBlock.includes('get(/databases/$(database)/documents/tasks/$(request.resource.data.taskId)).data.projectId == request.resource.data.projectId'),
    'Task projectId must match notification projectId'
  );
  assert.ok(
    notifBlock.includes('request.resource.data.userEmail.lower() == get(/databases/$(database)/documents/tasks/$(request.resource.data.taskId)).data.assigneeEmail.lower()'),
    'Email-only & project task notifications must match task authoritative assigneeEmail (case-insensitive)'
  );
  assert.ok(
    notifBlock.includes('request.resource.data.userId == request.auth.uid'),
    'Non-project personal notifications must strictly target request.auth.uid'
  );
  assert.ok(
    notifBlock.includes('request.resource.data.userEmail.lower() == request.auth.token.email.lower()'),
    'Personal notifications with userEmail must match caller token email'
  );
  assert.ok(
    notifBlock.includes("request.resource.data.diff(resource.data).affectedKeys().hasOnly(['isRead'])"),
    'Updates must remain restricted to isRead'
  );
  assert.ok(rulesContent.includes("(!('isRead' in data) || data.isRead == false)"), 'Initial notifications cannot pre-mark as read');
});

// ---------------------------------------------------------------------------
// 3. Area B: Search history server-only lock
// ---------------------------------------------------------------------------
runTest('3. Search history is locked to server-only (no direct client SDK read/write)', () => {
  const searchBlock = extractMatchBlock(rulesContent, 'match /searchHistory/{historyId}');
  assert.ok(searchBlock.includes('allow read, write: if false;'), 'searchHistory must deny all client reads/writes');
  assert.ok(!searchBlock.includes('allow create') && !searchBlock.includes('allow list'), 'No legacy permissive client rules in searchHistory');
});

// ---------------------------------------------------------------------------
// 4. Area C: Decision history project read & personal privacy
// ---------------------------------------------------------------------------
runTest('4. Decision history preserves personal privacy & immutability while enabling project viewer reads', () => {
  const decBlock = extractMatchBlock(rulesContent, 'match /decisionHistory/{id}');
  assert.ok(decBlock.includes('allow update: if false;'), 'Must preserve immutable update: if false contract');
  assert.ok(decBlock.includes('resource.data.userId == request.auth.uid'), 'Owner read/delete preserved');
  assert.ok(
    decBlock.includes("'projectId' in resource.data && resource.data.projectId is string && resource.data.projectId != '' && canViewProject(resource.data.projectId)"),
    'Authorized project viewers can read project-scoped decisionHistory'
  );
  assert.ok(decBlock.includes('canEditProjectContent(request.resource.data.projectId)'), 'Project-scoped decision writes require project edit permission');

  const canReadDecision = (
    uid: string,
    isAdmin: boolean,
    docData: { userId: string; projectId?: string | null },
    viewableProjects: Set<string>
  ) => {
    if (isAdmin || docData.userId === uid) return true;
    return typeof docData.projectId === 'string' && docData.projectId !== '' && viewableProjects.has(docData.projectId);
  };

  assert.strictEqual(canReadDecision('u_viewer', false, { userId: 'u_owner', projectId: 'proj_1' }, new Set(['proj_1'])), true);
  assert.strictEqual(canReadDecision('u_outsider', false, { userId: 'u_owner', projectId: 'proj_1' }, new Set(['proj_2'])), false);
  assert.strictEqual(canReadDecision('u_teammate', false, { userId: 'u_owner', projectId: null }, new Set(['proj_1'])), false);
});

// ---------------------------------------------------------------------------
// 5. Area D: Shared recordings & meetingSessions
// ---------------------------------------------------------------------------
runTest('5. Recordings and meetingSessions support shared projectIds reads (bounded [0..1], fail-closed >= 2) and prevent tampering', () => {
  assert.ok(rulesContent.includes('function canViewListedProjectIds(data)'), 'Shared projectIds read helper must exist');
  assert.ok(
    rulesContent.includes('function isValidClientInitialProjectIds(data)'),
    'Client initial projectIds shape guard helper must exist'
  );
  const recBlock = extractMatchBlock(rulesContent, 'match /recordings/{recordingId}');
  const sessionBlock = extractMatchBlock(rulesContent, 'match /meetingSessions/{sessionId}');

  for (const [label, blk] of [
    ['recordings', recBlock],
    ['meetingSessions', sessionBlock],
  ] as const) {
    assert.ok(blk.includes('canViewListedProjectIds(resource.data)'), `${label} reads must support shared projectIds`);
  }

  assert.ok(
    recBlock.includes('allow create, update, delete: if false;'),
    'recordings must deny all direct client writes (server-authoritative)'
  );
  assert.ok(
    sessionBlock.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['projectId', 'projectIds', 'organizationId', 'userId', 'id'])"),
    'meetingSessions update must protect projectIds alongside immutable tenant keys'
  );
  assert.ok(sessionBlock.includes('isNotDemoRecord('), 'meetingSessions must block demo record writes');
  assert.ok(
    sessionBlock.includes('isValidClientInitialProjectIds(request.resource.data)'),
    'meetingSessions create must restrict projectIds to empty or [projectId]'
  );

  // Verify bounded [0..1] shared-project access & fail-closed behavior at >= 2
  const sharedHelperBlock = extractMatchBlock(rulesContent, 'function canViewListedProjectIds(data)');
  assert.ok(sharedHelperBlock.includes('data.projectIds[0]'), 'Index 0 supported');
  assert.ok(sharedHelperBlock.includes('data.projectIds[1]'), 'Index 1 supported');
  assert.ok(!sharedHelperBlock.includes('data.projectIds[2]'), 'Must not add hardcoded indices beyond [1]');

  const canViewRec = (
    uid: string,
    isAdmin: boolean,
    docData: { userId: string; projectId?: string | null; group?: string | null; projectIds?: string[] },
    viewableProjects: Set<string>
  ) => {
    if (isAdmin || docData.userId === uid) return true;
    if (docData.projectId && viewableProjects.has(docData.projectId)) return true;
    if (docData.group && docData.group !== (docData.projectId || '') && viewableProjects.has(docData.group)) return true;
    if (Array.isArray(docData.projectIds)) {
      const p0 = docData.projectIds[0];
      if (typeof p0 === 'string' && p0 && p0 !== (docData.projectId || '') && p0 !== (docData.group || '') && viewableProjects.has(p0)) {
        return true;
      }
      const p1 = docData.projectIds[1];
      if (typeof p1 === 'string' && p1 && p1 !== (docData.projectId || '') && p1 !== (docData.group || '') && viewableProjects.has(p1)) {
        return true;
      }
    }
    return false;
  };

  const sharedDoc = {
    userId: 'u_owner',
    projectId: 'proj_primary',
    projectIds: ['proj_primary', 'proj_secondary', 'proj_third'],
  };
  assert.strictEqual(canViewRec('u_p2', false, sharedDoc, new Set(['proj_secondary'])), true, 'Secondary viewer [1] allowed');
  assert.strictEqual(canViewRec('u_p3', false, sharedDoc, new Set(['proj_third'])), false, 'Project beyond [0..1] fails closed in direct rule eval');
  assert.strictEqual(canViewRec('u_outsider', false, sharedDoc, new Set(['proj_other'])), false, 'Unauthorized user denied');
});

// ---------------------------------------------------------------------------
// 6. Area E: Protected user onboarding fields
// ---------------------------------------------------------------------------
runTest('6. Users rule prevents client self-assignment/tampering of onboardingCompleted and onboardingCompletedAt', () => {
  const usersBlock = extractMatchBlock(rulesContent, 'match /users/{userId}');
  assert.ok(usersBlock.includes("'onboardingCompleted', 'onboardingCompletedAt'"), 'Onboarding fields must be protected');
  // Verify protection appears in both create and update sections
  const matches = usersBlock.match(/'onboardingCompleted',\s*'onboardingCompletedAt'/g) || [];
  assert.strictEqual(matches.length, 2, 'Onboarding fields must be blocked on both client create and non-admin client update');
});

// ---------------------------------------------------------------------------
// 7. Area F: Demo identifier, list-shape & flag guards
// ---------------------------------------------------------------------------
runTest('7. Demo prefix, list-shape & flag guards validate max permitted shapes without leaving trailing entries unchecked', () => {
  assert.ok(rulesContent.includes('function isDemoValue(val)'), 'isDemoValue helper must exist');
  assert.ok(rulesContent.includes('function isNotDemoRecord(docId, data)'), 'isNotDemoRecord helper must exist');
  assert.ok(rulesContent.includes('function isValidNonDemoIdListUpTo20(ids)'), 'isValidNonDemoIdListUpTo20 helper must exist');

  assert.strictEqual(evalIsValidId('demo-proj-migration'), false, 'demo-proj-migration rejected');
  assert.strictEqual(evalIsValidId('demo_task_1'), false, 'demo_task_1 rejected');
  assert.strictEqual(evalIsValidId('demo'), false, 'exact demo rejected');
  assert.strictEqual(evalIsValidId('proj_alpha_1'), true, 'legitimate project ID allowed');
  assert.strictEqual(evalIsValidId('prod_demo_notes_1'), true, 'non-prefix substring demo allowed');
  assert.strictEqual(evalIsValidId('test-demo'), true, 'non-prefix suffix demo allowed');

  assert.strictEqual(evalIsNotDemoRecord('task_1', { projectId: 'demo-proj-migration' }), false);
  assert.strictEqual(evalIsNotDemoRecord('task_1', { organizationId: 'demo-org' }), false);
  assert.strictEqual(evalIsNotDemoRecord('task_1', { sourceDecisionId: 'demo_dec_1' }), false);
  assert.strictEqual(evalIsNotDemoRecord('task_1', { sourceMeetingSessionId: 'demo-session' }), false);
  assert.strictEqual(evalIsNotDemoRecord('task_1', { sourceRecordingId: 'demo-rec' }), false);
  assert.strictEqual(evalIsNotDemoRecord('rec_1', { isDemo: true, projectId: 'proj_1' }), false);
  assert.strictEqual(evalIsNotDemoRecord('rec_1', { projectId: 'proj_alpha_1' }), true);

  // Recordings/meetingSessions client initial projectIds shape (max 1 matching projectId; update immutable)
  assert.strictEqual(evalIsValidClientInitialProjectIds({ projectId: 'proj_1' }), true);
  assert.strictEqual(evalIsValidClientInitialProjectIds({ projectId: 'proj_1', projectIds: [] }), true);
  assert.strictEqual(evalIsValidClientInitialProjectIds({ projectId: 'proj_1', projectIds: ['proj_1'] }), true);
  assert.strictEqual(evalIsValidClientInitialProjectIds({ projectId: 'proj_1', projectIds: ['proj_1', 'proj_2'] }), false);
  assert.strictEqual(evalIsValidClientInitialProjectIds({ projectId: 'proj_1', projectIds: ['demo-proj'] }), false);

  // Tasks and trackingMonitoringJobs are read-only for authorized project viewers; all writes server-authoritative
  const tasksBlock = extractMatchBlock(rulesContent, '\n    match /tasks/{taskId}');
  assert.ok(tasksBlock.includes('allow get:'), 'Tasks rule preserves authorized get access');
  assert.ok(tasksBlock.includes('allow list:'), 'Tasks rule preserves authorized list access');
  assert.ok(tasksBlock.includes('allow create, update, delete: if false;'), 'Client task create/update/delete denied (server-authoritative)');

  const trackingJobsBlock = extractMatchBlock(rulesContent, '\n    match /trackingMonitoringJobs/{jobId}');
  assert.ok(trackingJobsBlock.includes('allow get:'), 'trackingMonitoringJobs rule preserves authorized get access');
  assert.ok(trackingJobsBlock.includes('allow list:'), 'trackingMonitoringJobs rule preserves authorized list access');
  assert.ok(trackingJobsBlock.includes('allow create, update, delete: if false;'), 'Client trackingMonitoringJobs create/update/delete denied (server-authoritative)');

  // Composite indexes for taskExceptions & followUpMeetings (projectId ASC, status ASC)
  const indexesJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firestore.indexes.json'), 'utf8'));
  const hasCompositeIndex = (collectionGroup: string, fields: string[]) =>
    Array.isArray(indexesJson.indexes) &&
    indexesJson.indexes.some((idx: any) =>
      idx.collectionGroup === collectionGroup &&
      Array.isArray(idx.fields) &&
      idx.fields.length === fields.length &&
      fields.every((f, i) => idx.fields[i]?.fieldPath === f && idx.fields[i]?.order === 'ASCENDING')
    );
  assert.ok(hasCompositeIndex('taskExceptions', ['projectId', 'status']), 'firestore.indexes.json has taskExceptions (projectId, status) composite index');
  assert.ok(hasCompositeIndex('followUpMeetings', ['projectId', 'status']), 'firestore.indexes.json has followUpMeetings (projectId, status) composite index');

  // Departments projectIds validates ALL 20 entries and fails closed above 20
  const deptBlock = extractMatchBlock(rulesContent, 'match /departments/{deptId}');
  assert.ok(deptBlock.includes('isValidNonDemoIdListUpTo20(request.resource.data.projectIds)'), 'Departments must validate projectIds up to 20');
  const nineteenValid = Array.from({ length: 19 }, (_, i) => `proj_${i}`);
  assert.strictEqual(evalIsValidNonDemoIdListUpTo20([...nineteenValid, 'proj_19']), true, '20 valid IDs accepted');
  assert.strictEqual(evalIsValidNonDemoIdListUpTo20([...nineteenValid, 'demo-late']), false, 'Demo ID at index 19 rejected');
  assert.strictEqual(evalIsValidNonDemoIdListUpTo20([...nineteenValid, 'proj_19', 'proj_20']), false, '21 entries rejected fail-closed');
});

// ---------------------------------------------------------------------------
// 8. Areas G & H: Server-only WS3/operational & legacy dual-write collections
// ---------------------------------------------------------------------------
runTest('8. WS3 server-only and legacy dual-write collections/subcollections explicitly deny client access', () => {
  const projectBlock = extractMatchBlock(rulesContent, 'match /projects/{projectId}');
  for (const subMatch of [
    'match /tasks/{taskId}',
    'match /followUpRecommendations/{recommendationId}',
    'match /notificationOutcomes/{outcomeId}',
    'match /meetingSnapshots/{snapshotId}',
  ]) {
    const subBlock = extractMatchBlock(projectBlock, subMatch);
    assert.ok(subBlock.includes('allow read, write: if false;'), `projects subcollection ${subMatch} must deny client access`);
  }

  for (const topMatch of [
    'match /projectTasks/{taskId}',
    'match /continuityResolutions/{resolutionId}',
    'match /meetingSnapshots/{snapshotId}',
    'match /taskNotifications/{notificationId}',
    'match /decisions/{decisionId}',
    'match /recurringSchedules/{scheduleId}',
    'match /recurringScheduleOccurrences/{occurrenceId}',
    'match /generatedReports/{reportId}',
    'match /reportDeliveries/{deliveryId}',
    'match /followUpAgendas/{agendaId}',
    'match /claimedDomains/{domainId}',
    'match /organizationMemberships/{membershipId}',
    'match /trackingActiveProjectLocks/{lockId}',
    'match /transcription_quota_reservations/{reservationId}',
    'match /transcription_reservations/{reservationId}',
    'match /zoom_import_jobs/{jobId}',
  ]) {
    const topBlock = extractMatchBlock(rulesContent, topMatch);
    assert.ok(topBlock.includes('allow read, write: if false;'), `Top-level ${topMatch} must explicitly deny client access`);
  }
});

// ---------------------------------------------------------------------------
// 9. Existing rule contracts preserved
// ---------------------------------------------------------------------------
runTest('9. Preserves existing critical security rules (auditLogs, productEvents, projects, comments)', () => {
  assert.ok(
    rulesContent.includes('allow delete: if false; // Direct client deletion strictly forbidden') ||
      rulesContent.includes('allow delete: if isAdmin(); // Direct client-side deletion forbidden')
  );
  assert.ok(rulesContent.includes('match /auditLogs/{logId}'));
  assert.ok(rulesContent.includes('(resource.data.organizationId != null && isOrgAdminDirect(resource.data.organizationId))'));
  assert.ok(
    rulesContent.includes(
      "!request.resource.data.diff(resource.data).affectedKeys().hasAny(['userId', 'id', 'organizationId', 'orgId', 'startDate', 'endDate'])"
    )
  );
  const productEventsBlock = extractMatchBlock(rulesContent, 'match /productEvents/{eventId}');
  assert.ok(productEventsBlock.includes('allow write: if false;'));
});

// ---------------------------------------------------------------------------
// 10. Composite indexes verification (firestore.indexes.json)
// ---------------------------------------------------------------------------
runTest('10. firestore.indexes.json is valid, non-duplicate, preserves baseline 4 indexes, and adds verified WS3/WS4 indexes', () => {
  assert.ok(Array.isArray(indexesJson.indexes), 'indexes must be an array');
  assert.ok(Array.isArray(indexesJson.fieldOverrides), 'fieldOverrides must be an array');

  const keys = new Set<string>();
  const signature = (idx: (typeof indexesJson.indexes)[number]) =>
    `${idx.collectionGroup}|${idx.queryScope}|${idx.fields
      .map((f) => `${f.fieldPath}:${f.order || f.arrayConfig || ''}`)
      .join(',')}`;

  for (const idx of indexesJson.indexes) {
    assert.ok(idx.fields.length >= 2, `Composite index on ${idx.collectionGroup} must have >= 2 fields`);
    const sig = signature(idx);
    assert.ok(!keys.has(sig), `Duplicate composite index detected: ${sig}`);
    keys.add(sig);
  }

  const requiredSignatures = [
    // Existing 4 baseline indexes preserved
    'tasks|COLLECTION|status:ASCENDING,projectId:ASCENDING,__name__:ASCENDING',
    'recordings|COLLECTION|userId:ASCENDING,createdAt:DESCENDING',
    'transcriptions|COLLECTION|userId:ASCENDING,createdAt:DESCENDING',
    'transcription_quota_reservations|COLLECTION|status:ASCENDING,leaseExpiresAt:ASCENDING,__name__:ASCENDING',
    // Newly verified Step 4.5B indexes
    'searchHistory|COLLECTION|userId:ASCENDING,lastUsedAt:DESCENDING',
    'searchHistory|COLLECTION|userId:ASCENDING,scope:ASCENDING,lastUsedAt:DESCENDING',
    'searchHistory|COLLECTION|userId:ASCENDING,scope:ASCENDING,projectId:ASCENDING,lastUsedAt:DESCENDING',
    'searchHistory|COLLECTION|userId:ASCENDING,projectId:ASCENDING,lastUsedAt:DESCENDING',
    'decisionHistory|COLLECTION|userId:ASCENDING,createdAt:DESCENDING',
    'decisionHistory|COLLECTION|userId:ASCENDING,createdAt:ASCENDING',
    'recurringSchedules|COLLECTION|active:ASCENDING,nextRunAt:ASCENDING',
    'transactions|COLLECTION|userId:ASCENDING,createdAt:DESCENDING',
  ];

  for (const reqSig of requiredSignatures) {
    assert.ok(keys.has(reqSig), `Missing required composite index: ${reqSig}`);
  }
});

// ---------------------------------------------------------------------------
// 11. Step 4.5B.1 Notification Email-Only & UID Recipient Policy Evaluation
// ---------------------------------------------------------------------------
runTest('11. Notifications policy validates email-only assignee match and UID recipient authorization', () => {
  type NotifPayload = {
    projectId?: string | null;
    taskId?: string | null;
    userId?: string;
    userEmail?: string;
  };
  type TaskRecord = {
    projectId: string;
    assigneeId?: string;
    assigneeEmail?: string;
  };
  type ProjectRecord = {
    userId: string;
    members: Set<string>;
    editors: Set<string>;
  };

  const canCreateNotification = (
    callerUid: string,
    callerEmail: string | undefined,
    payload: NotifPayload,
    projects: Record<string, ProjectRecord>,
    tasks: Record<string, TaskRecord>
  ): boolean => {
    if (typeof payload.projectId === 'string' && payload.projectId !== '') {
      const proj = projects[payload.projectId];
      if (!proj || !proj.editors.has(callerUid)) return false;
      if (typeof payload.taskId !== 'string' || payload.taskId === '') return false;
      const task = tasks[payload.taskId];
      if (!task || task.projectId !== payload.projectId) return false;

      if (!payload.userId) {
        return (
          typeof payload.userEmail === 'string' &&
          payload.userEmail.length > 0 &&
          typeof task.assigneeEmail === 'string' &&
          task.assigneeEmail.length > 0 &&
          payload.userEmail.toLowerCase() === task.assigneeEmail.toLowerCase()
        );
      }

      const uidAuthorized =
        payload.userId === (task.assigneeId || '') ||
        payload.userId === proj.userId ||
        proj.members.has(payload.userId);
      if (!uidAuthorized) return false;

      if (payload.userEmail) {
        return (
          typeof task.assigneeEmail === 'string' &&
          payload.userEmail.toLowerCase() === task.assigneeEmail.toLowerCase()
        );
      }
      return true;
    }

    if (payload.userId !== callerUid) return false;
    if (payload.userEmail) {
      return typeof callerEmail === 'string' && payload.userEmail.toLowerCase() === callerEmail.toLowerCase();
    }
    return true;
  };

  const projects: Record<string, ProjectRecord> = {
    proj_1: {
      userId: 'owner_1',
      members: new Set(['owner_1', 'editor_1', 'bob_uid', 'viewer_1']),
      editors: new Set(['owner_1', 'editor_1']),
    },
  };
  const tasks: Record<string, TaskRecord> = {
    task_email_only: { projectId: 'proj_1', assigneeId: '', assigneeEmail: 'Alice.Pending@Org.com' },
    task_uid_assigned: { projectId: 'proj_1', assigneeId: 'bob_uid', assigneeEmail: 'bob@org.com' },
    task_no_email: { projectId: 'proj_1', assigneeId: '' },
  };

  // Email-only assignment: matches case-insensitively
  assert.strictEqual(
    canCreateNotification('editor_1', 'editor@org.com', { projectId: 'proj_1', taskId: 'task_email_only', userId: '', userEmail: 'alice.pending@org.com' }, projects, tasks),
    true,
    'Legitimate email-only notification allowed'
  );
  // Email-only assignment: editor attempts external recipient substitution
  assert.strictEqual(
    canCreateNotification('editor_1', 'editor@org.com', { projectId: 'proj_1', taskId: 'task_email_only', userId: '', userEmail: 'attacker@evil.com' }, projects, tasks),
    false,
    'Empty-UID arbitrary external email rejected'
  );
  // Email-only assignment: task missing assigneeEmail fails closed
  assert.strictEqual(
    canCreateNotification('editor_1', 'editor@org.com', { projectId: 'proj_1', taskId: 'task_no_email', userId: '', userEmail: 'anyone@evil.com' }, projects, tasks),
    false,
    'Task missing assigneeEmail rejects email-only notification'
  );
  // UID assignment: valid UID + matching email allowed; valid UID + mismatched email rejected
  assert.strictEqual(
    canCreateNotification('editor_1', 'editor@org.com', { projectId: 'proj_1', taskId: 'task_uid_assigned', userId: 'bob_uid', userEmail: 'bob@org.com' }, projects, tasks),
    true,
    'Legitimate UID notification allowed'
  );
  assert.strictEqual(
    canCreateNotification('editor_1', 'editor@org.com', { projectId: 'proj_1', taskId: 'task_uid_assigned', userId: 'bob_uid', userEmail: 'attacker@evil.com' }, projects, tasks),
    false,
    'Valid UID with spoofed external userEmail rejected'
  );
  // Non-editor viewer cannot create project task notification
  assert.strictEqual(
    canCreateNotification('viewer_1', 'viewer@org.com', { projectId: 'proj_1', taskId: 'task_uid_assigned', userId: 'bob_uid', userEmail: 'bob@org.com' }, projects, tasks),
    false,
    'Read-only viewer cannot create project notifications'
  );
  // Personal self-notification: own email ok, spoofed email denied
  assert.strictEqual(
    canCreateNotification('viewer_1', 'viewer@org.com', { userId: 'viewer_1', userEmail: 'viewer@org.com' }, projects, tasks),
    true
  );
  assert.strictEqual(
    canCreateNotification('viewer_1', 'viewer@org.com', { userId: 'viewer_1', userEmail: 'victim@org.com' }, projects, tasks),
    false
  );
});

console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
