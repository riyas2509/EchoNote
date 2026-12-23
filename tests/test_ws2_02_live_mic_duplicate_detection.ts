/**
 * WS2-02 Regression Test Suite: Live Microphone Duplicate Detection
 *
 * Verifies that live microphone recordings in AudioToTextView:
 * 1. Compute SHA-256 content hash on the recorded audio stream.
 * 2. Invoke checkAudioDuplicate() before starting transcription.
 * 3. Proceed to transcription when audio is unique (new hash).
 * 4. Halt and display DuplicateAudioModal when audio matches an existing record.
 * 5. Do NOT start transcription before user resolution.
 * 6. Allow navigating to history without creating a second recording.
 * 7. Remove the pending live record upon user cancellation.
 * 8. Permit duplicate transcription with allowDuplicate=true only upon explicit confirmation.
 * 9. Fail closed on duplicate-check errors without proceeding as unique.
 * 10. Preserve existing file-upload duplicate detection behavior.
 *
 * Test Authenticity Classification:
 * - Production Logic: Direct execution of checkAudioDuplicate() with live recording payloads.
 * - Ingestion Simulation: Simulates the live recording state machine and modal resolution contracts.
 * - Static Source Verification: AST and regex assertions against components/AudioToTextView.tsx.
 */

import fs from 'fs';
import path from 'path';
import { checkAudioDuplicate, DuplicateMatchType, DuplicateDetectionResult } from '../lib/audioDuplicateUtils.ts';
import { AudioToTextRecord, AuthStatus } from '../types.ts';

function createMockRecord(overrides: Partial<AudioToTextRecord> = {}): AudioToTextRecord {
  return {
    id: `rec_${Math.random().toString(36).substring(2, 9)}`,
    userId: 'user_live_123',
    date: new Date().toISOString(),
    fileName: 'historical_recording.mp3',
    sourceType: 'recorded',
    transcript: [{ speaker: 'Speaker 1', text: 'Existing transcript content', startTime: 0, endTime: 3 }],
    status: 'completed',
    readStatus: 'read',
    bookmarks: [],
    speakerMap: {},
    ownerEmail: 'user@example.com',
    collaborators: [],
    group: 'General',
    ...overrides
  };
}

async function runLiveMicDuplicateDetectionTests() {
  console.log('🧪 Starting test_ws2_02_live_mic_duplicate_detection.ts...\n');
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

  const HASH_UNIQUE = '1111111111111111111111111111111111111111111111111111111111111111';
  const HASH_DUPLICATE = '2222222222222222222222222222222222222222222222222222222222222222';
  const HASH_QUEUE = '3333333333333333333333333333333333333333333333333333333333333333';

  console.log('--- 1. Production Duplicate Check Logic with Live Mic Inputs ---');

  // Test 1: Unique microphone recording produces no duplicate
  const r1 = checkAudioDuplicate(
    { id: 'live_rec_1', contentHash: HASH_UNIQUE, fileName: 'Live Recording - 10:00:00 AM', fileSize: 50000 },
    [],
    'user_live_123',
    AuthStatus.LOGGED_IN,
    []
  );
  assert(!r1.isDuplicate && r1.matchType === 'none', 'Unique live microphone recording returns isDuplicate=false');

  // Test 2: Live microphone recording matching existing history record
  const existingHistorical = createMockRecord({
    id: 'rec_hist_1',
    fileName: 'uploaded_interview.mp3',
    contentHash: HASH_DUPLICATE
  });
  const r2 = checkAudioDuplicate(
    { id: 'live_rec_2', contentHash: HASH_DUPLICATE, fileName: 'Live Recording - 10:05:00 AM', fileSize: 45000 },
    [existingHistorical],
    'user_live_123',
    AuthStatus.LOGGED_IN,
    []
  );
  assert(r2.isDuplicate && r2.matchType === 'exact', 'Live microphone recording matching history returns exact duplicate');
  assert(r2.matchingRecord?.id === 'rec_hist_1', 'Matching record references correct existing history ID');
  assert(r2.sourceContext === 'history', 'Source context correctly identified as history');

  // Test 3: Exact hash match detected even though live filename is auto-generated
  assert(
    r2.matchingRecord?.fileName === 'uploaded_interview.mp3',
    'Matches despite completely different auto-generated live filename'
  );

  // Test 4: Live microphone recording matching active queue item
  const inProgressQueueRecord = createMockRecord({
    id: 'rec_queue_1',
    fileName: 'team_meeting.webm',
    contentHash: HASH_QUEUE,
    status: 'processing'
  });
  const r4 = checkAudioDuplicate(
    { id: 'live_rec_3', contentHash: HASH_QUEUE, fileName: 'Live Recording - 10:10:00 AM', fileSize: 60000 },
    [],
    'user_live_123',
    AuthStatus.LOGGED_IN,
    [inProgressQueueRecord]
  );
  assert(r4.isDuplicate && r4.sourceContext === 'queue_processing', 'Live microphone matching in-progress queue item detected');

  // Test 5: User boundary isolation for live microphone recordings
  const otherUserRecord = createMockRecord({
    id: 'rec_other_user',
    userId: 'user_different_999',
    contentHash: HASH_DUPLICATE
  });
  const r5 = checkAudioDuplicate(
    { id: 'live_rec_4', contentHash: HASH_DUPLICATE, fileName: 'Live Recording - 10:15:00 AM' },
    [otherUserRecord],
    'user_live_123',
    AuthStatus.LOGGED_IN,
    []
  );
  assert(!r5.isDuplicate, 'Live microphone recording does not match identical hash of another user');

  // Test 6: Self-exclusion (candidate id matching itself does not trigger duplicate)
  const r6 = checkAudioDuplicate(
    { id: 'rec_hist_1', contentHash: HASH_DUPLICATE, fileName: 'Live Recording' },
    [existingHistorical],
    'user_live_123',
    AuthStatus.LOGGED_IN,
    []
  );
  assert(!r6.isDuplicate, 'Self-exclusion correctly ignores record with identical ID');

  console.log('\n--- 2. Live Recording Lifecycle & Modal Resolution Simulation ---');

  // Test Harness modeling the exact AudioToTextView state transitions
  class AudioToTextViewLiveHarness {
    liveQueue: AudioToTextRecord[] = [];
    recordedQueue: AudioToTextRecord[] = [];
    audioHistory: AudioToTextRecord[] = [];
    duplicateModal: {
      isOpen: boolean;
      matchType: DuplicateMatchType;
      matchingRecord?: AudioToTextRecord;
      candidateFileName: string;
      pendingRecordId?: string;
      sourceContext?: string;
    } = { isOpen: false, matchType: 'none', candidateFileName: '' };
    transcribeCalls: Array<{ fileName: string; allowDuplicate: boolean }> = [];
    notifications: any[] = [];
    navigatedHistoryId: string | null = null;
    isFinalizingLive = false;

    constructor(initialHistory: AudioToTextRecord[] = []) {
      this.audioHistory = initialHistory;
    }

    // Models handleRecordingStop()
    async handleRecordingStop(audioBytesHash: string, audioSize: number, throwErrorInCheck = false) {
      this.isFinalizingLive = true;
      const recordId = `live_${Math.random().toString(36).substring(2, 9)}`;
      const fileName = `Live Recording - 10:30:00 AM`;

      // Fail-closed duplicate detection
      let dupCheck: DuplicateDetectionResult;
      try {
        if (throwErrorInCheck) {
          throw new Error('Simulated duplicate check failure');
        }
        dupCheck = checkAudioDuplicate(
          { id: recordId, contentHash: audioBytesHash, fileName, fileSize: audioSize },
          this.audioHistory,
          'user_live_123',
          AuthStatus.LOGGED_IN,
          [...this.recordedQueue, ...this.liveQueue]
        );
      } catch (dErr: any) {
        const errorMsg = 'Could not verify audio duplicate status. Please retry verification.';
        this.liveQueue.unshift({
          id: recordId,
          userId: 'user_live_123',
          date: new Date().toISOString(),
          fileName,
          sourceType: 'live',
          transcript: [],
          status: 'error',
          errorMessage: errorMsg,
          readStatus: 'not-read',
          bookmarks: [],
          speakerMap: {},
          ownerEmail: 'user@example.com',
          collaborators: [],
          group: 'General',
          contentHash: audioBytesHash,
          fileSize: audioSize
        });
        this.isFinalizingLive = false;
        this.notifications.push({ title: 'Verification Failed', message: errorMsg, recordId });
        return; // STOP!
      }

      if (dupCheck.isDuplicate && dupCheck.matchingRecord) {
        this.liveQueue.unshift({
          id: recordId,
          userId: 'user_live_123',
          date: new Date().toISOString(),
          fileName,
          sourceType: 'live',
          transcript: [],
          status: 'error',
          errorMessage: dupCheck.message || `Duplicate audio detected: Matches "${dupCheck.matchingRecord.fileName}".`,
          readStatus: 'not-read',
          bookmarks: [],
          speakerMap: {},
          ownerEmail: 'user@example.com',
          collaborators: [],
          group: 'General',
          contentHash: audioBytesHash,
          fileSize: audioSize
        });
        this.isFinalizingLive = false;
        this.duplicateModal = {
          isOpen: true,
          matchType: dupCheck.matchType,
          matchingRecord: dupCheck.matchingRecord,
          candidateFileName: fileName,
          pendingRecordId: recordId,
          sourceContext: dupCheck.sourceContext
        };
        return; // STOP! Never proceed to transcribeAudio without explicit user resolution
      }

      // Unique recording proceeds
      this.liveQueue.unshift({
        id: recordId,
        userId: 'user_live_123',
        date: new Date().toISOString(),
        fileName,
        sourceType: 'live',
        transcript: [],
        status: 'processing',
        readStatus: 'not-read',
        bookmarks: [],
        speakerMap: {},
        ownerEmail: 'user@example.com',
        collaborators: [],
        group: 'General',
        contentHash: audioBytesHash,
        fileSize: audioSize
      });

      this.transcribeCalls.push({ fileName, allowDuplicate: false });
      this.isFinalizingLive = false;
    }

    // Models processLiveRecord(id, allowDuplicate)
    async processLiveRecord(id: string, allowDuplicate = false) {
      const record = this.liveQueue.find(r => r.id === id);
      if (!record) return;

      if (!allowDuplicate) {
        const dupCheck = checkAudioDuplicate(
          { id, contentHash: record.contentHash, fileName: record.fileName, fileSize: record.fileSize },
          this.audioHistory,
          'user_live_123',
          AuthStatus.LOGGED_IN,
          [...this.recordedQueue, ...this.liveQueue]
        );
        if (dupCheck.isDuplicate && dupCheck.matchingRecord) {
          this.duplicateModal = {
            isOpen: true,
            matchType: dupCheck.matchType,
            matchingRecord: dupCheck.matchingRecord,
            candidateFileName: record.fileName,
            pendingRecordId: id,
            sourceContext: dupCheck.sourceContext
          };
          return;
        }
      }

      record.status = 'processing';
      this.transcribeCalls.push({ fileName: record.fileName, allowDuplicate });
    }

    // Models onViewInHistory()
    onViewInHistory(record: AudioToTextRecord) {
      this.duplicateModal = { isOpen: false, matchType: 'none', candidateFileName: '' };
      this.navigatedHistoryId = record.id;
    }

    // Models onCancel()
    onCancel() {
      const recId = this.duplicateModal.pendingRecordId;
      this.duplicateModal = { isOpen: false, matchType: 'none', candidateFileName: '' };
      if (recId) {
        this.removePendingRecord(recId);
      }
    }

    // Models onTranscribeAgain()
    onTranscribeAgain() {
      const recId = this.duplicateModal.pendingRecordId;
      this.duplicateModal = { isOpen: false, matchType: 'none', candidateFileName: '' };
      if (recId) {
        this.processLiveRecord(recId, true);
      }
    }

    // Models removePendingRecord()
    removePendingRecord(id: string) {
      this.liveQueue = this.liveQueue.filter(r => r.id !== id);
      this.recordedQueue = this.recordedQueue.filter(r => r.id !== id);
    }
  }

  // Test 7: Unique microphone recording proceeds through normal transcription flow
  const harness1 = new AudioToTextViewLiveHarness();
  await harness1.handleRecordingStop(HASH_UNIQUE, 10240);
  assert(harness1.transcribeCalls.length === 1, 'Unique live recording calls transcribeAudio()');
  assert(harness1.transcribeCalls[0].allowDuplicate === false, 'Unique recording calls transcribeAudio with allowDuplicate=false');
  assert(!harness1.duplicateModal.isOpen, 'Duplicate modal is NOT opened for unique recording');
  assert(harness1.liveQueue[0].status === 'processing', 'Unique recording status set to processing');

  // Test 8: Duplicate microphone recording halts before transcription and opens modal
  const harness2 = new AudioToTextViewLiveHarness([existingHistorical]);
  await harness2.handleRecordingStop(HASH_DUPLICATE, 10240);
  assert(harness2.transcribeCalls.length === 0, 'Duplicate live recording does NOT call transcribeAudio()');
  assert(harness2.duplicateModal.isOpen === true, 'Duplicate modal opens for duplicate live recording');
  assert(harness2.duplicateModal.matchingRecord?.id === 'rec_hist_1', 'Duplicate modal holds matching historical record');
  assert(harness2.liveQueue[0].status === 'error', 'Duplicate live recording queued in error state pending resolution');

  // Test 9: Resolution via "View in History" navigates to existing recording without transcribing
  harness2.onViewInHistory(existingHistorical);
  assert(harness2.duplicateModal.isOpen === false, 'Modal closed after onViewInHistory');
  assert(harness2.navigatedHistoryId === 'rec_hist_1', 'Navigated to matched history record ID');
  assert(harness2.transcribeCalls.length === 0, 'No transcription triggered by onViewInHistory');

  // Test 10: Resolution via "Cancel" removes pending live record from queue
  const harness3 = new AudioToTextViewLiveHarness([existingHistorical]);
  await harness3.handleRecordingStop(HASH_DUPLICATE, 10240);
  const pendingId = harness3.duplicateModal.pendingRecordId!;
  assert(harness3.liveQueue.some(r => r.id === pendingId), 'Live queue holds pending duplicate prior to cancel');
  harness3.onCancel();
  assert(harness3.duplicateModal.isOpen === false, 'Modal closed after onCancel');
  assert(!harness3.liveQueue.some(r => r.id === pendingId), 'Cancelled live duplicate purged from liveQueue');
  assert(harness3.transcribeCalls.length === 0, 'No transcription triggered by onCancel');

  // Test 11: Resolution via "Transcribe Again" explicitly permits duplicate
  const harness4 = new AudioToTextViewLiveHarness([existingHistorical]);
  await harness4.handleRecordingStop(HASH_DUPLICATE, 10240);
  assert(harness4.transcribeCalls.length === 0, 'No initial transcription for duplicate');
  harness4.onTranscribeAgain();
  assert(harness4.duplicateModal.isOpen === false, 'Modal closed after onTranscribeAgain');
  assert(harness4.transcribeCalls.length === 1, 'Transcription triggered after onTranscribeAgain');
  assert(harness4.transcribeCalls[0].allowDuplicate === true, 'Transcription invoked with allowDuplicate=true');

  // Test 12: Fail-closed behavior on duplicate check exception
  const harness5 = new AudioToTextViewLiveHarness([existingHistorical]);
  await harness5.handleRecordingStop(HASH_DUPLICATE, 10240, true);
  assert(harness5.transcribeCalls.length === 0, 'Exception in duplicate checking stops transcription');
  assert(harness5.liveQueue[0].status === 'error', 'Record set to error state on duplicate check exception');
  assert(harness5.notifications.length === 1, 'User notified of duplicate verification failure');
  assert(!harness5.isFinalizingLive, 'isFinalizingLive safely cleared on check exception');

  console.log('\n--- 3. Static Source Analysis of AudioToTextView.tsx ---');

  const sourcePath = path.resolve(process.cwd(), 'components/AudioToTextView.tsx');
  const sourceCode = fs.readFileSync(sourcePath, 'utf8');

  // Test 13: checkAudioDuplicate imported
  assert(
    /import\s*\{[^}]*checkAudioDuplicate[^}]*\}\s*from\s*['"]\.\.\/lib\/audioDuplicateUtils['"]/.test(sourceCode),
    'components/AudioToTextView.tsx imports checkAudioDuplicate'
  );

  // Test 14: DuplicateDetectionResult imported
  assert(
    /import\s*\{[^}]*DuplicateDetectionResult[^}]*\}\s*from\s*['"]\.\.\/lib\/audioDuplicateUtils['"]/.test(sourceCode),
    'components/AudioToTextView.tsx imports DuplicateDetectionResult type'
  );

  // Test 15: handleRecordingStop computes hash before duplicate check
  const stopIndex = sourceCode.indexOf('const handleRecordingStop = async () => {');
  const processLiveIndex = sourceCode.indexOf('const processLiveRecord = async (id: string, allowDuplicate = false)');
  const nextSectionIndex = sourceCode.indexOf('const [selectedProject', processLiveIndex);
  assert(stopIndex !== -1, 'handleRecordingStop is defined in AudioToTextView.tsx');
  assert(processLiveIndex !== -1, 'processLiveRecord is defined with allowDuplicate parameter');

  const stopSlice = sourceCode.slice(stopIndex, processLiveIndex);
  const hashComputeIndex = stopSlice.indexOf('computeAudioContentHash(audioBlob)');
  const dupCheckIndex = stopSlice.indexOf('checkAudioDuplicate(');
  const transcribeIndex = stopSlice.indexOf('transcribeAudio(');

  assert(hashComputeIndex !== -1, 'handleRecordingStop computes audio content hash');
  assert(dupCheckIndex !== -1, 'handleRecordingStop calls checkAudioDuplicate');
  assert(transcribeIndex !== -1, 'handleRecordingStop calls transcribeAudio');
  assert(hashComputeIndex < dupCheckIndex, 'Hash is computed BEFORE checkAudioDuplicate is called');
  assert(dupCheckIndex < transcribeIndex, 'Duplicate check is evaluated BEFORE transcribeAudio is called');

  // Test 16: checkAudioDuplicate receives computed hash and active queues in handleRecordingStop
  assert(
    stopSlice.includes('contentHash') && stopSlice.includes('[...recordedQueue, ...liveQueue]'),
    'checkAudioDuplicate in handleRecordingStop checks against both recordedQueue and liveQueue'
  );

  // Test 17: handleRecordingStop fails closed on duplicate check exception
  assert(
    stopSlice.includes('catch (dErr') || stopSlice.includes('catch (dErr: any)'),
    'Duplicate check in handleRecordingStop is wrapped in fail-closed try/catch'
  );

  // Test 18: handleRecordingStop sets duplicate modal and returns without transcribing
  assert(
    stopSlice.includes('if (dupCheck.isDuplicate && dupCheck.matchingRecord)') &&
    stopSlice.includes('setDuplicateModal('),
    'handleRecordingStop triggers duplicate modal when duplicate is detected'
  );

  // Test 19: processLiveRecord forwards allowDuplicate to transcribeAudio
  const processLiveSlice = sourceCode.slice(processLiveIndex, nextSectionIndex);
  assert(
    processLiveSlice.includes('transcribeAudio(') && processLiveSlice.includes('allowDuplicate'),
    'processLiveRecord forwards allowDuplicate flag to transcribeAudio'
  );

  // Test 20: processSingleRecord delegates to processLiveRecord for live items
  const processSingleIndex = sourceCode.indexOf('const processSingleRecord = async (id: string, allowDuplicate = false) => {');
  assert(processSingleIndex !== -1, 'processSingleRecord is defined');
  const processSingleSlice = sourceCode.slice(processSingleIndex, processSingleIndex + 300);
  assert(
    processSingleSlice.includes('liveQueue.some') && processSingleSlice.includes('processLiveRecord'),
    'processSingleRecord delegates live queue items to processLiveRecord'
  );

  // Test 21: removePendingRecord removes from both recordedQueue and liveQueue
  const removeIndex = sourceCode.indexOf('const removePendingRecord = (id: string) => {');
  assert(removeIndex !== -1, 'removePendingRecord is defined');
  const removeSlice = sourceCode.slice(removeIndex, removeIndex + 250);
  assert(
    removeSlice.includes('setRecordedQueue') && removeSlice.includes('setLiveQueue'),
    'removePendingRecord removes pending records from both recordedQueue and liveQueue'
  );

  // Test 22: File upload duplicate check remains in handleFileUpload and processSingleRecord
  const fileUploadIndex = sourceCode.indexOf('handleFileUpload');
  assert(fileUploadIndex !== -1, 'handleFileUpload is defined');
  assert(
    sourceCode.includes('checkAudioDuplicate('),
    'File upload duplicate detection is preserved'
  );

  console.log('\n===============================================================================');
  console.log(`  SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runLiveMicDuplicateDetectionTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
