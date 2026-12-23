import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost:3000/app',
  pretendToBeVisual: true,
});

function defineGlobal(key: string, value: any) {
  try {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  } catch {
    (globalThis as any)[key] = value;
  }
}

defineGlobal('window', dom.window);
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('HTMLInputElement', dom.window.HTMLInputElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('File', dom.window.File);
defineGlobal('Blob', dom.window.Blob);
defineGlobal('FileReader', dom.window.FileReader);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal(
  'matchMedia',
  dom.window.matchMedia ||
    (() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }))
);

dom.window.URL.createObjectURL = () => 'blob:mock-audio-url';
(globalThis.URL as any).createObjectURL = () => 'blob:mock-audio-url';

if (typeof dom.window.Blob.prototype.arrayBuffer !== 'function') {
  dom.window.Blob.prototype.arrayBuffer = function () {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new dom.window.FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error || new Error('Blob arrayBuffer failed'));
      reader.readAsArrayBuffer(this);
    });
  };
}

import React from 'react';
import { AuthStatus, type Project } from '../types';

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeAudioFile(name: string, content = 'mock-audio-bytes'): File {
  const bytes = new TextEncoder().encode(content);
  const file = new dom.window.File([bytes], name, { type: 'audio/webm' });
  if (typeof file.arrayBuffer !== 'function') {
    (file as any).arrayBuffer = async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  return file;
}

async function runTests() {
  const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
  const { default: AudioToTextView } = await import('../components/AudioToTextView');

  const initiatedPayloads: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;

  const installMockFetch = () => {
    initiatedPayloads.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/uploads/resumable/initiate')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        initiatedPayloads.push({ url, body: parsed });
        return new Response(
          JSON.stringify({
            sessionId: 'sess_mock_1',
            state: 'uploading',
            uploadUrl: 'https://mock-storage.local/upload/sess_mock_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('mock-storage.local')) {
        return new Response('', { status: 200 });
      }
      if (url.includes('/api/uploads/resumable/finalize')) {
        return new Response(
          JSON.stringify({
            recordingId: 'rec_durable_1',
            jobId: 'job_durable_1',
            jobStatus: 'queued',
            recordingStatus: 'processing',
            audioUrl: '/api/recordings/rec_durable_1/audio',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/ingestion-jobs/')) {
        return new Response(
          JSON.stringify({
            jobId: 'job_durable_1',
            recordingId: 'rec_durable_1',
            status: 'queued',
            dispatchStatus: 'dispatched',
            attemptCount: 0,
            publishedTranscriptVersion: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            updatedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as any;
  };

  const baseProps = {
    onSave: () => {},
    groups: ['General', 'Alpha', 'Beta'],
    onInviteToProject: () => {},
    authStatus: AuthStatus.LOGGED_IN,
    userProfile: { uid: 'user_1', email: 'u1@example.com', plan: 'pro' } as any,
    onNewProject: () => {},
    playbackStatus: 'idle' as any,
    onPlay: () => {},
    onPause: () => {},
    onStop: () => {},
    usageStats: { mode: 'user', plan: 'pro', minutesUsed: 0, minutesLimit: 100, thinkingUsed: 0, thinkingLimit: 100 } as any,
    onDeductMinutes: () => {},
    onSignInClick: () => {},
    checkThinkingLimit: () => true,
    checkTranscriptionLimit: () => true,
    incrementThinkingUsage: async () => {},
    incrementTranscriptionUsage: async () => {},
  };

  try {
    console.log('================================================================================');
    console.log('Running Batch 1B — Defect A: Upload Project Association Regression Tests');
    console.log('================================================================================');

    // 1, 2, 3: Selecting a project stores projectId & group, and primary durable upload sends authoritative projectId
    {
      installMockFetch();
      const projects: Project[] = [
        { id: 'general', name: 'General', userId: 'system', members: [], createdAt: '' },
        { id: 'proj_alpha_123', name: 'Alpha', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
        { id: 'proj_beta_456', name: 'Beta', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
      ];
      const notifications: any[] = [];
      const view = render(
        <AudioToTextView
          {...baseProps}
          projects={projects}
          addNotification={(n) => notifications.push(n)}
        />
      );

      // Enter recorded workflow
      act(() => {
        fireEvent.click(view.getByText('Batch Queue Manager'));
      });

      // Open global ProjectDropdown and select 'Alpha'
      act(() => {
        fireEvent.click(view.getAllByText('General')[0]);
      });
      act(() => {
        fireEvent.click(view.getByText('Alpha'));
      });

      // Upload a file
      const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
      assert.ok(fileInput, 'File input must exist');
      const audioFile = makeAudioFile('alpha-meeting.webm', 'alpha-bytes-1');
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [audioFile] } });
        await flushMicrotasks();
      });

      // Group display name remains 'Alpha' on the queued card
      assert.ok(view.getAllByText('Alpha').length >= 2, 'Queued item must display group name Alpha');

      // Select target language strategy ('Original') and click Process
      act(() => {
        fireEvent.click(view.getByText('Original'));
      });
      await act(async () => {
        fireEvent.click(view.getByText('Initialize Analysis'));
        await flushMicrotasks(10);
      });

      assert.equal(initiatedPayloads.length, 1, 'Primary durable upload must call /api/uploads/resumable/initiate');
      assert.equal(
        initiatedPayloads[0].body.projectId,
        'proj_alpha_123',
        'Primary durable upload must send authoritative projectId proj_alpha_123 (never project name)'
      );
      cleanup();
      console.log('  ✅ PASS [1,2,3]: Selected project stores projectId, preserves group, and sends projectId in primary durable upload');
    }

    // 4: Audio-only / module-selection durable upload path via actual AudioToTextView -> handleModuleSelectionConfirm()
    {
      let transcribeShouldFail = true;
      initiatedPayloads.length = 0;

      // Install minimal MediaRecorder + getUserMedia + /api/transcribe mock so we can drive the real component flow
      const origMediaDevices = navigator.mediaDevices;
      const origMediaRecorder = (globalThis as any).MediaRecorder;
      const origWinMediaRecorder = (dom.window as any).MediaRecorder;

      class MockMediaRecorder {
        state: 'inactive' | 'recording' = 'inactive';
        ondataavailable: ((e: { data: Blob }) => void) | null = null;
        onerror: ((e: any) => void) | null = null;
        onstop: (() => void) | null = null;
        constructor(_stream: any) {}
        start() {
          this.state = 'recording';
        }
        stop() {
          this.state = 'inactive';
          const blob = makeAudioFile('live_capture.webm', 'live-audio-only-bytes');
          this.ondataavailable?.({ data: blob });
          this.onstop?.();
        }
      }

      defineGlobal('MediaRecorder', MockMediaRecorder);
      (dom.window as any).MediaRecorder = MockMediaRecorder;
      defineGlobal('navigator', {
        ...dom.window.navigator,
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [{ stop: () => {} }],
          }),
        },
      });

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/ai/transcribe-audio')) {
          if (transcribeShouldFail) {
            return new Response(JSON.stringify({ error: 'Transient error' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              transcript: [
                { speaker: 'Speaker 1', text: 'Audio-only module selection test.', startTime: 0, endTime: 2 },
              ],
              qualityScore: 92,
              summary: { mainTopic: 'Alpha Sync', keyPoints: [], actionItems: [], decisions: [] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/uploads/resumable/initiate')) {
          const parsed = JSON.parse(String(init?.body || '{}'));
          initiatedPayloads.push({ url, body: parsed });
          return new Response(
            JSON.stringify({
              sessionId: 'sess_audio_only_1',
              state: 'uploading',
              uploadUrl: 'https://mock-storage.local/upload/sess_audio_only_1',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('mock-storage.local')) {
          return new Response('', { status: 200 });
        }
        if (url.includes('/api/uploads/resumable/finalize')) {
          return new Response(
            JSON.stringify({
              recordingId: 'rec_audio_only_1',
              sessionId: 'sess_audio_only_1',
              audioUrl: '/api/recordings/rec_audio_only_1/audio',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as any;

      try {
        const projects: Project[] = [
          { id: 'general', name: 'General', userId: 'system', members: [], createdAt: '' },
          { id: 'proj_alpha_123', name: 'Alpha', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
        ];
        const view = render(
          <AudioToTextView
            {...baseProps}
            projects={projects}
            addNotification={() => {}}
          />
        );

        // 1. Navigate to Live Recording Studio and record a live clip (first /api/transcribe returns 500 so record enters liveQueue)
        act(() => {
          fireEvent.click(view.getByText('Live Recording Studio'));
        });
        await act(async () => {
          fireEvent.click(view.getByText('Initialize Module'));
          await flushMicrotasks(4);
        });
        await act(async () => {
          fireEvent.click(view.getByText('Stop Recording'));
          await flushMicrotasks(8);
        });

        // 2. Associate the liveQueue record with project 'Alpha' via its ProjectDropdown
        act(() => {
          fireEvent.click(view.getByText('General'));
        });
        act(() => {
          fireEvent.click(view.getByText('Alpha'));
        });
        assert.ok(view.getAllByText('Alpha').length >= 1, 'Live queue record must display group Alpha');

        // 3. Retry transcription so the real moduleSelectionModal opens for this Alpha record
        transcribeShouldFail = false;
        await act(async () => {
          fireEvent.click(view.getByText('Retry Verification'));
          await flushMicrotasks(10);
        });

        // 4. Confirm module selection -> executes real handleModuleSelectionConfirm()
        assert.ok(view.getByText('AI Insights Selection'), 'Module selection modal must be open');
        await act(async () => {
          fireEvent.click(view.getByText('SKIP AI INSIGHTS (TRANSCRIPT ONLY)'));
          await flushMicrotasks(10);
        });

        assert.equal(
          initiatedPayloads.length,
          1,
          'handleModuleSelectionConfirm must initiate audio-only durable upload'
        );
        assert.equal(
          initiatedPayloads[0].body.projectId,
          'proj_alpha_123',
          'handleModuleSelectionConfirm must pass authoritative projectId proj_alpha_123'
        );
        assert.equal(
          initiatedPayloads[0].body.skipIngestionJob,
          true,
          'handleModuleSelectionConfirm must use audio-only durable upload (skipIngestionJob: true)'
        );
        cleanup();
        console.log('  ✅ PASS [4]: Audio-only/module-selection durable upload path executes handleModuleSelectionConfirm() and sends projectId: proj_alpha_123');
      } finally {
        defineGlobal('MediaRecorder', origMediaRecorder);
        (dom.window as any).MediaRecorder = origWinMediaRecorder;
        defineGlobal('navigator', { ...dom.window.navigator, mediaDevices: origMediaDevices });
      }
    }

    // 5: General/unassociated uploads preserve null/unassociated semantics
    {
      installMockFetch();
      const projects: Project[] = [
        { id: 'general', name: 'General', userId: 'system', members: [], createdAt: '' },
        { id: 'proj_alpha_123', name: 'Alpha', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
      ];
      const view = render(
        <AudioToTextView
          {...baseProps}
          projects={projects}
          addNotification={() => {}}
        />
      );

      act(() => {
        fireEvent.click(view.getByText('Batch Queue Manager'));
      });

      const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
      const generalFile = makeAudioFile('general-note.webm', 'general-bytes-1');
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [generalFile] } });
        await flushMicrotasks();
      });

      act(() => {
        fireEvent.click(view.getByText('Original'));
      });
      await act(async () => {
        fireEvent.click(view.getByText('Initialize Analysis'));
        await flushMicrotasks(10);
      });

      assert.equal(initiatedPayloads.length, 1);
      assert.equal(
        initiatedPayloads[0].body.projectId,
        null,
        'General upload must preserve null/unassociated projectId (never "general")'
      );
      cleanup();
      console.log('  ✅ PASS [5]: General/unassociated upload preserves projectId: null');
    }

    // 6: Unresolved non-General selection fails closed and does NOT enqueue with projectId: null
    {
      installMockFetch();
      const duplicateNameProjects: Project[] = [
        { id: 'proj_dup_1', name: 'AmbiguousProj', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
        { id: 'proj_dup_2', name: 'AmbiguousProj', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
      ];
      const notifications: any[] = [];
      const view = render(
        <AudioToTextView
          {...baseProps}
          projects={duplicateNameProjects}
          lastCreatedProjectId={'proj_dup_1'}
          addNotification={(n) => notifications.push(n)}
        />
      );

      act(() => {
        fireEvent.click(view.getByText('Batch Queue Manager'));
      });

      // Now simulate projects changing so proj_dup_1 is no longer uniquely resolvable (e.g. re-render with removed proj_dup_1)
      view.rerender(
        <AudioToTextView
          {...baseProps}
          projects={[
            { id: 'proj_other', name: 'OtherProj', userId: 'user_1', ownerEmail: 'u1@example.com', members: [], createdAt: '' },
          ]}
          lastCreatedProjectId={null}
          addNotification={(n) => notifications.push(n)}
        />
      );

      // selectedProject is still 'AmbiguousProj' (not silently changed), and is now unresolved!
      assert.ok(view.getAllByText('AmbiguousProj').length >= 1, 'Selected project must not be silently changed');

      const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
      const blockedFile = makeAudioFile('blocked.webm', 'blocked-bytes-1');
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [blockedFile] } });
        await flushMicrotasks();
      });

      assert.equal(initiatedPayloads.length, 0, 'Unresolved non-General selection must not initiate durable upload');
      assert.ok(
        notifications.some((n) => n.type === 'error' && String(n.message).includes('AmbiguousProj')),
        'Unresolved non-General selection must surface an actionable error'
      );
      cleanup();
      console.log('  ✅ PASS [6]: Unresolved non-General selection fails closed without enqueuing projectId: null');
    }

    console.log('\n🎉 ALL DEFECT A REGRESSION TESTS PASSED!\n');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runTests().catch((err) => {
  console.error('❌ DEFECT A REGRESSION TEST FAILED:', err);
  process.exit(1);
});
