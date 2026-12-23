import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAutomatedTaggingHandler } from '../lib/automatedTaggingHandler';
import {
  createIsolatedEnterpriseTestClients,
  EXPECTED_ENTERPRISE_TEST_DATABASE_ID,
  EXPECTED_ENTERPRISE_TEST_PROJECT_ID,
} from './helpers/enterpriseOccTestConfig';

interface TxAttemptAuthObservation {
  txAttempt: number;
  mode: string;
  taskId: string;
  projectId: string;
  hasAccess: boolean;
  canEditContent: boolean;
  role: string | null;
}

function withBoundedTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout after ${ms}ms waiting for: ${label}`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function runTests() {
  if (process.env.NODE_ENV !== 'test' || process.env.ENTERPRISE_OCC_TEST_MODE !== 'true') {
    throw new Error(
      `[Enterprise OCC Test Gate Error]: NODE_ENV='test' and ENTERPRISE_OCC_TEST_MODE='true' are required (got NODE_ENV='${process.env.NODE_ENV}', ENTERPRISE_OCC_TEST_MODE='${process.env.ENTERPRISE_OCC_TEST_MODE}').`
    );
  }

  const { projectId, databaseId, primaryDb, independentDb } = createIsolatedEnterpriseTestClients();
  assert.equal(projectId, EXPECTED_ENTERPRISE_TEST_PROJECT_ID);
  assert.equal(databaseId, EXPECTED_ENTERPRISE_TEST_DATABASE_ID);

  // Preflight ADC connectivity check (read-only) before any test writes
  await withBoundedTimeout(
    primaryDb.collection('_f12b15_preflight').limit(1).get(),
    15000,
    'primaryDb ADC preflight read'
  );
  await withBoundedTimeout(
    independentDb.collection('_f12b15_preflight').limit(1).get(),
    15000,
    'independentDb ADC preflight read'
  );

  console.log(
    `[Preflight OK] Real Firestore Enterprise/Optimistic clients verified: project=${projectId}, database=${databaseId}`
  );

  const runId = `f12b15_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const createdRefs: FirebaseFirestore.DocumentReference[] = [];
  const track = (ref: FirebaseFirestore.DocumentReference) => {
    createdRefs.push(ref);
    return ref;
  };

  const orgId = `org_${runId}`;
  const testProjectId = `proj_${runId}`;
  const ownerUid = `owner_${runId}`;
  const ownerEmail = `owner.${runId}@echonote-synthetic.test`;
  const assigneeUid = `assignee_${runId}`;
  const assigneeEmail = `assignee.${runId}@echonote-synthetic.test`;

  try {
    // Seed shared org, project, owner, and eligible assignee in echonote-synthetic-db
    await track(primaryDb.collection('users').doc(ownerUid)).set({
      uid: ownerUid,
      email: ownerEmail,
      displayName: 'Synthetic Owner',
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
    await track(primaryDb.collection('users').doc(assigneeUid)).set({
      uid: assigneeUid,
      email: assigneeEmail,
      displayName: 'Synthetic Assignee',
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
    await track(primaryDb.collection('organizations').doc(orgId)).set({
      id: orgId,
      name: `Synthetic Org ${runId}`,
      ownerId: ownerUid,
      ownerEmail,
      createdAt: new Date().toISOString(),
    });
    await track(primaryDb.collection('orgMembers').doc(`${ownerUid}_${orgId}`)).set({
      orgId,
      userId: ownerUid,
      email: ownerEmail,
      role: 'owner',
      status: 'active',
    });
    await track(primaryDb.collection('orgMembers').doc(`${assigneeUid}_${orgId}`)).set({
      orgId,
      userId: assigneeUid,
      email: assigneeEmail,
      role: 'member',
      status: 'active',
    });
    await track(primaryDb.collection('projects').doc(testProjectId)).set({
      id: testProjectId,
      name: `Synthetic Project ${runId}`,
      organizationId: orgId,
      ownerId: ownerUid,
      ownerEmail,
      userId: ownerUid,
      createdAt: new Date().toISOString(),
    });
    await track(primaryDb.collection('projectMembers').doc(`${assigneeUid}_${testProjectId}`)).set({
      projectId: testProjectId,
      userId: assigneeUid,
      email: assigneeEmail,
      role: 'editor',
      status: 'active',
    });

    async function runRealOccScenario(params: {
      scenarioName: string;
      actorUid: string;
      actorEmail: string;
      detections: any[];
      autoCreateTasks?: boolean;
      onBarrier: () => Promise<void>;
    }) {
      const entryAttempts: number[] = [];
      const barrierAttempts: number[] = [];
      const authObservations: TxAttemptAuthObservation[] = [];

      const prevEntry = (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__;
      const prevAuth = (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__;
      const prevBarrier = (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__;

      (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__ = async (info: any) => {
        entryAttempts.push(Number(info.txAttempt || 0));
      };
      (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__ = async (info: any) => {
        authObservations.push({
          txAttempt: Number(info.txAttempt || 0),
          mode: String(info.mode || ''),
          taskId: String(info.taskId || ''),
          projectId: String(info.projectId || ''),
          hasAccess: Boolean(info.hasAccess),
          canEditContent: Boolean(info.canEditContent),
          role: info.role ?? null,
        });
      };
      (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__ = async (info: any) => {
        const attempt = Number(info.txAttempt || 0);
        barrierAttempts.push(attempt);
        if (attempt === 1) {
          await withBoundedTimeout(params.onBarrier(), 15000, `${params.scenarioName} barrier action`);
        }
      };

      const handler = createAutomatedTaggingHandler({
        db: primaryDb,
        aiGen: {
          models: {
            generateContent: async () => ({
              text: JSON.stringify({
                summaryOfMentions: 'Real OCC test detection',
                detections: params.detections,
              }),
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
            }),
          },
        },
        verifyAiResourceAccess: async () => ({ allowed: true, status: 200, message: 'ok' }),
        resolveUserContext: async () => ({ userId: params.actorUid, email: params.actorEmail, plan: 'pro' }),
        admitExpensiveOperation: () => ({ release: () => {} }),
        trackAIUsage: async () => {},
        executeMeteredAi: async (_req, _res, _uid, _feat, fn) => ({ ok: true, value: await fn() }),
      });

      let resStatus = 200;
      let resBody: any = null;
      const mockRes: any = {
        status(code: number) {
          resStatus = code;
          return this;
        },
        json(body: any) {
          resBody = body;
          return this;
        },
      };

      try {
        await withBoundedTimeout(
          handler(
            {
              user: { uid: params.actorUid, email: params.actorEmail },
              body: {
                projectId: testProjectId,
                transcript: `Real Enterprise OCC transcript for ${params.scenarioName}`,
                autoApply: true,
                autoCreateTasks: params.autoCreateTasks === true,
              },
            },
            mockRes
          ),
          30000,
          `${params.scenarioName} handler completion`
        );
      } finally {
        (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__ = prevEntry;
        (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__ = prevAuth;
        (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__ = prevBarrier;
      }

      return { resStatus, resBody, entryAttempts, barrierAttempts, authObservations };
    }

    // -------------------------------------------------------------------------
    // Scenario A: Project membership revocation during update (real Enterprise OCC)
    // -------------------------------------------------------------------------
    {
      const actorUid = `actorA_${runId}`;
      const actorEmail = `actorA.${runId}@echonote-synthetic.test`;
      const taskId = `taskA_${runId}`;

      await track(primaryDb.collection('users').doc(actorUid)).set({
        uid: actorUid,
        email: actorEmail,
        displayName: 'Scenario A Actor',
        accountStatus: 'active',
        disabled: false,
      });
      await track(primaryDb.collection('orgMembers').doc(`${actorUid}_${orgId}`)).set({
        orgId,
        userId: actorUid,
        email: actorEmail,
        role: 'member',
        status: 'active',
      });
      const pmRef = track(primaryDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`));
      await pmRef.set({
        projectId: testProjectId,
        userId: actorUid,
        email: actorEmail,
        role: 'editor',
        status: 'active',
      });

      const initialTask = {
        id: taskId,
        projectId: testProjectId,
        organizationId: orgId,
        title: `Scenario A Task ${runId}`,
        status: 'pending',
        assigneeEmail: '',
        assigneeName: '',
        assigneeId: '',
        activityHistory: [],
        createdBy: ownerUid,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await track(primaryDb.collection('tasks').doc(taskId)).set(initialTask);
      await track(primaryDb.collection('projectTasks').doc(taskId)).set(initialTask);

      let independentRevokeCommitted = false;
      const result = await runRealOccScenario({
        scenarioName: 'Scenario A (Project Revocation on Update)',
        actorUid,
        actorEmail,
        detections: [
          {
            memberEmail: assigneeEmail,
            memberName: 'Synthetic Assignee',
            taskId,
            taskTitle: initialTask.title,
            transcriptQuote: 'Scenario A quote',
            confidence: 0.95,
          },
        ],
        onBarrier: async () => {
          const indPmRef = independentDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`);
          await indPmRef.update({ status: 'revoked', role: 'viewer' });
          const checkSnap = await indPmRef.get();
          assert.equal(checkSnap.data()?.status, 'revoked', 'Independent projectMembers revocation must commit before resuming tx');
          independentRevokeCommitted = true;
        },
      });

      console.log('[Scenario A Result]', JSON.stringify({
        resStatus: result.resStatus,
        entryAttempts: result.entryAttempts,
        barrierAttempts: result.barrierAttempts,
        authObservations: result.authObservations,
        independentRevokeCommitted,
      }));

      assert.equal(independentRevokeCommitted, true);
      assert.equal(result.resStatus, 403, `Expected 403, got ${result.resStatus}: ${JSON.stringify(result.resBody)}`);
      assert.deepEqual(result.entryAttempts, [1, 2], 'Real Firestore SDK must retry callback once ([1, 2])');
      assert.deepEqual(result.barrierAttempts, [1], 'Retry attempt 2 must reject before reaching write barrier');
      assert.equal(result.authObservations.length, 2);
      assert.equal(result.authObservations[0].hasAccess, true);
      assert.equal(result.authObservations[0].canEditContent, true);
      assert.equal(result.authObservations[1].hasAccess, false);
      assert.equal(result.authObservations[1].canEditContent, false);

      const taskAfter = (await independentDb.collection('tasks').doc(taskId).get()).data()!;
      const projTaskAfter = (await independentDb.collection('projectTasks').doc(taskId).get()).data()!;
      const notifsAfter = await independentDb.collection('notifications').where('taskId', '==', taskId).get();
      const pmAfter = (await independentDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`).get()).data()!;
      assert.equal(taskAfter.assigneeEmail, '');
      assert.equal(projTaskAfter.assigneeEmail, '');
      assert.deepEqual(taskAfter.activityHistory, []);
      assert.deepEqual(projTaskAfter.activityHistory, []);
      assert.equal(notifsAfter.empty, true);
      assert.equal(pmAfter.status, 'revoked');
      console.log('✅ Scenario A passed: Real Enterprise OCC retry + 403 + zero mutations verified.');
    }

    // -------------------------------------------------------------------------
    // Scenario B: Organization membership revocation during update (real Enterprise OCC)
    // -------------------------------------------------------------------------
    {
      const actorUid = `actorB_${runId}`;
      const actorEmail = `actorB.${runId}@echonote-synthetic.test`;
      const taskId = `taskB_${runId}`;

      await track(primaryDb.collection('users').doc(actorUid)).set({
        uid: actorUid,
        email: actorEmail,
        displayName: 'Scenario B Actor',
        accountStatus: 'active',
        disabled: false,
      });
      const omRef = track(primaryDb.collection('orgMembers').doc(`${actorUid}_${orgId}`));
      await omRef.set({
        orgId,
        userId: actorUid,
        email: actorEmail,
        role: 'member',
        status: 'active',
      });
      await track(primaryDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`)).set({
        projectId: testProjectId,
        userId: actorUid,
        email: actorEmail,
        role: 'editor',
        status: 'active',
      });

      const initialTask = {
        id: taskId,
        projectId: testProjectId,
        organizationId: orgId,
        title: `Scenario B Task ${runId}`,
        status: 'pending',
        assigneeEmail: '',
        assigneeName: '',
        assigneeId: '',
        activityHistory: [],
        createdBy: ownerUid,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await track(primaryDb.collection('tasks').doc(taskId)).set(initialTask);
      await track(primaryDb.collection('projectTasks').doc(taskId)).set(initialTask);

      let independentRevokeCommitted = false;
      const result = await runRealOccScenario({
        scenarioName: 'Scenario B (Org Revocation on Update)',
        actorUid,
        actorEmail,
        detections: [
          {
            memberEmail: assigneeEmail,
            memberName: 'Synthetic Assignee',
            taskId,
            taskTitle: initialTask.title,
            transcriptQuote: 'Scenario B quote',
            confidence: 0.95,
          },
        ],
        onBarrier: async () => {
          const indOmRef = independentDb.collection('orgMembers').doc(`${actorUid}_${orgId}`);
          await indOmRef.update({ status: 'revoked' });
          const checkSnap = await indOmRef.get();
          assert.equal(checkSnap.data()?.status, 'revoked', 'Independent orgMembers revocation must commit before resuming tx');
          independentRevokeCommitted = true;
        },
      });

      console.log('[Scenario B Result]', JSON.stringify({
        resStatus: result.resStatus,
        entryAttempts: result.entryAttempts,
        barrierAttempts: result.barrierAttempts,
        authObservations: result.authObservations,
        independentRevokeCommitted,
      }));

      assert.equal(independentRevokeCommitted, true);
      assert.equal(result.resStatus, 403, `Expected 403, got ${result.resStatus}: ${JSON.stringify(result.resBody)}`);
      assert.deepEqual(result.entryAttempts, [1, 2], 'Real Firestore SDK must retry callback once ([1, 2])');
      assert.deepEqual(result.barrierAttempts, [1], 'Retry attempt 2 must reject before reaching write barrier');
      assert.equal(result.authObservations.length, 2);
      assert.equal(result.authObservations[0].hasAccess, true);
      assert.equal(result.authObservations[0].canEditContent, true);
      assert.equal(result.authObservations[1].hasAccess, false);
      assert.equal(result.authObservations[1].canEditContent, false);

      const taskAfter = (await independentDb.collection('tasks').doc(taskId).get()).data()!;
      const projTaskAfter = (await independentDb.collection('projectTasks').doc(taskId).get()).data()!;
      const notifsAfter = await independentDb.collection('notifications').where('taskId', '==', taskId).get();
      const omAfter = (await independentDb.collection('orgMembers').doc(`${actorUid}_${orgId}`).get()).data()!;
      assert.equal(taskAfter.assigneeEmail, '');
      assert.equal(projTaskAfter.assigneeEmail, '');
      assert.deepEqual(taskAfter.activityHistory, []);
      assert.deepEqual(projTaskAfter.activityHistory, []);
      assert.equal(notifsAfter.empty, true);
      assert.equal(omAfter.status, 'revoked');
      console.log('✅ Scenario B passed: Real Enterprise OCC retry + 403 + zero mutations verified.');
    }

    // -------------------------------------------------------------------------
    // Scenario C: Project membership revocation during autoCreateTasks creation (real Enterprise OCC)
    // -------------------------------------------------------------------------
    {
      const actorUid = `actorC_${runId}`;
      const actorEmail = `actorC.${runId}@echonote-synthetic.test`;
      const createTitle = `Scenario C Create ${runId}`;

      await track(primaryDb.collection('users').doc(actorUid)).set({
        uid: actorUid,
        email: actorEmail,
        displayName: 'Scenario C Actor',
        accountStatus: 'active',
        disabled: false,
      });
      await track(primaryDb.collection('orgMembers').doc(`${actorUid}_${orgId}`)).set({
        orgId,
        userId: actorUid,
        email: actorEmail,
        role: 'member',
        status: 'active',
      });
      await track(primaryDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`)).set({
        projectId: testProjectId,
        userId: actorUid,
        email: actorEmail,
        role: 'editor',
        status: 'active',
      });

      let independentRevokeCommitted = false;
      const result = await runRealOccScenario({
        scenarioName: 'Scenario C (Project Revocation on Creation)',
        actorUid,
        actorEmail,
        autoCreateTasks: true,
        detections: [
          {
            memberEmail: assigneeEmail,
            memberName: 'Synthetic Assignee',
            taskId: '',
            taskTitle: createTitle,
            transcriptQuote: 'Scenario C quote',
            confidence: 0.95,
          },
        ],
        onBarrier: async () => {
          const indPmRef = independentDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`);
          await indPmRef.update({ status: 'revoked', role: 'viewer' });
          const checkSnap = await indPmRef.get();
          assert.equal(checkSnap.data()?.status, 'revoked', 'Independent projectMembers revocation must commit before resuming creation tx');
          independentRevokeCommitted = true;
        },
      });

      console.log('[Scenario C Result]', JSON.stringify({
        resStatus: result.resStatus,
        entryAttempts: result.entryAttempts,
        barrierAttempts: result.barrierAttempts,
        authObservations: result.authObservations,
        independentRevokeCommitted,
      }));

      assert.equal(independentRevokeCommitted, true);
      assert.equal(result.resStatus, 403, `Expected 403, got ${result.resStatus}: ${JSON.stringify(result.resBody)}`);
      assert.deepEqual(result.entryAttempts, [1, 2], 'Real Firestore SDK must retry creation callback once ([1, 2])');
      assert.deepEqual(result.barrierAttempts, [1], 'Retry attempt 2 must reject before reaching write barrier');
      assert.equal(result.authObservations.length, 2);
      assert.equal(result.authObservations[0].hasAccess, true);
      assert.equal(result.authObservations[0].canEditContent, true);
      assert.equal(result.authObservations[1].hasAccess, false);
      assert.equal(result.authObservations[1].canEditContent, false);

      const tasksCreated = await independentDb.collection('tasks').where('title', '==', createTitle).get();
      const projTasksCreated = await independentDb.collection('projectTasks').where('title', '==', createTitle).get();
      const notifsCreated = await independentDb.collection('notifications').where('projectId', '==', testProjectId).get();
      const pmAfter = (await independentDb.collection('projectMembers').doc(`${actorUid}_${testProjectId}`).get()).data()!;
      assert.equal(tasksCreated.empty, true);
      assert.equal(projTasksCreated.empty, true);
      assert.equal(notifsCreated.empty, true);
      assert.equal(pmAfter.status, 'revoked');
      console.log('✅ Scenario C passed: Real Enterprise OCC retry + 403 + zero created docs verified.');
    }

    console.log('\n================================================================================');
    console.log('ALL 3 REAL FIRESTORE ENTERPRISE / OPTIMISTIC CONCURRENCY SCENARIOS PASSED!');
    console.log('================================================================================');
  } finally {
    // Cleanup ONLY documents created by this run in echonote-synthetic-db
    if (createdRefs.length > 0) {
      const batch = independentDb.batch();
      for (const ref of createdRefs) {
        batch.delete(ref);
      }
      await batch.commit();
    }
    console.log(`[Cleanup OK] Deleted ${createdRefs.length} test documents from ${projectId}/${databaseId}.`);
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Real Enterprise OCC test failed:', err);
    process.exit(1);
  });
