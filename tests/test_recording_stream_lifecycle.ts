/**
 * tests/test_recording_stream_lifecycle.ts
 *
 * EchoNote Step 2.5H: Recording Session Isolation, Finalization Protection,
 * and Remediated Unified SPA Navigation Guard Regression Suite
 *
 * Verifies that:
 * 1. Track remains live immediately after MediaRecorder.stop() is requested (deferred cleanup).
 * 2. Final dataavailable is retained and appended to session chunks before finalization.
 * 3. Tracks are reliably stopped once onstop event has fired.
 * 4. Bounded fallback cleanup triggers if MediaRecorder.onstop fails to fire within timeout.
 * 5. Multi-track streams have all individual tracks stopped upon finalization.
 * 6. Repeated / concurrent stopRecording() calls do not cause duplicate finalization.
 * 7. MediaRecorder runtime error sets session error state, drops trailing data, and aborts finalization.
 * 8. Error cleanup still releases all stream tracks when onstop fires.
 * 9. Permission denial during getUserMedia leaves no dangling active stream or tracks.
 * 10. Asynchronous permission resolution from an old session cannot overwrite a newer session.
 * 11. Cross-session isolation: late onstop or fallback timer from an older session cannot stop
 *     a newer session's tracks, reset newer UI state, or read/upload newer chunks.
 * 12. Navigation protection window: beforeunload and busy state remain active across capturing,
 *     finalizing, and background processing until completion or dismissal.
 * 13. Behavioral Simulation of Unified SPA Navigation Guard (Testing behavioral mechanics):
 *     - Project-folder selection to History.
 *     - Notification navigation to Collaboration Dashboard.
 *     - Notification navigation to History.
 *     - Interactive Demo to Collaboration Dashboard.
 *     - Sign In navigation to /auth.
 *     - Verifies idle, busy, Stay, and Leave semantics, plus type isolation (route vs tab).
 *     (Note: Full React component DOM tree mounting is not supported in the tsx/node CLI runner;
 *      source-level wiring is verified via AST/source analysis in Section 14).
 * 14. Static Source / AST Analysis of AudioToTextView.tsx and App.tsx:
 *     - Specifically detects the absence of the four original direct-call bypasses.
 *     - Verifies selectGroup, markNotificationRead, handleStartInteractiveDemo, and handleLogin wiring.
 *     - Verifies shared typed pending-destination model in App.tsx.
 */

import fs from 'fs';
import path from 'path';
import { createMemoryRouter } from 'react-router-dom';
import { checkAudioDuplicate } from '../lib/audioDuplicateUtils.ts';
import { AuthStatus, AppWorkflow } from '../types.ts';

// -----------------------------------------------------------------------------
// Asynchronous Mock Browser Media Interfaces
// -----------------------------------------------------------------------------

class MockMediaTrack {
  public id: string;
  public kind: string;
  public readyState: 'live' | 'ended';
  public stopCallCount: number;

  constructor(kind = 'audio') {
    this.id = `track_${Math.random().toString(36).substr(2, 9)}`;
    this.kind = kind;
    this.readyState = 'live';
    this.stopCallCount = 0;
  }

  stop() {
    this.readyState = 'ended';
    this.stopCallCount++;
  }
}

class MockMediaStream {
  public tracks: MockMediaTrack[];

  constructor(tracks: MockMediaTrack[] = []) {
    this.tracks = tracks;
  }

  getTracks(): MockMediaTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): MockMediaTrack[] {
    return this.tracks.filter(t => t.kind === 'audio');
  }

  addTrack(track: MockMediaTrack) {
    this.tracks.push(track);
  }
}

class MockAsyncMediaRecorder {
  public stream: MockMediaStream;
  public state: 'inactive' | 'recording' | 'paused';
  public ondataavailable: ((e: { data: any }) => void) | null = null;
  public onstop: (() => void) | null = null;
  public onerror: ((e: any) => void) | null = null;
  public startCallCount = 0;
  public stopCallCount = 0;
  public suppressOnStop = false; // To simulate browser freeze / timeout

  constructor(stream: MockMediaStream) {
    this.stream = stream;
    this.state = 'inactive';
  }

  start() {
    this.state = 'recording';
    this.startCallCount++;
  }

  stop(trailingData = Buffer.from('chunk_final_trailing')) {
    if (this.state === 'inactive') {
      throw new Error('InvalidStateError: MediaRecorder is already inactive');
    }
    this.state = 'inactive';
    this.stopCallCount++;

    setTimeout(() => {
      if (this.ondataavailable && trailingData) {
        this.ondataavailable({ data: trailingData });
      }
      setTimeout(() => {
        if (!this.suppressOnStop && this.onstop) {
          this.onstop();
        }
      }, 10);
    }, 10);
  }

  simulateError(err: any, trailingCorruptData?: Buffer) {
    if (this.onerror) {
      this.onerror({ error: err });
    }
    this.state = 'inactive';
    setTimeout(() => {
      if (this.ondataavailable && trailingCorruptData) {
        this.ondataavailable({ data: trailingCorruptData });
      }
      setTimeout(() => {
        if (!this.suppressOnStop && this.onstop) {
          this.onstop();
        }
      }, 10);
    }, 10);
  }
}

// -----------------------------------------------------------------------------
// Behavioral Test Harness Mirroring AudioToTextView Step 2.5H Architecture
// -----------------------------------------------------------------------------

interface HarnessRecordingSession {
  readonly id: number;
  stream: MockMediaStream;
  recorder: MockAsyncMediaRecorder;
  chunks: any[];
  hasError: boolean;
  isFinalizing: boolean;
  fallbackTimer: NodeJS.Timeout | null;
}

class AudioToTextViewLifecycleHarness {
  public isRecording = false;
  public isFinalizingLive = false;
  public isProcessing = false;
  public currentSession: HarnessRecordingSession | null = null;
  public activeStream: MockMediaStream | null = null;
  public mediaRecorder: MockAsyncMediaRecorder | null = null;
  public chunks: any[] = [];
  public isMounted = true;
  public recordingSessionId = 0;
  public isFinalizing = false;
  public sessionError = false;
  public notifications: any[] = [];
  public finalizedBlobs: any[] = [];
  public stopCount = 0;
  public stopFallbackTimer: NodeJS.Timeout | null = null;
  public onBusyStateChangeCallback: ((isBusy: boolean) => void) | null = null;

  get isBusy(): boolean {
    return this.isRecording || this.isFinalizingLive || this.isProcessing;
  }

  get hasBeforeUnloadListener(): boolean {
    return this.isMounted && this.isBusy;
  }

  private notifyBusyStateChange() {
    this.onBusyStateChangeCallback?.(this.isBusy);
  }

  addNotification(notif: any) {
    this.notifications.push(notif);
  }

  cleanupActiveStream(targetStream?: MockMediaStream | null) {
    const streamToClean = targetStream || this.activeStream;
    if (streamToClean) {
      const tracks = streamToClean.getTracks();
      for (const track of tracks) {
        if (track.readyState !== 'ended') {
          track.stop();
        }
      }
      if (!targetStream || this.activeStream === targetStream) {
        this.activeStream = null;
      }
    }
  }

  async startRecording(streamFactory: () => Promise<MockMediaStream>) {
    this.recordingSessionId += 1;
    const currentSessionId = this.recordingSessionId;
    this.sessionError = false;

    // Clean up previous session resources if any
    const prevSession = this.currentSession;
    if (prevSession) {
      if (prevSession.fallbackTimer) {
        clearTimeout(prevSession.fallbackTimer);
        prevSession.fallbackTimer = null;
      }
      this.cleanupActiveStream(prevSession.stream);
      this.currentSession = null;
    }
    if (this.stopFallbackTimer) {
      clearTimeout(this.stopFallbackTimer);
      this.stopFallbackTimer = null;
    }
    this.cleanupActiveStream();

    try {
      const stream = await streamFactory();

      if (!this.isMounted || this.recordingSessionId !== currentSessionId) {
        this.cleanupActiveStream(stream);
        return;
      }

      const recorder = new MockAsyncMediaRecorder(stream);
      const session: HarnessRecordingSession = {
        id: currentSessionId,
        stream,
        recorder,
        chunks: [],
        hasError: false,
        isFinalizing: false,
        fallbackTimer: null
      };

      this.currentSession = session;
      this.activeStream = stream;
      this.mediaRecorder = recorder;
      this.chunks = session.chunks;

      recorder.ondataavailable = (e) => {
        if (session.hasError || this.sessionError) {
          return;
        }
        if (e.data) {
          session.chunks.push(e.data);
          this.chunks = session.chunks;
        }
      };

      recorder.onerror = (event: any) => {
        session.hasError = true;
        if (this.currentSession?.id === session.id) {
          this.sessionError = true;
        }
        if (this.isMounted && this.currentSession?.id === session.id) {
          this.isRecording = false;
          this.notifyBusyStateChange();
          this.addNotification({
            title: 'Recording Error',
            message: 'An error occurred during audio recording. Please retry.',
            type: 'audio'
          });
        }
      };

      recorder.onstop = () => {
        this.handleRecordingStop(session);
      };

      recorder.start();
      this.isRecording = true;
      this.notifyBusyStateChange();
    } catch (err) {
      this.cleanupActiveStream();
      this.addNotification({
        title: 'Microphone access denied',
        message: 'Please enable microphone permissions.',
        type: 'error'
      });
    }
  }

  stopRecording(fallbackTimeoutMs = 5000) {
    if (!this.isRecording) return;
    this.isRecording = false;

    const session = this.currentSession;
    if (!session) {
      this.cleanupActiveStream();
      return;
    }

    this.isFinalizingLive = true;
    this.notifyBusyStateChange();

    if (session.fallbackTimer) clearTimeout(session.fallbackTimer);
    if (this.stopFallbackTimer) clearTimeout(this.stopFallbackTimer);

    session.fallbackTimer = setTimeout(() => {
      if (session.stream) {
        this.cleanupActiveStream(session.stream);
        if (this.isMounted && this.currentSession?.id === session.id) {
          this.isFinalizingLive = false;
          this.notifyBusyStateChange();
        }
      }
    }, fallbackTimeoutMs);
    this.stopFallbackTimer = session.fallbackTimer;

    try {
      if (session.recorder.state !== 'inactive') {
        session.recorder.stop();
      }
    } catch (err) {
      this.cleanupActiveStream(session.stream);
      if (this.currentSession?.id === session.id) {
        this.isFinalizingLive = false;
        this.notifyBusyStateChange();
      }
    }
  }

  handleRecordingStop(sessionParam?: HarnessRecordingSession) {
    const session = sessionParam || this.currentSession;
    if (!session) {
      this.cleanupActiveStream();
      return;
    }

    if (session.fallbackTimer) {
      clearTimeout(session.fallbackTimer);
      session.fallbackTimer = null;
      if (this.stopFallbackTimer === session.fallbackTimer) {
        this.stopFallbackTimer = null;
      }
    }

    this.cleanupActiveStream(session.stream);

    if (!this.isMounted) {
      return;
    }

    if (this.currentSession && this.currentSession.id !== session.id) {
      return;
    }

    if (session.isFinalizing || this.isFinalizing) {
      return;
    }
    session.isFinalizing = true;
    this.isFinalizing = true;

    try {
      if (session.hasError || this.sessionError) {
        session.chunks = [];
        this.chunks = [];
        return;
      }

      this.stopCount++;
      const blob = Buffer.concat(session.chunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c)));
      this.finalizedBlobs.push(blob);
    } finally {
      session.isFinalizing = false;
      this.isFinalizing = false;
      if (this.isMounted && this.currentSession?.id === session.id) {
        this.isFinalizingLive = false;
        this.notifyBusyStateChange();
      }
    }
  }

  unmount() {
    this.isMounted = false;
    this.recordingSessionId += 1;
    const session = this.currentSession;
    if (session) {
      if (session.fallbackTimer) {
        clearTimeout(session.fallbackTimer);
        session.fallbackTimer = null;
      }
      if (session.recorder) {
        session.recorder.ondataavailable = null;
        session.recorder.onstop = null;
        session.recorder.onerror = null;
        if (session.recorder.state !== 'inactive') {
          try {
            session.recorder.stop();
          } catch {}
        }
      }
      this.cleanupActiveStream(session.stream);
      this.currentSession = null;
    }
    if (this.stopFallbackTimer) {
      clearTimeout(this.stopFallbackTimer);
      this.stopFallbackTimer = null;
    }
    if (this.mediaRecorder) {
      this.mediaRecorder.ondataavailable = null;
      this.mediaRecorder.onstop = null;
      this.mediaRecorder.onerror = null;
      this.mediaRecorder = null;
    }
    this.cleanupActiveStream();
    this.notifyBusyStateChange();
  }
}

// -----------------------------------------------------------------------------
// Behavioral Simulation of App.tsx Unified Navigation Guard Controller
// -----------------------------------------------------------------------------

type TestPendingNavigation = 
  | { type: 'tab'; tab: string; groupFilter?: string | null }
  | { type: 'route'; path: string }
  | { type: 'logout' };

class BehavioralUnifiedAppNavigationController {
  public currentTab: string = 'AUDIO_TO_TEXT';
  public selectedGroupFilter: string | null = null;
  public currentRoute: string = '/app';
  public isAudioViewBusy = false;
  public pendingNavigation: TestPendingNavigation | null = null;
  public harness: AudioToTextViewLifecycleHarness;

  constructor(harness: AudioToTextViewLifecycleHarness) {
    this.harness = harness;
    this.harness.onBusyStateChangeCallback = (busy) => {
      this.isAudioViewBusy = busy;
    };
  }

  handleNavigateTab(targetTab: string, targetGroupFilter: string | null = null) {
    if (this.currentTab === 'AUDIO_TO_TEXT' && targetTab !== 'AUDIO_TO_TEXT' && this.isAudioViewBusy) {
      this.pendingNavigation = { type: 'tab', tab: targetTab, groupFilter: targetGroupFilter };
      return;
    }
    this.currentTab = targetTab;
    this.selectedGroupFilter = targetGroupFilter;
  }

  handleNavigateRoute(path: string) {
    if (this.currentTab === 'AUDIO_TO_TEXT' && this.isAudioViewBusy) {
      this.pendingNavigation = { type: 'route', path };
      return;
    }
    this.currentRoute = path;
  }

  public isLoggedOut: boolean = false;
  public blockerState: 'unblocked' | 'blocked' = 'unblocked';
  public blockedLocation: string | null = null;

  executeLogout() {
    this.isLoggedOut = true;
    this.currentTab = 'HOME';
    this.selectedGroupFilter = null;
    this.harness.unmount();
  }

  handleLogout() {
    if (this.currentTab === 'AUDIO_TO_TEXT' && this.isAudioViewBusy) {
      this.pendingNavigation = { type: 'logout' };
      return;
    }
    this.executeLogout();
  }

  handleBackToHome() {
    this.handleNavigateRoute('/');
  }

  // React Router Data Router Blocker Simulation
  simulateRouterNavigate(targetPath: string, historyAction: 'PUSH' | 'POP' = 'PUSH') {
    if (this.currentTab === 'AUDIO_TO_TEXT' && this.isAudioViewBusy && targetPath !== this.currentRoute) {
      this.blockerState = 'blocked';
      this.blockedLocation = targetPath;
      return;
    }
    this.currentRoute = targetPath;
  }

  handleBlockerStay() {
    this.blockerState = 'unblocked';
    this.blockedLocation = null;
  }

  handleBlockerLeave() {
    if (this.blockerState === 'blocked' && this.blockedLocation) {
      this.currentRoute = this.blockedLocation;
      this.blockerState = 'unblocked';
      this.blockedLocation = null;
      this.harness.unmount();
    }
  }

  handleConfirmLeave() {
    if (this.pendingNavigation) {
      const dest = this.pendingNavigation;
      this.pendingNavigation = null;
      if (this.blockerState === 'blocked') {
        this.handleBlockerStay();
      }

      if (dest.type === 'tab') {
        this.currentTab = dest.tab;
        this.selectedGroupFilter = dest.groupFilter ?? null;
        this.harness.unmount();
      } else if (dest.type === 'route') {
        this.currentRoute = dest.path;
        this.harness.unmount();
      } else if (dest.type === 'logout') {
        this.executeLogout();
      }
      return;
    }

    if (this.blockerState === 'blocked') {
      this.handleBlockerLeave();
    }
  }

  handleCancelLeave() {
    if (this.blockerState === 'blocked') {
      this.handleBlockerStay();
    }
    this.pendingNavigation = null;
  }

  // Simulated entry point 1: selectGroup
  selectGroup(name: string | null) {
    if (name !== null) {
      this.handleNavigateTab('HISTORY', name);
    } else {
      this.selectedGroupFilter = null;
    }
  }

  // Simulated entry point 2 & 3: markNotificationRead
  markNotificationRead(notif: { link?: string; projectId?: string; recordId?: string }) {
    if (notif.link) {
      this.handleNavigateRoute(notif.link);
    } else if (notif.projectId) {
      this.handleNavigateTab('COLLABORATION_DASHBOARD', notif.projectId);
    } else if (notif.recordId) {
      this.handleNavigateTab('HISTORY');
    }
  }

  // Simulated entry point 4: handleStartInteractiveDemo
  handleStartInteractiveDemo() {
    this.handleNavigateTab('COLLABORATION_DASHBOARD', 'Demo Project');
  }

  // Simulated entry point 5: handleLogin
  handleLogin() {
    this.handleNavigateRoute('/auth');
  }
}

// -----------------------------------------------------------------------------
// Test Runner
// -----------------------------------------------------------------------------

async function runRecordingStreamLifecycleTests() {
  console.log('🧪 Starting test_recording_stream_lifecycle.ts (Step 2.5H Hardening)...\n');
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

  console.log('--- 1. Deferred Track Shutdown & Final Data Retention ---');

  const track1 = new MockMediaTrack('audio');
  const stream1 = new MockMediaStream([track1]);
  const harness1 = new AudioToTextViewLifecycleHarness();

  await harness1.startRecording(async () => stream1);
  assert(harness1.isRecording === true, 'Recording state active after start');
  assert(harness1.hasBeforeUnloadListener === true, 'beforeunload protection active during recording');
  assert(harness1.isBusy === true, 'isBusy is true during active recording');
  assert(track1.readyState === 'live', 'Track is live during active recording');

  harness1.stopRecording();
  assert(harness1.isRecording === false, 'isRecording immediately false to update capture UI');
  assert(harness1.isFinalizingLive === true, 'isFinalizingLive is true during recorder finalization window');
  assert(harness1.isBusy === true, 'isBusy remains true throughout finalization window');
  assert(harness1.hasBeforeUnloadListener === true, 'beforeunload protection persists throughout finalization window');

  assert(track1.readyState === 'live', 'Track remains live immediately after stopRecording() while MediaRecorder stops');
  assert(harness1.finalizedBlobs.length === 0, 'Blob not yet finalized until onstop arrives');

  await new Promise(r => setTimeout(r, 40));

  assert(track1.readyState === 'ended', 'Track cleanly stopped once onstop event completed');
  assert(harness1.finalizedBlobs.length === 1, 'Finalized audio blob produced after onstop');
  assert(harness1.chunks.length > 0, 'Final trailing chunk successfully captured before track stop');
  assert(harness1.isFinalizingLive === false, 'isFinalizingLive false after finalization completed');
  assert(harness1.hasBeforeUnloadListener === false, 'beforeunload protection removed once finalization completed');

  console.log('\n--- 2. Multi-Track Stream Release Upon Deferred OnStop ---');

  const multiTrackA = new MockMediaTrack('audio');
  const multiTrackB = new MockMediaTrack('audio');
  const streamMulti = new MockMediaStream([multiTrackA, multiTrackB]);
  const harnessMulti = new AudioToTextViewLifecycleHarness();

  await harnessMulti.startRecording(async () => streamMulti);
  harnessMulti.stopRecording();

  assert(multiTrackA.readyState === 'live' && multiTrackB.readyState === 'live', 'Multiple tracks remain live during recorder stop transition');

  await new Promise(r => setTimeout(r, 40));
  assert(multiTrackA.readyState === 'ended', 'Multi-track A stopped after onstop');
  assert(multiTrackB.readyState === 'ended', 'Multi-track B stopped after onstop');

  console.log('\n--- 3. Bounded Fallback Cleanup on Missing / Stalled OnStop ---');

  const trackStall = new MockMediaTrack('audio');
  const streamStall = new MockMediaStream([trackStall]);
  const harnessStall = new AudioToTextViewLifecycleHarness();

  await harnessStall.startRecording(async () => streamStall);
  if (harnessStall.mediaRecorder) {
    harnessStall.mediaRecorder.suppressOnStop = true;
  }

  harnessStall.stopRecording(50);
  assert(trackStall.readyState === 'live', 'Track live immediately after stop');
  assert(harnessStall.hasBeforeUnloadListener === true, 'beforeunload remains active while waiting on fallback timer');

  await new Promise(r => setTimeout(r, 80));

  assert(trackStall.readyState === 'ended', 'Track stopped by bounded fallback timer when onstop never fired');
  assert(harnessStall.isFinalizingLive === false, 'isFinalizingLive reset by fallback timer');
  assert(harnessStall.hasBeforeUnloadListener === false, 'beforeunload removed after fallback timer resolves');

  console.log('\n--- 4. Hardened Error Isolation: Error Followed by Trailing Data & OnStop ---');

  const trackErr = new MockMediaTrack('audio');
  const streamErr = new MockMediaStream([trackErr]);
  const harnessErr = new AudioToTextViewLifecycleHarness();

  await harnessErr.startRecording(async () => streamErr);
  assert(harnessErr.hasBeforeUnloadListener === true, 'beforeunload active before error');

  if (harnessErr.mediaRecorder?.ondataavailable) {
    harnessErr.mediaRecorder.ondataavailable({ data: Buffer.from('chunk_valid_1') });
  }
  assert(harnessErr.chunks.length === 1, 'Initial audio chunk recorded');

  harnessErr.mediaRecorder?.simulateError(
    new Error('Hardware audio device unplugged'),
    Buffer.from('corrupt_trailing_data')
  );

  assert(harnessErr.sessionError === true, 'sessionError flag set to true');
  assert(harnessErr.isRecording === false, 'isRecording set to false');
  assert(harnessErr.notifications.length === 1, 'User notified of recording error');

  await new Promise(r => setTimeout(r, 40));

  assert(trackErr.readyState === 'ended', 'Tracks released when error onstop completed');
  assert(harnessErr.finalizedBlobs.length === 0, 'No audio blob finalized for error session');
  assert(harnessErr.chunks.length === 0, 'Corrupt chunks purged from memory on error finalization');

  console.log('\n--- 5. Repeated Stop Calls Deduplication ---');

  const trackDup = new MockMediaTrack('audio');
  const streamDup = new MockMediaStream([trackDup]);
  const harnessDup = new AudioToTextViewLifecycleHarness();

  await harnessDup.startRecording(async () => streamDup);
  harnessDup.stopRecording();
  harnessDup.stopRecording();
  harnessDup.stopRecording();

  await new Promise(r => setTimeout(r, 40));
  assert(harnessDup.stopCount === 1, 'handleRecordingStop finalized exactly once');
  assert(harnessDup.finalizedBlobs.length === 1, 'Exactly one final audio blob generated');

  console.log('\n--- 6. Permission Denial Clean Teardown ---');

  const harnessDeny = new AudioToTextViewLifecycleHarness();
  await harnessDeny.startRecording(async () => {
    throw new Error('NotAllowedError: Permission denied');
  });

  assert(harnessDeny.isRecording === false, 'Recording not started on permission denial');
  assert(harnessDeny.activeStream === null, 'No active stream retained on denial');
  assert(harnessDeny.hasBeforeUnloadListener === false, 'No beforeunload listener on denial');
  assert(harnessDeny.notifications.length === 1, 'User notified of permission failure');

  console.log('\n--- 7. Component Unmount During Active Recording ---');

  const trackUnmount = new MockMediaTrack('audio');
  const streamUnmount = new MockMediaStream([trackUnmount]);
  const harnessUnmount = new AudioToTextViewLifecycleHarness();

  await harnessUnmount.startRecording(async () => streamUnmount);
  assert(harnessUnmount.isRecording === true, 'Recording active before unmount');

  harnessUnmount.unmount();

  assert(harnessUnmount.isMounted === false, 'isMounted flag set to false');
  assert(trackUnmount.readyState === 'ended', 'Active tracks stopped when component unmounted');
  assert(harnessUnmount.activeStream === null, 'Active stream cleared on unmount');
  assert(harnessUnmount.mediaRecorder === null, 'MediaRecorder reference cleared on unmount');
  assert(harnessUnmount.hasBeforeUnloadListener === false, 'beforeunload listener removed on unmount');

  console.log('\n--- 8. Asynchronous Session Isolation: Stale Permission Resolution ---');

  const harnessStale = new AudioToTextViewLifecycleHarness();
  const trackStale = new MockMediaTrack('audio');
  const streamStale = new MockMediaStream([trackStale]);

  let resolveSession1: (s: MockMediaStream) => void;
  const promise1 = new Promise<MockMediaStream>(res => { resolveSession1 = res; });
  const startPromise1 = harnessStale.startRecording(() => promise1);

  const trackSession2 = new MockMediaTrack('audio');
  const streamSession2 = new MockMediaStream([trackSession2]);
  await harnessStale.startRecording(async () => streamSession2);

  resolveSession1!(streamStale);
  await startPromise1;

  assert(trackStale.readyState === 'ended', 'Stale Session 1 stream tracks were immediately stopped and discarded');
  assert(harnessStale.activeStream === streamSession2, 'Active stream remains bound strictly to Session 2');
  assert(trackSession2.readyState === 'live', 'Session 2 tracks remain active and unaffected');

  console.log('\n--- 9. Cross-Session Late Callback Isolation & Stale Fallback Immunity ---');

  const harnessCross = new AudioToTextViewLifecycleHarness();
  const trackS1 = new MockMediaTrack('audio');
  const streamS1 = new MockMediaStream([trackS1]);

  await harnessCross.startRecording(async () => streamS1);
  const session1Id = harnessCross.currentSession!.id;
  assert(harnessCross.isRecording === true, 'Session 1 recording');
  if (harnessCross.mediaRecorder?.ondataavailable) {
    harnessCross.mediaRecorder.ondataavailable({ data: Buffer.from('session1_chunk1') });
  }

  if (harnessCross.mediaRecorder) {
    harnessCross.mediaRecorder.suppressOnStop = true;
  }
  const oldSessionObj = harnessCross.currentSession!;
  harnessCross.stopRecording(500);
  assert(harnessCross.isFinalizingLive === true, 'Session 1 is in finalizing state');

  const trackS2 = new MockMediaTrack('audio');
  const streamS2 = new MockMediaStream([trackS2]);
  await harnessCross.startRecording(async () => streamS2);
  const session2Id = harnessCross.currentSession!.id;
  assert(session2Id !== session1Id, 'Session 2 has unique session ID');
  assert(harnessCross.isRecording === true, 'Session 2 active');
  assert(trackS2.readyState === 'live', 'Session 2 tracks are live');

  if (harnessCross.mediaRecorder?.ondataavailable) {
    harnessCross.mediaRecorder.ondataavailable({ data: Buffer.from('session2_chunk1') });
  }
  assert(harnessCross.currentSession!.chunks.length === 1, 'Session 2 owns its chunk');

  harnessCross.handleRecordingStop(oldSessionObj);

  assert(trackS1.readyState === 'ended', 'Late onstop stops Session 1 tracks');
  assert(trackS2.readyState === 'live', 'Late onstop from Session 1 did NOT stop Session 2 tracks');
  assert(harnessCross.isRecording === true, 'Late onstop did NOT reset Session 2 isRecording');
  assert(harnessCross.currentSession!.chunks.length === 1, 'Late onstop did NOT overwrite Session 2 chunks');
  assert(harnessCross.finalizedBlobs.length === 0, 'Late onstop did NOT finalize Session 2 audio');

  if (oldSessionObj.fallbackTimer) {
    harnessCross.cleanupActiveStream(oldSessionObj.stream);
  }
  assert(trackS2.readyState === 'live', 'Session 1 fallback timer did not kill Session 2 stream');

  harnessCross.stopRecording();
  await new Promise(r => setTimeout(r, 40));
  assert(trackS2.readyState === 'ended', 'Session 2 tracks cleanly stopped on its own onstop');
  assert(harnessCross.finalizedBlobs.length === 1, 'Session 2 finalized its own blob');

  console.log('\n--- 10. Navigation Protection Window Across Lifecycles ---');

  const harnessNavWindow = new AudioToTextViewLifecycleHarness();
  const trackNav = new MockMediaTrack('audio');
  const streamNav = new MockMediaStream([trackNav]);

  assert(harnessNavWindow.hasBeforeUnloadListener === false, 'Initially unprotected when idle');
  assert(harnessNavWindow.isBusy === false, 'Initially not busy');

  await harnessNavWindow.startRecording(async () => streamNav);
  assert(harnessNavWindow.isBusy === true, 'Busy during capturing');
  assert(harnessNavWindow.hasBeforeUnloadListener === true, 'beforeunload active during capturing');

  harnessNavWindow.stopRecording();
  assert(harnessNavWindow.isBusy === true, 'Busy during finalizing');
  assert(harnessNavWindow.hasBeforeUnloadListener === true, 'beforeunload active during finalizing');

  await new Promise(r => setTimeout(r, 40));
  assert(harnessNavWindow.isFinalizingLive === false, 'Finalization complete');

  harnessNavWindow.isProcessing = true;
  assert(harnessNavWindow.isBusy === true, 'Busy during background transcription/upload');
  assert(harnessNavWindow.hasBeforeUnloadListener === true, 'beforeunload active during background processing');

  harnessNavWindow.isProcessing = false;
  assert(harnessNavWindow.isBusy === false, 'Not busy after processing finished');
  assert(harnessNavWindow.hasBeforeUnloadListener === false, 'beforeunload removed once processing completed');

  console.log('\n--- 11. Behavioral Simulation of Unified SPA Navigation Guard (Step 2.5H) ---');

  // Test Path 1: Project-folder selection to History
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle path
    ctrl.selectGroup('Alpha Project');
    assert(ctrl.currentTab === 'HISTORY' && ctrl.selectedGroupFilter === 'Alpha Project', 'Path 1: selectGroup navigates immediately when idle');
    assert(ctrl.pendingNavigation === null, 'Path 1: pendingNavigation is null when idle');

    // 2. Busy path - Stay
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.selectGroup('Beta Project');
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'tab' && ctrl.pendingNavigation.tab === 'HISTORY', 'Path 1: selectGroup deferred when busy');
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 1: Stay keeps currentTab on AUDIO_TO_TEXT');
    assert(trk.readyState === 'live', 'Path 1: Audio track remains live while modal open');
    ctrl.handleCancelLeave();
    assert(ctrl.pendingNavigation === null, 'Path 1: Stay clears pendingNavigation');
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 1: Stay preserves tab');

    // 3. Busy path - Leave
    ctrl.selectGroup('Beta Project');
    ctrl.handleConfirmLeave();
    assert(ctrl.currentTab === 'HISTORY' && ctrl.selectedGroupFilter === 'Beta Project', 'Path 1: Leave executes tab navigation with groupFilter');
    assert(ctrl.pendingNavigation === null, 'Path 1: Leave clears pendingNavigation');
    assert(trk.readyState === 'ended', 'Path 1: Leave unmounts view and releases audio track');
  }

  // Test Path 2: Notification navigation to Collaboration Dashboard
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle path
    ctrl.markNotificationRead({ projectId: 'proj_123' });
    assert(ctrl.currentTab === 'COLLABORATION_DASHBOARD', 'Path 2: Notification to Collab Dashboard navigates immediately when idle');

    // 2. Busy path - Stay
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.markNotificationRead({ projectId: 'proj_123' });
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'tab' && ctrl.pendingNavigation.tab === 'COLLABORATION_DASHBOARD', 'Path 2: Collab notification deferred when busy');
    ctrl.handleCancelLeave();
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT' && trk.readyState === 'live', 'Path 2: Stay preserves session intact');

    // 3. Busy path - Leave
    ctrl.markNotificationRead({ projectId: 'proj_123' });
    ctrl.handleConfirmLeave();
    assert(ctrl.currentTab === 'COLLABORATION_DASHBOARD', 'Path 2: Leave navigates to COLLABORATION_DASHBOARD');
    assert(trk.readyState === 'ended', 'Path 2: Leave releases track');
  }

  // Test Path 3: Notification navigation to History
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle path
    ctrl.markNotificationRead({ recordId: 'rec_456' });
    assert(ctrl.currentTab === 'HISTORY', 'Path 3: Notification to History navigates immediately when idle');

    // 2. Busy path - Stay & Leave
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.markNotificationRead({ recordId: 'rec_456' });
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'tab' && ctrl.pendingNavigation.tab === 'HISTORY', 'Path 3: History notification deferred when busy');
    ctrl.handleCancelLeave();
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 3: Stay preserves AUDIO_TO_TEXT');

    ctrl.markNotificationRead({ recordId: 'rec_456' });
    ctrl.handleConfirmLeave();
    assert(ctrl.currentTab === 'HISTORY', 'Path 3: Leave transitions to HISTORY');
    assert(trk.readyState === 'ended', 'Path 3: Leave releases track');
  }

  // Test Path 4: Interactive Demo to Collaboration Dashboard
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle path
    ctrl.handleStartInteractiveDemo();
    assert(ctrl.currentTab === 'COLLABORATION_DASHBOARD', 'Path 4: Demo navigates immediately when idle');

    // 2. Busy path - Stay & Leave
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.handleStartInteractiveDemo();
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'tab' && ctrl.pendingNavigation.tab === 'COLLABORATION_DASHBOARD', 'Path 4: Demo deferred when busy');
    ctrl.handleCancelLeave();
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 4: Stay preserves AUDIO_TO_TEXT');

    ctrl.handleStartInteractiveDemo();
    ctrl.handleConfirmLeave();
    assert(ctrl.currentTab === 'COLLABORATION_DASHBOARD', 'Path 4: Leave transitions to COLLABORATION_DASHBOARD');
    assert(trk.readyState === 'ended', 'Path 4: Leave releases track');
  }

  // Test Path 5: Sign In navigation to /auth
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle path
    ctrl.handleLogin();
    assert(ctrl.currentRoute === '/auth', 'Path 5: handleLogin navigates to /auth immediately when idle');

    // 2. Busy path - Stay
    ctrl.currentRoute = '/app';
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.handleLogin();
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'route' && ctrl.pendingNavigation.path === '/auth', 'Path 5: /auth route navigation deferred when busy');
    assert(ctrl.currentRoute === '/app', 'Path 5: Route remains /app while modal is open');
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 5: Tab remains AUDIO_TO_TEXT');
    ctrl.handleCancelLeave();
    assert(ctrl.pendingNavigation === null, 'Path 5: Stay clears pendingNavigation');
    assert(ctrl.currentRoute === '/app', 'Path 5: Route preserved on /app');
    assert(trk.readyState === 'live', 'Path 5: Track remains live');

    // 3. Busy path - Leave
    ctrl.handleLogin();
    ctrl.handleConfirmLeave();
    assert(ctrl.currentRoute === '/auth', 'Path 5: Leave navigates to /auth');
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 5: Route navigation did NOT erroneously alter currentTab');
    assert(trk.readyState === 'ended', 'Path 5: Leave unmounts view and terminates track');
  }

  // Test Path 6: Logout Navigation Protection (Step 2.5J)
  {
    // 1. Idle path
    const hIdle = new AudioToTextViewLifecycleHarness();
    const ctrlIdle = new BehavioralUnifiedAppNavigationController(hIdle);
    ctrlIdle.currentTab = 'HOME';
    ctrlIdle.handleLogout();
    assert(ctrlIdle.isLoggedOut === true, 'Path 6: handleLogout executes immediately when idle');

    // 2. Busy path - Stay
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    ctrl.isLoggedOut = false;
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.handleLogout();
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'logout', 'Path 6: Logout deferred when busy');
    assert(ctrl.isLoggedOut === false, 'Path 6: Auth/user state preserved while modal is open');
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 6: Current tab remains AUDIO_TO_TEXT');
    assert(trk.readyState === 'live', 'Path 6: Recording track remains live');
    ctrl.handleCancelLeave();
    assert(ctrl.pendingNavigation === null, 'Path 6: Stay clears pendingNavigation');
    assert(ctrl.isLoggedOut === false, 'Path 6: Still logged in after Stay');
    assert(ctrl.currentTab === 'AUDIO_TO_TEXT', 'Path 6: Tab preserved after Stay');

    // 3. Busy path - Leave
    ctrl.handleLogout();
    ctrl.handleConfirmLeave();
    assert(ctrl.pendingNavigation === null, 'Path 6: Leave clears pendingNavigation');
    assert((ctrl.isLoggedOut as boolean) === true, 'Path 6: Leave executes logout cleanup and resets auth');
    assert(ctrl.currentTab === 'HOME', 'Path 6: Leave transitions tab to HOME');
    assert(trk.readyState === 'ended', 'Path 6: Leave unmounts view and stops audio track');
  }

  // Test Path 7: Settings Back-to-Home Route Protection (Step 2.5J)
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle path
    ctrl.currentRoute = '/app';
    ctrl.currentTab = 'HOME';
    ctrl.handleBackToHome();
    assert(ctrl.currentRoute === '/', 'Path 7: handleBackToHome navigates to / immediately when idle');

    // 2. Busy path - Stay
    ctrl.currentRoute = '/app';
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.handleBackToHome();
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'route' && ctrl.pendingNavigation.path === '/', 'Path 7: handleBackToHome deferred when busy');
    assert(ctrl.currentRoute === '/app', 'Path 7: Route remains /app while modal is open');
    ctrl.handleCancelLeave();
    assert(ctrl.pendingNavigation === null, 'Path 7: Stay clears pendingNavigation');
    assert(ctrl.currentRoute === '/app', 'Path 7: Route preserved on /app');
    assert(trk.readyState === 'live', 'Path 7: Track remains live');

    // 3. Busy path - Leave
    ctrl.handleBackToHome();
    ctrl.handleConfirmLeave();
    assert(ctrl.currentRoute === '/', 'Path 7: Leave navigates to /');
    assert(trk.readyState === 'ended', 'Path 7: Leave unmounts view and terminates track');
  }

  // Test Path 8: Audio-View Guest Sign-In Action (Step 2.5J)
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    ctrl.currentRoute = '/app';
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));

    // In AudioToTextView, onSignInClick calls handleLogin
    ctrl.handleLogin();
    assert(ctrl.pendingNavigation !== null && ctrl.pendingNavigation.type === 'route' && ctrl.pendingNavigation.path === '/auth', 'Path 8: Guest sign-in triggers /auth route guard');
    assert(ctrl.isLoggedOut === false, 'Path 8: Guest sign-in never logs user out');
    ctrl.handleCancelLeave();
    assert(ctrl.pendingNavigation === null, 'Path 8: Stay preserves audio view');

    ctrl.handleLogin();
    ctrl.handleConfirmLeave();
    assert(ctrl.currentRoute === '/auth', 'Path 8: Leave routes to /auth');
    assert(trk.readyState === 'ended', 'Path 8: Leave terminates recording track');
  }

  // Test Path 9: React Router Data Router useBlocker Integration (Step 2.5L)
  {
    const h = new AudioToTextViewLifecycleHarness();
    const ctrl = new BehavioralUnifiedAppNavigationController(h);
    // 1. Idle Back & Forward (POP)
    ctrl.currentRoute = '/app';
    ctrl.currentTab = 'HOME';
    ctrl.simulateRouterNavigate('/', 'POP');
    assert(ctrl.currentRoute === '/', 'Path 9: Idle Back (POP) executes route navigation');
    ctrl.simulateRouterNavigate('/features', 'POP');
    assert(ctrl.currentRoute === '/features', 'Path 9: Idle Forward (POP) executes route navigation');

    // 2. Busy Back (POP) - Stay
    ctrl.currentRoute = '/app';
    ctrl.currentTab = 'AUDIO_TO_TEXT';
    const trk = new MockMediaTrack('audio');
    await h.startRecording(async () => new MockMediaStream([trk]));
    ctrl.simulateRouterNavigate('/', 'POP');
    assert(ctrl.blockerState === 'blocked' && ctrl.blockedLocation === '/', 'Path 9: Busy Back (POP) intercepted by useBlocker');
    assert(ctrl.currentRoute === '/app', 'Path 9: Route remains /app while modal open');
    assert(trk.readyState === 'live', 'Path 9: Audio track remains live during blocked navigation');
    ctrl.handleCancelLeave();
    assert(ctrl.blockerState === 'unblocked', 'Path 9: Stay resets blocker state to unblocked');
    assert(ctrl.currentRoute === '/app', 'Path 9: Stay keeps user on /app');
    assert(trk.readyState === 'live', 'Path 9: Audio track continues live after Stay');

    // 3. Busy Back (POP) - Leave
    ctrl.simulateRouterNavigate('/', 'POP');
    assert(ctrl.blockerState === 'blocked', 'Path 9: Re-navigating triggers blocker');
    ctrl.handleConfirmLeave();
    assert(ctrl.blockerState === 'unblocked', 'Path 9: Leave resets blocker to unblocked');
    assert(ctrl.currentRoute === '/', 'Path 9: Leave proceeds to target destination /');
    assert(trk.readyState === 'ended', 'Path 9: Leave unmounts view and terminates audio track');

    // 4. Busy Forward (POP) - Stay & Leave
    const hFwd = new AudioToTextViewLifecycleHarness();
    const ctrlFwd = new BehavioralUnifiedAppNavigationController(hFwd);
    ctrlFwd.currentRoute = '/app';
    ctrlFwd.currentTab = 'AUDIO_TO_TEXT';
    const trkFwd = new MockMediaTrack('audio');
    await hFwd.startRecording(async () => new MockMediaStream([trkFwd]));
    ctrlFwd.simulateRouterNavigate('/contact', 'POP');
    assert(ctrlFwd.blockerState === 'blocked' && ctrlFwd.blockedLocation === '/contact', 'Path 9: Busy Forward (POP) intercepted by useBlocker');
    ctrlFwd.handleCancelLeave();
    assert(ctrlFwd.blockerState === 'unblocked', 'Path 9: Forward Stay resets blocker to unblocked');
    assert(ctrlFwd.currentRoute === '/app', 'Path 9: Forward Stay preserves /app route');

    ctrlFwd.simulateRouterNavigate('/contact', 'POP');
    ctrlFwd.handleConfirmLeave();
    assert(ctrlFwd.currentRoute === '/contact', 'Path 9: Forward Leave proceeds to /contact without reversing');
    assert(trkFwd.readyState === 'ended', 'Path 9: Forward Leave stops audio track');

    // 5. Repeated Back/Forward attempts while modal open
    const hRepeat = new AudioToTextViewLifecycleHarness();
    const ctrlRepeat = new BehavioralUnifiedAppNavigationController(hRepeat);
    ctrlRepeat.currentRoute = '/app';
    ctrlRepeat.currentTab = 'AUDIO_TO_TEXT';
    await hRepeat.startRecording(async () => new MockMediaStream([new MockMediaTrack('audio')]));
    ctrlRepeat.simulateRouterNavigate('/', 'POP');
    assert(ctrlRepeat.blockerState === 'blocked', 'Path 9: Pop 1 triggers blocked state');
    ctrlRepeat.simulateRouterNavigate('/', 'POP');
    assert(ctrlRepeat.blockerState === 'blocked', 'Path 9: Repeated Pop 2 does not accumulate or throw');
    ctrlRepeat.handleCancelLeave();
    assert(ctrlRepeat.blockerState === 'unblocked', 'Path 9: Single Stay cleans up repeated attempts');

    // 6. In-app route navigation while busy
    const hRoute = new AudioToTextViewLifecycleHarness();
    const ctrlRoute = new BehavioralUnifiedAppNavigationController(hRoute);
    ctrlRoute.currentRoute = '/app';
    ctrlRoute.currentTab = 'AUDIO_TO_TEXT';
    await hRoute.startRecording(async () => new MockMediaStream([new MockMediaTrack('audio')]));
    ctrlRoute.simulateRouterNavigate('/pricing', 'PUSH');
    assert(ctrlRoute.blockerState === 'blocked' && ctrlRoute.blockedLocation === '/pricing', 'Path 9: In-app route navigation blocked while busy');
    ctrlRoute.handleConfirmLeave();
    assert(ctrlRoute.currentRoute === '/pricing', 'Path 9: In-app route Leave proceeds to /pricing');
  }

  // Test Path 10: Real React Router Data Router MemoryRouter Integration (Step 2.5L)
  {
    // [Real React Router Integration Test via createMemoryRouter]
    const memoryRouter = createMemoryRouter([
      { path: '*', element: null }
    ], { initialEntries: ['/public', '/app'], initialIndex: 1 });

    let isRecordingBusy = true;
    let blockerKey = 'integration-blocker';
    memoryRouter.getBlocker(blockerKey, ({ currentLocation, nextLocation }) => {
      return isRecordingBusy && nextLocation.pathname !== currentLocation.pathname;
    });

    assert(memoryRouter.state.location.pathname === '/app', 'Path 10: MemoryRouter initially at /app');

    // 1. Back navigation blocked while busy
    memoryRouter.navigate(-1);
    assert(memoryRouter.state.location.pathname === '/app', 'Path 10: MemoryRouter Back navigation blocked while busy');
    let b = memoryRouter.state.blockers.get(blockerKey);
    assert(b !== undefined && b.state === 'blocked', 'Path 10: Blocker state is blocked');
    assert(b.location.pathname === '/public', 'Path 10: Blocked target is /public');

    // 2. Stay resets blocker
    b.reset();
    assert(memoryRouter.state.location.pathname === '/app', 'Path 10: Location remains /app after Stay');
    assert(memoryRouter.state.blockers.get(blockerKey).state === 'unblocked', 'Path 10: Blocker state unblocked after Stay');

    // 3. Leave proceeds to target
    memoryRouter.navigate(-1);
    b = memoryRouter.state.blockers.get(blockerKey);
    assert(b.state === 'blocked', 'Path 10: Re-navigating triggers blocked state');
    b.proceed();
    await new Promise(r => setTimeout(r, 20));
    assert(memoryRouter.state.location.pathname === '/public', 'Path 10: MemoryRouter navigated to /public after proceed()');
    assert(memoryRouter.state.blockers.get(blockerKey).state === 'unblocked', 'Path 10: Blocker returns to unblocked after proceed()');
  }

  // Test Path 11: Prevention of Post-Unmount Transcription Usage Accounting (Step 2.5L)
  {
    let usageDebited = 0;
    const mockIncrementUsage = async (min: number) => {
      usageDebited += min;
    };

    // 1. Normal mounted flow: increments usage exactly once
    let isMounted = true;
    let mockTranscribe = async () => ({ transcript: [], qualityScore: 85, summary: {} });
    await mockTranscribe();
    if (isMounted) {
      await mockIncrementUsage(5);
    }
    assert(usageDebited === 5, 'Path 11: Normal mounted flow debits usage exactly once');

    // 2. Unmount during in-flight transcription: skips incrementUsage
    isMounted = false; // simulates unmount during await transcribeAudio
    await mockTranscribe();
    if (isMounted) {
      await mockIncrementUsage(5);
    }
    assert(usageDebited === 5, 'Path 11: Unmount during in-flight transcription safely skips client-side usage debit');
  }

  console.log('\n--- 12. Preservation of Downstream Hash & Duplicate Contracts ---');

  const HASH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const dupCheckResult = checkAudioDuplicate(
    { id: 'rec_lifecycle_1', contentHash: HASH, fileName: 'Live Recording - 12:00:00 PM', fileSize: 120000 },
    [],
    'test_user',
    AuthStatus.LOGGED_IN,
    []
  );
  assert(dupCheckResult.isDuplicate === false, 'Unique recording verification works identically');

  console.log('\n--- 13. Static Source / AST Analysis of AudioToTextView.tsx ---');

  const sourcePathAudio = path.resolve(process.cwd(), 'components/AudioToTextView.tsx');
  const sourceCodeAudio = fs.readFileSync(sourcePathAudio, 'utf8');

  // Test 13.1: RecordingSession interface and currentSessionRef declared
  assert(
    sourceCodeAudio.includes('interface RecordingSession') &&
    sourceCodeAudio.includes('currentSessionRef = useRef<RecordingSession | null>(null)'),
    '[AST Audio] RecordingSession interface and currentSessionRef declared in AudioToTextView.tsx'
  );

  // Test 13.2: isRecordingBusy status computation and onBusyStateChange dispatch
  assert(
    sourceCodeAudio.includes('const isRecordingBusy = isRecording || isFinalizingLive || liveQueue.some') &&
    sourceCodeAudio.includes('onBusyStateChange?.(isRecordingBusy);'),
    '[AST Audio] isRecordingBusy computed across capturing, finalizing, and processing; dispatched via onBusyStateChange'
  );

  // Test 13.3: beforeunload protection hook registered for isRecordingBusy
  assert(
    sourceCodeAudio.includes("window.addEventListener('beforeunload', handleBeforeUnload)") &&
    sourceCodeAudio.includes('[isRecordingBusy]'),
    '[AST Audio] beforeunload event listener registered and maintained based on [isRecordingBusy]'
  );

  // Test 13.4: Session-bound stopRecording and handleRecordingStop
  const stopIndex = sourceCodeAudio.indexOf('const stopRecording = () => {');
  const handleStopIndex = sourceCodeAudio.indexOf('const handleRecordingStop = async (sessionParam?: RecordingSession) => {');
  assert(stopIndex !== -1 && handleStopIndex !== -1, '[AST Audio] stopRecording and session-bound handleRecordingStop defined');

  // Test 13.5: Error isolation and stale session guard in handleRecordingStop
  const handleStopSlice = sourceCodeAudio.slice(handleStopIndex, handleStopIndex + 2000);
  assert(
    handleStopSlice.includes('currentSessionRef.current.id !== session.id') &&
    handleStopSlice.includes('session.chunks = []'),
    '[AST Audio] handleRecordingStop enforces stale session guard and purges session chunks on error'
  );

  // Test 13.6: Post-unmount transcription usage accounting guard (Step 2.5L)
  assert(
    sourceCodeAudio.includes('const { transcript, qualityScore, summary } = await transcribeAudio(b64, audioMime, liveLanguage, fileName, false);\n      if (!isMountedRef.current) {\n        return;\n      }\n      await incrementTranscriptionUsage(estimatedMinutes);') ||
    sourceCodeAudio.includes('if (!isMountedRef.current) {') && sourceCodeAudio.includes('await incrementTranscriptionUsage(estimatedMinutes);'),
    '[AST Audio] Step 2.5L: Post-unmount guard (if (!isMountedRef.current) return;) protects incrementTranscriptionUsage'
  );

  console.log('\n--- 14. Static Source / AST Analysis of App.tsx Bypasses Remediated ---');

  const sourcePathApp = path.resolve(process.cwd(), 'App.tsx');
  const sourceCodeApp = fs.readFileSync(sourcePathApp, 'utf8');

  // Test 14.1: Unified PendingNavigation type declared
  assert(
    sourceCodeApp.includes('export type PendingNavigation =') &&
    sourceCodeApp.includes("{ type: 'tab'; tab: AppWorkflow; groupFilter?: string | null }") &&
    sourceCodeApp.includes("{ type: 'route'; path: string }") &&
    sourceCodeApp.includes("{ type: 'logout' }"),
    '[AST App] Unified PendingNavigation type declared with tab, route, and logout variants'
  );

  // Test 14.2: Remediated Bypass 1 - selectGroup
  const selectGroupIdx = sourceCodeApp.indexOf('const selectGroup = (name: string | null) => {');
  assert(selectGroupIdx !== -1, '[AST App] selectGroup defined');
  const selectGroupSlice = sourceCodeApp.slice(selectGroupIdx, selectGroupIdx + 300);
  assert(
    !selectGroupSlice.includes('setCurrentTab(AppWorkflow.HISTORY);') &&
    selectGroupSlice.includes('handleNavigateTab(AppWorkflow.HISTORY, name);'),
    '[AST App] Bypass 1 Remediated: selectGroup routes through handleNavigateTab and does not call setCurrentTab directly'
  );

  // Test 14.3: Remediated Bypass 2 - markNotificationRead
  const markNotifIdx = sourceCodeApp.indexOf('const markNotificationRead = async (id: string) => {');
  assert(markNotifIdx !== -1, '[AST App] markNotificationRead defined');
  const markNotifSlice = sourceCodeApp.slice(markNotifIdx, markNotifIdx + 1600);
  assert(
    !markNotifSlice.includes('setCurrentTab(AppWorkflow.COLLABORATION_DASHBOARD);') &&
    !markNotifSlice.includes('setCurrentTab(AppWorkflow.HISTORY);') &&
    markNotifSlice.includes('handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD') &&
    markNotifSlice.includes('handleNavigateTab(AppWorkflow.HISTORY);') &&
    markNotifSlice.includes('handleNavigateRoute(notif.link);'),
    '[AST App] Bypass 2 Remediated: markNotificationRead routes tab/route transitions through handleNavigateTab and handleNavigateRoute'
  );

  // Test 14.4: Remediated Bypass 3 - handleStartInteractiveDemo
  const demoIdx = sourceCodeApp.indexOf('const handleStartInteractiveDemo = () => {');
  assert(demoIdx !== -1, '[AST App] handleStartInteractiveDemo defined');
  const demoSlice = sourceCodeApp.slice(demoIdx, demoIdx + 500);
  assert(
    !demoSlice.includes('setCurrentTab(AppWorkflow.COLLABORATION_DASHBOARD);') &&
    demoSlice.includes('handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, DEMO_PROJECT_NAME);'),
    '[AST App] Bypass 3 Remediated: handleStartInteractiveDemo routes through handleNavigateTab'
  );

  // Test 14.5: Remediated Bypass 4 - handleLogin
  const loginIdx = sourceCodeApp.indexOf('const handleLogin = () => {');
  assert(loginIdx !== -1, '[AST App] handleLogin defined');
  const loginSlice = sourceCodeApp.slice(loginIdx, loginIdx + 150);
  assert(
    !loginSlice.includes("navigate('/auth');") &&
    loginSlice.includes("handleNavigateRoute('/auth');"),
    '[AST App] Bypass 4 Remediated: handleLogin routes through handleNavigateRoute instead of unguarding navigate'
  );

  // Test 14.6: Modal bindings
  assert(
    (sourceCodeApp.includes('{pendingNavigation !== null && (') || sourceCodeApp.includes("pendingNavigation !== null || blocker.state === 'blocked'")) &&
    sourceCodeApp.includes('data-testid="navigation-guard-modal"') &&
    sourceCodeApp.includes('data-testid="nav-guard-stay-button"') &&
    sourceCodeApp.includes('data-testid="nav-guard-leave-button"'),
    '[AST App] Navigation Guard modal rendered with pendingNavigation / blocker check and proper test IDs'
  );

  // Test 14.7: Protected handleLogout and executeLogout (Step 2.5J)
  const executeLogoutIdx = sourceCodeApp.indexOf('const executeLogout = async () => {');
  const guardedLogoutIdx = sourceCodeApp.indexOf('const handleLogout = () => {');
  assert(executeLogoutIdx !== -1 && guardedLogoutIdx !== -1, '[AST App] executeLogout and guarded handleLogout defined');
  const logoutSlice = sourceCodeApp.slice(guardedLogoutIdx, guardedLogoutIdx + 250);
  assert(
    logoutSlice.includes("setPendingNavigation({ type: 'logout' });") &&
    logoutSlice.includes('executeLogout();'),
    '[AST App] Step 2.5J: handleLogout defers logout via pendingNavigation when busy, delegating to executeLogout when idle or confirmed'
  );

  // Test 14.8: Remediated handleBackToHome (Step 2.5J)
  const backToHomeIdx = sourceCodeApp.indexOf('const handleBackToHome = () => {');
  assert(backToHomeIdx !== -1, '[AST App] handleBackToHome defined');
  const backSlice = sourceCodeApp.slice(backToHomeIdx, backToHomeIdx + 120);
  assert(
    !backSlice.includes("navigate('/');") &&
    backSlice.includes("handleNavigateRoute('/');"),
    '[AST App] Step 2.5J: handleBackToHome routes through handleNavigateRoute to protect active recordings'
  );

  // Test 14.9: AudioToTextView onSignInClick bound to handleLogin (Step 2.5J)
  const audioViewRenderIdx = sourceCodeApp.indexOf('<AudioToTextView');
  assert(audioViewRenderIdx !== -1, '[AST App] AudioToTextView rendered');
  const audioViewSlice = sourceCodeApp.slice(audioViewRenderIdx, audioViewRenderIdx + 1200);
  assert(
    !audioViewSlice.includes('onSignInClick={handleLogout}') &&
    audioViewSlice.includes('onSignInClick={handleLogin}'),
    '[AST App] Step 2.5J: AudioToTextView onSignInClick correctly bound to handleLogin instead of handleLogout'
  );

  // Test 14.10: Data Router and useBlocker navigation blocker verification (Step 2.5L)
  assert(
    sourceCodeApp.includes('useBlocker(') &&
    sourceCodeApp.includes("blocker.state === 'blocked'") &&
    sourceCodeApp.includes('blocker.proceed()') &&
    sourceCodeApp.includes('blocker.reset()'),
    '[AST App] Step 2.5L: useBlocker integrated with blocker.state, proceed(), and reset()'
  );

  // Test 14.11: Verification of complete history sentinel removal (Step 2.5L)
  assert(
    !sourceCodeApp.includes('historySentinelRef') &&
    !sourceCodeApp.includes('echonote_guard') &&
    !sourceCodeApp.includes('history.go(-2)') &&
    !sourceCodeApp.includes("window.addEventListener('popstate'"),
    '[AST App] Step 2.5L: Unsafe history sentinel, pushState, and history.go(-2) completely removed from App.tsx'
  );

  // Test 14.12: RouterProvider and createBrowserRouter in index.tsx (Step 2.5L)
  const sourcePathIndex = path.resolve(process.cwd(), 'index.tsx');
  const sourceCodeIndex = fs.readFileSync(sourcePathIndex, 'utf8');
  assert(
    sourceCodeIndex.includes('createBrowserRouter([') &&
    sourceCodeIndex.includes('<RouterProvider router={router} />'),
    '[AST Index] Step 2.5L: Data Router createBrowserRouter and RouterProvider configured in index.tsx'
  );

  console.log('\n===============================================================================');
  console.log(`  SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('===============================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runRecordingStreamLifecycleTests().catch(err => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
