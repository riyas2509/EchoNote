/**
 * tests/test_ws2_phase5f2_batch4_report_modal_outcomes.tsx
 *
 * EchoNote — Workstream 2, Phase 5F.2, Batch 4
 * Component-level verification for ReportExportModal server-reported AI outcome messaging,
 * independence of report-level warnings/truncation, and auto-close behavior.
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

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
defineGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0) as any);
defineGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal('IS_REACT_ACT_ENVIRONMENT', true);

delete process.env.VITE_API_URL;

if (!(dom.window as any).URL.createObjectURL) {
  (dom.window as any).URL.createObjectURL = () => 'blob:http://localhost:3000/mock-report';
}
if (!(dom.window as any).URL.revokeObjectURL) {
  (dom.window as any).URL.revokeObjectURL = () => {};
}

const React = (await import('react')).default;
const { render, fireEvent, cleanup, waitFor } = await import('@testing-library/react');
const { ReportExportModal } = await import('../components/ReportExportModal.tsx');

import type { Project, AudioToTextRecord } from '../types.ts';

const MOCK_PROJECTS: Project[] = [
  { id: 'proj_1', name: 'Project Alpha', userId: 'u1', createdAt: 1000 } as any,
];

const MOCK_MEETINGS: AudioToTextRecord[] = [
  { id: 'mtg_1', fileName: 'Weekly Sync', createdAt: 1700000000000 } as any,
];

function mockReportResponse(headers: Record<string, string>) {
  return new Response(new Blob(['PK-report']), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'Content-Disposition': 'attachment; filename="report.pptx"',
      ...headers,
    },
  });
}

describe('Workstream 2 Phase 5F.2 Batch 4 — ReportExportModal AI Outcome Messaging', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it('1. deterministic export success shows success banner and auto-closes after 1800ms', async (t) => {
    let onCloseCalls = 0;
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'false',
        'X-Report-AI-Status': 'not_requested',
      })) as any;

    const { getByText, queryByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {
          onCloseCalls += 1;
        },
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    const exportBtn = container.querySelector('#btn-confirm-export-report') as HTMLButtonElement;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      fireEvent.click(exportBtn);
      for (let i = 0; i < 20 && !queryByText(/Report generated and downloaded successfully/i); i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const msg = getByText(/Report generated and downloaded successfully/i);
      assert.ok(msg.closest('div')?.className.includes('bg-emerald-50'));
      assert.equal(onCloseCalls, 0);

      t.mock.timers.tick(1800);
      assert.equal(onCloseCalls, 1);
    } finally {
      t.mock.timers.reset();
    }
  });

  it('2. AI requested + complete confirms download & AI completion with interpretive disclosure and does not auto-close', async () => {
    let onCloseCalls = 0;
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'complete',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {
          onCloseCalls += 1;
        },
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Report downloaded as \.pptx\..*AI synthesis completed/i))
    );
    const msg = getByText(/AI synthesis completed/i);
    assert.match(msg.textContent || '', /interpretive, not verified facts/i);
    assert.match(msg.textContent || '', /human review/i);
    assert.ok(msg.closest('div')?.className.includes('bg-emerald-50'));
    assert.equal(onCloseCalls, 0);
  });

  it('3. AI requested + partial explains partial completion and limitation disclosure', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'partial',
        'X-Report-AI-Reason': 'partial_validation',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Report downloaded as \.pptx\..*AI synthesis completed only partially/i))
    );
    const msg = getByText(/AI synthesis completed only partially/i);
    assert.match(msg.textContent || '', /could not be validated against authorized evidence/i);
    assert.ok(msg.closest('div')?.className.includes('bg-amber-50'));
  });

  it('4. AI requested + truncated explains AI output truncation without conflating with report data truncation', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'truncated',
        'X-Report-AI-Reason': 'truncated_data',
      })) as any;

    const { getByLabelText, getByText, queryByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'management_review',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Report downloaded as \.pptx\..*AI synthesis output was truncated/i))
    );
    assert.equal(queryByText(/report data was truncated/i), null);
    assert.ok(getByText(/AI synthesis output was truncated/i).closest('div')?.className.includes('bg-amber-50'));
  });

  it('5. AI requested + insufficient_data explains insufficient authorized data and deterministic generation', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'insufficient_data',
        'X-Report-AI-Reason': 'insufficient_evidence',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Report downloaded as \.pptx\..*available authorized data was insufficient/i))
    );
    const msg = getByText(/available authorized data was insufficient/i);
    assert.match(msg.textContent || '', /Deterministic report sections were still generated/i);
    assert.ok(msg.closest('div')?.className.includes('bg-amber-50'));
  });

  it('6. AI requested + unsupported_report_type explains AI is unsupported for this report type', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'unsupported_report_type',
        'X-Report-AI-Reason': 'unsupported_report_type',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Report downloaded as \.pptx\..*not supported for this report type/i))
    );
    assert.ok(getByText(/not supported for this report type/i).closest('div')?.className.includes('bg-amber-50'));
  });

  it('7. AI requested + failed confirms download and explains AI did not complete without suggesting download failed', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'failed',
        'X-Report-AI-Reason': 'quota_exhausted',
      })) as any;

    const { getByLabelText, getByText, queryByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Report downloaded as \.pptx\..*AI synthesis did not complete/i))
    );
    const msg = getByText(/AI synthesis did not complete/i);
    assert.match(msg.textContent || '', /quota has been reached/i);
    assert.match(msg.textContent || '', /Deterministic report sections were still generated/i);
    assert.equal(queryByText(/quota_exhausted/i), null, 'must not expose raw enum name');
    assert.ok(msg.closest('div')?.className.includes('bg-amber-50'));
  });

  it('8. AI requested + inconsistent not_requested metadata treats metadata as inconsistent and never claims completion', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'false',
        'X-Report-AI-Status': 'not_requested',
      })) as any;

    const { getByLabelText, getByText, queryByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/AI synthesis status metadata was inconsistent/i))
    );
    assert.equal(queryByText(/AI synthesis completed/i), null);
    assert.ok(getByText(/AI synthesis status metadata was inconsistent/i).closest('div')?.className.includes('bg-amber-50'));
  });

  it('9. AI requested + missing metadata shows conservative warning and never claims completion', async () => {
    globalThis.fetch = (async () => mockReportResponse({})) as any;

    const { getByLabelText, getByText, queryByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/AI synthesis status metadata was not provided or could not be verified/i))
    );
    assert.equal(queryByText(/AI synthesis completed/i), null);
    assert.ok(getByText(/AI Intelligence and Limitations sections inside the downloaded report/i));
    assert.ok(getByText(/AI synthesis status metadata was not provided/i).closest('div')?.className.includes('bg-amber-50'));
  });

  it('10. AI requested + invalid/tampered metadata shows conservative warning and never claims completion', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'hacked',
      })) as any;

    const { getByLabelText, getByText, queryByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/AI synthesis status metadata was not provided or could not be verified/i))
    );
    assert.equal(queryByText(/AI synthesis completed/i), null);
    assert.ok(getByText(/AI synthesis status metadata was not provided/i).closest('div')?.className.includes('bg-amber-50'));
  });

  it('11. report-level truncation with AI complete communicates both independently', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-Truncated': 'true',
        'X-Report-Warnings': 'Task scan limited to 500 tasks.',
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'complete',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/report data was truncated due to report limits/i))
    );
    const msg = getByText(/report data was truncated due to report limits/i);
    assert.match(msg.textContent || '', /Task scan limited to 500 tasks\./i);
    assert.match(msg.textContent || '', /AI synthesis completed/i);
    assert.ok(msg.closest('div')?.className.includes('bg-amber-50'));
  });

  it('12. report-level warnings with AI failure communicates both independently', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-Warnings': 'Decisions bounded to 100 items.',
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'failed',
        'X-Report-AI-Reason': 'provider_timeout',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'management_review',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/Decisions bounded to 100 items\./i))
    );
    const msg = getByText(/Decisions bounded to 100 items\./i);
    assert.match(msg.textContent || '', /AI synthesis did not complete/i);
    assert.match(msg.textContent || '', /timed out/i);
    assert.ok(msg.closest('div')?.className.includes('bg-amber-50'));
  });

  it('13. both report-level and AI-level truncation keep both concepts distinct', async () => {
    globalThis.fetch = (async () =>
      mockReportResponse({
        'X-Report-Truncated': 'true',
        'X-Report-Warnings': 'Portfolio limited to 25 projects.',
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'truncated',
        'X-Report-AI-Reason': 'truncated_data',
      })) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'management_review',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText(/report data was truncated due to report limits/i))
    );
    const msg = getByText(/report data was truncated due to report limits/i);
    assert.match(msg.textContent || '', /Portfolio limited to 25 projects\./i);
    assert.match(msg.textContent || '', /AI synthesis output was truncated/i);
    assert.ok(msg.closest('div')?.className.includes('bg-amber-50'));
  });

  it('14. non-2xx export response remains an export error', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Forbidden',
          code: 'SUBSCRIPTION_REQUIRED',
          message: 'Active subscription required.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    fireEvent.click(container.querySelector('#btn-confirm-export-report') as HTMLButtonElement);

    await waitFor(() =>
      assert.ok(getByText('Active subscription required. (SUBSCRIPTION_REQUIRED)'))
    );
    assert.ok(
      getByText('Active subscription required. (SUBSCRIPTION_REQUIRED)')
        .closest('div')
        ?.className.includes('bg-rose-50')
    );
  });

  it('15. retains identical idempotencyKey across retries after failure and rotates after success', async () => {
    const sentBodies: any[] = [];
    let callNum = 0;
    globalThis.fetch = (async (_url: any, init: any) => {
      callNum += 1;
      sentBodies.push(JSON.parse(String(init?.body || '{}')));
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            error: 'AI_RESERVATION_RECOVERY_REQUIRED',
            code: 'AI_RESERVATION_RECOVERY_REQUIRED',
            message: 'Previous AI request had an uncertain outcome and is awaiting reconciliation.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return mockReportResponse({
        'X-Report-AI-Requested': 'true',
        'X-Report-AI-Status': 'complete',
      });
    }) as any;

    const { getByLabelText, getByText, container } = render(
      React.createElement(ReportExportModal, {
        isOpen: true,
        onClose: () => {},
        defaultType: 'project_status',
        projectId: 'proj_1',
        availableProjects: MOCK_PROJECTS,
        availableMeetings: MOCK_MEETINGS,
      })
    );

    fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
    const exportBtn = container.querySelector('#btn-confirm-export-report') as HTMLButtonElement;

    // 1st attempt fails with 409
    fireEvent.click(exportBtn);
    await waitFor(() =>
      assert.ok(getByText(/awaiting reconciliation\. \(AI_RESERVATION_RECOVERY_REQUIRED\)/i))
    );

    // 2nd attempt (retry of same logical operation) must send the exact same idempotencyKey
    fireEvent.click(exportBtn);
    await waitFor(() =>
      assert.ok(getByText(/AI synthesis completed and is included in the report/i))
    );

    // 3rd attempt (new operation after success) must rotate to a fresh idempotencyKey
    fireEvent.click(exportBtn);
    await waitFor(() => assert.equal(sentBodies.length, 3));

    assert.equal(typeof sentBodies[0].idempotencyKey, 'string');
    assert.ok(sentBodies[0].idempotencyKey.length > 0);
    assert.equal(sentBodies[1].idempotencyKey, sentBodies[0].idempotencyKey);
    assert.notEqual(sentBodies[2].idempotencyKey, sentBodies[0].idempotencyKey);
  });
});
