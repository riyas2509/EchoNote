/**
 * EchoNote SEC-02 Step 2B: Role-Filter Unit & Regression Test Suite
 *
 * Validates the role-based filtering logic for audio and text records in
 * CollaborationDashboard.tsx across all authorized user roles and edge cases.
 *
 * Test Requirements:
 * 1. Owner retains complete project arrays.
 * 2. Admin retains complete project arrays.
 * 3. Viewer retains complete project arrays.
 * 4. Commenter filters by r.userId === userProfile?.uid.
 * 5. Demo-mode Admin retains synthetic demo recording (where r.userId !== userProfile.uid).
 * 6. Admin retains project arrays when userProfile is null/undefined.
 * 7. Equivalent coverage for both audio and text records.
 * 8. Source AST / static integrity verification of CollaborationDashboard.tsx.
 */

import fs from 'fs';
import path from 'path';

interface MockAudioRecord {
  id: string;
  projectId: string;
  userId: string;
  title: string;
  bookmarks?: any[];
  deletedAt?: string;
  status?: string;
  transcript?: string;
}

interface MockTextRecord {
  id: string;
  projectId: string;
  userId: string;
  text: string;
}

interface UserProfile {
  uid: string;
  email?: string;
  displayName?: string;
}

/**
 * Pure evaluation of the filtering logic implemented in CollaborationDashboard.tsx:
 *
 * const filteredAudioRecords =
 *   userRole === 'owner' ||
 *   userRole === 'admin' ||
 *   userRole === 'viewer'
 *     ? projectAudioRecords
 *     : projectAudioRecords.filter(
 *         r => r.userId === userProfile?.uid
 *       );
 */
function applyAudioRecordFilter(
  projectAudioRecords: MockAudioRecord[],
  userRole: string | undefined,
  userProfile: UserProfile | null | undefined
): MockAudioRecord[] {
  return userRole === 'owner' ||
    userRole === 'admin' ||
    userRole === 'viewer'
    ? projectAudioRecords
    : projectAudioRecords.filter(
        r => r.userId === userProfile?.uid
      );
}

function applyTextRecordFilter(
  projectTextRecords: MockTextRecord[],
  userRole: string | undefined,
  userProfile: UserProfile | null | undefined
): MockTextRecord[] {
  return userRole === 'owner' ||
    userRole === 'admin' ||
    userRole === 'viewer'
    ? projectTextRecords
    : projectTextRecords.filter(
        r => r.userId === userProfile?.uid
      );
}

async function runSec02Tests() {
  console.log('🧪 Starting test_sec02_role_filter_recordings.ts...\n');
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

  const currentUserUid = 'usr_current_operator_123';
  const otherUserUid = 'usr_colleague_456';
  const demoSarahUid = 'demo-sarah-connor';

  const mockUserProfile: UserProfile = {
    uid: currentUserUid,
    email: 'operator@echonote.example.com',
    displayName: 'Test Operator'
  };

  const sampleAudioRecords: MockAudioRecord[] = [
    { id: 'rec-1', projectId: 'proj-1', userId: currentUserUid, title: 'My Audio Notes' },
    { id: 'rec-2', projectId: 'proj-1', userId: otherUserUid, title: "Colleague's Audio Brief" },
    { id: 'rec-3', projectId: 'proj-1', userId: otherUserUid, title: 'Team Meeting Standup' }
  ];

  const sampleTextRecords: MockTextRecord[] = [
    { id: 'txt-1', projectId: 'proj-1', userId: currentUserUid, text: 'My Transcript' },
    { id: 'txt-2', projectId: 'proj-1', userId: otherUserUid, text: "Colleague's Transcript" },
    { id: 'txt-3', projectId: 'proj-1', userId: otherUserUid, text: 'Executive Summary' }
  ];

  console.log('--- Condition 1: Owner Retains Complete Project Arrays ---');
  {
    const filteredAudio = applyAudioRecordFilter(sampleAudioRecords, 'owner', mockUserProfile);
    const filteredText = applyTextRecordFilter(sampleTextRecords, 'owner', mockUserProfile);

    assert(filteredAudio.length === 3, 'Owner retains all 3 audio records');
    assert(filteredAudio === sampleAudioRecords, 'Owner returns exact projectAudioRecords reference');
    assert(filteredText.length === 3, 'Owner retains all 3 text records');
    assert(filteredText === sampleTextRecords, 'Owner returns exact projectTextRecords reference');
  }

  console.log('\n--- Condition 2: Admin Retains Complete Project Arrays ---');
  {
    const filteredAudio = applyAudioRecordFilter(sampleAudioRecords, 'admin', mockUserProfile);
    const filteredText = applyTextRecordFilter(sampleTextRecords, 'admin', mockUserProfile);

    assert(filteredAudio.length === 3, 'Admin retains all 3 audio records including other users');
    assert(filteredAudio === sampleAudioRecords, 'Admin returns exact projectAudioRecords reference');
    assert(filteredText.length === 3, 'Admin retains all 3 text records including other users');
    assert(filteredText === sampleTextRecords, 'Admin returns exact projectTextRecords reference');
  }

  console.log('\n--- Condition 3: Viewer Retains Complete Project Arrays ---');
  {
    const filteredAudio = applyAudioRecordFilter(sampleAudioRecords, 'viewer', mockUserProfile);
    const filteredText = applyTextRecordFilter(sampleTextRecords, 'viewer', mockUserProfile);

    assert(filteredAudio.length === 3, 'Viewer retains all 3 audio records');
    assert(filteredAudio === sampleAudioRecords, 'Viewer returns exact projectAudioRecords reference');
    assert(filteredText.length === 3, 'Viewer retains all 3 text records');
    assert(filteredText === sampleTextRecords, 'Viewer returns exact projectTextRecords reference');
  }

  console.log('\n--- Condition 4: Commenter Filters Strictly by r.userId === userProfile?.uid ---');
  {
    const filteredAudio = applyAudioRecordFilter(sampleAudioRecords, 'commenter', mockUserProfile);
    const filteredText = applyTextRecordFilter(sampleTextRecords, 'commenter', mockUserProfile);

    assert(filteredAudio.length === 1, 'Commenter retains only own audio records (1 of 3)');
    assert(filteredAudio[0].id === 'rec-1', 'Commenter audio record matches current user ID');
    assert(filteredAudio.every(r => r.userId === mockUserProfile.uid), 'All filtered audio records belong to current user');

    assert(filteredText.length === 1, 'Commenter retains only own text records (1 of 3)');
    assert(filteredText[0].id === 'txt-1', 'Commenter text record matches current user ID');
    assert(filteredText.every(r => r.userId === mockUserProfile.uid), 'All filtered text records belong to current user');
  }

  console.log('\n--- Condition 5: Demo-Mode Admin Retains Synthetic Demo Recording ---');
  {
    const demoAudioRecords: MockAudioRecord[] = [
      { id: 'demo-rec-1', projectId: 'demo-proj', userId: demoSarahUid, title: 'Demo Recording Sarah' }
    ];
    const demoTextRecords: MockTextRecord[] = [
      { id: 'demo-txt-1', projectId: 'demo-proj', userId: demoSarahUid, text: 'Demo Transcript Sarah' }
    ];

    // Under old logic: admin role was filtered to r.userId === userProfile.uid, wiping demo records because demo-sarah-connor != currentUserUid.
    // Under corrected logic: admin retains the array completely.
    const filteredAudio = applyAudioRecordFilter(demoAudioRecords, 'admin', mockUserProfile);
    const filteredText = applyTextRecordFilter(demoTextRecords, 'admin', mockUserProfile);

    assert(filteredAudio.length === 1, 'Demo-mode Admin retains synthetic demo audio recording');
    assert(filteredAudio[0].userId === demoSarahUid, 'Demo-mode Admin sees demo-sarah-connor record');
    assert(filteredText.length === 1, 'Demo-mode Admin retains synthetic demo text record');
    assert(filteredText[0].userId === demoSarahUid, 'Demo-mode Admin sees demo-sarah-connor text record');
  }

  console.log('\n--- Condition 6: Admin Retains Project Arrays When userProfile is null/undefined ---');
  {
    // During initial application load, userProfile is often null/undefined.
    // Under old logic, admin records were filtered to r.userId === undefined, returning an empty array [].
    // Under corrected logic, admin retains the array without relying on userProfile?.uid.
    const filteredAudioNullProfile = applyAudioRecordFilter(sampleAudioRecords, 'admin', null);
    const filteredTextNullProfile = applyTextRecordFilter(sampleTextRecords, 'admin', null);
    const filteredAudioUndefinedProfile = applyAudioRecordFilter(sampleAudioRecords, 'admin', undefined);
    const filteredTextUndefinedProfile = applyTextRecordFilter(sampleTextRecords, 'admin', undefined);

    assert(filteredAudioNullProfile.length === 3, 'Admin retains audio records when userProfile is null');
    assert(filteredTextNullProfile.length === 3, 'Admin retains text records when userProfile is null');
    assert(filteredAudioUndefinedProfile.length === 3, 'Admin retains audio records when userProfile is undefined');
    assert(filteredTextUndefinedProfile.length === 3, 'Admin retains text records when userProfile is undefined');

    // Also verify Commenter gracefully produces [] when userProfile is null/undefined
    const commenterAudioNullProfile = applyAudioRecordFilter(sampleAudioRecords, 'commenter', null);
    assert(commenterAudioNullProfile.length === 0, 'Commenter safely returns empty array when userProfile is null');
  }

  console.log('\n--- Condition 7: Equivalent Coverage for Both Audio and Text Records ---');
  {
    const roles: (string | undefined)[] = ['owner', 'admin', 'viewer', 'commenter', 'unknown_role', undefined];

    for (const role of roles) {
      const audioResult = applyAudioRecordFilter(sampleAudioRecords, role, mockUserProfile);
      const textResult = applyTextRecordFilter(sampleTextRecords, role, mockUserProfile);

      const expectedLength = (role === 'owner' || role === 'admin' || role === 'viewer') ? 3 : 1;

      assert(
        audioResult.length === expectedLength,
        `Role "${role}" audio filtering yields expected count (${expectedLength})`
      );
      assert(
        textResult.length === expectedLength,
        `Role "${role}" text filtering yields expected count (${expectedLength})`
      );
      assert(
        audioResult.length === textResult.length,
        `Role "${role}" maintains strict parity between audio and text record counts`
      );
    }
  }

  console.log('\n--- Condition 8: Source File Static Verification of CollaborationDashboard.tsx ---');
  {
    const componentPath = path.resolve('components/CollaborationDashboard.tsx');
    const sourceCode = fs.readFileSync(componentPath, 'utf8');

    // Must NOT contain the old pattern where admin is excluded
    const oldPatternRegex = /userRole\s*===\s*'owner'\s*\|\|\s*userRole\s*===\s*'viewer'\s*\?/;
    assert(
      !oldPatternRegex.test(sourceCode),
      'CollaborationDashboard.tsx no longer contains obsolete "owner || viewer" filter without admin'
    );

    // Must contain both owner, admin, and viewer in filteredAudioRecords
    const audioHasAllRoles =
      sourceCode.includes("userRole === 'owner'") &&
      sourceCode.includes("userRole === 'admin'") &&
      sourceCode.includes("userRole === 'viewer'") &&
      sourceCode.includes("filteredAudioRecords =") &&
      sourceCode.includes("filteredTextRecords =");

    assert(
      audioHasAllRoles,
      'CollaborationDashboard.tsx explicitly checks for "owner", "admin", and "viewer" for filtered records'
    );

    // Verify exact filteredAudioRecords block
    const audioFilterExpected =
      "const filteredAudioRecords =\r\n" +
      "    userRole === 'owner' ||\r\n" +
      "    userRole === 'admin' ||\r\n" +
      "    userRole === 'viewer'\r\n" +
      "      ? projectAudioRecords\r\n" +
      "      : projectAudioRecords.filter(\r\n" +
      "          r => r.userId === userProfile?.uid\r\n" +
      "        );";

    const audioFilterExpectedLF = audioFilterExpected.replace(/\r\n/g, '\n');
    const sourceCodeNormalized = sourceCode.replace(/\r\n/g, '\n');

    assert(
      sourceCodeNormalized.includes(audioFilterExpectedLF),
      'CollaborationDashboard.tsx contains the exact authorized filteredAudioRecords implementation'
    );

    // Verify exact filteredTextRecords block
    const textFilterExpected =
      "const filteredTextRecords =\r\n" +
      "    userRole === 'owner' ||\r\n" +
      "    userRole === 'admin' ||\r\n" +
      "    userRole === 'viewer'\r\n" +
      "      ? projectTextRecords\r\n" +
      "      : projectTextRecords.filter(\r\n" +
      "          r => r.userId === userProfile?.uid\r\n" +
      "        );";

    const textFilterExpectedLF = textFilterExpected.replace(/\r\n/g, '\n');

    assert(
      sourceCodeNormalized.includes(textFilterExpectedLF),
      'CollaborationDashboard.tsx contains the exact authorized filteredTextRecords implementation'
    );
  }

  console.log(`\n========================================`);
  console.log(`Total tests passed: ${passed}`);
  console.log(`Total tests failed: ${failed}`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runSec02Tests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});

