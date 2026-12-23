import '../lib/bootstrapEnv.ts';
import fs from 'fs';
import path from 'path';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  getAuth,
  connectAuthEmulator,
  signInWithEmailAndPassword,
  signOut,
} from 'firebase/auth';
import {
  getFirestore,
  connectFirestoreEmulator,
  collection,
  query,
  where,
  doc,
  onSnapshot,
  updateDoc,
  terminate,
} from 'firebase/firestore';
import { createRequire } from 'node:module';
import { resolveOrgSubcollectionAccess } from '../components/OrganizationDashboard.tsx';
import { resolveIsPlatformAdmin } from '../types.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'echonote-2509' });
}
const adminDb = admin.firestore();

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

async function runTests() {
  console.log('=================================================================');
  console.log('REGRESSION TEST: FIRESTORE LISTENER LIFECYCLE, RULES & ca9/b815');
  console.log('=================================================================');

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      console.log(`  PASS: ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  FAIL: ${name} ->`, err?.message || err);
      failed++;
    }
  }

  const rootDir = process.cwd();
  const appSource = fs.readFileSync(path.join(rootDir, 'App.tsx'), 'utf8');
  const orgDashSource = fs.readFileSync(
    path.join(rootDir, 'components', 'OrganizationDashboard.tsx'),
    'utf8'
  );

  await test('App.tsx isolates orgProjectsQuery from base project/notification listeners', () => {
    const baseEffectEnd = appSource.indexOf('// SEC-03: Organization-scoped project listener isolated in its own effect');
    assert(baseEffectEnd !== -1, 'Expected isolated orgProjectsQuery effect comment in App.tsx');

    const baseSection = appSource.slice(
      appSource.indexOf('// Base global listeners'),
      baseEffectEnd
    );
    assert(
      baseSection.includes('[authStatus, user?.uid, isPlatformAdmin, ensureDefaultGeneralProject]'),
      'Base listener useEffect must not depend on currentOrgId or isOrgSupervisorScope'
    );
    assert(
      !baseSection.includes("where('organizationId'"),
      'orgProjectsQuery must not live inside base listener useEffect'
    );
  });

  await test('App.tsx and OrganizationDashboard.tsx gate email queries on emailVerified and query by uid first', () => {
    assert(
      appSource.includes("where('ownerId', '==', user.uid)") &&
        appSource.includes("where('userId', '==', user.uid)") &&
        appSource.includes('const canQueryByEmail = Boolean(user.emailVerified && user.email)'),
      'App.tsx must query organizations/orgMembers by uid and gate email queries on user.emailVerified'
    );

    assert(
      orgDashSource.includes("where('ownerId', '==', ownerUid)") &&
        orgDashSource.includes("where('userId', '==', ownerUid)") &&
        orgDashSource.includes('const canQueryByEmail = Boolean(isEmailVerified && userEmail)'),
      'OrganizationDashboard.tsx must query organizations/orgMembers by uid and gate email queries on emailVerified'
    );
  });

  await test('App.tsx canWatchTeamsForOrg and global isPlatformAdmin mirror firestore.rules isAdmin()', () => {
    assert(
      appSource.includes('const isPlatformAdmin = resolveIsPlatformAdmin(') &&
        !appSource.includes("customClaims?.role === 'admin'") &&
        !appSource.includes('customClaims?.platform_admin === true'),
      'App.tsx must derive global isPlatformAdmin via resolveIsPlatformAdmin without relying on custom admin claims'
    );
    assert(
      appSource.includes('return isPlatformAdmin || hasOrgClaim || isVerifiedOrgOwner;'),
      'App.tsx canWatchTeamsForOrg must use unified isPlatformAdmin'
    );
  });

  await test('resolveIsPlatformAdmin enforces verified email, admin role, active status, and not disabled', () => {
    // 1. Verified user with active authoritative admin profile -> recognized
    assert(
      resolveIsPlatformAdmin({
        emailVerified: true,
        profile: { role: 'admin', accountStatus: 'active', disabled: false },
      }) === true,
      'Verified user with active non-disabled admin profile must be recognized'
    );

    // 2. User with only admin custom claims (no admin profile role) -> NOT recognized
    assert(
      resolveIsPlatformAdmin({
        emailVerified: true,
        profile: { role: 'user', accountStatus: 'active', disabled: false },
      }) === false &&
        resolveIsPlatformAdmin({
          emailVerified: true,
          profile: null,
        }) === false,
      'User without authoritative admin profile role must not be recognized'
    );

    // 3. Unverified admin-profile user -> NOT recognized
    assert(
      resolveIsPlatformAdmin({
        emailVerified: false,
        profile: { role: 'admin', accountStatus: 'active', disabled: false },
      }) === false,
      'Unverified admin-profile user must not be recognized'
    );

    // 4. Closed or disabled admin profile -> NOT recognized
    assert(
      resolveIsPlatformAdmin({
        emailVerified: true,
        profile: { role: 'admin', accountStatus: 'closed', disabled: false },
      }) === false,
      'Closed admin profile must not be recognized'
    );
    assert(
      resolveIsPlatformAdmin({
        emailVerified: true,
        profile: { role: 'admin', accountStatus: 'active', disabled: true },
      }) === false,
      'Disabled admin profile must not be recognized'
    );
  });

  await test('resolveOrgSubcollectionAccess matches firestore.rules across roles, status, and authoritative admin docs', () => {
    const orgId = 'org_matrix_1';
    const orgData = { ownerId: 'owner_uid', ownerEmail: 'owner@example.com' };

    // 1. Verified owner WITH orgId claim -> all 6 authorized
    const ownerWithClaim = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'owner_uid',
      userEmail: 'owner@example.com',
      emailVerified: true,
      orgData,
      effectiveOrgRole: 'owner',
      memberStatus: 'active',
      customClaims: { orgId },
    });
    assert(
      ownerWithClaim.canListDepartments &&
        ownerWithClaim.canListOrgMembers &&
        ownerWithClaim.canListOrgInvitations &&
        ownerWithClaim.canReadMonthlyTrends &&
        ownerWithClaim.canReadAuditLogs &&
        ownerWithClaim.canReadIdentityMappings,
      'Verified owner with orgId claim should access all 6 subcollections'
    );

    // 2. Active org_admin membership WITHOUT orgId claim -> admin subcollections allowed, list collections blocked
    const activeUnverifiedAdminNoClaim = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'admin_uid',
      userEmail: 'admin@example.com',
      emailVerified: false,
      orgData,
      effectiveOrgRole: 'org_admin',
      memberStatus: 'active',
      customClaims: {},
    });
    assert(
      !activeUnverifiedAdminNoClaim.canListDepartments &&
        !activeUnverifiedAdminNoClaim.canListOrgMembers &&
        !activeUnverifiedAdminNoClaim.canListOrgInvitations &&
        activeUnverifiedAdminNoClaim.canReadMonthlyTrends &&
        activeUnverifiedAdminNoClaim.canReadAuditLogs &&
        activeUnverifiedAdminNoClaim.canReadIdentityMappings,
      'Active unverified org_admin without orgId claim should access admin subcollections only'
    );

    // 3. Inactive org_admin membership -> NO admin subcollection access
    const inactiveAdmin = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'inactive_admin_uid',
      userEmail: 'inactive@example.com',
      emailVerified: true,
      orgData,
      effectiveOrgRole: 'org_admin',
      memberStatus: 'inactive',
      customClaims: {},
    });
    assert(
      !inactiveAdmin.canListDepartments &&
        !inactiveAdmin.canListOrgMembers &&
        !inactiveAdmin.canListOrgInvitations &&
        !inactiveAdmin.canReadMonthlyTrends &&
        !inactiveAdmin.canReadAuditLogs &&
        !inactiveAdmin.canReadIdentityMappings,
      'Inactive org_admin membership must not grant access to any subcollection'
    );

    // 4. Verified platform admin with authoritative active admin user document -> all 6 authorized
    const verifiedPlatformAdmin = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'plat_admin_uid',
      userEmail: 'plat@example.com',
      emailVerified: true,
      orgData,
      effectiveOrgRole: 'viewer',
      memberStatus: null,
      customClaims: {},
      profileRole: 'admin',
      profileAccountStatus: 'active',
      profileDisabled: false,
    });
    assert(
      verifiedPlatformAdmin.canListDepartments &&
        verifiedPlatformAdmin.canListOrgMembers &&
        verifiedPlatformAdmin.canListOrgInvitations &&
        verifiedPlatformAdmin.canReadMonthlyTrends &&
        verifiedPlatformAdmin.canReadAuditLogs &&
        verifiedPlatformAdmin.canReadIdentityMappings,
      'Verified platform admin with active users/{uid} admin doc should access all 6 subcollections'
    );

    // 5. User with admin custom claim ONLY (no qualifying admin user doc) -> NO platform-admin access
    const claimOnlyAdmin = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'fake_admin_uid',
      userEmail: 'fake@example.com',
      emailVerified: true,
      orgData,
      effectiveOrgRole: 'viewer',
      memberStatus: null,
      customClaims: { role: 'admin', platform_admin: true },
      profileRole: 'user',
      profileAccountStatus: 'active',
      profileDisabled: false,
    });
    assert(
      !claimOnlyAdmin.canListDepartments &&
        !claimOnlyAdmin.canListOrgMembers &&
        !claimOnlyAdmin.canListOrgInvitations &&
        !claimOnlyAdmin.canReadMonthlyTrends &&
        !claimOnlyAdmin.canReadAuditLogs &&
        !claimOnlyAdmin.canReadIdentityMappings,
      'User with admin custom claim but non-admin user doc must not get platform-admin access'
    );

    // 6. Verified organization owner WITHOUT orgId claim -> departments & admin subcollections allowed, orgMembers/invitations blocked
    const verifiedOwnerNoClaim = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'other_uid_same_email',
      userEmail: 'owner@example.com',
      emailVerified: true,
      orgData,
      effectiveOrgRole: 'viewer',
      memberStatus: null,
      customClaims: {},
    });
    assert(
      verifiedOwnerNoClaim.canListDepartments &&
        !verifiedOwnerNoClaim.canListOrgMembers &&
        !verifiedOwnerNoClaim.canListOrgInvitations &&
        verifiedOwnerNoClaim.canReadMonthlyTrends &&
        verifiedOwnerNoClaim.canReadAuditLogs &&
        verifiedOwnerNoClaim.canReadIdentityMappings,
      'Verified org owner without orgId claim should list departments + admin subcollections, not orgMembers/invitations'
    );

    // 7. User with orgId claim for a DIFFERENT organization -> blocked on target org
    const wrongOrgClaim = resolveOrgSubcollectionAccess({
      orgId,
      ownerUid: 'member_uid',
      userEmail: 'member@example.com',
      emailVerified: true,
      orgData,
      effectiveOrgRole: 'member',
      memberStatus: 'active',
      customClaims: { orgId: 'different_org_999' },
    });
    assert(
      !wrongOrgClaim.canListDepartments &&
        !wrongOrgClaim.canListOrgMembers &&
        !wrongOrgClaim.canListOrgInvitations &&
        !wrongOrgClaim.canReadMonthlyTrends &&
        !wrongOrgClaim.canReadAuditLogs &&
        !wrongOrgClaim.canReadIdentityMappings,
      'orgId claim for a different organization must not grant access to target org'
    );
  });

  // Emulator-backed real Firebase Client SDK tests
  const ts = Date.now();
  const unverifiedEmail = `listener.unverified.${ts}@echonote.local`;
  const verifiedEmail = `listener.verified.${ts}@echonote.local`;
  const outsiderEmail = `listener.outsider.${ts}@echonote.local`;
  const testPass = 'ListenerReg!2026';
  const orgId = `org_reg_${ts}`;
  const projectId = `proj_reg_${ts}`;
  const personalProjectId = `proj_personal_${ts}`;

  const unverifiedUser = await admin.auth().createUser({
    email: unverifiedEmail,
    password: testPass,
    displayName: 'Unverified Org Admin',
    emailVerified: false,
  });
  const verifiedUser = await admin.auth().createUser({
    email: verifiedEmail,
    password: testPass,
    displayName: 'Verified Org Admin With Claim',
    emailVerified: true,
  });
  await admin.auth().setCustomUserClaims(verifiedUser.uid, { orgId, orgRole: 'org_admin' });

  const outsiderUser = await admin.auth().createUser({
    email: outsiderEmail,
    password: testPass,
    displayName: 'Outsider User',
    emailVerified: true,
  });

  await adminDb.collection('organizations').doc(orgId).set({
    id: orgId,
    name: `Regression Org ${ts}`,
    ownerId: 'another_owner_uid',
    ownerEmail: `owner.${ts}@echonote.local`,
    createdAt: new Date(ts).toISOString(),
  });

  await adminDb.collection('orgMembers').doc(`${unverifiedUser.uid}_${orgId}`).set({
    id: `${unverifiedUser.uid}_${orgId}`,
    orgId,
    userId: unverifiedUser.uid,
    email: unverifiedEmail,
    role: 'org_admin',
    status: 'active',
    joinedAt: new Date(ts).toISOString(),
  });

  await adminDb.collection('orgMembers').doc(`${verifiedUser.uid}_${orgId}`).set({
    id: `${verifiedUser.uid}_${orgId}`,
    orgId,
    userId: verifiedUser.uid,
    email: verifiedEmail,
    role: 'org_admin',
    status: 'active',
    joinedAt: new Date(ts).toISOString(),
  });

  await adminDb.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Org Scoped Regression Project',
    userId: 'another_owner_uid',
    organizationId: orgId,
    status: 'active',
    createdAt: new Date(ts).toISOString(),
  });

  await adminDb.collection('projects').doc(personalProjectId).set({
    id: personalProjectId,
    name: 'Editor Shared Project',
    userId: 'another_owner_uid',
    status: 'active',
    createdAt: new Date(ts).toISOString(),
  });

  await adminDb.collection('projectMembers').doc(`${verifiedUser.uid}_${personalProjectId}`).set({
    id: `${verifiedUser.uid}_${personalProjectId}`,
    userId: verifiedUser.uid,
    projectId: personalProjectId,
    role: 'editor',
    email: verifiedEmail,
    joinedAt: new Date(ts).toISOString(),
  });

  const clientApp = initializeApp(
    {
      apiKey: 'demo-api-key',
      authDomain: 'echonote-2509.firebaseapp.com',
      projectId: 'echonote-2509',
    },
    `listener-reg-${ts}`
  );
  const clientAuth = getAuth(clientApp);
  connectAuthEmulator(clientAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const clientDb = getFirestore(clientApp, '(default)');
  connectFirestoreEmulator(clientDb, '127.0.0.1', 8080);

  const originalConsoleError = console.error;
  const capturedAssertions: string[] = [];
  console.error = (...args: unknown[]) => {
    const joined = args.map((a) => String(a)).join(' ');
    if (
      joined.includes('INTERNAL ASSERTION FAILED') ||
      joined.includes('ca9') ||
      joined.includes('b815')
    ) {
      capturedAssertions.push(joined);
    }
    originalConsoleError(...args);
  };

  try {
    // --- Scenario 1: Unverified user without orgId claim ---
    await signInWithEmailAndPassword(clientAuth, unverifiedEmail, testPass);

    await test('Emulator (unverified): repeated StrictMode mount/unmount of uid-based org/member listeners produces zero assertions', async () => {
      for (let i = 0; i < 6; i++) {
        const unsub1 = onSnapshot(
          query(collection(clientDb, 'organizations'), where('ownerId', '==', unverifiedUser.uid)),
          () => {},
          (err) => {
            throw new Error(`ownerId query unexpected error: ${err.message}`);
          }
        );
        const unsub2 = onSnapshot(
          query(collection(clientDb, 'orgMembers'), where('userId', '==', unverifiedUser.uid)),
          () => {},
          (err) => {
            throw new Error(`userId query unexpected error: ${err.message}`);
          }
        );
        unsub1();
        unsub2();

        const unsub1b = onSnapshot(
          query(collection(clientDb, 'organizations'), where('ownerId', '==', unverifiedUser.uid)),
          () => {}
        );
        const unsub2b = onSnapshot(
          query(collection(clientDb, 'orgMembers'), where('userId', '==', unverifiedUser.uid)),
          () => {}
        );
        await new Promise((r) => setTimeout(r, 60));
        unsub1b();
        unsub2b();
      }
      assert(capturedAssertions.length === 0, `Captured assertions: ${capturedAssertions.join('; ')}`);
    });

    await test('Emulator (unverified): rejected listener error callback executes with permission-denied and guarded remount prevents ca9/b815', async () => {
      let permissionErrorObserved = false;
      let permissionErrorCode = '';
      let staleCallbackInvoked = false;
      let isDisposed = false;
      const deniedTargets = new Set<string>();
      const targetKey = `departments:${orgId}`;

      // Guarded listener attaches only if not previously denied
      let unsub1: (() => void) | null = null;
      if (!deniedTargets.has(targetKey)) {
        unsub1 = onSnapshot(
          query(collection(clientDb, 'departments'), where('orgId', '==', orgId)),
          () => {
            if (isDisposed) staleCallbackInvoked = true;
          },
          (err: any) => {
            permissionErrorObserved = true;
            permissionErrorCode = err?.code || '';
            if (err?.code === 'permission-denied') {
              deniedTargets.add(targetKey);
              isDisposed = true;
              if (unsub1) {
                unsub1();
                unsub1 = null;
              }
            }
          }
        );
      }

      // Wait for the real Watch PERMISSION_DENIED error callback to fire
      const deadline = Date.now() + 2000;
      while (!permissionErrorObserved && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }

      // Simulate immediate remount after rejection: deniedTargets + resolveOrgSubcollectionAccess block re-subscription
      const access = resolveOrgSubcollectionAccess({
        orgId,
        ownerUid: unverifiedUser.uid,
        userEmail: unverifiedEmail,
        emailVerified: false,
        orgData: { ownerId: 'another_owner_uid', ownerEmail: `owner.${ts}@echonote.local` },
        effectiveOrgRole: 'org_admin',
        customClaims: {},
      });
      assert(!access.canListDepartments, 'resolveOrgSubcollectionAccess must block departments for unverified user without orgId claim');
      assert(deniedTargets.has(targetKey), 'Expected denied target to be recorded on permission-denied');

      if (unsub1) unsub1();
      await new Promise((r) => setTimeout(r, 100));

      assert(permissionErrorObserved, 'Expected real permission-denied error callback to execute on rejected departments query');
      assert(permissionErrorCode === 'permission-denied', `Expected permission-denied, got ${permissionErrorCode}`);
      assert(!staleCallbackInvoked, 'Stale snapshot callback ran after unsubscribe');
      assert(capturedAssertions.length === 0, `Captured assertions: ${capturedAssertions.join('; ')}`);
    });

    await signOut(clientAuth);

    // --- Scenario 2: Verified user WITH orgId claim ---
    await signInWithEmailAndPassword(clientAuth, verifiedEmail, testPass);

    await test('Emulator (verified + orgId claim): authorized org subcollections succeed without permission-denied and base listeners do not churn', async () => {
      let baseSnapshots = 0;
      const unsubBaseProjects = onSnapshot(
        query(collection(clientDb, 'projects'), where('userId', '==', verifiedUser.uid)),
        () => {
          baseSnapshots++;
        }
      );
      await new Promise((r) => setTimeout(r, 120));
      const initialBaseCount = baseSnapshots;

      let deptsLoaded = false;
      let membersLoaded = false;
      let trendsLoaded = false;

      const unsubDepts = onSnapshot(
        query(collection(clientDb, 'departments'), where('orgId', '==', orgId)),
        () => {
          deptsLoaded = true;
        },
        (err) => {
          throw new Error(`Verified user with orgId claim failed departments: ${err.message}`);
        }
      );
      const unsubMembers = onSnapshot(
        query(collection(clientDb, 'orgMembers'), where('orgId', '==', orgId)),
        () => {
          membersLoaded = true;
        },
        (err) => {
          throw new Error(`Verified user with orgId claim failed orgMembers: ${err.message}`);
        }
      );
      const unsubTrends = onSnapshot(
        query(collection(clientDb, 'organizations', orgId, 'monthlyTrends')),
        () => {
          trendsLoaded = true;
        },
        (err) => {
          throw new Error(`Verified org_admin failed monthlyTrends: ${err.message}`);
        }
      );

      await new Promise((r) => setTimeout(r, 250));
      assert(deptsLoaded && membersLoaded && trendsLoaded, 'Expected authorized org listeners to deliver snapshots');
      assert(
        baseSnapshots === initialBaseCount,
        `Base listener churned during org listener attach (${initialBaseCount} -> ${baseSnapshots})`
      );

      unsubDepts();
      unsubMembers();
      unsubTrends();
      unsubBaseProjects();
      assert(capturedAssertions.length === 0, `Captured assertions: ${capturedAssertions.join('; ')}`);
    });

    await test('Emulator (Part C rules): org_admin and project editor can update project status without hitting 1000-expression limit', async () => {
      // 1. org_admin updating org project owned by another user (previously hit L517 1000-expression limit)
      await updateDoc(doc(clientDb, 'projects', projectId), { status: 'archived' });
      const updatedOrgProj = await adminDb.collection('projects').doc(projectId).get();
      assert(updatedOrgProj.data()?.status === 'archived', 'org_admin update to project status did not persist');

      // 2. projectMembers editor updating non-org project owned by another user
      await updateDoc(doc(clientDb, 'projects', personalProjectId), { status: 'archived' });
      const updatedPersonalProj = await adminDb.collection('projects').doc(personalProjectId).get();
      assert(updatedPersonalProj.data()?.status === 'archived', 'editor update to project status did not persist');

      // 3. Immutable organizationId field still blocked cleanly with permission-denied
      let immutableRejected = false;
      try {
        await updateDoc(doc(clientDb, 'projects', projectId), { organizationId: 'hijacked_org' });
      } catch (err: any) {
        immutableRejected = err?.code === 'permission-denied';
      }
      assert(immutableRejected, 'Expected immutable organizationId update to be rejected with permission-denied');

      // 4. Full isNotDemoRecord protection preserved on project updates (e.g. taskId: 'demo_task')
      let demoFieldRejected = false;
      try {
        await updateDoc(doc(clientDb, 'projects', projectId), { taskId: 'demo_task' });
      } catch (err: any) {
        demoFieldRejected = err?.code === 'permission-denied';
      }
      assert(demoFieldRejected, 'Expected demo value in taskId on project update to be rejected with permission-denied');
    });

    await signOut(clientAuth);

    // --- Scenario 3: Outsider authorization preserved ---
    await signInWithEmailAndPassword(clientAuth, outsiderEmail, testPass);

    await test('Emulator (Part C rules): unauthorized outsider project update is rejected with permission-denied (not expression limit)', async () => {
      let denied = false;
      let errMsg = '';
      try {
        await updateDoc(doc(clientDb, 'projects', projectId), { status: 'archived' });
      } catch (err: any) {
        denied = err?.code === 'permission-denied';
        errMsg = err?.message || '';
      }
      assert(denied, `Expected permission-denied for outsider, got: ${errMsg}`);
      assert(
        !errMsg.includes('maximum of 1000 expressions'),
        `Rule hit 1000-expression limit on outsider evaluation: ${errMsg}`
      );
    });

    await signOut(clientAuth);
  } finally {
    console.error = originalConsoleError;
    await terminate(clientDb).catch(() => {});
    await deleteApp(clientApp).catch(() => {});
    await adminDb.collection('projectMembers').doc(`${verifiedUser.uid}_${personalProjectId}`).delete().catch(() => {});
    await adminDb.collection('projects').doc(personalProjectId).delete().catch(() => {});
    await adminDb.collection('projects').doc(projectId).delete().catch(() => {});
    await adminDb.collection('orgMembers').doc(`${unverifiedUser.uid}_${orgId}`).delete().catch(() => {});
    await adminDb.collection('orgMembers').doc(`${verifiedUser.uid}_${orgId}`).delete().catch(() => {});
    await adminDb.collection('organizations').doc(orgId).delete().catch(() => {});
    await admin.auth().deleteUser(unverifiedUser.uid).catch(() => {});
    await admin.auth().deleteUser(verifiedUser.uid).catch(() => {});
    await admin.auth().deleteUser(outsiderUser.uid).catch(() => {});
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
