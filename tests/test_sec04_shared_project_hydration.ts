/**
 * SEC-04 Step 2B: Comprehensive Test Suite for Shared Project Data Hydration & OwnerLease Lifecycle
 *
 * Covers all 30 mandatory test requirements:
 * [1-10] Hydration, Coalescing, Cache & Context Isolation
 * [11-22] Generation, OwnerLease, Supersession, Teardown & React Strict Mode
 * [23-30] Project Identity, Synthetic Stub Removal, General Boundary & Recording Association
 */

import assert from 'node:assert';
import {
  LiveContextManager,
  AuthorizationValidator,
  RefreshEpochManager,
  HydrationStore,
  OwnerLease,
  LeaseRegistry,
  RefreshController,
  attachProjectListenerWithLease,
  mapFirestoreDocToProject,
  resolveGeneralProjectBoundary,
  resolveRecordingProjectAssociation,
  ImmutableContextToken,
  ProjectMembershipRecord
} from '../lib/sharedProjectHydrationService';
import { mergeVisibleProjects } from '../App';
import { Project, ProjectMember } from '../types';

console.log('🧪 Starting SEC-04 Step 2B: Shared Project Data Hydration Test Suite...\n');

let passedTests = 0;
let totalTests = 0;

function runTest(name: string, fn: () => void | Promise<void>) {
  totalTests++;
  try {
    const res = fn();
    if (res && typeof (res as any).then === 'function') {
      return (res as any).then(
        () => {
          console.log(`  ✅ Passed: [${totalTests}] ${name}`);
          passedTests++;
        },
        (err: any) => {
          console.error(`  ❌ Failed: [${totalTests}] ${name}`);
          console.error(`     ${err.message}`);
          throw err;
        }
      );
    }
    console.log(`  ✅ Passed: [${totalTests}] ${name}`);
    passedTests++;
  } catch (err: any) {
    console.error(`  ❌ Failed: [${totalTests}] ${name}`);
    console.error(`     ${err.message}`);
    throw err;
  }
}

async function runAll() {
  // Setup baseline context
  const userAlice = { uid: 'user_alice' };
  const userBob = { uid: 'user_bob' };

  LiveContextManager.transitionAuth(userAlice, false);
  LiveContextManager.transitionOrganization('org_acme', 'member');
  LiveContextManager.transitionMemberships([
    { projectId: 'proj_shared_1', role: 'editor', joinedAt: '2026-01-01T00:00:00Z' },
    { projectId: 'proj_shared_2', role: 'viewer', joinedAt: '2026-01-01T00:00:00Z' },
  ], 'READY');

  const tokenAlice = LiveContextManager.issueToken()!;
  assert(tokenAlice !== null, 'tokenAlice must be issued');

  // ============================================================================
  // GROUP 1: HYDRATION, COALESCING & CONTEXT ISOLATION (Tests 1 - 10)
  // ============================================================================

  await runTest('1. Successful authoritative shared-project hydration', async () => {
    const mockSnap: any = {
      id: 'proj_shared_1',
      exists: () => true,
      data: () => ({
        name: 'Shared Architecture Plan',
        userId: 'user_charlie',
        createdAt: '2026-01-01T00:00:00Z',
        members: [{ uid: 'user_alice', role: 'editor' }]
      })
    };

    const res = await HydrationStore.executeWithCoalescing(
      tokenAlice,
      'proj_shared_1',
      async () => ({ exists: true, snap: mockSnap })
    );

    assert.strictEqual(res.status, 'SUCCESS');
    if (res.status === 'SUCCESS') {
      assert.strictEqual(res.project.id, 'proj_shared_1');
      assert.strictEqual(res.project.name, 'Shared Architecture Plan');
      assert.strictEqual(res.project.userId, 'user_charlie');
    }
  });

  await runTest('2. Missing project document returns FAILED_TERMINAL with not-found', async () => {
    const res = await HydrationStore.executeWithCoalescing(
      tokenAlice,
      'proj_shared_1',
      async () => ({ exists: false })
    );

    // Because test 1 cached it, let's bump epoch to test missing doc cleanly
    const newEpoch = RefreshEpochManager.bumpEpoch('proj_shared_1');
    const tokenFresh = LiveContextManager.issueToken()!;

    const res2 = await HydrationStore.executeWithCoalescing(
      tokenFresh,
      'proj_shared_1',
      async () => ({ exists: false })
    );

    assert.strictEqual(res2.status, 'FAILED_TERMINAL');
    if (res2.status === 'FAILED_TERMINAL') {
      assert.strictEqual(res2.code, 'not-found');
    }
  });

  await runTest('3. Permission-denied response records terminal failure', async () => {
    RefreshEpochManager.bumpEpoch('proj_shared_2');
    const tokenFresh = LiveContextManager.issueToken()!;

    const res = await HydrationStore.executeWithCoalescing(
      tokenFresh,
      'proj_shared_2',
      async () => ({ exists: false, error: { code: 'permission-denied', message: 'Missing rights' } })
    );

    assert.strictEqual(res.status, 'FAILED_TERMINAL');
    if (res.status === 'FAILED_TERMINAL') {
      assert.strictEqual(res.code, 'permission-denied');
    }
  });

  await runTest('4. Transient failure records backoff and returns FAILED_TRANSIENT', async () => {
    RefreshEpochManager.bumpEpoch('proj_shared_2');
    const tokenFresh = LiveContextManager.issueToken()!;

    const res = await HydrationStore.executeWithCoalescing(
      tokenFresh,
      'proj_shared_2',
      async () => ({ exists: false, error: { code: 'unavailable', message: 'Backend unreachable' } })
    );

    assert.strictEqual(res.status, 'FAILED_TRANSIENT');
  });

  await runTest('5. Malformed project document rejected without crashing', async () => {
    RefreshEpochManager.bumpEpoch('proj_shared_1');
    const tokenFresh = LiveContextManager.issueToken()!;

    const corruptSnap: any = {
      id: 'proj_shared_1',
      exists: () => true,
      data: () => ({
        // missing required name and createdAt
        userId: 'user_charlie'
      })
    };

    const res = await HydrationStore.executeWithCoalescing(
      tokenFresh,
      'proj_shared_1',
      async () => ({ exists: true, snap: corruptSnap })
    );

    assert.strictEqual(res.status, 'FAILED_TERMINAL');
    if (res.status === 'FAILED_TERMINAL') {
      assert.strictEqual(res.code, 'malformed');
    }
  });

  await runTest('6. Duplicate in-flight request coalescing executes fetcher only once', async () => {
    RefreshEpochManager.bumpEpoch('proj_shared_1');
    const tokenFresh = LiveContextManager.issueToken()!;
    let fetchCount = 0;

    const mockSnap: any = {
      id: 'proj_shared_1',
      exists: () => true,
      data: () => ({
        name: 'Coalesced Plan',
        userId: 'user_charlie',
        createdAt: '2026-01-01T00:00:00Z',
        members: []
      })
    };

    const fetcher = async () => {
      fetchCount++;
      await new Promise(r => setTimeout(r, 20));
      return { exists: true, snap: mockSnap };
    };

    const [res1, res2] = await Promise.all([
      HydrationStore.executeWithCoalescing(tokenFresh, 'proj_shared_1', fetcher),
      HydrationStore.executeWithCoalescing(tokenFresh, 'proj_shared_1', fetcher)
    ]);

    assert.strictEqual(res1.status, 'SUCCESS');
    assert.strictEqual(res2.status, 'SUCCESS');
    assert.strictEqual(fetchCount, 1, 'Fetcher must execute exactly once for coalesced calls');
  });

  await runTest('7. Context switch while hydration is pending discards stale completion', async () => {
    RefreshEpochManager.bumpEpoch('proj_shared_1');
    const tokenFresh = LiveContextManager.issueToken()!;

    const delayedFetcher = async () => {
      // Simulate user logout mid-fetch
      LiveContextManager.transitionAuth(null, false);
      return {
        exists: true,
        snap: {
          id: 'proj_shared_1',
          exists: () => true,
          data: () => ({ name: 'Stale Plan', userId: 'user_charlie', createdAt: '2026-01-01T00:00:00Z' })
        } as any
      };
    };

    const res = await HydrationStore.executeWithCoalescing(tokenFresh, 'proj_shared_1', delayedFetcher);
    assert.strictEqual(res.status, 'DISCARDED_STALE');
  });

  await runTest('8. Membership version change while hydration is pending discards stale completion', async () => {
    // Restore Alice context
    LiveContextManager.transitionAuth(userAlice, false);
    LiveContextManager.transitionMemberships([
      { projectId: 'proj_shared_1', role: 'editor', joinedAt: '2026-01-01T00:00:00Z' }
    ], 'READY');
    const tokenBefore = LiveContextManager.issueToken()!;

    const delayedFetcher = async () => {
      // Membership update arrives while fetch in flight
      LiveContextManager.transitionMemberships([], 'READY');
      return {
        exists: true,
        snap: {
          id: 'proj_shared_1',
          exists: () => true,
          data: () => ({ name: 'Stale Version Plan', userId: 'user_charlie', createdAt: '2026-01-01T00:00:00Z' })
        } as any
      };
    };

    const res = await HydrationStore.executeWithCoalescing(tokenBefore, 'proj_shared_1', delayedFetcher);
    assert.strictEqual(res.status, 'DISCARDED_STALE');
  });

  await runTest('9. Stale completion cannot write cache or failure state', () => {
    const staleToken: ImmutableContextToken = {
      sessionEpoch: 999, // Expired epoch
      userId: 'user_alice',
      orgId: null,
      membershipVersion: 1,
      createdAt: Date.now() - 50000,
    };

    const saved = HydrationStore.setCache(
      staleToken,
      'proj_shared_1',
      1,
      { id: 'proj_shared_1', name: 'Should Not Save', userId: 'u1', createdAt: '2026-01-01', members: [] },
      'getDoc'
    );
    assert.strictEqual(saved, false, 'Store setCache must reject stale token');
  });

  await runTest('10. Cache isolation across users and organizations', () => {
    const tokenUserA: ImmutableContextToken = {
      sessionEpoch: 1,
      userId: 'user_A',
      orgId: 'org_1',
      membershipVersion: 1,
      createdAt: Date.now(),
    };
    const tokenUserB: ImmutableContextToken = {
      sessionEpoch: 1,
      userId: 'user_B',
      orgId: 'org_1',
      membershipVersion: 1,
      createdAt: Date.now(),
    };

    const keyA = HydrationStore.buildCompoundKey(tokenUserA, 'proj_X', 1);
    const keyB = HydrationStore.buildCompoundKey(tokenUserB, 'proj_X', 1);
    assert.notStrictEqual(keyA, keyB, 'Compound keys must be strictly isolated by userId');
  });

  // ============================================================================
  // GROUP 2: GENERATION & OWNERLEASE LIFECYCLE (Tests 11 - 22)
  // ============================================================================

  await runTest('11. Generation 1 cannot register after generation 2 is issued', () => {
    const lease = new OwnerLease();
    LeaseRegistry.registerLease(lease);

    LiveContextManager.transitionAuth(userAlice, false);
    LiveContextManager.transitionMemberships([
      { projectId: 'proj_gen_test', role: 'editor', joinedAt: '2026-01-01T00:00:00Z' }
    ], 'READY');
    const token = LiveContextManager.issueToken()!;

    const gen1 = lease.issueNextGeneration('proj_gen_test');
    const gen2 = lease.issueNextGeneration('proj_gen_test');
    assert.strictEqual(gen1, 1);
    assert.strictEqual(gen2, 2);

    let unsub1Called = false;
    const reg1 = lease.registerActive('proj_gen_test', 1, 1, token, () => { unsub1Called = true; });

    assert.strictEqual(reg1.success, false, 'Generation 1 must be rejected because gen 2 is latest issued');
    assert.strictEqual(unsub1Called, true, 'Rejected registration must immediately unsubscribe');
  });

  await runTest('12. Generation 2 can register when it is the latest issued generation', () => {
    const lease = new OwnerLease();
    LiveContextManager.transitionAuth(userAlice, false);
    LiveContextManager.transitionMemberships([
      { projectId: 'proj_gen_test', role: 'editor', joinedAt: '2026-01-01T00:00:00Z' }
    ], 'READY');
    const token = LiveContextManager.issueToken()!;

    const gen1 = lease.issueNextGeneration('proj_gen_test');
    const gen2 = lease.issueNextGeneration('proj_gen_test');

    const reg2 = lease.registerActive('proj_gen_test', 2, 1, token, () => {});
    assert.strictEqual(reg2.success, true, 'Generation 2 is latest issued and must register successfully');
    assert.strictEqual(lease.isSubscriptionActive('proj_gen_test', 2), true);
  });

  await runTest('13. Issuing a new generation invalidates and unsubscribes the previous listener immediately', () => {
    const lease = new OwnerLease();
    const token = LiveContextManager.issueToken()!;

    lease.issueNextGeneration('proj_shared_1');
    let unsubPrev = false;
    lease.registerActive('proj_shared_1', 1, 1, token, () => { unsubPrev = true; });

    // Issue generation 2
    lease.issueNextGeneration('proj_shared_1');
    assert.strictEqual(unsubPrev, true, 'Prior active subscription must be unsubscribed immediately on gen 2 issuance');
    assert.strictEqual(lease.isSubscriptionActive('proj_shared_1', 1), false);
  });

  await runTest('14. Aborting generation 2 does not resurrect generation 1', () => {
    const lease = new OwnerLease();
    const token = LiveContextManager.issueToken()!;

    lease.issueNextGeneration('proj_shared_1');
    lease.registerActive('proj_shared_1', 1, 1, token, () => {});

    lease.issueNextGeneration('proj_shared_1'); // issues gen 2, tearing down gen 1
    lease.abortGeneration('proj_shared_1', 2);

    assert.strictEqual(lease.isSubscriptionActive('proj_shared_1', 1), false, 'Gen 1 must NOT be resurrected');
    assert.strictEqual(lease.isSubscriptionActive('proj_shared_1', 2), false);
  });

  await runTest('15. An old callback cannot update state after supersession', () => {
    const lease = new OwnerLease();
    const token = LiveContextManager.issueToken()!;

    lease.issueNextGeneration('proj_shared_1');
    lease.registerActive('proj_shared_1', 1, 1, token, () => {});

    // Supersede with gen 2
    lease.issueNextGeneration('proj_shared_1');

    // Callback from gen 1 arrives
    assert.strictEqual(lease.isSubscriptionActive('proj_shared_1', 1), false, 'Callback from gen 1 must fail active check');
  });

  await runTest('16. An old callback cannot update state after refresh', () => {
    RefreshEpochManager.bumpEpoch('proj_refresh_test');
    assert.strictEqual(RefreshEpochManager.isEpochCurrent('proj_refresh_test', 1), false, 'Epoch 1 is superseded');
  });

  await runTest('17. Unregistering an old generation cannot remove a newer subscription', () => {
    LiveContextManager.transitionAuth(userAlice, false);
    LiveContextManager.transitionMemberships([
      { projectId: 'proj_shared_1', role: 'editor', joinedAt: '2026-01-01T00:00:00Z' }
    ], 'READY');
    const token = LiveContextManager.issueToken()!;
    const curEpoch = RefreshEpochManager.getCurrentEpoch('proj_shared_1');

    const lease = new OwnerLease();

    lease.issueNextGeneration('proj_shared_1');
    lease.registerActive('proj_shared_1', 1, curEpoch, token, () => {});

    lease.issueNextGeneration('proj_shared_1');
    let unsub2Called = false;
    const reg2 = lease.registerActive('proj_shared_1', 2, curEpoch, token, () => { unsub2Called = true; });
    assert.strictEqual(reg2.success, true, 'Reg 2 must succeed');

    // Stale unregister for gen 1 arrives
    lease.unregisterActive('proj_shared_1', 1);

    assert.strictEqual(lease.isSubscriptionActive('proj_shared_1', 2), true, 'Gen 2 must remain active');
    assert.strictEqual(unsub2Called, false, 'Gen 2 listener must not be unsubscribed');
  });

  await runTest('18. Destroying a lease unsubscribes every owned listener', () => {
    const lease = new OwnerLease();
    const token = LiveContextManager.issueToken()!;

    let unsubA = false;
    let unsubB = false;

    lease.issueNextGeneration('proj_shared_1');
    lease.registerActive('proj_shared_1', 1, 1, token, () => { unsubA = true; });

    lease.issueNextGeneration('proj_shared_2');
    lease.registerActive('proj_shared_2', 1, 1, token, () => { unsubB = true; });

    lease.destroy();
    assert.strictEqual(unsubA, true);
    assert.strictEqual(unsubB, true);
    assert.strictEqual(lease.isDestroyed, true);
  });

  await runTest('19. Destroying a lease twice is safe and idempotent', () => {
    const lease = new OwnerLease();
    lease.destroy();
    lease.destroy(); // Should not throw
    assert.strictEqual(lease.isDestroyed, true);
  });

  await runTest('20. Late listener attachment after owner destruction is immediately unsubscribed', () => {
    const curEpoch = RefreshEpochManager.getCurrentEpoch('proj_shared_1');
    const lease = new OwnerLease();
    lease.issueNextGeneration('proj_shared_1');
    lease.destroy();

    const token = LiveContextManager.issueToken()!;
    let lateUnsub = false;
    const res = lease.registerActive('proj_shared_1', 1, curEpoch, token, () => { lateUnsub = true; });

    assert.strictEqual(res.success, false);
    assert.strictEqual(lateUnsub, true, 'Late listener must be torn down immediately');
  });

  await runTest('21. Multiple owners can independently subscribe to the same project', () => {
    const curEpoch = RefreshEpochManager.getCurrentEpoch('proj_shared_1');
    const lease1 = new OwnerLease();
    const lease2 = new OwnerLease();
    const token = LiveContextManager.issueToken()!;

    lease1.issueNextGeneration('proj_shared_1');
    const reg1 = lease1.registerActive('proj_shared_1', 1, curEpoch, token, () => {});
    assert.strictEqual(reg1.success, true);

    lease2.issueNextGeneration('proj_shared_1');
    const reg2 = lease2.registerActive('proj_shared_1', 1, curEpoch, token, () => {});
    assert.strictEqual(reg2.success, true);

    assert.strictEqual(lease1.isSubscriptionActive('proj_shared_1', 1), true);
    assert.strictEqual(lease2.isSubscriptionActive('proj_shared_1', 1), true);

    // Unregister lease 1 does not affect lease 2
    lease1.destroy();
    assert.strictEqual(lease1.isSubscriptionActive('proj_shared_1', 1), false);
    assert.strictEqual(lease2.isSubscriptionActive('proj_shared_1', 1), true);
  });

  await runTest('22. React Strict Mode lifecycle does not leave duplicate subscriptions', () => {
    const curEpoch = RefreshEpochManager.getCurrentEpoch('proj_shared_1');
    // Mount 1
    const lease1 = new OwnerLease();
    LeaseRegistry.registerLease(lease1);
    const token = LiveContextManager.issueToken()!;
    lease1.issueNextGeneration('proj_shared_1');
    const reg1 = lease1.registerActive('proj_shared_1', 1, curEpoch, token, () => {});
    assert.strictEqual(reg1.success, true);

    // Unmount 1
    lease1.destroy();

    // Mount 2 (Fresh Lease)
    const lease2 = new OwnerLease();
    LeaseRegistry.registerLease(lease2);
    lease2.issueNextGeneration('proj_shared_1');
    const reg2 = lease2.registerActive('proj_shared_1', 1, curEpoch, token, () => {});

    assert.strictEqual(reg2.success, true);
    assert.strictEqual(lease1.isDestroyed, true);
    assert.strictEqual(lease2.isSubscriptionActive('proj_shared_1', 1), true);
  });

  // ============================================================================
  // GROUP 3: PROJECT IDENTITY, GENERAL BOUNDARY & COMPATIBILITY (Tests 23 - 30)
  // ============================================================================

  await runTest('23. Synthetic shared-project stubs are eliminated and unhydrated projects are omitted', () => {
    // 1. Initial state before hydration completes: unhydrated membership must NOT produce a visible project or synthetic stub
    const visibleUnhydrated = mergeVisibleProjects({
      personalProjects: [],
      orgProjects: [],
      sharedProjects: [], // Empty hydrated projects (pending or failed hydration)
      sharedProjectMemberships: [{
        projectId: 'proj_unhydrated',
        uid: 'user_alice',
        email: 'alice@acme.com',
        role: 'editor',
        joinedAt: '2026-01-01T00:00:00Z',
      }],
      isPlatformAdmin: false,
      currentOrg: null,
      userOrgRole: undefined,
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: 'user_alice',
    });

    const omitted = visibleUnhydrated.find(p => p.id === 'proj_unhydrated');
    assert.strictEqual(omitted, undefined, 'Unhydrated shared project must be omitted from visible projects');

    // 2. Failed or unavailable hydration (e.g. 404 or quarantined) must not expose a fabricated project
    const visibleFailed = mergeVisibleProjects({
      personalProjects: [],
      orgProjects: [],
      sharedProjects: [], // Failed hydration leaves sharedProjects empty
      sharedProjectMemberships: [{
        projectId: 'proj_missing_doc',
        uid: 'user_alice',
        email: 'alice@acme.com',
        role: 'viewer',
        joinedAt: '2026-01-01T00:00:00Z',
      }],
      isPlatformAdmin: false,
      currentOrg: null,
      userOrgRole: undefined,
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: 'user_alice',
    });
    assert.strictEqual(visibleFailed.length, 0, 'No fabricated project object may appear when hydration fails or is unavailable');

    // 3. Once an authoritative project is supplied through successful hydration, that project appears
    const authoritativeProject: Project = {
      id: 'proj_unhydrated',
      name: 'Authoritative Design Spec',
      userId: 'user_bob',
      createdAt: '2026-01-01T00:00:00Z',
      members: [],
    };

    const visibleHydrated = mergeVisibleProjects({
      personalProjects: [],
      orgProjects: [],
      sharedProjects: [authoritativeProject],
      sharedProjectMemberships: [{
        projectId: 'proj_unhydrated',
        uid: 'user_alice',
        email: 'alice@acme.com',
        role: 'editor',
        joinedAt: '2026-01-01T00:00:00Z',
      }],
      isPlatformAdmin: false,
      currentOrg: null,
      userOrgRole: undefined,
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: 'user_alice',
    });

    const hydrated = visibleHydrated.find(p => p.id === 'proj_unhydrated');
    assert(hydrated !== undefined, 'Authoritative project must appear once hydrated');
    assert.strictEqual(hydrated?.name, 'Authoritative Design Spec');
    assert.strictEqual(hydrated?.userId, 'user_bob');
  });

  await runTest('24. Same-name projects remain distinct by ID', () => {
    const p1: Project = { id: 'proj_1', name: 'Roadmap', userId: 'user_1', createdAt: '2026-01-01', members: [] };
    const p2: Project = { id: 'proj_2', name: 'Roadmap', userId: 'user_2', createdAt: '2026-01-01', members: [] };

    const visible = mergeVisibleProjects({
      personalProjects: [p1],
      sharedProjects: [p2],
      sharedProjectMemberships: [{ projectId: 'proj_2', uid: 'user_1', email: 'u1@test.com', role: 'viewer', joinedAt: '2026-01-01' }],
      isPlatformAdmin: false,
      currentOrg: null,
      userOrgRole: undefined,
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: 'user_1',
    });

    assert.strictEqual(visible.length, 2, 'Projects with identical names must remain distinct by ID');
    assert.deepStrictEqual(visible.map(p => p.id).sort(), ['proj_1', 'proj_2']);
  });

  await runTest('25. Ambiguous legacy names are not arbitrarily resolved', () => {
    const accessible: Project[] = [
      { id: 'proj_alpha', name: 'Finance', userId: 'u1', createdAt: '2026-01-01', members: [] },
      { id: 'proj_beta', name: 'Finance', userId: 'u2', createdAt: '2026-01-01', members: [] },
    ];

    const resolution = resolveRecordingProjectAssociation(
      { id: 'rec_1', group: 'Finance', projectId: null },
      accessible
    );

    assert.strictEqual(resolution.status, 'AMBIGUOUS');
    assert.strictEqual(resolution.projectId, null);
    assert.strictEqual(resolution.candidates?.length, 2);
  });

  await runTest('26. General identity is not inferred from name or isDefault for authenticated user', () => {
    const res = resolveGeneralProjectBoundary(userAlice, true);
    assert.strictEqual(res.kind, 'UNRESOLVED_SCHEMA_DEPENDENCY');
  });

  await runTest('27. Guest sentinel behavior remains separate and in-memory', () => {
    const res = resolveGeneralProjectBoundary(null, true);
    assert.strictEqual(res.kind, 'GUEST_SENTINEL');
    if (res.kind === 'GUEST_SENTINEL') {
      assert.strictEqual(res.project.id, 'general');
      assert.strictEqual(res.project.userId, 'system');
    }
  });

  await runTest('28. Historical recordings without project IDs remain unassigned', () => {
    const res = resolveRecordingProjectAssociation(
      { id: 'rec_legacy', group: 'Unmatched Group', projectId: null },
      []
    );
    assert.strictEqual(res.status, 'UNASSIGNED');
    assert.strictEqual(res.projectId, null);
  });

  await runTest('29. Recordings with valid project IDs resolve correctly', () => {
    const res = resolveRecordingProjectAssociation(
      { id: 'rec_valid', group: 'Legacy String', projectId: 'proj_exact_123' },
      []
    );
    assert.strictEqual(res.status, 'ASSIGNED_BY_ID');
    assert.strictEqual(res.projectId, 'proj_exact_123');
  });

  await runTest('30. Existing personal and organization project visibility behavior remains intact', () => {
    const personalP: Project = { id: 'p_pers', name: 'Personal', userId: 'u_alice', createdAt: '2026-01-01', members: [] };
    const orgP: Project = { id: 'p_org', name: 'Org Plan', userId: 'u_bob', organizationId: 'org_acme', createdAt: '2026-01-01', members: [] };

    const visible = mergeVisibleProjects({
      personalProjects: [personalP],
      orgProjects: [orgP],
      sharedProjects: [],
      sharedProjectMemberships: [],
      isPlatformAdmin: false,
      currentOrg: { id: 'org_acme', ownerEmail: 'alice@acme.com' },
      userOrgRole: 'owner',
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: 'u_alice',
    });

    assert.strictEqual(visible.length, 2);
    assert(visible.some(p => p.id === 'p_pers'));
    assert(visible.some(p => p.id === 'p_org'));
  });

  console.log(`\n🎉 SEC-04 Step 2B Test Suite Completed: ${passedTests}/${totalTests} tests passed.\n`);
}

runAll().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
