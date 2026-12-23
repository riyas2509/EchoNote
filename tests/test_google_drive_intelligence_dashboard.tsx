/**
 * tests/test_google_drive_intelligence_dashboard.tsx
 *
 * EchoNote — Google Drive Intelligence Dashboard
 * Milestone 1: File Processing Dashboard Verification Suite
 *
 * Tests the production React component `components/GoogleDriveIntelligenceDashboard.tsx`
 * in an authentic JSDOM environment with React Testing Library and simulated network boundaries.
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
const React = (await import('react')).default;
const { render, screen, fireEvent, waitFor, cleanup, act } = await import('@testing-library/react');
const { GoogleDriveIntelligenceDashboard } = await import('../components/GoogleDriveIntelligenceDashboard.tsx');
import type { MonitoredFolderSummary } from '../services/googleDriveClient.ts';
import type { MonitoredSourceFileItem } from '../services/monitoredSourceClient.ts';
import type {
  AggregatedFolderKeyword,
  AggregatedFolderSpeaker,
  MonitoredSourceAnalytics
} from '../types.ts';

// ----------------------------------------------------------------------------
// 3. Mock Fixtures
// ----------------------------------------------------------------------------

const mockFolders: MonitoredFolderSummary[] = [
  {
    id: 'source-folder-1',
    organizationId: 'org-test-1',
    userId: 'user-1',
    sourceType: 'google_drive',
    folderId: 'gdrive-folder-123',
    displayName: 'Executive Board Audio',
    status: 'active',
    credentialRef: 'cred-1',
    lastSyncAt: '2026-11-25T10:00:00.000Z',
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
  },
  {
    id: 'source-folder-2',
    organizationId: 'org-test-1',
    userId: 'user-1',
    sourceType: 'google_drive',
    folderId: 'gdrive-folder-456',
    displayName: 'Product Standups',
    status: 'paused',
    credentialRef: 'cred-1',
    lastSyncAt: '2026-11-24T18:00:00.000Z',
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-24T18:00:00.000Z',
  },
];

const mockAnalytics: MonitoredSourceAnalytics = {
  sourceId: 'source-folder-1',
  folderName: 'Executive Board Audio',
  monitoringStatus: 'active',
  lastSuccessfulSyncAt: '2026-11-25T10:00:00.000Z',
  totalDiscoveredFiles: 10,
  completedFiles: 6,
  pendingFiles: 1,
  enqueuedFiles: 1,
  processingFiles: 1,
  failedFiles: 1,
  deferredFiles: 0,
  supersededFiles: 0,
  totalUniqueIndexedRecordings: 6,
  totalUniqueKeywords: 24,
  totalKeywordOccurrences: 85,
  topKeywords: [
    {
      keyword: 'Revenue',
      normalizedKeyword: 'revenue',
      totalOccurrences: 15,
      recordingCount: 4,
    },
    {
      keyword: 'Roadmap',
      normalizedKeyword: 'roadmap',
      totalOccurrences: 12,
      recordingCount: 3,
    },
    {
      keyword: 'Engineering',
      normalizedKeyword: 'engineering',
      totalOccurrences: 9,
      recordingCount: 3,
    },
  ],
  speakerCount: 5,
  speakerRosterSummary: [
    {
      displayName: 'Alice (VP Eng)',
      recordingCount: 4,
      recordings: [
        {
          recordingId: 'rec-target-111',
          fileName: 'board_meeting_nov_2026.mp3',
          diarizationKey: 'Speaker 1',
          isCustomName: true,
        },
      ],
    },
    {
      displayName: 'Bob (CFO)',
      recordingCount: 3,
      recordings: [
        {
          recordingId: 'rec-target-111',
          fileName: 'board_meeting_nov_2026.mp3',
          diarizationKey: 'Speaker 2',
          isCustomName: true,
        },
      ],
    },
  ],
  indexingFreshness: 'up_to_date',
  lastAnalyticsUpdate: '2026-11-25T10:15:00.000Z',
};

const mockKeywordsPage1: AggregatedFolderKeyword[] = [
  {
    keyword: 'Revenue',
    normalizedKeyword: 'revenue',
    totalOccurrences: 15,
    recordingCount: 4,
    recordings: [
      {
        recordingId: 'rec-target-111',
        fileName: 'board_meeting_nov_2026.mp3',
        occurrences: 8,
        speakerDistribution: { Alice: 5, Bob: 3 },
      },
      {
        recordingId: 'rec-target-444',
        fileName: 'summary_only_session.mp3',
        occurrences: 7,
        speakerDistribution: { Carol: 7 },
      },
    ],
  },
  {
    keyword: 'Roadmap',
    normalizedKeyword: 'roadmap',
    totalOccurrences: 12,
    recordingCount: 3,
    recordings: [
      {
        recordingId: 'rec-target-111',
        fileName: 'board_meeting_nov_2026.mp3',
        occurrences: 12,
        speakerDistribution: { Alice: 12 },
      },
    ],
  },
];

const mockSpeakersPage1: AggregatedFolderSpeaker[] = [
  {
    speakerId: 'rec-target-111:Speaker 1',
    recordingId: 'rec-target-111',
    fileName: 'board_meeting_nov_2026.mp3',
    diarizationKey: 'Speaker 1',
    displayName: 'Alice (VP Eng)',
    isCustomName: true,
    occurrenceCount: 42,
    firstSpokeTime: 1.5,
    lastSpokeTime: 120.0,
    linkedIdentityId: null,
  },
  {
    speakerId: 'rec-target-444:Speaker 1',
    recordingId: 'rec-target-444',
    fileName: 'summary_only_session.mp3',
    diarizationKey: 'Speaker 1',
    displayName: 'Speaker 1',
    isCustomName: false,
    occurrenceCount: 15,
    firstSpokeTime: 0.0,
    lastSpokeTime: 65.0,
    linkedIdentityId: null,
  },
];

const mockFilesPage1: MonitoredSourceFileItem[] = [
  {
    id: 'file-rec-1',
    sourceId: 'source-folder-1',
    driveFileId: 'drive-audio-001',
    fileName: 'board_meeting_nov_2026.mp3',
    mimeType: 'audio/mp3',
    status: 'completed',
    discoveredAt: '2026-11-25T10:05:00.000Z',
    updatedAt: '2026-11-25T10:12:00.000Z',
    importedAt: '2026-11-25T10:06:00.000Z',
    processedAt: '2026-11-25T10:12:00.000Z',
    contentHash: 'hash-abc-001',
    recordingId: 'rec-target-111',
    attemptCount: 1,
    error: null,
    recording: {
      id: 'rec-target-111',
      status: 'completed',
      contentHash: 'hash-abc-001',
      date: '2026-11-25',
      speakers: ['Speaker 1', 'Speaker 2'],
      speakerMap: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
      keywordCount: 12,
      topKeywords: ['Budget', 'Roadmap', 'Q4'],
      hasSummary: true,
      hasTranscript: true,
      error: null,
    },
  },
  {
    id: 'file-rec-2',
    sourceId: 'source-folder-1',
    driveFileId: 'drive-audio-002',
    fileName: 'strategy_sync.m4a',
    mimeType: 'audio/m4a',
    status: 'processing',
    discoveredAt: '2026-11-25T10:15:00.000Z',
    updatedAt: '2026-11-25T10:16:00.000Z',
    importedAt: '2026-11-25T10:16:00.000Z',
    processedAt: null,
    contentHash: null,
    recordingId: null,
    attemptCount: 1,
    error: null,
    recording: null,
  },
  {
    id: 'file-rec-3',
    sourceId: 'source-folder-1',
    driveFileId: 'drive-audio-003',
    fileName: 'corrupt_audio_chunk.wav',
    mimeType: 'audio/wav',
    status: 'failed',
    discoveredAt: '2026-11-25T09:00:00.000Z',
    updatedAt: '2026-11-25T09:05:00.000Z',
    importedAt: null,
    processedAt: null,
    contentHash: null,
    recordingId: null,
    attemptCount: 3,
    error: 'Audio header decoding failed: invalid byte signature at offset 0x00.',
    recording: null,
  },
  {
    id: 'file-rec-4',
    sourceId: 'source-folder-1',
    driveFileId: 'drive-audio-004',
    fileName: 'summary_only_session.mp3',
    mimeType: 'audio/mp3',
    status: 'completed',
    discoveredAt: '2026-11-25T08:00:00.000Z',
    updatedAt: '2026-11-25T08:20:00.000Z',
    importedAt: '2026-11-25T08:02:00.000Z',
    processedAt: '2026-11-25T08:20:00.000Z',
    contentHash: 'hash-abc-004',
    recordingId: 'rec-target-444',
    attemptCount: 1,
    error: null,
    recording: {
      id: 'rec-target-444',
      status: 'completed',
      contentHash: 'hash-abc-004',
      date: '2026-11-25',
      speakers: ['Speaker 1'],
      speakerMap: { 'Speaker 1': 'Carol' },
      keywordCount: 5,
      topKeywords: ['Review'],
      hasSummary: true,
      hasTranscript: false,
      error: null,
    },
  },
];

describe('GoogleDriveIntelligenceDashboard Component Suite', () => {
  const originalGlobalFetch = globalThis.fetch;
  const originalWindowFetch = (globalThis.window as any).fetch;
  let fetchMockHandler: (url: string, init?: RequestInit) => Promise<Response>;

  beforeEach(() => {
    document.body.innerHTML = '';

    fetchMockHandler = async (url: string) => {
      if (url.includes('/sync')) {
        return new Response(
          JSON.stringify({ success: true, dispatchId: 'disp_default_sync', status: 'completed' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/analytics')) {
        return new Response(JSON.stringify(mockAnalytics), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/keywords')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            keywords: mockKeywordsPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/speakers')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            speakers: mockSpeakersPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/files')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/monitored-sources/')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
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

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      return fetchMockHandler(url, init);
    };

    globalThis.fetch = mockFetch as any;
    (globalThis.window as any).fetch = mockFetch;
    dom.window.fetch = mockFetch as any;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalGlobalFetch;
    (globalThis.window as any).fetch = originalWindowFetch;
    dom.window.fetch = originalWindowFetch;
    document.body.innerHTML = '';
  });

  it('1. Renders loading state initially and populates folder selector', async () => {
    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    // Verify title is rendered
    expectDashboardTitle();

    // Wait for folder selector to be populated with default active folder
    await waitFor(() => {
      const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
      assert.equal(select.value, 'source-folder-1');
    });

    // Check that the folder options are present
    const options = screen.getAllByRole('option');
    assert.ok(options.length >= 2);
  });

  it('2. Correctly renders summary cards with explicit current-page labeling', async () => {
    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      const filesCount = screen.getByTestId('summary-files-count');
      assert.equal(filesCount.textContent, '4');
    });

    // Total = 4
    // Transcribed (completed + hasTranscript) = 1 (file-rec-1)
    const transcribedCount = screen.getByTestId('summary-transcribed-count');
    assert.equal(transcribedCount.textContent, '1');

    // In Pipeline (processing / enqueued / ready) = 1 (file-rec-2)
    const pipelineCount = screen.getByTestId('summary-pipeline-count');
    assert.equal(pipelineCount.textContent, '1');

    // Failed = 1 (file-rec-3)
    const failedCount = screen.getByTestId('summary-failed-count');
    assert.equal(failedCount.textContent, '1');

    // Verify current-page disclaimer text exists in summary cards
    const summaryCards = screen.getByTestId('summary-cards');
    assert.ok(summaryCards.textContent?.includes('Current page statistics'));
  });

  it('3. Renders audio files table with status badges and Google Drive links', async () => {
    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-rec-1'));
    });

    // Check completed badges (both file-rec-1 and file-rec-4 are completed)
    const completedBadges = screen.getAllByTestId('status-badge-completed');
    assert.equal(completedBadges.length, 2);
    // Check processing badge
    assert.ok(screen.getByTestId('status-badge-processing'));
    // Check failed badge
    assert.ok(screen.getByTestId('status-badge-failed'));

    // Check external Google Drive link
    const links = screen.getAllByTitle('View original file in Google Drive') as HTMLAnchorElement[];
    assert.ok(links.length > 0);
    assert.ok(links[0].href.includes('drive-audio-001'));
  });

  it('4. Expands error message when "View error" is clicked on a failed file', async () => {
    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-rec-3'));
    });

    // Initially error details row is not rendered
    assert.equal(screen.queryByTestId('error-details-row-file-rec-3'), null);

    // Click "View error" button
    const viewErrorBtn = screen.getByText('View error');
    fireEvent.click(viewErrorBtn);

    // Now error details row should be rendered with the message
    await waitFor(() => {
      const errorRow = screen.getByTestId('error-details-row-file-rec-3');
      assert.ok(errorRow.textContent?.includes('Audio header decoding failed'));
    });

    // Click "Hide error"
    const hideErrorBtn = screen.getByText('Hide error');
    fireEvent.click(hideErrorBtn);

    assert.equal(screen.queryByTestId('error-details-row-file-rec-3'), null);
  });

  it('5. Invokes onNavigateToTranscript when Transcript or Summary button is clicked', async () => {
    let navigatedRecordId: string | null = null;

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
        onNavigateToTranscript={(recId) => {
          navigatedRecordId = recId;
        }}
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('open-transcript-file-rec-1'));
    });

    // Click Transcript button on file-rec-1
    fireEvent.click(screen.getByTestId('open-transcript-file-rec-1'));
    assert.equal(navigatedRecordId, 'rec-target-111');

    // Click Summary button on file-rec-4
    navigatedRecordId = null;
    fireEvent.click(screen.getByTestId('open-summary-file-rec-4'));
    assert.equal(navigatedRecordId, 'rec-target-444');

    // Inactive actions
    assert.ok(screen.getByTestId('action-not-ready-file-rec-2'));
    assert.ok(screen.getByTestId('action-not-available-file-rec-3'));
  });

  it('6. Handles status filtering and triggers API call with status filter', async () => {
    let capturedUrl: string | null = null;

    fetchMockHandler = async (url: string) => {
      capturedUrl = url;
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          sourceId: 'source-folder-1',
          files: [],
          pagination: { nextCursor: null, hasMore: false, limit: 25 },
        }),
        { status: 200 }
      );
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('status-filter-select'));
    });

    const select = screen.getByTestId('status-filter-select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'failed' } });

    await waitFor(() => {
      assert.ok(capturedUrl?.includes('status=failed'));
    });
  });

  it('7. Handles pagination: Next and Previous navigation', async () => {
    const requestedUrls: string[] = [];

    fetchMockHandler = async (url: string) => {
      requestedUrls.push(url);
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (!url.includes('cursor=')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: [mockFilesPage1[0]],
            pagination: { nextCursor: 'opaque_cursor_page_2', hasMore: true, limit: 25 },
          }),
          { status: 200 }
        );
      } else {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: [mockFilesPage1[1]],
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      const nextBtn = screen.getByTestId('next-page-btn') as HTMLButtonElement;
      assert.equal(nextBtn.disabled, false);
    });

    const prevBtn = screen.getByTestId('prev-page-btn') as HTMLButtonElement;
    assert.equal(prevBtn.disabled, true);

    // Click Next
    fireEvent.click(screen.getByTestId('next-page-btn'));

    await waitFor(() => {
      assert.ok(requestedUrls.some((u) => u.includes('cursor=opaque_cursor_page_2')));
    });

    // On page 2, Previous button should be enabled
    await waitFor(() => {
      assert.equal(prevBtn.disabled, false);
    });

    // Click Previous
    fireEvent.click(prevBtn);

    await waitFor(() => {
      // Re-fetched page 1 without cursor
      const lastUrl = requestedUrls[requestedUrls.length - 1];
      assert.equal(lastUrl.includes('cursor='), false);
    });
  });

  it('8. Renders empty folder state when selected folder has no files', async () => {
    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          sourceId: 'source-folder-1',
          files: [],
          pagination: { nextCursor: null, hasMore: false, limit: 25 },
        }),
        { status: 200 }
      );
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('empty-files-state'));
    });

    assert.ok(screen.getByText('No Audio Files Found'));
  });

  it('9. Renders no-folders empty state when organization has zero folders configured', async () => {
    let settingsClicked = false;

    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        onNavigateToSettings={() => {
          settingsClicked = true;
        }}
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('no-folders-empty-state'));
    });

    assert.ok(screen.getByText('No Monitored Folders Configured'));

    const configBtn = screen.getByTestId('configure-folders-btn');
    fireEvent.click(configBtn);
    assert.equal(settingsClicked, true);
  });

  it('10. Renders error banner and retry button when file fetch fails', async () => {
    let attempts = 0;

    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (url.includes('/api/monitored-sources/')) {
        attempts++;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: 'Network timeout contacting File Registry API' }), {
            status: 500,
          });
        }
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-error-banner'));
    });

    // Click retry
    const retryBtn = screen.getByTestId('retry-files-btn');
    fireEvent.click(retryBtn);

    await waitFor(() => {
      assert.ok(screen.getByTestId('audio-files-table'));
    });
  });

  it('11. Discards stale responses when folder is changed while request is in flight', async () => {
    let resolveFolder1: any;
    let resolveFolder2: any;

    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (url.includes('/api/monitored-sources/source-folder-1/files')) {
        return new Promise((resolve) => {
          resolveFolder1 = () =>
            resolve(
              new Response(
                JSON.stringify({
                  sourceId: 'source-folder-1',
                  files: [mockFilesPage1[0]],
                  pagination: { nextCursor: null, hasMore: false, limit: 25 },
                }),
                { status: 200 }
              )
            );
        });
      }
      if (url.includes('/api/monitored-sources/source-folder-2/files')) {
        return new Promise((resolve) => {
          resolveFolder2 = () =>
            resolve(
              new Response(
                JSON.stringify({
                  sourceId: 'source-folder-2',
                  files: [mockFilesPage1[1]], // file-rec-2
                  pagination: { nextCursor: null, hasMore: false, limit: 25 },
                }),
                { status: 200 }
              )
            );
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('monitored-folder-select'));
    });

    // Change folder to source-folder-2 before folder 1 resolves
    const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'source-folder-2' } });

    // Wait until folder 2 request is initiated
    await waitFor(() => {
      assert.equal(typeof resolveFolder2, 'function');
    });

    // Now resolve folder 2 first
    await act(async () => {
      resolveFolder2();
    });

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-rec-2'));
    });

    // Now resolve the older folder 1 response late
    await act(async () => {
      resolveFolder1();
    });

    // Ensure the table STILL displays file-rec-2 and did NOT overwrite with stale file-rec-1
    assert.ok(screen.getByTestId('file-row-file-rec-2'));
    assert.equal(screen.queryByTestId('file-row-file-rec-1'), null);
  });

  // ==========================================================================
  // Milestone 1A: Organization Transition Race & Unmount Verification
  // ==========================================================================

  it('12. Organization switch: late folder response from Org A cannot overwrite Org B folders', async () => {
    const deferredFoldersA = createDeferred<Response>();
    const deferredFoldersB = createDeferred<Response>();

    const foldersOrgA: MonitoredFolderSummary[] = [
      {
        id: 'source-folder-org-A',
        organizationId: 'org-A',
        userId: 'user-1',
        sourceType: 'google_drive',
        folderId: 'drive-folder-A',
        displayName: 'Org A Strategic Recordings',
        status: 'active',
        credentialRef: 'cred-1',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-25T10:00:00.000Z',
      },
    ];

    const foldersOrgB: MonitoredFolderSummary[] = [
      {
        id: 'source-folder-org-B',
        organizationId: 'org-B',
        userId: 'user-2',
        sourceType: 'google_drive',
        folderId: 'drive-folder-B',
        displayName: 'Org B Executive Audio',
        status: 'active',
        credentialRef: 'cred-2',
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-25T11:00:00.000Z',
      },
    ];

    fetchMockHandler = async (url: string) => {
      if (url.includes('organizationId=org-A')) {
        return deferredFoldersA.promise;
      }
      if (url.includes('organizationId=org-B')) {
        return deferredFoldersB.promise;
      }
      if (url.includes('/api/monitored-sources/')) {
        return new Response(
          JSON.stringify({
            sourceId: 'any',
            files: [],
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { rerender } = render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-A', name: 'Organization A' }}
      />
    );

    // Switch to Org B while Org A request is still pending
    rerender(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-B', name: 'Organization B' }}
      />
    );

    // Resolve Org B request first
    await act(async () => {
      deferredFoldersB.resolve(
        new Response(JSON.stringify({ folders: foldersOrgB }), { status: 200 })
      );
    });

    // Verify Org B folder is rendered and selected
    await waitFor(() => {
      const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
      assert.equal(select.value, 'source-folder-org-B');
    });

    // Now resolve Org A late response
    await act(async () => {
      deferredFoldersA.resolve(
        new Response(JSON.stringify({ folders: foldersOrgA }), { status: 200 })
      );
    });

    // Assert that Org B folder remains active and Org A never overwrote it
    const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
    assert.equal(select.value, 'source-folder-org-B');
    const folderOptions = select.querySelectorAll('option');
    assert.equal(folderOptions.length, 1);
    assert.ok(folderOptions[0].textContent?.includes('Org B Executive Audio'));
  });

  it('13. In-flight file request during org switch: resolving old file request while new org folder request is pending does not mount old files or mix identities', async () => {
    const deferredFilesA = createDeferred<Response>();
    const deferredFoldersB = createDeferred<Response>();
    const requestedUrls: string[] = [];

    const foldersOrgA: MonitoredFolderSummary[] = [
      {
        id: 'source-folder-org-A',
        organizationId: 'org-A',
        userId: 'user-1',
        sourceType: 'google_drive',
        folderId: 'drive-folder-A',
        displayName: 'Org A Ingestion Folder',
        status: 'active',
        credentialRef: 'cred-1',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-25T10:00:00.000Z',
      },
    ];

    const foldersOrgB: MonitoredFolderSummary[] = [
      {
        id: 'source-folder-org-B',
        organizationId: 'org-B',
        userId: 'user-2',
        sourceType: 'google_drive',
        folderId: 'drive-folder-B',
        displayName: 'Org B Executive Audio',
        status: 'active',
        credentialRef: 'cred-2',
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-25T11:00:00.000Z',
      },
    ];

    const filesOrgA: MonitoredSourceFileItem[] = [
      {
        id: 'file-org-A-1',
        sourceId: 'source-folder-org-A',
        driveFileId: 'drive-file-A',
        fileName: 'confidential_org_A_call.mp3',
        mimeType: 'audio/mp3',
        status: 'completed',
        discoveredAt: '2026-11-25T10:00:00.000Z',
        updatedAt: '2026-11-25T10:05:00.000Z',
        importedAt: '2026-11-25T10:01:00.000Z',
        processedAt: '2026-11-25T10:05:00.000Z',
        contentHash: 'hash-A',
        recordingId: 'rec-A',
        attemptCount: 1,
        error: null,
        recording: null,
      },
    ];

    const filesOrgB: MonitoredSourceFileItem[] = [
      {
        id: 'file-org-B-1',
        sourceId: 'source-folder-org-B',
        driveFileId: 'drive-file-B',
        fileName: 'public_org_B_announcement.mp3',
        mimeType: 'audio/mp3',
        status: 'completed',
        discoveredAt: '2026-11-25T11:00:00.000Z',
        updatedAt: '2026-11-25T11:05:00.000Z',
        importedAt: '2026-11-25T11:01:00.000Z',
        processedAt: '2026-11-25T11:05:00.000Z',
        contentHash: 'hash-B',
        recordingId: 'rec-B',
        attemptCount: 1,
        error: null,
        recording: null,
      },
    ];

    fetchMockHandler = async (url: string) => {
      requestedUrls.push(url);
      if (url.includes('organizationId=org-A')) {
        return new Response(JSON.stringify({ folders: foldersOrgA }), { status: 200 });
      }
      if (url.includes('/api/monitored-sources/source-folder-org-A/files')) {
        return deferredFilesA.promise;
      }
      if (url.includes('organizationId=org-B')) {
        return deferredFoldersB.promise;
      }
      if (url.includes('/api/monitored-sources/source-folder-org-B/files')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-org-B',
            files: filesOrgB,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // 1. Organization A has a selected folder and an in-flight file request
    const { rerender } = render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-A', name: 'Organization A' }}
        initialTab="files"
      />
    );

    await waitFor(() => {
      const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
      assert.equal(select.value, 'source-folder-org-A');
    });

    // Verify Org A file request is started and currently in-flight
    await waitFor(() => {
      assert.ok(requestedUrls.some((u) => u.includes('source-folder-org-A/files')));
    });

    // 2. Switch to Organization B
    rerender(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-B', name: 'Organization B' }}
        initialTab="files"
      />
    );

    // 3. Keep Organization B folder-list request pending
    await waitFor(() => {
      assert.ok(requestedUrls.some((u) => u.includes('organizationId=org-B')));
    });

    // 4. Resolve Organization A's old file request BEFORE Organization B's folder-list request resolves
    await act(async () => {
      deferredFilesA.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-org-A',
            files: filesOrgA,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        )
      );
    });

    // 5. Verify that Organization A's file is NEVER rendered after the organization switch
    assert.equal(screen.queryByTestId('file-row-file-org-A-1'), null);

    // 6. Verify that NO request combines Organization A's folder ID with Organization B's workspace ID
    const invalidCrossOrgRequest = requestedUrls.find(
      (u) => u.includes('source-folder-org-A') && u.includes('workspaceId=org-B')
    );
    assert.equal(invalidCrossOrgRequest, undefined);

    // 7. Resolve Organization B's folder request and verify that only Organization B's folder and files are displayed
    await act(async () => {
      deferredFoldersB.resolve(
        new Response(JSON.stringify({ folders: foldersOrgB }), { status: 200 })
      );
    });

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-org-B-1'));
    });

    const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
    assert.equal(select.value, 'source-folder-org-B');
    assert.equal(screen.queryByTestId('file-row-file-org-A-1'), null);
  });

  it('14. Stale folder request cannot clear loading indicator while latest request is pending', async () => {
    const deferredFoldersA = createDeferred<Response>();
    const deferredFoldersB = createDeferred<Response>();

    fetchMockHandler = async (url: string) => {
      if (url.includes('organizationId=org-A')) {
        return deferredFoldersA.promise;
      }
      if (url.includes('organizationId=org-B')) {
        return deferredFoldersB.promise;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { rerender } = render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-A', name: 'Organization A' }}
      />
    );

    // Loading indicator is present
    assert.ok(screen.getByText('Loading folders...'));

    // Switch to Org B
    rerender(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-B', name: 'Organization B' }}
      />
    );

    // Still loading
    assert.ok(screen.getByText('Loading folders...'));

    // Resolve stale Org A response
    await act(async () => {
      deferredFoldersA.resolve(
        new Response(JSON.stringify({ folders: [] }), { status: 200 })
      );
    });

    // Loading indicator MUST remain because Org B is still pending
    assert.ok(screen.getByText('Loading folders...'));

    // Now resolve Org B response
    await act(async () => {
      deferredFoldersB.resolve(
        new Response(
          JSON.stringify({
            folders: [
              {
                id: 'source-folder-org-B',
                organizationId: 'org-B',
                userId: 'user-2',
                sourceType: 'google_drive',
                folderId: 'drive-folder-B',
                displayName: 'Org B Completed',
                status: 'active',
                credentialRef: 'cred-2',
                createdAt: '2026-11-21T00:00:00.000Z',
                updatedAt: '2026-11-25T11:00:00.000Z',
              },
            ],
          }),
          { status: 200 }
        )
      );
    });

    // Now loading indicator is cleared and folders are shown
    await waitFor(() => {
      assert.equal(screen.queryByText('Loading folders...'), null);
      assert.ok(screen.getByTestId('monitored-folder-select'));
    });
  });

  it('15. Organization with zero folders resets previous organization selected folder and files', async () => {
    fetchMockHandler = async (url: string) => {
      if (url.includes('organizationId=org-with-folders')) {
        return new Response(
          JSON.stringify({
            folders: [
              {
                id: 'source-folder-with-files',
                organizationId: 'org-with-folders',
                userId: 'user-1',
                sourceType: 'google_drive',
                folderId: 'drive-folder-1',
                displayName: 'Active Ingestion Folder',
                status: 'active',
                credentialRef: 'cred-1',
                createdAt: '2026-11-20T00:00:00.000Z',
                updatedAt: '2026-11-25T10:00:00.000Z',
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('organizationId=org-empty')) {
        return new Response(JSON.stringify({ folders: [] }), { status: 200 });
      }
      if (url.includes('/api/monitored-sources/source-folder-with-files/files')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-with-files',
            files: [mockFilesPage1[0]],
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { rerender } = render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-with-folders', name: 'Active Org' }}
        initialTab="files"
      />
    );

    // Initial files table rendered
    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-rec-1'));
    });

    // Switch to empty organization
    rerender(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-empty', name: 'Empty Org' }}
      />
    );

    // Assert that empty state is shown, files table is gone, and old folder is not selected
    await waitFor(() => {
      assert.ok(screen.getByTestId('no-folders-empty-state'));
    });

    assert.equal(screen.queryByTestId('file-row-file-rec-1'), null);
    assert.equal(screen.queryByTestId('monitored-folder-select'), null);
  });

  it('16. Unmounting during pending folder request causes zero unhandled rejections or errors', async () => {
    const unhandledRejections: any[] = [];
    const rejectionHandler = (reason: any) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', rejectionHandler);

    try {
      const deferredFolders = createDeferred<Response>();

      fetchMockHandler = async (url: string) => {
        if (url.includes('/api/integrations/google-drive/folders')) {
          return deferredFolders.promise;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      render(
        <GoogleDriveIntelligenceDashboard
          organization={{ id: 'org-unmount-folder', name: 'Unmount Folder Org' }}
        />
      );

      // Immediately unmount component while folder request is pending
      cleanup();

      // Resolve deferred folder response after unmount
      await act(async () => {
        deferredFolders.resolve(
          new Response(JSON.stringify({ folders: mockFolders }), { status: 200 })
        );
      });

      // Allow event loop turns to cycle
      await new Promise((resolve) => setImmediate(resolve));

      // Verify zero unhandled rejections occurred
      assert.equal(unhandledRejections.length, 0);
    } finally {
      process.off('unhandledRejection', rejectionHandler);
    }
  });

  it('17. Unmounting during pending file request causes zero unhandled rejections or state-update errors', async () => {
    const unhandledRejections: any[] = [];
    const rejectionHandler = (reason: any) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', rejectionHandler);

    try {
      const deferredFiles = createDeferred<Response>();
      let fileRequestStarted = false;

      fetchMockHandler = async (url: string) => {
        if (url.includes('/api/integrations/google-drive/folders')) {
          return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
        }
        if (url.includes('/api/monitored-sources/')) {
          fileRequestStarted = true;
          return deferredFiles.promise;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      // 1. Folder request resolves successfully on mount
      render(
        <GoogleDriveIntelligenceDashboard
          organization={{ id: 'org-unmount-file', name: 'Unmount File Org' }}
        />
      );

      // 2. Component starts its file request
      await waitFor(() => {
        assert.equal(fileRequestStarted, true);
      });

      // 3. Keep the file request pending and unmount the component
      cleanup();

      // 4. Resolve the pending file request after unmount
      await act(async () => {
        deferredFiles.resolve(
          new Response(
            JSON.stringify({
              sourceId: 'source-folder-1',
              files: mockFilesPage1,
              pagination: { nextCursor: null, hasMore: false, limit: 25 },
            }),
            { status: 200 }
          )
        );
      });

      // 5. Allow event loop turns to cycle
      await new Promise((resolve) => setImmediate(resolve));

      // 6. Verify zero unhandled rejections occurred
      assert.equal(unhandledRejections.length, 0);
    } finally {
      process.off('unhandledRejection', rejectionHandler);
    }
  });

  // ==========================================================================
  // New Feature Delivery Tests: Tabs, Overview, Keywords & Speakers UI
  // ==========================================================================

  it('18. Renders all 4 navigation tabs and switches active tab state', async () => {
    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('dashboard-tabs'));
    });

    const tabOverview = screen.getByTestId('tab-overview');
    const tabFiles = screen.getByTestId('tab-files');
    const tabKeywords = screen.getByTestId('tab-keywords');
    const tabSpeakers = screen.getByTestId('tab-speakers');

    assert.ok(tabOverview);
    assert.ok(tabFiles);
    assert.ok(tabKeywords);
    assert.ok(tabSpeakers);

    // Default tab is overview
    assert.ok(screen.getByTestId('overview-tab-content'));

    // Switch to files
    fireEvent.click(tabFiles);
    assert.ok(screen.getByTestId('files-tab-content'));

    // Switch to keywords
    fireEvent.click(tabKeywords);
    assert.ok(screen.getByTestId('keywords-tab-content'));

    // Switch to speakers
    fireEvent.click(tabSpeakers);
    assert.ok(screen.getByTestId('speakers-tab-content'));
  });

  it('19. Overview Tab: Fetches and displays folder-wide analytics metrics accurately', async () => {
    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="overview"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('metric-total-discovered'));
    });

    // Check confirmed metrics from mockAnalytics
    assert.equal(screen.getByTestId('metric-total-discovered').textContent, '10');
    assert.equal(screen.getByTestId('metric-completed').textContent, '6');
    assert.equal(screen.getByTestId('metric-pipeline').textContent, '2'); // 1 processing + 1 enqueued
    assert.equal(screen.getByTestId('metric-pending').textContent, '1');
    assert.equal(screen.getByTestId('metric-failed').textContent, '1');
    assert.equal(screen.getByTestId('metric-indexed-recordings').textContent, '6');
    assert.equal(screen.getByTestId('metric-unique-keywords').textContent, '24');
    assert.equal(screen.getByTestId('metric-speaker-count').textContent, '5');

    // Check top keywords preview
    assert.ok(screen.getByText('Revenue'));
    assert.ok(screen.getByText('Roadmap'));
  });

  it('20. Overview Tab: Displays error banner and retries analytics on failure', async () => {
    let analyticsAttempts = 0;

    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (url.includes('/analytics')) {
        analyticsAttempts++;
        if (analyticsAttempts === 1) {
          return new Response(JSON.stringify({ error: 'Database timeout loading analytics' }), { status: 500 });
        }
        return new Response(JSON.stringify(mockAnalytics), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="overview"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('analytics-error-banner'));
    });

    assert.ok(screen.getByText(/Database timeout loading analytics/));

    // Click retry
    const retryBtn = screen.getByTestId('retry-analytics-btn');
    fireEvent.click(retryBtn);

    await waitFor(() => {
      assert.ok(screen.getByTestId('metric-total-discovered'));
    });
    assert.equal(screen.queryByTestId('analytics-error-banner'), null);
  });

  it('21. Keywords Tab: Integrates keyword list, occurrences, and search input', async () => {
    let capturedSearchParam: string | null = null;

    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (url.includes('/keywords')) {
        const parsed = new URL(url, 'http://localhost');
        capturedSearchParam = parsed.searchParams.get('search');
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            keywords: mockKeywordsPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="keywords"
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('keywords-table'));
    });

    // Check keywords rendered
    assert.ok(screen.getByText('Revenue'));
    assert.ok(screen.getByText('Roadmap'));
    assert.ok(screen.getByText('15 mentions'));

    // Test debounced search input
    const searchInput = screen.getByTestId('keyword-search-input');
    fireEvent.change(searchInput, { target: { value: 'Rev' } });

    await waitFor(() => {
      assert.equal(capturedSearchParam, 'Rev');
    });
  });

  it('22. Keywords Tab: Expands contributing meetings and provides transcript navigation', async () => {
    let navigatedRecId: string | null = null;

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="keywords"
        onNavigateToTranscript={(recId) => {
          navigatedRecId = recId;
        }}
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('toggle-keyword-recs-0'));
    });

    // Click to expand contributing meetings for 'Revenue'
    const toggleBtn = screen.getByTestId('toggle-keyword-recs-0');
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      assert.ok(screen.getByTestId('keyword-rec-ref-0-0'));
    });

    assert.ok(screen.getByText('board_meeting_nov_2026.mp3'));

    // Click transcript navigation link
    const transcriptButtons = screen.getAllByText('Transcript');
    fireEvent.click(transcriptButtons[0]);
    assert.equal(navigatedRecId, 'rec-target-111');
  });

  it('23. Speakers Tab: Strictly maintains recording-specific identity separation', async () => {
    let navigatedRecId: string | null = null;

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="speakers"
        onNavigateToTranscript={(recId) => {
          navigatedRecId = recId;
        }}
      />
    );

    await waitFor(() => {
      assert.ok(screen.getByTestId('speakers-table'));
    });

    // Both speakers in mockSpeakersPage1 share diarizationKey 'Speaker 1'
    // but belong to different recordings (rec-target-111 vs rec-target-444).
    // Verify both rows exist as separate distinct entries!
    const row0 = screen.getByTestId('speaker-row-0');
    const row1 = screen.getByTestId('speaker-row-1');

    assert.ok(row0.textContent?.includes('Alice (VP Eng)'));
    assert.ok(row0.textContent?.includes('board_meeting_nov_2026.mp3'));
    assert.ok(row0.textContent?.includes('custom'));

    assert.ok(row1.textContent?.includes('summary_only_session.mp3'));

    // Check isolation notice banner exists
    assert.ok(screen.getByText(/Meeting Speaker Isolation/));

    // Click Transcript for speaker 0
    const transcriptBtns = screen.getAllByText('Transcript');
    fireEvent.click(transcriptBtns[0]);
    assert.equal(navigatedRecId, 'rec-target-111');
  });

  it('24. Independent section error isolation: failed analytics or keywords does not break files or other tabs', async () => {
    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (url.includes('/analytics')) {
        return new Response(JSON.stringify({ error: 'Analytics failure' }), { status: 500 });
      }
      if (url.includes('/keywords')) {
        return new Response(JSON.stringify({ error: 'Keywords failure' }), { status: 500 });
      }
      if (url.includes('/files')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/speakers')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            speakers: mockSpeakersPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="overview"
      />
    );

    // Overview shows error
    await waitFor(() => {
      assert.ok(screen.getByTestId('analytics-error-banner'));
    });

    // Switch to Files tab: Files table is intact and rendered without error
    const tabFiles = screen.getByTestId('tab-files');
    fireEvent.click(tabFiles);

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-rec-1'));
    });
    assert.equal(screen.queryByTestId('file-error-banner'), null);

    // Switch to Speakers tab: Speakers table is intact and rendered without error
    const tabSpeakers = screen.getByTestId('tab-speakers');
    fireEvent.click(tabSpeakers);

    await waitFor(() => {
      assert.ok(screen.getByTestId('speaker-row-0'));
    });
    assert.equal(screen.queryByTestId('speaker-error-banner'), null);
  });

  it('25. Explicit keyword endpoint failure isolates to Keywords tab while Files and Speakers remain usable', async () => {
    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }
      if (url.includes('/analytics')) {
        return new Response(JSON.stringify(mockAnalytics), { status: 200 });
      }
      if (url.includes('/keywords')) {
        return new Response(JSON.stringify({ error: 'Explicit keyword index unavailable' }), { status: 500 });
      }
      if (url.includes('/files')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/speakers')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            speakers: mockSpeakersPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="keywords"
      />
    );

    // Keywords tab shows the explicit keyword error banner
    await waitFor(() => {
      assert.ok(screen.getByTestId('keyword-error-banner'));
    });
    assert.ok(screen.getByText(/Explicit keyword index unavailable/));

    // Files tab remains fully usable
    const tabFiles = screen.getByTestId('tab-files');
    fireEvent.click(tabFiles);

    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-rec-1'));
    });
    assert.equal(screen.queryByTestId('file-error-banner'), null);

    // Speakers tab remains fully usable
    const tabSpeakers = screen.getByTestId('tab-speakers');
    fireEvent.click(tabSpeakers);

    await waitFor(() => {
      assert.ok(screen.getByTestId('speaker-row-0'));
    });
    assert.equal(screen.queryByTestId('speaker-error-banner'), null);
  });

  it('26. Deterministic Folder-Switch Race: resolving pending folder A requests across all 4 sections after switching to folder B never leaks into folder B', async () => {
    const deferredFilesA = createDeferred<Response>();
    const deferredAnalyticsA = createDeferred<Response>();
    const deferredKeywordsA = createDeferred<Response>();
    const deferredSpeakersA = createDeferred<Response>();

    const deferredFilesB = createDeferred<Response>();
    const deferredAnalyticsB = createDeferred<Response>();
    const deferredKeywordsB = createDeferred<Response>();
    const deferredSpeakersB = createDeferred<Response>();

    const requestedUrls: string[] = [];

    const analyticsB: MonitoredSourceAnalytics = {
      ...mockAnalytics,
      sourceId: 'source-folder-2',
      folderName: 'Product Standups',
      totalDiscoveredFiles: 99,
      completedFiles: 88,
    };

    const filesB: MonitoredSourceFileItem[] = [
      {
        ...mockFilesPage1[0],
        id: 'file-folder-B-unique',
        sourceId: 'source-folder-2',
        fileName: 'folder_B_standup.mp3',
      },
    ];

    const keywordsB: AggregatedFolderKeyword[] = [
      {
        keyword: 'FolderBKeyword',
        normalizedKeyword: 'folderbkeyword',
        totalOccurrences: 50,
        recordingCount: 5,
        recordings: [],
      },
    ];

    const speakersB: AggregatedFolderSpeaker[] = [
      {
        speakerId: 'rec-folder-B:Speaker 1',
        recordingId: 'rec-folder-B',
        fileName: 'folder_B_standup.mp3',
        diarizationKey: 'Speaker 1',
        displayName: 'Folder B Speaker',
        isCustomName: true,
        occurrenceCount: 30,
      },
    ];

    fetchMockHandler = async (url: string) => {
      requestedUrls.push(url);

      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), { status: 200 });
      }

      // Folder A endpoints
      if (url.includes('/source-folder-1/files')) {
        return deferredFilesA.promise;
      }
      if (url.includes('/source-folder-1/analytics')) {
        return deferredAnalyticsA.promise;
      }
      if (url.includes('/source-folder-1/keywords')) {
        return deferredKeywordsA.promise;
      }
      if (url.includes('/source-folder-1/speakers')) {
        return deferredSpeakersA.promise;
      }

      // Folder B endpoints
      if (url.includes('/source-folder-2/files')) {
        return deferredFilesB.promise;
      }
      if (url.includes('/source-folder-2/analytics')) {
        return deferredAnalyticsB.promise;
      }
      if (url.includes('/source-folder-2/keywords')) {
        return deferredKeywordsB.promise;
      }
      if (url.includes('/source-folder-2/speakers')) {
        return deferredSpeakersB.promise;
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
        initialTab="overview"
      />
    );

    // Initial folder 1 is active
    await waitFor(() => {
      const select = screen.getByTestId('monitored-folder-select') as HTMLSelectElement;
      assert.equal(select.value, 'source-folder-1');
    });

    // Wait until requests for all four Folder A endpoints have been observed
    await waitFor(() => {
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-1/files')), 'Folder A files request observed');
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-1/analytics')), 'Folder A analytics request observed');
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-1/keywords')), 'Folder A keywords request observed');
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-1/speakers')), 'Folder A speakers request observed');
    });

    // Switch folder to source-folder-2
    const folderSelect = screen.getByTestId('monitored-folder-select');
    fireEvent.change(folderSelect, { target: { value: 'source-folder-2' } });

    // Verify selector changed immediately to source-folder-2
    assert.equal((folderSelect as HTMLSelectElement).value, 'source-folder-2');

    // Wait until requests for all four Folder B endpoints have been observed
    await waitFor(() => {
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-2/files')), 'Folder B files request observed');
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-2/analytics')), 'Folder B analytics request observed');
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-2/keywords')), 'Folder B keywords request observed');
      assert.ok(requestedUrls.some((u) => u.includes('/source-folder-2/speakers')), 'Folder B speakers request observed');
    });

    // Resolve Folder A requests across all 4 sections while Folder B requests remain pending
    await act(async () => {
      deferredFilesA.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        )
      );
      deferredAnalyticsA.resolve(new Response(JSON.stringify(mockAnalytics), { status: 200 }));
      deferredKeywordsA.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            keywords: mockKeywordsPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200 }
        )
      );
      deferredSpeakersA.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            speakers: mockSpeakersPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200 }
        )
      );
    });

    // 1. Overview tab: Folder B is pending, Folder A data/errors must not leak, loading state remains active
    assert.ok(screen.getByTestId('analytics-loading-state'), 'Folder B analytics loading state is preserved');
    assert.equal(screen.queryByTestId('metric-total-discovered'), null);
    assert.equal(screen.queryByText('Revenue'), null);
    assert.equal(screen.queryByTestId('analytics-error-banner'), null);

    // 2. Files tab: Folder B is pending, Folder A files/errors must not leak, loading state remains active
    fireEvent.click(screen.getByTestId('tab-files'));
    assert.ok(screen.getByTestId('files-loading-state'), 'Folder B files loading state is preserved');
    assert.equal(screen.queryByTestId('file-row-file-rec-1'), null);
    assert.equal(screen.queryByTestId('file-error-banner'), null);

    // 3. Keywords tab: Folder B is pending, Folder A keywords/errors must not leak, loading state remains active
    fireEvent.click(screen.getByTestId('tab-keywords'));
    assert.ok(screen.getByTestId('keywords-loading-state'), 'Folder B keywords loading state is preserved');
    assert.equal(screen.queryByText('Revenue'), null);
    assert.equal(screen.queryByText('Roadmap'), null);
    assert.equal(screen.queryByTestId('keyword-error-banner'), null);

    // 4. Speakers tab: Folder B is pending, Folder A speakers/errors must not leak, loading state remains active
    fireEvent.click(screen.getByTestId('tab-speakers'));
    assert.ok(screen.getByTestId('speakers-loading-state'), 'Folder B speakers loading state is preserved');
    assert.equal(screen.queryByText('Alice (VP Eng)'), null);
    assert.equal(screen.queryByTestId('speaker-error-banner'), null);

    // Now resolve Folder B responses across all 4 sections
    await act(async () => {
      deferredFilesB.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-2',
            files: filesB,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200 }
        )
      );
      deferredAnalyticsB.resolve(new Response(JSON.stringify(analyticsB), { status: 200 }));
      deferredKeywordsB.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-2',
            keywords: keywordsB,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 1 },
          }),
          { status: 200 }
        )
      );
      deferredSpeakersB.resolve(
        new Response(
          JSON.stringify({
            sourceId: 'source-folder-2',
            speakers: speakersB,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 1 },
          }),
          { status: 200 }
        )
      );
    });

    // 1. Speakers tab (currently active): verify Folder B speakers are rendered and no Folder A data/loading state
    await waitFor(() => {
      assert.ok(screen.getByText('Folder B Speaker'));
      assert.ok(screen.getByText('folder_B_standup.mp3'));
    });
    assert.equal(screen.queryByTestId('speakers-loading-state'), null);
    assert.equal(screen.queryByText('Alice (VP Eng)'), null);

    // 2. Switch to Overview tab: verify Folder B analytics are rendered and no Folder A data/loading state
    fireEvent.click(screen.getByTestId('tab-overview'));
    await waitFor(() => {
      assert.equal(screen.getByTestId('metric-total-discovered').textContent, '99');
      assert.equal(screen.getByTestId('metric-completed').textContent, '88');
    });
    assert.equal(screen.queryByTestId('analytics-loading-state'), null);

    // 3. Switch to Files tab: verify Folder B files are rendered and no Folder A data/loading state
    fireEvent.click(screen.getByTestId('tab-files'));
    await waitFor(() => {
      assert.ok(screen.getByTestId('file-row-file-folder-B-unique'));
    });
    assert.equal(screen.queryByTestId('files-loading-state'), null);
    assert.equal(screen.queryByTestId('file-row-file-rec-1'), null);

    // 4. Switch to Keywords tab: verify Folder B keywords are rendered and no Folder A data/loading state
    fireEvent.click(screen.getByTestId('tab-keywords'));
    await waitFor(() => {
      assert.ok(screen.getByText('FolderBKeyword'));
    });
    assert.equal(screen.queryByTestId('keywords-loading-state'), null);
    assert.equal(screen.queryByText('Revenue'), null);
    assert.equal(screen.queryByText('Roadmap'), null);
  });

  it('27. Sync with Drive button triggers direct sync, shows loading spinner, and refreshes dashboard on completion', async () => {
    let syncCalled = false;
    let refreshFilesCalled = false;
    const deferredSync = createDeferred<Response>();

    fetchMockHandler = async (url: string, init?: RequestInit) => {
      if (url.includes('/sync')) {
        syncCalled = true;
        assert.equal(init?.method, 'POST');
        return deferredSync.promise;
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/analytics')) {
        return new Response(JSON.stringify(mockAnalytics), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/keywords')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            keywords: mockKeywordsPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/speakers')) {
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            speakers: mockSpeakersPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 50, total: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/files')) {
        if (syncCalled) {
          refreshFilesCalled = true;
        }
        return new Response(
          JSON.stringify({
            sourceId: 'source-folder-1',
            files: mockFilesPage1,
            pagination: { nextCursor: null, hasMore: false, limit: 25 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
      />
    );

    await waitFor(() => {
      const syncBtn = screen.getByTestId('sync-with-drive-btn') as HTMLButtonElement;
      assert.ok(syncBtn);
      assert.equal(syncBtn.disabled, false);
    });

    const syncBtn = screen.getByTestId('sync-with-drive-btn') as HTMLButtonElement;
    const refreshBtn = screen.getByTestId('refresh-dashboard-btn') as HTMLButtonElement;

    assert.equal(syncBtn.disabled, false);
    assert.equal(refreshBtn.disabled, false);
    assert.ok(syncBtn.textContent?.includes('Sync with Drive'));

    // Click Sync with Drive
    act(() => {
      fireEvent.click(syncBtn);
    });

    // Verify loading state: button disabled, showing "Syncing...", refresh button disabled
    await waitFor(() => {
      assert.equal(syncBtn.disabled, true);
      assert.ok(syncBtn.textContent?.includes('Syncing...'));
      assert.equal(refreshBtn.disabled, true);
    });

    // Resolve sync
    await act(async () => {
      deferredSync.resolve(
        new Response(
          JSON.stringify({
            success: true,
            dispatchId: 'disp_test_27',
            status: 'completed',
            message: 'Folder synchronization completed successfully.',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    });

    // Verify auto-refresh triggered and loading state restored
    await waitFor(() => {
      assert.equal(syncCalled, true);
      assert.equal(refreshFilesCalled, true);
      assert.equal(syncBtn.disabled, false);
      assert.ok(syncBtn.textContent?.includes('Sync with Drive'));
      assert.equal(refreshBtn.disabled, false);
    });
  });

  it('28. Sync with Drive handles 409 conflict and renders error banner', async () => {
    fetchMockHandler = async (url: string) => {
      if (url.includes('/sync')) {
        return new Response(
          JSON.stringify({
            error: 'SYNC_IN_PROGRESS',
            message: 'A synchronization is already in progress for this folder.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: mockFolders }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ files: [], pagination: {} }), { status: 200 });
    };

    render(
      <GoogleDriveIntelligenceDashboard
        organization={{ id: 'org-test-1', name: 'Acme Corp' }}
      />
    );

    await waitFor(() => {
      const syncBtn = screen.getByTestId('sync-with-drive-btn') as HTMLButtonElement;
      assert.ok(syncBtn);
      assert.equal(syncBtn.disabled, false);
    });

    const syncBtn = screen.getByTestId('sync-with-drive-btn');
    act(() => {
      fireEvent.click(syncBtn);
    });

    await waitFor(() => {
      assert.ok(screen.getByTestId('sync-error-banner'));
      assert.ok(screen.getByText(/A synchronization is already in progress/));
    });

    // Dismiss error banner
    const dismissBtn = screen.getByTestId('dismiss-sync-error-btn');
    act(() => {
      fireEvent.click(dismissBtn);
    });

    await waitFor(() => {
      assert.equal(screen.queryByTestId('sync-error-banner'), null);
    });
  });
});

function createDeferred<T = Response>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function expectDashboardTitle() {
  assert.ok(screen.getByText('Google Drive Intelligence Dashboard'));
}
