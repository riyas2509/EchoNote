/**
 * tests/test_reliable_history_navigation.tsx
 *
 * EchoNote — Google Drive Intelligence Dashboard & History Navigation
 * Milestone 1 Final Correction: Reliable History Navigation Verification Suite
 *
 * Demonstrates:
 * 1. Navigation works when the recording is already loaded in audioHistory.
 * 2. Navigation works when history data loads asynchronously after navigation begins.
 * 3. The selection is not lost before asynchronous loading completes (isLoading: true).
 * 4. A recording hidden by active filters (status, project, date) can still be reached
 *    via automatic filter relaxation.
 * 5. A genuinely missing recording does not leave the dashboard in a broken or
 *    permanently pending state (notifies user and clears selection).
 * 6. Repeated navigation to different recordings selects the latest intended recording.
 * 7. Existing Summary and Transcript button behavior in GoogleDriveIntelligenceDashboard
 *    remains completely intact and passes correct recording IDs.
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// ----------------------------------------------------------------------------
// 1. JSDOM & Browser Environment Setup
// ----------------------------------------------------------------------------
const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost:3000/app',
  pretendToBeVisual: true,
});

function defineGlobal(key: string, value: any) {
  try {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    });
  } catch {
    (globalThis as any)[key] = value;
  }
}

defineGlobal('window', dom.window);
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('HTMLInputElement', (dom.window as any).HTMLInputElement);
defineGlobal('HTMLButtonElement', (dom.window as any).HTMLButtonElement);
defineGlobal('HTMLSelectElement', (dom.window as any).HTMLSelectElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('MutationObserver', dom.window.MutationObserver);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('KeyboardEvent', dom.window.KeyboardEvent);
defineGlobal('MouseEvent', dom.window.MouseEvent);
defineGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(callback, 0) as any);
defineGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal('IS_REACT_ACT_ENVIRONMENT', true);

delete process.env.VITE_API_URL;

if (!(dom.window as any).matchMedia) {
  (dom.window as any).matchMedia = () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}
defineGlobal('matchMedia', (dom.window as any).matchMedia);

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
defineGlobal('ResizeObserver', MockResizeObserver);

// ----------------------------------------------------------------------------
// 2. Dynamic Imports
// ----------------------------------------------------------------------------
import type React from 'react';
const React = (await import('react')).default;
const { render, screen, fireEvent, waitFor, cleanup, act } = await import('@testing-library/react');
const HistoryDashboard = (await import('../components/HistoryDashboard.tsx')).default;
const { GoogleDriveIntelligenceDashboard } = await import('../components/GoogleDriveIntelligenceDashboard.tsx');
import { AuthStatus, type AudioToTextRecord, type TextToAudioRecord, type UsageStats, type CallSummary } from '../types.ts';
import type { MonitoredFolderSummary } from '../services/googleDriveClient.ts';
import type { MonitoredSourceFileItem } from '../services/monitoredSourceClient.ts';
import {
  createInitialArchiveSessionState,
  transitionArchiveUser,
  applyRecordingsSnapshot,
  applyRecordingsError,
  applyTranscriptionsSnapshot,
  applyTranscriptionsError,
  applySessionAwareAudioMutation,
  applySessionAwareTextMutation,
  executeSaveAudioRecord,
  executeSummarizeTranscript,
  getRenderTimeArchiveData,
  useArchiveSession,
  useArchiveLifecycle,
  type RenderTimeArchiveData,
} from '../lib/archiveSessionManager.ts';

// ----------------------------------------------------------------------------
// 3. Mock Data
// ----------------------------------------------------------------------------

const defaultUsageStats: UsageStats = {
  usedMinutes: 5,
  totalMinutes: 60,
  aiRequestCount: 2,
  aiRequestLimit: 10,
  thinkingLimit: 10,
  renewalDate: '2026-12-01',
  minutesPerFileLimit: 15,
  mode: 'free',
  plan: 'free',
};

const mockRecordedAudioRecord: AudioToTextRecord = {
  id: 'rec-target-111',
  userId: 'user-test-1',
  fileName: 'board_meeting_recording.mp3',
  originalAudioUrl: 'https://storage.googleapis.com/audio/rec1.mp3',
  date: '2026-11-25T10:00:00.000Z',
  group: 'General',
  projectId: undefined,
  sourceType: 'recorded',
  readStatus: 'read',
  bookmarks: [],
  transcript: [
    { text: 'First segment of board meeting.', startTime: 0, endTime: 5, speaker: 'Alice' },
    { text: 'Second segment discussing budget.', startTime: 5, endTime: 10, speaker: 'Bob' },
  ],
  speakers: ['Alice', 'Bob'],
  speakerMap: { Alice: 'Alice', Bob: 'Bob' },
  ownerEmail: 'user@example.com',
  collaborators: [],
  status: 'completed',
  summary: {
    mainTopic: 'Annual Budget Review',
    keyPoints: ['Q4 target met', 'Capex reduced'],
    actionItems: ['Prepare forecast'],
    decisions: ['Approved budget'],
  },
  smartRecap: {
    generatedAt: '2026-11-25T10:05:00.000Z',
    executiveSummary: ['Annual board alignment', 'Approve budget', 'Expansion in Q1'],
    taggedMembers: [],
  },
};

const mockLiveAudioRecord: AudioToTextRecord = {
  id: 'rec-live-222',
  userId: 'user-test-1',
  fileName: 'live_operations_session.wav',
  originalAudioUrl: 'https://storage.googleapis.com/audio/live2.wav',
  date: '2026-11-25T11:00:00.000Z',
  group: 'General',
  projectId: undefined,
  sourceType: 'live',
  readStatus: 'not-read',
  bookmarks: [],
  transcript: [{ text: 'Live transcript operations segment.', startTime: 0, endTime: 4, speaker: 'Charlie' }],
  speakers: ['Charlie'],
  speakerMap: { Charlie: 'Charlie' },
  ownerEmail: 'user@example.com',
  collaborators: [],
  status: 'completed',
  summary: {
    mainTopic: 'Live Operations Standup',
    keyPoints: ['All systems operational'],
    actionItems: [],
    decisions: [],
  },
};

const mockTextSynthesisRecord: TextToAudioRecord = {
  id: 'text-target-333',
  userId: 'user-test-1',
  date: '2026-11-25T12:00:00.000Z',
  textPreview: 'Weekly executive synthesis overview.',
  fullText: 'Weekly executive synthesis overview covering strategic priorities.',
  audioUrl: 'https://storage.googleapis.com/audio/synth333.mp3',
  gender: 'female' as any,
  group: 'General',
  projectId: undefined,
  collaborators: [],
};

function createHistoryProps(overrides: Partial<React.ComponentProps<typeof HistoryDashboard>> = {}) {
  return {
    audioHistory: [mockRecordedAudioRecord],
    textHistory: [] as TextToAudioRecord[],
    groups: ['General'],
    projects: [],
    filterGroup: null,
    authStatus: AuthStatus.LOGGED_IN,
    userProfile: {
      id: 'user-test-1',
      email: 'tester@echonote.app',
      name: 'Tester',
      role: 'admin',
    } as any,
    onClearFilter: () => {},
    onUpdateAudio: () => {},
    onUpdateText: () => {},
    onDeleteAudio: () => {},
    onDeleteText: () => {},
    onPermanentlyDeleteAudio: () => {},
    onPermanentlyDeleteText: () => {},
    onRestoreAudio: () => {},
    onRestoreText: () => {},
    onBulkDeleteAudio: () => {},
    onBulkDeleteText: () => {},
    onRenameGroup: () => {},
    onDeleteGroup: () => {},
    onAddGroup: () => {},
    onInviteToProject: () => {},
    playbackStatus: 'idle' as any,
    onPlay: () => {},
    onPause: () => {},
    onStop: () => {},
    onClearSearch: () => {},
    usageStats: defaultUsageStats,
    addNotification: () => {},
    checkThinkingLimit: () => true,
    incrementThinkingUsage: async () => {},
    isLoading: false,
    ...overrides,
  };
}

describe('Milestone 1 Final Correction: Reliable History Navigation Suite', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('1. Navigation works when the recording is already loaded', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    // Recording should be expanded
    await waitFor(() => {
      assert.equal(expandedId, 'rec-target-111');
      assert.equal(clearCalled, true);
    });

    // Content of recording card should be visible in DOM
    assert.ok(screen.getByText('board_meeting_recording.mp3'));
    // Executive Smart Recap should be visible
    assert.ok(screen.getByText('Annual board alignment'));
  });

  it('2. Navigation works when history data loads after the selection', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;

    // Initially history is loading (isLoading = true) and audioHistory is empty
    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: true,
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    // Should NOT have cleared the selection while loading
    assert.equal(clearCalled, false);

    // Asynchronously update with loaded history and isLoading: false
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            isLoading: false,
            selectedRecordId: 'rec-target-111',
            onClearSelectedRecord: () => {
              clearCalled = true;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    // Now selection should be successfully resolved
    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(expandedId, 'rec-target-111');
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('3. The selection is not lost before asynchronous loading completes', async () => {
    let clearCalled = false;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: true,
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
        })}
      />
    );

    // Wait 100ms to verify no premature clear occurred
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(clearCalled, false, 'onClearSelectedRecord must not be called while isLoading is true');
  });

  it('4. A recording hidden by active filters can still be reached via automatic filter relaxation', async () => {
    let clearCalled = false;
    let filterCleared = false;

    // FilterGroup is 'Confidential Project', but recording is in 'General'
    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          filterGroup: 'Confidential Project',
          selectedRecordId: 'rec-target-111',
          onClearFilter: () => {
            filterCleared = true;
          },
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(filterCleared, true);
    });

    // The recording is successfully visible in DOM despite the initial filter
    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('5. A genuinely missing recording does not leave the dashboard in a broken or permanently pending state', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          isLoading: false,
          selectedRecordId: 'rec-non-existent-999',
          addNotification: (notif) => {
            notificationReceived = notif;
          },
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true, 'Must clear selection when recording is genuinely not found');
    });

    assert.ok(notificationReceived, 'Should notify user of missing recording');
    assert.equal(notificationReceived.title, 'Recording Not Found');
  });

  it('6. Repeated navigation to different recordings selects the latest intended recording', async () => {
    let currentSelectedId: string | null = 'rec-target-111';
    let expandedId: string | null = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord, mockLiveAudioRecord],
          selectedRecordId: currentSelectedId,
          onClearSelectedRecord: () => {
            currentSelectedId = null;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(expandedId, 'rec-target-111');
      assert.equal(currentSelectedId, null);
    });

    // Now user navigates to the live audio record
    currentSelectedId = 'rec-live-222';
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord, mockLiveAudioRecord],
            selectedRecordId: currentSelectedId,
            onClearSelectedRecord: () => {
              currentSelectedId = null;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(expandedId, 'rec-live-222');
      assert.equal(currentSelectedId, null);
    });

    assert.ok(screen.getByText('live_operations_session.wav'));
  });

  it('7. Existing Summary and Transcript button behavior remains intact', async () => {
    const mockFolders: MonitoredFolderSummary[] = [
      {
        id: 'source-1',
        organizationId: 'org-test-1',
        userId: 'user-test-1',
        sourceType: 'google_drive',
        folderId: 'gdrive-folder-1',
        displayName: 'Audio Ingestion',
        status: 'active',
        credentialRef: 'cred-1',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-25T10:00:00.000Z',
      },
    ];

    const mockFiles: MonitoredSourceFileItem[] = [
      {
        id: 'file-1',
        sourceId: 'source-1',
        driveFileId: 'df-1',
        fileName: 'quarterly_review.mp3',
        mimeType: 'audio/mp3',
        status: 'completed',
        discoveredAt: '2026-11-25T10:00:00.000Z',
        updatedAt: '2026-11-25T10:05:00.000Z',
        importedAt: '2026-11-25T10:01:00.000Z',
        processedAt: '2026-11-25T10:05:00.000Z',
        contentHash: 'hash-1',
        recordingId: 'rec-target-111',
        attemptCount: 1,
        error: null,
        recording: {
          id: 'rec-target-111',
          status: 'completed',
          contentHash: 'hash-1',
          date: '2026-11-25',
          speakers: ['Alice'],
          speakerMap: { Alice: 'Alice' },
          keywordCount: 1,
          topKeywords: ['Review'],
          hasSummary: true,
          hasTranscript: true,
          error: null,
        },
      },
    ];

    const originalGlobalFetch = globalThis.fetch;
    const originalWindowFetch = (globalThis.window as any).fetch;

    const mockFetch = async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/monitored-sources/')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-1',
            files: mockFiles,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    globalThis.fetch = mockFetch as any;
    (globalThis.window as any).fetch = mockFetch;
    dom.window.fetch = mockFetch as any;

    try {
      let navigatedId: string | null = null;

      render(
        <GoogleDriveIntelligenceDashboard
          organization={{ id: 'org-test-1', name: 'Test Org' }}
          initialTab="files"
          onNavigateToTranscript={(recId) => {
            navigatedId = recId;
          }}
        />
      );

      // Wait for table to render
      await waitFor(() => {
        assert.ok(screen.getByTestId('open-transcript-file-1'));
      });

      // 1. Click Transcript button
      fireEvent.click(screen.getByTestId('open-transcript-file-1'));
      assert.equal(navigatedId, 'rec-target-111');

      // 2. Click Summary button
      navigatedId = null;
      fireEvent.click(screen.getByTestId('open-summary-file-1'));
      assert.equal(navigatedId, 'rec-target-111');
    } finally {
      globalThis.fetch = originalGlobalFetch;
      (globalThis.window as any).fetch = originalWindowFetch;
      dom.window.fetch = originalWindowFetch;
    }
  });

  it('8. A target recording hidden by a non-empty search query becomes visible after external navigation, and ordinary search filtering works afterwards', async () => {
    let currentSearch = 'financial quarterly budget spreadsheet';
    let searchCleared = false;
    let clearSelectedCalled = false;
    let expandedId: string | null = null;

    // 1. Mount with active search query that does not match mockRecordedAudioRecord fileName or transcript
    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          searchQuery: currentSearch,
          selectedRecordId: 'rec-target-111',
          onClearSearch: () => {
            searchCleared = true;
            currentSearch = '';
          },
          onClearSelectedRecord: () => {
            clearSelectedCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    // Target recording should be revealed and expanded, onClearSearch invoked
    await waitFor(() => {
      assert.equal(expandedId, 'rec-target-111');
      assert.equal(searchCleared, true);
      assert.equal(clearSelectedCalled, true);
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));

    // 2. Now user types an unrelated search query afterwards (ordinary search behavior)
    currentSearch = 'completely unrelated non-matching keyword';
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            searchQuery: currentSearch,
            selectedRecordId: null, // Navigation finished
          })}
        />
      );
    });

    // Recording is now properly filtered out by the user's active search query
    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);

    // 3. User types a matching search query
    currentSearch = 'board_meeting';
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            searchQuery: currentSearch,
            selectedRecordId: null,
          })}
        />
      );
    });

    // Recording is visible again
    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('9. Empty initial history while hydration is pending does not declare record missing', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: true,
          hasLoadedInitialArchive: false,
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    // Wait 150ms while hydration is in flight
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(clearCalled, false, 'Must not clear selection while hydration is pending');
    assert.equal(notificationReceived, null, 'Must not report missing while hydration is pending');
  });

  it('10. A valid target arriving after initial render resolves correctly upon completion of load', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: true,
          hasLoadedInitialArchive: false,
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    assert.equal(clearCalled, false);

    // Initial load finishes with data
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            isLoading: false,
            hasLoadedInitialArchive: true,
            selectedRecordId: 'rec-target-111',
            onClearSelectedRecord: () => {
              clearCalled = true;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(expandedId, 'rec-target-111');
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('11. A genuinely completed empty history result declares recording missing without arbitrary timeout guessing', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: false,
          hasLoadedInitialArchive: true,
          selectedRecordId: 'rec-missing-999',
          addNotification: (notif) => {
            notificationReceived = notif;
          },
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
        })}
      />
    );

    // Completed load with empty result immediately declares missing
    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.ok(notificationReceived);
      assert.equal(notificationReceived.title, 'Recording Not Found');
    });
  });

  it('12. A target that arrives after a delay longer than 600 ms resolves successfully when loading lifecycle permits', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;
    let notificationReceived: any = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: true,
          hasLoadedInitialArchive: false,
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    // Wait 750ms — longer than the previous 600ms timer
    await new Promise((r) => setTimeout(r, 750));

    // Must not have prematurely timed out
    assert.equal(clearCalled, false, 'Must not time out while loading lifecycle is in-flight');
    assert.equal(notificationReceived, null);

    // Query now completes successfully after 750ms
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            isLoading: false,
            hasLoadedInitialArchive: true,
            selectedRecordId: 'rec-target-111',
            onClearSelectedRecord: () => {
              clearCalled = true;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(expandedId, 'rec-target-111');
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('13. A newer navigation replacing an older pending navigation selects the latest target', async () => {
    let expandedId: string | null = null;
    let selectedId: string | null = 'rec-target-111';

    // 1. Initial navigation for rec-target-111 while loading
    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: true,
          hasLoadedInitialArchive: false,
          selectedRecordId: selectedId,
          onRecordExpand: (id) => {
            expandedId = id;
          },
          onClearSelectedRecord: () => {
            selectedId = null;
          },
        })}
      />
    );

    // 2. User dispatches a newer navigation to rec-live-222 before the first finishes loading
    selectedId = 'rec-live-222';
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [],
            isLoading: true,
            hasLoadedInitialArchive: false,
            selectedRecordId: selectedId,
            onRecordExpand: (id) => {
              expandedId = id;
            },
            onClearSelectedRecord: () => {
              selectedId = null;
            },
          })}
        />
      );
    });

    // 3. Data hydrates with both records
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord, mockLiveAudioRecord],
            isLoading: false,
            hasLoadedInitialArchive: true,
            selectedRecordId: selectedId,
            onRecordExpand: (id) => {
              expandedId = id;
            },
            onClearSelectedRecord: () => {
              selectedId = null;
            },
          })}
        />
      );
    });

    // Latest navigation target must be selected and active
    await waitFor(() => {
      assert.equal(expandedId, 'rec-live-222');
      assert.equal(selectedId, null);
    });

    assert.ok(screen.getByText('live_operations_session.wav'));
  });

  it('14. Parent archive loading error notifies user and safely terminates pending navigation', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          isLoading: false,
          hasLoadedInitialArchive: true,
          archiveError: 'Failed to fetch recordings: Permission denied',
          selectedRecordId: 'rec-target-111',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.ok(notificationReceived);
      assert.equal(notificationReceived.title, 'Unable to Load History');
      assert.match(notificationReceived.message, /Permission denied/);
    });
  });

  it('15. Audio target waits while recordings initial hydration is pending, even if text hydration has completed', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          textHistory: [mockTextSynthesisRecord],
          isRecordingsLoading: true,
          hasLoadedRecordings: false,
          isTranscriptionsLoading: false,
          hasLoadedTranscriptions: true,
          selectedRecordId: 'rec-target-111',
          selectedRecordType: 'audio',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    // Wait 150ms while recordings hydration is still pending
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(clearCalled, false, 'Audio navigation must wait while recordings hydration is pending');
    assert.equal(notificationReceived, null, 'Must not report audio missing while recordings hydration is pending');
  });

  it('16. Audio target resolves after recordings snapshot arrives', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          textHistory: [],
          isRecordingsLoading: true,
          hasLoadedRecordings: false,
          selectedRecordId: 'rec-target-111',
          selectedRecordType: 'audio',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    assert.equal(clearCalled, false);

    // Recordings snapshot arrives
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            textHistory: [],
            isRecordingsLoading: false,
            hasLoadedRecordings: true,
            selectedRecordId: 'rec-target-111',
            selectedRecordType: 'audio',
            onClearSelectedRecord: () => {
              clearCalled = true;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(expandedId, 'rec-target-111');
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('17. Audio target is declared missing only after recordings initial hydration completes successfully with an empty result', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          textHistory: [mockTextSynthesisRecord],
          isRecordingsLoading: false,
          hasLoadedRecordings: true,
          recordingsError: null,
          selectedRecordId: 'rec-missing-999',
          selectedRecordType: 'audio',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.ok(notificationReceived);
      assert.equal(notificationReceived.title, 'Recording Not Found');
    });
  });

  it('18. Audio listener failure produces an error notification, not a missing-record notification', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          textHistory: [mockTextSynthesisRecord],
          isRecordingsLoading: false,
          hasLoadedRecordings: true,
          recordingsError: 'Audio Firestore query failed: 403 Forbidden',
          selectedRecordId: 'rec-target-111',
          selectedRecordType: 'audio',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.ok(notificationReceived);
      assert.equal(notificationReceived.title, 'Unable to Load History');
      assert.match(notificationReceived.message, /403 Forbidden/);
    });
  });

  it('19. Text target waits while transcriptions initial hydration is pending, even if recordings hydration has completed', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [],
          isRecordingsLoading: false,
          hasLoadedRecordings: true,
          isTranscriptionsLoading: true,
          hasLoadedTranscriptions: false,
          selectedRecordId: 'text-target-333',
          selectedRecordType: 'text',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    // Wait 150ms while transcriptions hydration is pending
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(clearCalled, false, 'Text navigation must wait while transcriptions hydration is pending');
    assert.equal(notificationReceived, null, 'Must not report text missing while transcriptions hydration is pending');
  });

  it('20. Text target resolves after transcriptions snapshot arrives', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [],
          isTranscriptionsLoading: true,
          hasLoadedTranscriptions: false,
          selectedRecordId: 'text-target-333',
          selectedRecordType: 'text',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    assert.equal(clearCalled, false);

    // Transcriptions snapshot arrives
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            textHistory: [mockTextSynthesisRecord],
            isTranscriptionsLoading: false,
            hasLoadedTranscriptions: true,
            selectedRecordId: 'text-target-333',
            selectedRecordType: 'text',
            onClearSelectedRecord: () => {
              clearCalled = true;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(expandedId, 'text-target-333');
    });

    // Content of synthesis text record should be visible
    assert.ok(screen.getByText(/Weekly executive synthesis overview/));
  });

  it('21. Text target is declared missing only after transcriptions initial hydration completes successfully with an empty result', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [],
          isTranscriptionsLoading: false,
          hasLoadedTranscriptions: true,
          transcriptionsError: null,
          selectedRecordId: 'text-missing-999',
          selectedRecordType: 'text',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.ok(notificationReceived);
      assert.equal(notificationReceived.title, 'Recording Not Found');
    });
  });

  it('22. Text listener failure produces an error notification, not a missing-record notification', async () => {
    let clearCalled = false;
    let notificationReceived: any = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [],
          isTranscriptionsLoading: false,
          hasLoadedTranscriptions: true,
          transcriptionsError: 'Transcriptions collection permission denied',
          selectedRecordId: 'text-target-333',
          selectedRecordType: 'text',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.ok(notificationReceived);
      assert.equal(notificationReceived.title, 'Unable to Load History');
      assert.match(notificationReceived.message, /permission denied/i);
    });
  });

  it('23. A text listener delayed beyond 600 ms does not cause premature missing-record notification', async () => {
    let clearCalled = false;
    let expandedId: string | null = null;
    let notificationReceived: any = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [],
          isTranscriptionsLoading: true,
          hasLoadedTranscriptions: false,
          selectedRecordId: 'text-target-333',
          selectedRecordType: 'text',
          onClearSelectedRecord: () => {
            clearCalled = true;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
          addNotification: (notif) => {
            notificationReceived = notif;
          },
        })}
      />
    );

    // Wait 750ms — longer than 600ms
    await new Promise((r) => setTimeout(r, 750));

    // Must not have timed out or aborted
    assert.equal(clearCalled, false, 'Text navigation must not time out while transcriptions listener is in-flight');
    assert.equal(notificationReceived, null);

    // Query finishes at 750ms
    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            textHistory: [mockTextSynthesisRecord],
            isTranscriptionsLoading: false,
            hasLoadedTranscriptions: true,
            selectedRecordId: 'text-target-333',
            selectedRecordType: 'text',
            onClearSelectedRecord: () => {
              clearCalled = true;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(clearCalled, true);
      assert.equal(expandedId, 'text-target-333');
    });

    assert.ok(screen.getByText(/Weekly executive synthesis overview/));
  });

  it('24. A failed listener for one collection does not block navigation to an already loaded record in the other collection', async () => {
    // 1. Audio listener failed, but text record is loaded:
    let clearTextCalled = false;
    let textExpandedId: string | null = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [],
          textHistory: [mockTextSynthesisRecord],
          recordingsError: 'Audio Firestore listener failed',
          hasLoadedRecordings: true,
          isRecordingsLoading: false,
          hasLoadedTranscriptions: true,
          isTranscriptionsLoading: false,
          selectedRecordId: 'text-target-333',
          selectedRecordType: 'text',
          onClearSelectedRecord: () => {
            clearTextCalled = true;
          },
          onRecordExpand: (id) => {
            textExpandedId = id;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearTextCalled, true);
      assert.equal(textExpandedId, 'text-target-333');
    });

    assert.ok(screen.getByText(/Weekly executive synthesis overview/));

    cleanup();

    // 2. Transcriptions listener failed, but audio record is loaded:
    let clearAudioCalled = false;
    let audioExpandedId: string | null = null;

    render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [],
          transcriptionsError: 'Text Firestore listener failed',
          hasLoadedTranscriptions: true,
          isTranscriptionsLoading: false,
          hasLoadedRecordings: true,
          isRecordingsLoading: false,
          selectedRecordId: 'rec-target-111',
          selectedRecordType: 'audio',
          onClearSelectedRecord: () => {
            clearAudioCalled = true;
          },
          onRecordExpand: (id) => {
            audioExpandedId = id;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(clearAudioCalled, true);
      assert.equal(audioExpandedId, 'rec-target-111');
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('25. Repeated navigation between audio and text targets selects the latest requested target', async () => {
    let currentSelectedId: string | null = 'rec-target-111';
    let currentSelectedType: 'audio' | 'text' | null = 'audio';
    let expandedId: string | null = null;

    const { rerender } = render(
      <HistoryDashboard
        {...createHistoryProps({
          audioHistory: [mockRecordedAudioRecord],
          textHistory: [mockTextSynthesisRecord],
          selectedRecordId: currentSelectedId,
          selectedRecordType: currentSelectedType,
          onClearSelectedRecord: () => {
            currentSelectedId = null;
            currentSelectedType = null;
          },
          onRecordExpand: (id) => {
            expandedId = id;
          },
        })}
      />
    );

    await waitFor(() => {
      assert.equal(expandedId, 'rec-target-111');
      assert.equal(currentSelectedId, null);
    });

    assert.ok(screen.getByText('board_meeting_recording.mp3'));

    // User navigates to text synthesis record
    currentSelectedId = 'text-target-333';
    currentSelectedType = 'text';

    await act(async () => {
      rerender(
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: [mockRecordedAudioRecord],
            textHistory: [mockTextSynthesisRecord],
            selectedRecordId: currentSelectedId,
            selectedRecordType: currentSelectedType,
            onClearSelectedRecord: () => {
              currentSelectedId = null;
              currentSelectedType = null;
            },
            onRecordExpand: (id) => {
              expandedId = id;
            },
          })}
        />
      );
    });

    await waitFor(() => {
      assert.equal(expandedId, 'text-target-333');
      assert.equal(currentSelectedId, null);
    });

    assert.ok(screen.getByText(/Weekly executive synthesis overview/));
  });

  // --------------------------------------------------------------------------
  // Production Integration & Render-Time Account Isolation Tests
  // --------------------------------------------------------------------------

  interface TestConsumerSnapshot {
    audioHistory: AudioToTextRecord[];
    textHistory: TextToAudioRecord[];
    selectedRecordId: string | null;
    selectedRecordType: 'audio' | 'text' | null;
    activeRecordId: string | null;
    loadingRecordings: boolean;
    recordingsLoaded: boolean;
    loadingTranscriptions: boolean;
    transcriptionsLoaded: boolean;
  }

  let latestHookApi: ReturnType<typeof useArchiveSession> | null = null;
  let onRenderSpy: ((snapshot: TestConsumerSnapshot) => void) | null = null;

  function TestArchiveConsumer({ authenticatedUid }: { authenticatedUid: string | null }) {
    const session = useArchiveSession(authenticatedUid);
    latestHookApi = session;

    // Runs synchronously inside the render body BEFORE effects execute!
    if (onRenderSpy) {
      onRenderSpy({
        audioHistory: session.audioHistory,
        textHistory: session.textHistory,
        selectedRecordId: session.selectedRecordId,
        selectedRecordType: session.selectedRecordType,
        activeRecordId: session.activeRecordId,
        loadingRecordings: session.loadingRecordings,
        recordingsLoaded: session.recordingsLoaded,
        loadingTranscriptions: session.loadingTranscriptions,
        transcriptionsLoaded: session.transcriptionsLoaded,
      });
    }

    return (
      <div data-testid="archive-container">
        <div data-testid="audio-count">{session.audioHistory.length}</div>
        <div data-testid="text-count">{session.textHistory.length}</div>
        <div data-testid="selected-id">{session.selectedRecordId || 'none'}</div>
        <div data-testid="selected-type">{session.selectedRecordType || 'none'}</div>
        <div data-testid="active-id">{session.activeRecordId || 'none'}</div>
        {session.audioHistory.map(rec => (
          <span key={rec.id} data-testid="audio-item">{rec.fileName}</span>
        ))}
        {session.textHistory.map(rec => (
          <span key={rec.id} data-testid="text-item">{rec.textPreview}</span>
        ))}
      </div>
    );
  }

  it('26. Integration: User A\'s archive is visible while User A is authenticated', async () => {
    let capturedSnapshot: TestConsumerSnapshot | null = null;
    onRenderSpy = (snap) => {
      capturedSnapshot = snap;
    };

    render(<TestArchiveConsumer authenticatedUid="user-A" />);

    // Hydrate User A's session in the production hook
    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(1, [mockRecordedAudioRecord]);
      latestHookApi?.applyTranscriptionsSuccess(1, [mockTextSynthesisRecord]);
    });

    assert.ok(capturedSnapshot);
    assert.equal(capturedSnapshot.audioHistory.length, 1);
    assert.equal(capturedSnapshot.audioHistory[0].fileName, 'board_meeting_recording.mp3');
    assert.equal(capturedSnapshot.textHistory.length, 1);
    assert.equal(capturedSnapshot.recordingsLoaded, true);
    assert.equal(capturedSnapshot.transcriptionsLoaded, true);

    // Verify DOM rendering
    assert.equal(screen.getByTestId('audio-count').textContent, '1');
    assert.equal(screen.getByTestId('text-count').textContent, '1');
    assert.ok(screen.getByText('board_meeting_recording.mp3'));
    assert.ok(screen.getByText(/Weekly executive synthesis overview/));
  });

  it('27. Integration: On a direct A-to-B switch, User A\'s archive is never rendered under User B—even during render before effects execute', async () => {
    let renderSnapshotDuringBSwitch: TestConsumerSnapshot | null = null;
    let renderPassCount = 0;

    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-A" />);

    // Populate User A's records
    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(1, [mockRecordedAudioRecord]);
      latestHookApi?.applyTranscriptionsSuccess(1, [mockTextSynthesisRecord]);
    });
    assert.equal(screen.getByTestId('audio-count').textContent, '1');

    // Attach spy specifically for the direct switch to User B
    onRenderSpy = (snap) => {
      renderPassCount++;
      if (!renderSnapshotDuringBSwitch) {
        renderSnapshotDuringBSwitch = snap;
      }
    };

    // Perform direct account transition: user-A -> user-B
    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid="user-B" />);
    });

    // The VERY FIRST render pass with authenticatedUid="user-B" must be completely isolated
    assert.ok(renderSnapshotDuringBSwitch);
    assert.deepEqual(renderSnapshotDuringBSwitch.audioHistory, [], 'User A audio records must be empty during User B render');
    assert.deepEqual(renderSnapshotDuringBSwitch.textHistory, [], 'User A text records must be empty during User B render');
    assert.equal(renderSnapshotDuringBSwitch.loadingRecordings, true, 'User B must indicate loading recordings');
    assert.equal(renderSnapshotDuringBSwitch.recordingsLoaded, false, 'User B recordings must not be marked loaded');

    // DOM must immediately reflect 0 records
    assert.equal(screen.getByTestId('audio-count').textContent, '0');
    assert.equal(screen.getByTestId('text-count').textContent, '0');
    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);
  });

  it('28. Integration: User A\'s selected and expanded record state is not visible under User B', async () => {
    let renderSnapshotDuringSwitch: TestConsumerSnapshot | null = null;

    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-A" />);

    // User A selects and expands a record
    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(1, [mockRecordedAudioRecord]);
      latestHookApi?.setSelectedRecordId('rec-target-111');
      latestHookApi?.setSelectedRecordType('audio');
      latestHookApi?.setActiveRecordId('rec-target-111');
    });

    assert.equal(screen.getByTestId('selected-id').textContent, 'rec-target-111');
    assert.equal(screen.getByTestId('selected-type').textContent, 'audio');
    assert.equal(screen.getByTestId('active-id').textContent, 'rec-target-111');

    // Switch directly to user-B
    onRenderSpy = (snap) => {
      if (!renderSnapshotDuringSwitch) {
        renderSnapshotDuringSwitch = snap;
      }
    };

    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid="user-B" />);
    });

    // Selections must be strictly null at render-time
    assert.ok(renderSnapshotDuringSwitch);
    assert.equal(renderSnapshotDuringSwitch.selectedRecordId, null);
    assert.equal(renderSnapshotDuringSwitch.selectedRecordType, null);
    assert.equal(renderSnapshotDuringSwitch.activeRecordId, null);

    // DOM reflects clean selections
    assert.equal(screen.getByTestId('selected-id').textContent, 'none');
    assert.equal(screen.getByTestId('selected-type').textContent, 'none');
    assert.equal(screen.getByTestId('active-id').textContent, 'none');
  });

  it('29. Integration: A delayed User A recordings callback cannot populate User B\'s archive', async () => {
    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-A" />);

    // User A session generation is 1
    const userASessionGen = latestHookApi!.sessionGen;
    assert.equal(userASessionGen, 1);

    // Switch to User B and transition session
    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid="user-B" />);
      latestHookApi?.transitionUser('user-B');
    });

    const userBSessionGen = latestHookApi!.sessionGen;
    assert.equal(userBSessionGen, 2);

    // Delayed callback arrives from User A with sessionGen = 1
    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(userASessionGen, [mockRecordedAudioRecord]);
    });

    // Must be completely ignored
    assert.deepEqual(latestHookApi?.audioHistory, []);
    assert.equal(screen.getByTestId('audio-count').textContent, '0');
    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);
  });

  it('30. Integration: A delayed User A transcriptions callback cannot populate User B\'s archive', async () => {
    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-A" />);

    const userASessionGen = latestHookApi!.sessionGen;

    // Switch to User B and transition session
    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid="user-B" />);
      latestHookApi?.transitionUser('user-B');
    });

    // Delayed callback arrives from User A with sessionGen = 1
    await act(async () => {
      latestHookApi?.applyTranscriptionsSuccess(userASessionGen, [mockTextSynthesisRecord]);
    });

    // Must be completely ignored
    assert.deepEqual(latestHookApi?.textHistory, []);
    assert.equal(screen.getByTestId('text-count').textContent, '0');
  });

  it('31. Integration: User B\'s recordings and transcriptions hydrate independently', async () => {
    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-A" />);

    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid="user-B" />);
      latestHookApi?.transitionUser('user-B');
    });

    const userBSessionGen = latestHookApi!.sessionGen;
    const mockUserBRecording: AudioToTextRecord = {
      ...mockRecordedAudioRecord,
      id: 'rec-userB-001',
      userId: 'user-B',
      fileName: 'userB_audio.mp3',
    };
    const mockUserBText: TextToAudioRecord = {
      ...mockTextSynthesisRecord,
      id: 'text-userB-002',
      userId: 'user-B',
      textPreview: 'User B executive brief',
      fullText: 'User B executive brief',
    };

    // User B recordings snapshot arrives first
    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(userBSessionGen, [mockUserBRecording]);
    });

    // Recordings hydrated, transcriptions still pending
    assert.equal(latestHookApi?.audioHistory.length, 1);
    assert.equal(latestHookApi?.recordingsLoaded, true);
    assert.equal(latestHookApi?.loadingRecordings, false);
    assert.equal(latestHookApi?.textHistory.length, 0);
    assert.equal(latestHookApi?.transcriptionsLoaded, false);
    assert.equal(latestHookApi?.loadingTranscriptions, true);

    // User B transcriptions snapshot arrives next
    await act(async () => {
      latestHookApi?.applyTranscriptionsSuccess(userBSessionGen, [mockUserBText]);
    });

    // Both now hydrated
    assert.equal(latestHookApi?.textHistory.length, 1);
    assert.equal(latestHookApi?.transcriptionsLoaded, true);
    assert.equal(latestHookApi?.loadingTranscriptions, false);
  });

  it('32. Integration: Same-user organization changes preserve archive state', async () => {
    render(<TestArchiveConsumer authenticatedUid="user-A" />);

    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(1, [mockRecordedAudioRecord]);
      latestHookApi?.applyTranscriptionsSuccess(1, [mockTextSynthesisRecord]);
    });

    assert.equal(latestHookApi?.audioHistory.length, 1);
    assert.equal(latestHookApi?.textHistory.length, 1);

    // Organization change: transitionUser called with same authenticated uid 'user-A'
    let transitionResult: { transitioned: boolean; sessionGen: number } | undefined;
    await act(async () => {
      transitionResult = latestHookApi?.transitionUser('user-A');
    });

    assert.equal(transitionResult?.transitioned, false);
    assert.equal(latestHookApi?.audioHistory.length, 1, 'Records must be preserved across org changes');
    assert.equal(latestHookApi?.textHistory.length, 1, 'Text records must be preserved across org changes');
  });

  it('33. Integration: Logout and guest transitions prevent authenticated archive data from rendering', async () => {
    let renderSnapshotOnLogout: TestConsumerSnapshot | null = null;
    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-A" />);

    await act(async () => {
      latestHookApi?.applyRecordingsSuccess(1, [mockRecordedAudioRecord]);
      latestHookApi?.applyTranscriptionsSuccess(1, [mockTextSynthesisRecord]);
      latestHookApi?.setSelectedRecordId('rec-target-111');
    });

    assert.equal(screen.getByTestId('audio-count').textContent, '1');

    onRenderSpy = (snap) => {
      if (!renderSnapshotOnLogout) {
        renderSnapshotOnLogout = snap;
      }
    };

    // Logout: authenticatedUid becomes null (Guest/Unauthenticated)
    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid={null} />);
    });

    assert.ok(renderSnapshotOnLogout);
    assert.deepEqual(renderSnapshotOnLogout.audioHistory, []);
    assert.deepEqual(renderSnapshotOnLogout.textHistory, []);
    assert.equal(renderSnapshotOnLogout.selectedRecordId, null);
    assert.equal(screen.getByTestId('audio-count').textContent, '0');
    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);
  });

  it('34. Integration: Re-authentication as User A after User B does not expose User B\'s records', async () => {
    let renderSnapshotOnReAuth: TestConsumerSnapshot | null = null;
    const { rerender } = render(<TestArchiveConsumer authenticatedUid="user-B" />);

    await act(async () => {
      latestHookApi?.transitionUser('user-B');
      latestHookApi?.applyRecordingsSuccess(latestHookApi!.sessionGen, [{
        ...mockRecordedAudioRecord,
        id: 'rec-userB-999',
        fileName: 'confidential_user_b.mp3',
      }]);
    });

    assert.ok(screen.getByText('confidential_user_b.mp3'));

    onRenderSpy = (snap) => {
      if (!renderSnapshotOnReAuth) {
        renderSnapshotOnReAuth = snap;
      }
    };

    // Re-authenticate as User A
    await act(async () => {
      rerender(<TestArchiveConsumer authenticatedUid="user-A" />);
    });

    // User B's record is immediately gated off during render
    assert.ok(renderSnapshotOnReAuth);
    assert.deepEqual(renderSnapshotOnReAuth.audioHistory, []);
    assert.equal(screen.getByTestId('audio-count').textContent, '0');
    assert.equal(screen.queryByText('confidential_user_b.mp3'), null);
  });

  it('35. End-to-end component rendering: HistoryDashboard fed by useArchiveSession isolates accounts', async () => {
    let bridgeHookApi: ReturnType<typeof useArchiveSession> | null = null;
    function TestAppArchiveBridge({ authenticatedUid }: { authenticatedUid: string | null }) {
      const session = useArchiveSession(authenticatedUid);
      bridgeHookApi = session;
      return (
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: session.audioHistory,
            textHistory: session.textHistory,
            selectedRecordId: session.selectedRecordId,
            selectedRecordType: session.selectedRecordType,
            isRecordingsLoading: session.loadingRecordings,
            hasLoadedRecordings: session.recordingsLoaded,
            isTranscriptionsLoading: session.loadingTranscriptions,
            hasLoadedTranscriptions: session.transcriptionsLoaded,
          })}
        />
      );
    }

    const { rerender } = render(<TestAppArchiveBridge authenticatedUid="user-A" />);

    // Hydrate User A data via Hook Api
    await act(async () => {
      bridgeHookApi?.applyRecordingsSuccess(1, [mockRecordedAudioRecord]);
    });

    // HistoryDashboard displays User A recording
    assert.ok(screen.getByText('board_meeting_recording.mp3'));

    // Switch account to User B: render pass must immediately remove User A's recording
    await act(async () => {
      rerender(<TestAppArchiveBridge authenticatedUid="user-B" />);
    });

    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);
  });

  // --------------------------------------------------------------------------
  // Production useArchiveLifecycle Integration Tests (Scenarios A through G)
  // --------------------------------------------------------------------------

  interface LifecycleRenderSnapshot {
    sessionGen: number;
    ownerUid: string | null;
    audioHistory: AudioToTextRecord[];
    textHistory: TextToAudioRecord[];
    selectedRecordId: string | null;
    loadingRecordings: boolean;
    recordingsLoaded: boolean;
    loadingTranscriptions: boolean;
    transcriptionsLoaded: boolean;
    recordingsError: string | null;
    transcriptionsError: string | null;
  }

  interface MockSub<T> {
    uid: string;
    onSuccess: (records: T[]) => void;
    onError: (err: any) => void;
    unsubscribed: boolean;
  }

  let activeRecordingsSubs: MockSub<AudioToTextRecord>[] = [];
  let activeTranscriptionsSubs: MockSub<TextToAudioRecord>[] = [];
  let lifecycleRenderSpy: ((snap: LifecycleRenderSnapshot) => void) | null = null;
  let latestLifecycleSession: ReturnType<typeof useArchiveLifecycle> | null = null;

  function mockSubRecordings(
    uid: string,
    onSuccess: (records: AudioToTextRecord[]) => void,
    onError: (err: any) => void
  ) {
    const sub: MockSub<AudioToTextRecord> = { uid, onSuccess, onError, unsubscribed: false };
    activeRecordingsSubs.push(sub);
    return () => {
      sub.unsubscribed = true;
    };
  }

  function mockSubTranscriptions(
    uid: string,
    onSuccess: (records: TextToAudioRecord[]) => void,
    onError: (err: any) => void
  ) {
    const sub: MockSub<TextToAudioRecord> = { uid, onSuccess, onError, unsubscribed: false };
    activeTranscriptionsSubs.push(sub);
    return () => {
      sub.unsubscribed = true;
    };
  }

  function TestLifecycleHost({
    authStatus,
    user,
  }: {
    authStatus: AuthStatus;
    user: { uid: string } | null;
  }) {
    const session = useArchiveLifecycle({
      authStatus,
      user,
      subscribeRecordings: mockSubRecordings,
      subscribeTranscriptions: mockSubTranscriptions,
    });
    latestLifecycleSession = session;

    if (lifecycleRenderSpy) {
      lifecycleRenderSpy({
        sessionGen: session.sessionGen,
        ownerUid: session.ownerUid,
        audioHistory: session.audioHistory,
        textHistory: session.textHistory,
        selectedRecordId: session.selectedRecordId,
        loadingRecordings: session.loadingRecordings,
        recordingsLoaded: session.recordingsLoaded,
        loadingTranscriptions: session.loadingTranscriptions,
        transcriptionsLoaded: session.transcriptionsLoaded,
        recordingsError: session.recordingsError,
        transcriptionsError: session.transcriptionsError,
      });
    }

    return (
      <div data-testid="lifecycle-host">
        <span data-testid="lc-uid">{session.ownerUid || 'anonymous'}</span>
        <span data-testid="lc-gen">{session.sessionGen}</span>
        <span data-testid="lc-audio-count">{session.audioHistory.length}</span>
        <span data-testid="lc-text-count">{session.textHistory.length}</span>
        {session.audioHistory.map((rec) => (
          <span key={rec.id} data-testid="lc-audio-item">{rec.fileName}</span>
        ))}
        {session.textHistory.map((rec) => (
          <span key={rec.id} data-testid="lc-text-item">{rec.textPreview}</span>
        ))}
      </div>
    );
  }

  it('36. Lifecycle Scenario A: Initial authentication establishes subscriptions and hydrates collections', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;

    const { rerender } = render(
      <TestLifecycleHost authStatus={AuthStatus.UNAUTHENTICATED} user={null} />
    );

    // Initially unauthenticated: no subscriptions active
    assert.equal(activeRecordingsSubs.length, 0);
    assert.equal(activeTranscriptionsSubs.length, 0);

    // Transition to authenticated User A
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
      );
    });

    // Subscriptions created for User A
    assert.equal(activeRecordingsSubs.length, 1);
    assert.equal(activeRecordingsSubs[0].uid, 'user-A');
    assert.equal(activeTranscriptionsSubs.length, 1);
    assert.equal(activeTranscriptionsSubs[0].uid, 'user-A');

    // Deliver Firestore snapshot data
    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
      activeTranscriptionsSubs[0].onSuccess([mockTextSynthesisRecord]);
    });

    // Both collections are hydrated and rendered
    assert.equal(screen.getByTestId('lc-audio-count').textContent, '1');
    assert.equal(screen.getByTestId('lc-text-count').textContent, '1');
    assert.ok(screen.getByText('board_meeting_recording.mp3'));
    assert.ok(screen.getByText(/Weekly executive synthesis overview/));
    assert.equal(latestLifecycleSession?.recordingsLoaded, true);
    assert.equal(latestLifecycleSession?.transcriptionsLoaded, true);
  });

  it('37. Lifecycle Scenario B: Account switch enforces render-time isolation and rejects stale callbacks', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];

    const { rerender } = render(
      <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
      latestLifecycleSession?.setSelectedRecordId('rec-target-111');
    });

    assert.equal(screen.getByTestId('lc-audio-count').textContent, '1');
    const userASubRecording = activeRecordingsSubs[0];

    // Spy on render pass during account switch
    let renderPassOnSwitch: LifecycleRenderSnapshot | null = null;
    lifecycleRenderSpy = (snap) => {
      if (!renderPassOnSwitch) {
        renderPassOnSwitch = snap;
      }
    };

    // Switch directly from User A to User B
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
      );
    });

    // Render pass synchronously purged User A's data before effects
    assert.ok(renderPassOnSwitch);
    assert.deepEqual(renderPassOnSwitch.audioHistory, []);
    assert.deepEqual(renderPassOnSwitch.textHistory, []);
    assert.equal(renderPassOnSwitch.selectedRecordId, null);

    // Old User A subscription was cancelled
    assert.equal(userASubRecording.unsubscribed, true);

    // New User B subscriptions created
    assert.equal(activeRecordingsSubs.length, 2);
    assert.equal(activeRecordingsSubs[1].uid, 'user-B');

    // Stale late response arrives from User A's cancelled subscription
    await act(async () => {
      userASubRecording.onSuccess([{
        ...mockRecordedAudioRecord,
        id: 'rec-stale-userA',
        fileName: 'leaked_userA.mp3',
      }]);
    });

    // Stale response was rejected; User B's archive remains clean
    assert.equal(screen.getByTestId('lc-audio-count').textContent, '0');
    assert.equal(screen.queryByText('leaked_userA.mp3'), null);

    // Legitimate response for User B arrives
    await act(async () => {
      activeRecordingsSubs[1].onSuccess([{
        ...mockRecordedAudioRecord,
        id: 'rec-userB-valid',
        fileName: 'legit_userB.mp3',
      }]);
    });

    assert.equal(screen.getByTestId('lc-audio-count').textContent, '1');
    assert.ok(screen.getByText('legit_userB.mp3'));
  });

  it('38. Lifecycle Scenario C: Logout tears down listeners and clears archive state', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;

    const { rerender } = render(
      <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
    );

    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
      latestLifecycleSession?.setSelectedRecordId('rec-target-111');
    });

    assert.equal(screen.getByTestId('lc-audio-count').textContent, '1');
    const userBSubRecording = activeRecordingsSubs[0];

    // User logs out
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.UNAUTHENTICATED} user={null} />
      );
    });

    // Listener was cleaned up
    assert.equal(userBSubRecording.unsubscribed, true);

    // Archive data and selections are empty
    assert.equal(screen.getByTestId('lc-audio-count').textContent, '0');
    assert.equal(latestLifecycleSession?.selectedRecordId, null);
    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);

    // Late callback after logout cannot re-populate
    await act(async () => {
      userBSubRecording.onSuccess([mockRecordedAudioRecord]);
    });

    assert.equal(screen.getByTestId('lc-audio-count').textContent, '0');
  });

  it('39. Lifecycle Scenario D: Re-authentication increments generation and accepts only fresh data', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;

    const { rerender } = render(
      <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
    );

    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
    });
    assert.equal(screen.getByTestId('lc-audio-count').textContent, '1');
    const firstSub = activeRecordingsSubs[0];

    // Logout
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.UNAUTHENTICATED} user={null} />
      );
    });
    assert.equal(screen.getByTestId('lc-audio-count').textContent, '0');

    // Re-authenticate as User B
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
      );
    });

    assert.equal(activeRecordingsSubs.length, 2);
    const secondSub = activeRecordingsSubs[1];

    // Delayed callback from first session
    await act(async () => {
      firstSub.onSuccess([{
        ...mockRecordedAudioRecord,
        fileName: 'old_session_ghost.mp3',
      }]);
    });
    assert.equal(screen.queryByText('old_session_ghost.mp3'), null);

    // Fresh callback from second session
    await act(async () => {
      secondSub.onSuccess([{
        ...mockRecordedAudioRecord,
        fileName: 'new_session_fresh.mp3',
      }]);
    });
    assert.ok(screen.getByText('new_session_fresh.mp3'));
  });

  it('40. Lifecycle Scenario E: Independent collection hydration and error isolation', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;

    render(
      <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-E' }} />
    );

    // Step 1: Recordings loads successfully while Transcriptions is still loading
    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
    });

    assert.equal(latestLifecycleSession?.recordingsLoaded, true);
    assert.equal(latestLifecycleSession?.loadingRecordings, false);
    assert.equal(latestLifecycleSession?.recordingsError, null);
    assert.equal(latestLifecycleSession?.transcriptionsLoaded, false);
    assert.equal(latestLifecycleSession?.loadingTranscriptions, true);

    // Step 2: Transcriptions encounters an error
    await act(async () => {
      activeTranscriptionsSubs[0].onError(new Error('Permission denied on transcriptions'));
    });

    assert.equal(latestLifecycleSession?.transcriptionsLoaded, true);
    assert.equal(latestLifecycleSession?.loadingTranscriptions, false);
    assert.equal(latestLifecycleSession?.transcriptionsError, 'Permission denied on transcriptions');

    // Recordings remains fully intact and unaffected
    assert.equal(latestLifecycleSession?.recordingsLoaded, true);
    assert.equal(latestLifecycleSession?.recordingsError, null);
    assert.equal(latestLifecycleSession?.audioHistory.length, 1);
    assert.ok(screen.getByText('board_meeting_recording.mp3'));
  });

  it('41. Lifecycle Scenario F: Rapid repeated identity switches cleanly tear down listeners and isolate renders', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;

    const { rerender } = render(
      <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    const subA1 = activeRecordingsSubs[0];

    // Rapid switch to User B
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
      );
    });
    const subB = activeRecordingsSubs[1];

    // Rapid switch back to User A
    await act(async () => {
      rerender(
        <TestLifecycleHost authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
      );
    });
    const subA2 = activeRecordingsSubs[2];

    // Intermediate listeners must be cancelled
    assert.equal(subA1.unsubscribed, true);
    assert.equal(subB.unsubscribed, true);
    assert.equal(subA2.unsubscribed, false);

    // Late responses from subA1 and subB are rejected
    await act(async () => {
      subA1.onSuccess([{ ...mockRecordedAudioRecord, fileName: 'stale_a1.mp3' }]);
      subB.onSuccess([{ ...mockRecordedAudioRecord, fileName: 'stale_b.mp3' }]);
    });
    assert.equal(screen.queryByText('stale_a1.mp3'), null);
    assert.equal(screen.queryByText('stale_b.mp3'), null);

    // Valid response from subA2 is accepted
    await act(async () => {
      subA2.onSuccess([{ ...mockRecordedAudioRecord, fileName: 'current_a2.mp3' }]);
    });
    assert.ok(screen.getByText('current_a2.mp3'));
  });

  it('42. Lifecycle Scenario G: Guest and unauthenticated states do not subscribe and hold no user data', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;

    render(
      <TestLifecycleHost authStatus={AuthStatus.UNAUTHENTICATED} user={null} />
    );

    assert.equal(activeRecordingsSubs.length, 0);
    assert.equal(activeTranscriptionsSubs.length, 0);
    assert.equal(screen.getByTestId('lc-audio-count').textContent, '0');
    assert.equal(screen.getByTestId('lc-text-count').textContent, '0');
    assert.equal(latestLifecycleSession?.recordingsLoaded, true);
    assert.equal(latestLifecycleSession?.transcriptionsLoaded, true);
    assert.equal(latestLifecycleSession?.loadingRecordings, false);
    assert.equal(latestLifecycleSession?.loadingTranscriptions, false);
  });

  it('43. End-to-end component lifecycle: HistoryDashboard driven by useArchiveLifecycle handles account switch cleanly', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];

    function TestAppArchiveBridgeLifecycle({
      authStatus,
      user,
    }: {
      authStatus: AuthStatus;
      user: { uid: string } | null;
    }) {
      const session = useArchiveLifecycle({
        authStatus,
        user,
        subscribeRecordings: mockSubRecordings,
        subscribeTranscriptions: mockSubTranscriptions,
      });

      return (
        <HistoryDashboard
          {...createHistoryProps({
            audioHistory: session.audioHistory,
            textHistory: session.textHistory,
            selectedRecordId: session.selectedRecordId,
            selectedRecordType: session.selectedRecordType,
            isRecordingsLoading: session.loadingRecordings,
            hasLoadedRecordings: session.recordingsLoaded,
            isTranscriptionsLoading: session.loadingTranscriptions,
            hasLoadedTranscriptions: session.transcriptionsLoaded,
          })}
        />
      );
    }

    const { rerender } = render(
      <TestAppArchiveBridgeLifecycle authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    // User A receives recording
    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
    });

    // HistoryDashboard displays User A recording
    assert.ok(screen.getByText('board_meeting_recording.mp3'));

    // Switch account to User B
    await act(async () => {
      rerender(
        <TestAppArchiveBridgeLifecycle authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
      );
    });

    // User A recording is immediately absent
    assert.equal(screen.queryByText('board_meeting_recording.mp3'), null);

    // User B receives their own recording
    await act(async () => {
      activeRecordingsSubs[1].onSuccess([{
        ...mockRecordedAudioRecord,
        id: 'rec-userB-only',
        fileName: 'quarterly_earnings_userB.mp3',
      }]);
    });

    assert.ok(screen.getByText('quarterly_earnings_userB.mp3'));
  });

  // --------------------------------------------------------------------------
  // Asynchronous Archive Mutation Session-Awareness Tests (Step 3)
  // --------------------------------------------------------------------------

  it('44. Pure Unit: applySessionAwareAudioMutation & applySessionAwareTextMutation enforce strict UID & generation match', () => {
    const initialState = {
      ...createInitialArchiveSessionState('user-A'),
      sessionGen: 2,
    };

    // Valid mutation: matching UID and matching generation
    const validAudioResult = applySessionAwareAudioMutation(
      initialState,
      'user-A',
      2,
      [mockRecordedAudioRecord]
    );
    assert.equal(validAudioResult.applied, true);
    assert.equal(validAudioResult.state.audioHistory.length, 1);
    assert.equal(validAudioResult.state.audioHistory[0].id, 'rec-target-111');

    // Mismatched UID
    const invalidUidResult = applySessionAwareAudioMutation(
      initialState,
      'user-B',
      2,
      [mockRecordedAudioRecord]
    );
    assert.equal(invalidUidResult.applied, false);
    assert.equal(invalidUidResult.state.audioHistory.length, 0);

    // Mismatched Generation
    const invalidGenResult = applySessionAwareAudioMutation(
      initialState,
      'user-A',
      1,
      [mockRecordedAudioRecord]
    );
    assert.equal(invalidGenResult.applied, false);
    assert.equal(invalidGenResult.state.audioHistory.length, 0);

    // Valid Text Mutation
    const validTextResult = applySessionAwareTextMutation(
      initialState,
      'user-A',
      2,
      [mockTextSynthesisRecord]
    );
    assert.equal(validTextResult.applied, true);
    assert.equal(validTextResult.state.textHistory.length, 1);

    // Invalid Text Mutation
    const invalidTextResult = applySessionAwareTextMutation(
      initialState,
      'user-B',
      2,
      [mockTextSynthesisRecord]
    );
    assert.equal(invalidTextResult.applied, false);
    assert.equal(invalidTextResult.state.textHistory.length, 0);
  });

  it('45. Production Orchestration: Pending asynchronous saveAudioRecord under User A does not insert into User B after account switch', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;
    let activeSessionApi: ReturnType<typeof useArchiveLifecycle> | null = null;
    let pendingPersistResolver: (() => void) | null = null;
    let userAProjectActivityLogged = false;
    let userALogActionCalled = false;
    let userBProjectActivityLogged = false;

    function AsyncSaveTestComponent({
      authStatus,
      user,
    }: {
      authStatus: AuthStatus;
      user: { uid: string } | null;
    }) {
      const session = useArchiveLifecycle({
        authStatus,
        user,
        subscribeRecordings: mockSubRecordings,
        subscribeTranscriptions: mockSubTranscriptions,
      });
      activeSessionApi = session;

      return (
        <div data-testid="async-save-root">
          <span data-testid="active-uid">{session.ownerUid || 'none'}</span>
          <span data-testid="audio-count">{session.audioHistory.length}</span>
          {session.audioHistory.map((r) => (
            <span key={r.id} data-testid="audio-item">
              {r.fileName}
            </span>
          ))}
        </div>
      );
    }

    // Step 1: Start under User A
    const { rerender } = render(
      <AsyncSaveTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    assert.equal(screen.getByTestId('active-uid').textContent, 'user-A');
    assert.equal(screen.getByTestId('audio-count').textContent, '0');

    // Step 2: Trigger production save under User A with pending persistence
    const userARecord: AudioToTextRecord = {
      ...mockRecordedAudioRecord,
      id: 'rec-user-A-secret',
      fileName: 'confidential_user_A_meeting.mp3',
      projectId: 'proj-A-confidential',
    };

    const savePromiseUserA = executeSaveAudioRecord({
      record: userARecord,
      authStatus: AuthStatus.LOGGED_IN,
      user: { uid: 'user-A', email: 'userA@example.com' },
      userProfile: { displayName: 'User A' },
      currentOrg: { id: 'org-1', name: 'Acme Corp' },
      archiveSession: activeSessionApi!,
      persistRecord: async () => {
        await new Promise<void>((resolve) => {
          pendingPersistResolver = resolve;
        });
      },
      logProjectActivity: async () => {
        userAProjectActivityLogged = true;
      },
      logAction: async () => {
        userALogActionCalled = true;
      },
    });

    assert.ok(pendingPersistResolver);

    // Step 3: Switch active archive session to User B
    await act(async () => {
      rerender(
        <AsyncSaveTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
      );
    });

    assert.equal(screen.getByTestId('active-uid').textContent, 'user-B');
    assert.equal(screen.getByTestId('audio-count').textContent, '0');

    // Step 4: Resolve User A's pending persistence operation
    let saveResultUserA: Awaited<typeof savePromiseUserA>;
    await act(async () => {
      pendingPersistResolver!();
      saveResultUserA = await savePromiseUserA;
    });

    // Step 5: Assert User A's save mutation was rejected and marked as stale
    assert.equal(saveResultUserA!.applied, false);
    assert.equal(saveResultUserA!.staleDiscarded, true);

    // Step 6: Assert User A's record was not inserted into User B's archive or DOM
    assert.equal(screen.getByTestId('audio-count').textContent, '0');
    assert.equal(screen.queryByText('confidential_user_A_meeting.mp3'), null);
    assert.deepEqual(activeSessionApi!.audioHistory, []);

    // Assert that no stale-session activity side effect was performed
    assert.equal(userAProjectActivityLogged, false);
    assert.equal(userALogActionCalled, false);

    // Step 7: Confirm that a normal save under current session (User B) still works
    const userBRecord: AudioToTextRecord = {
      ...mockRecordedAudioRecord,
      id: 'rec-user-B-legit',
      fileName: 'user_B_authorized_file.mp3',
      projectId: 'proj-B-legit',
    };

    let saveResultUserB: Awaited<typeof savePromiseUserA>;
    await act(async () => {
      saveResultUserB = await executeSaveAudioRecord({
        record: userBRecord,
        authStatus: AuthStatus.LOGGED_IN,
        user: { uid: 'user-B', email: 'userB@example.com' },
        userProfile: { displayName: 'User B' },
        currentOrg: { id: 'org-1', name: 'Acme Corp' },
        archiveSession: activeSessionApi!,
        persistRecord: async () => {},
        logProjectActivity: async () => {
          userBProjectActivityLogged = true;
        },
      });
    });

    assert.equal(saveResultUserB!.applied, true);
    assert.equal(screen.getByTestId('audio-count').textContent, '1');
    assert.ok(screen.getByText('user_B_authorized_file.mp3'));
    assert.equal(activeSessionApi!.audioHistory[0].id, 'rec-user-B-legit');
    assert.equal(userBProjectActivityLogged, true);
  });

  it('46. Production Orchestration: Stale asynchronous saveAudioRecord during logout does not pollute unauthenticated/guest state', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;
    let activeSessionApi: ReturnType<typeof useArchiveLifecycle> | null = null;
    let pendingPersistResolver: (() => void) | null = null;
    let projectActivityLogged = false;

    function LogoutSaveTestComponent({
      authStatus,
      user,
    }: {
      authStatus: AuthStatus;
      user: { uid: string } | null;
    }) {
      const session = useArchiveLifecycle({
        authStatus,
        user,
        subscribeRecordings: mockSubRecordings,
        subscribeTranscriptions: mockSubTranscriptions,
      });
      activeSessionApi = session;
      return <div data-testid="logout-audio-count">{session.audioHistory.length}</div>;
    }

    const { rerender } = render(
      <LogoutSaveTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    const savePromise = executeSaveAudioRecord({
      record: { ...mockRecordedAudioRecord, projectId: 'proj-A' },
      authStatus: AuthStatus.LOGGED_IN,
      user: { uid: 'user-A', email: 'userA@example.com' },
      archiveSession: activeSessionApi!,
      persistRecord: async () => {
        await new Promise<void>((resolve) => {
          pendingPersistResolver = resolve;
        });
      },
      logProjectActivity: async () => {
        projectActivityLogged = true;
      },
    });

    // User logs out while write is in flight
    await act(async () => {
      rerender(
        <LogoutSaveTestComponent authStatus={AuthStatus.UNAUTHENTICATED} user={null} />
      );
    });

    // Write finishes after logout
    let saveResult: Awaited<typeof savePromise>;
    await act(async () => {
      pendingPersistResolver!();
      saveResult = await savePromise;
    });

    assert.equal(saveResult!.applied, false);
    assert.equal(saveResult!.staleDiscarded, true);
    assert.equal(screen.getByTestId('logout-audio-count').textContent, '0');
    assert.deepEqual(activeSessionApi!.audioHistory, []);
    assert.equal(projectActivityLogged, false);
  });

  it('47. Production Orchestration: Stale asynchronous saveAudioRecord across re-authentication is rejected by generation check', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;
    let activeSessionApi: ReturnType<typeof useArchiveLifecycle> | null = null;
    let pendingPersistResolver: (() => void) | null = null;

    function ReauthSaveTestComponent({
      authStatus,
      user,
    }: {
      authStatus: AuthStatus;
      user: { uid: string } | null;
    }) {
      const session = useArchiveLifecycle({
        authStatus,
        user,
        subscribeRecordings: mockSubRecordings,
        subscribeTranscriptions: mockSubTranscriptions,
      });
      activeSessionApi = session;
      return <div data-testid="reauth-audio-count">{session.audioHistory.length}</div>;
    }

    const { rerender } = render(
      <ReauthSaveTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    const savePromiseFromSession1 = executeSaveAudioRecord({
      record: mockRecordedAudioRecord,
      authStatus: AuthStatus.LOGGED_IN,
      user: { uid: 'user-A' },
      archiveSession: activeSessionApi!,
      persistRecord: async () => {
        await new Promise<void>((resolve) => {
          pendingPersistResolver = resolve;
        });
      },
    });

    // User A logs out
    await act(async () => {
      rerender(
        <ReauthSaveTestComponent authStatus={AuthStatus.UNAUTHENTICATED} user={null} />
      );
    });

    // User A logs back in (generation increments)
    await act(async () => {
      rerender(
        <ReauthSaveTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
      );
    });

    // Pending save from session 1 resolves
    let saveResult: Awaited<typeof savePromiseFromSession1>;
    await act(async () => {
      pendingPersistResolver!();
      saveResult = await savePromiseFromSession1;
    });

    // Rejected because generation drifted despite UID being identical
    assert.equal(saveResult!.applied, false);
    assert.equal(saveResult!.staleDiscarded, true);
    assert.equal(screen.getByTestId('reauth-audio-count').textContent, '0');
    assert.deepEqual(activeSessionApi!.audioHistory, []);
  });

  it('48. Production Orchestration: Stale asynchronous AI summarization is rejected after account switch', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;
    let activeSessionApi: ReturnType<typeof useArchiveLifecycle> | null = null;
    let pendingSummarizeResolver: (() => void) | null = null;
    let updateAudioRecordCalledWithSummary: CallSummary | null = null;

    const userASummary: CallSummary = {
      mainTopic: 'Stale User A Topic',
      keyPoints: ['Stale Key Point'],
      actionItems: ['Stale Action Item'],
      decisions: ['Stale Decision'],
    };

    const userBSummary: CallSummary = {
      mainTopic: 'Original User B Topic',
      keyPoints: ['Original User B Point'],
      actionItems: ['Original Action Item'],
      decisions: ['Original Decision'],
    };

    function SummarizeTestComponent({
      authStatus,
      user,
    }: {
      authStatus: AuthStatus;
      user: { uid: string } | null;
    }) {
      const session = useArchiveLifecycle({
        authStatus,
        user,
        subscribeRecordings: mockSubRecordings,
        subscribeTranscriptions: mockSubTranscriptions,
      });
      activeSessionApi = session;
      return <div data-testid="summarize-count">{session.audioHistory.length}</div>;
    }

    const { rerender } = render(
      <SummarizeTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-A' }} />
    );

    // Populate record for User A
    await act(async () => {
      activeRecordingsSubs[0].onSuccess([mockRecordedAudioRecord]);
    });
    assert.equal(activeSessionApi!.audioHistory.length, 1);

    // Start production summarization under User A
    const summarizePromise = executeSummarizeTranscript({
      recordId: 'rec-target-111',
      audioHistory: activeSessionApi!.audioHistory,
      authStatus: AuthStatus.LOGGED_IN,
      user: { uid: 'user-A' },
      plan: 'free',
      archiveSession: activeSessionApi!,
      checkThinkingLimit: () => true,
      summarizeTranscriptFn: async () => {
        await new Promise<void>((resolve) => {
          pendingSummarizeResolver = resolve;
        });
        return userASummary;
      },
      updateAudioRecordFn: async (updated) => {
        updateAudioRecordCalledWithSummary = updated.summary || null;
      },
    });

    // Switch to User B
    await act(async () => {
      rerender(
        <SummarizeTestComponent authStatus={AuthStatus.LOGGED_IN} user={{ uid: 'user-B' }} />
      );
    });

    // Populate User B's record with same ID
    await act(async () => {
      activeRecordingsSubs[1].onSuccess([
        { ...mockRecordedAudioRecord, id: 'rec-target-111', summary: userBSummary },
      ]);
    });
    assert.equal(activeSessionApi!.audioHistory[0].summary?.mainTopic, 'Original User B Topic');

    // User A's summarization resolves
    let summarizeResult: Awaited<typeof summarizePromise>;
    await act(async () => {
      pendingSummarizeResolver!();
      summarizeResult = await summarizePromise;
    });

    // Rejected; User B's record summary was NOT updated or overwritten by User A's stale summary
    assert.equal(summarizeResult!.applied, false);
    assert.equal(summarizeResult!.staleDiscarded, true);
    assert.equal(updateAudioRecordCalledWithSummary, null);
    assert.equal(activeSessionApi!.audioHistory[0].summary?.mainTopic, 'Original User B Topic');
  });

  it('49. Guest mode preserves synchronous local state mutations without session rejection', async () => {
    activeRecordingsSubs = [];
    activeTranscriptionsSubs = [];
    lifecycleRenderSpy = null;
    let activeSessionApi: ReturnType<typeof useArchiveLifecycle> | null = null;

    function GuestTestComponent() {
      const session = useArchiveLifecycle({
        authStatus: AuthStatus.GUEST,
        user: null,
      });
      activeSessionApi = session;

      return (
        <div data-testid="guest-root">
          <span data-testid="guest-count">{session.audioHistory.length}</span>
        </div>
      );
    }

    render(<GuestTestComponent />);

    // In guest mode, saveAudioRecord calls setAudioHistory directly without Firestore persistence
    await act(async () => {
      activeSessionApi!.setAudioHistory((prev) => [mockRecordedAudioRecord, ...prev]);
    });

    assert.equal(screen.getByTestId('guest-count').textContent, '1');
    assert.equal(activeSessionApi!.audioHistory[0].id, 'rec-target-111');
  });
});
