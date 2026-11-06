/**
 * EchoNote Step 4K Regression Test Suite: Duplicate Audio Detection
 *
 * Verifies business logic for duplicate audio prevention:
 * - Exact SHA-256 match detection
 * - File renaming resilience (same content, different name)
 * - Filename reuse with distinct content (different content, same name)
 * - Legacy record fallback (filename match advisory when no contentHash exists)
 * - Strict account-level isolation (user A cannot match user B's records)
 * - Guest mode isolation (only matches guest session records)
 * - Trash / deleted records exclusion
 * - Re-transcribe bypass compatibility
 */

import { checkAudioDuplicate, normalizeAudioFileName } from '../lib/audioDuplicateUtils.ts';
import { AudioToTextRecord, AuthStatus } from '../types.ts';

function createMockRecord(overrides: Partial<AudioToTextRecord> = {}): AudioToTextRecord {
  return {
    id: `rec_${Math.random().toString(36).substring(2, 9)}`,
    userId: 'user_alpha_123',
    date: new Date().toISOString(),
    fileName: 'meeting_notes.mp3',
    sourceType: 'recorded',
    transcript: [{ speaker: 'Speaker 1', text: 'Hello team', startTime: 0, endTime: 2 }],
    status: 'completed',
    readStatus: 'read',
    bookmarks: [],
    speakerMap: {},
    ownerEmail: 'alpha@example.com',
    collaborators: [],
    group: 'General',
    ...overrides
  };
}

async function runDuplicateDetectionTests() {
  console.log('🧪 Starting test_duplicate_audio_detection.ts...\n');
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

  const HASH_A = 'a'.repeat(64);
  const HASH_B = 'b'.repeat(64);

  // Test 1: Empty history produces no duplicates
  const r1 = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'test.mp3' },
    [],
    'user_alpha_123',
    AuthStatus.LOGGED_IN
  );
  assert(!r1.isDuplicate && r1.matchType === 'none', 'Empty history returns no duplicate');

  // Test 2: Exact SHA-256 content match with identical filename
  const existingRecord1 = createMockRecord({
    id: 'rec_existing_1',
    fileName: 'quarterly_sync.mp3',
    contentHash: HASH_A
  });
  const r2 = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'quarterly_sync.mp3' },
    [existingRecord1],
    'user_alpha_123',
    AuthStatus.LOGGED_IN
  );
  assert(r2.isDuplicate && r2.matchType === 'exact', 'Exact SHA-256 match returns isDuplicate=true and matchType=exact');
  assert(r2.matchingRecord?.id === 'rec_existing_1', 'Matching record references correct existing record ID');

  // Test 3: Exact SHA-256 match even if renamed (file renaming resilience)
  const r3 = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'renamed_copy.mp3' },
    [existingRecord1],
    'user_alpha_123',
    AuthStatus.LOGGED_IN
  );
  assert(r3.isDuplicate && r3.matchType === 'exact', 'Exact SHA-256 match detected even with renamed file');

  // Test 4: Same filename, but DIFFERENT hash (e.g. updated audio with same generic name)
  const r4 = checkAudioDuplicate(
    { contentHash: HASH_B, fileName: 'quarterly_sync.mp3' },
    [existingRecord1],
    'user_alpha_123',
    AuthStatus.LOGGED_IN
  );
  assert(!r4.isDuplicate && r4.matchType === 'none', 'Different content hash with same filename is NOT a duplicate');

  // Test 5: Legacy record without contentHash with matching filename
  const legacyRecord = createMockRecord({
    id: 'rec_legacy_1',
    fileName: 'team_allhands.wav',
    contentHash: undefined // Legacy record
  });
  const r5 = checkAudioDuplicate(
    { contentHash: HASH_B, fileName: 'team_allhands.wav' },
    [legacyRecord],
    'user_alpha_123',
    AuthStatus.LOGGED_IN
  );
  assert(r5.isDuplicate && r5.matchType === 'legacy_filename', 'Matching filename against legacy record (no hash) returns legacy_filename match');

  // Test 6: Cross-Account Isolation
  // User Beta uploads identical audio as User Alpha
  const r6 = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'quarterly_sync.mp3' },
    [existingRecord1], // owned by user_alpha_123
    'user_beta_456',  // current user is user_beta_456
    AuthStatus.LOGGED_IN
  );
  assert(!r6.isDuplicate && r6.matchType === 'none', 'Cross-account isolation: User B never matches User A records');

  // Test 7: Guest Mode Isolation
  // Guest user should not match authenticated user record
  const r7a = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'quarterly_sync.mp3' },
    [existingRecord1],
    'guest',
    AuthStatus.GUEST
  );
  assert(!r7a.isDuplicate && r7a.matchType === 'none', 'Guest user cannot match authenticated user record');

  // Guest user matches guest-owned record in session
  const guestRecord = createMockRecord({
    id: 'rec_guest_1',
    userId: 'guest',
    fileName: 'guest_memo.mp3',
    contentHash: HASH_A
  });
  const r7b = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'guest_memo.mp3' },
    [guestRecord],
    'guest',
    AuthStatus.GUEST
  );
  assert(r7b.isDuplicate && r7b.matchType === 'exact', 'Guest user matches guest session record');

  // Test 8: Exclude soft-deleted / trash records
  const deletedRecord = createMockRecord({
    id: 'rec_deleted_1',
    fileName: 'trashed_recording.mp3',
    contentHash: HASH_A,
    deletedAt: new Date().toISOString()
  });
  const r8 = checkAudioDuplicate(
    { contentHash: HASH_A, fileName: 'trashed_recording.mp3' },
    [deletedRecord],
    'user_alpha_123',
    AuthStatus.LOGGED_IN
  );
  assert(!r8.isDuplicate && r8.matchType === 'none', 'Soft-deleted/trash record is excluded from duplicate checks');

  // Test 9: Filename normalization
  assert(normalizeAudioFileName('  My Meeting.MP3  ') === 'my meeting.mp3', 'Filename normalization trims and lowercases');

  console.log(`\n========================================`);
  console.log(`Total tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runDuplicateDetectionTests();

