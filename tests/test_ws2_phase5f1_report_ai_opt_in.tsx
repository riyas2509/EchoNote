/**
 * tests/test_ws2_phase5f1_report_ai_opt_in.tsx
 *
 * EchoNote — Workstream 2, Phase 5F.1
 * Frontend Report-Generation Workflow & AI Opt-In Verification Suite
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
const { downloadReport } = await import('../lib/apiClient.ts');
const { ReportExportModal } = await import('../components/ReportExportModal.tsx');
const { auth } = await import('../firebase.ts');

import type { GenerateReportRequest, Project, AudioToTextRecord } from '../types.ts';

const MOCK_PROJECTS: Project[] = [
  { id: 'proj_1', name: 'Project Alpha', userId: 'u1', createdAt: 1000 } as any,
];

const MOCK_MEETINGS: AudioToTextRecord[] = [
  { id: 'mtg_1', fileName: 'Weekly Sync', createdAt: 1700000000000 } as any,
];

describe('Workstream 2 Phase 5F.1 — downloadReport() & ReportExportModal', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  describe('API Client: downloadReport()', () => {
    it('supports omitted, false, and true includeAiSynthesis without sending idempotencyKey', async () => {
      const capturedBodies: any[] = [];
      globalThis.fetch = (async (_url: any, init: any) => {
        capturedBodies.push(JSON.parse(init.body));
        return new Response(new Blob(['ok'], { type: 'application/vnd.ms-excel' }), {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': 'attachment; filename="test.xlsx"',
          },
        });
      }) as any;

      const reqOmitted: GenerateReportRequest = {
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      };
      const reqFalse: GenerateReportRequest = {
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: false,
      };
      const reqTrue: GenerateReportRequest = {
        reportType: 'management_review',
        format: 'pptx',
        includeAiSynthesis: true,
      };

      await downloadReport(reqOmitted);
      await downloadReport(reqFalse);
      await downloadReport(reqTrue);

      assert.equal(capturedBodies[0].includeAiSynthesis, undefined);
      assert.equal(capturedBodies[1].includeAiSynthesis, false);
      assert.equal(capturedBodies[2].includeAiSynthesis, true);
      for (const b of capturedBodies) {
        assert.equal('idempotencyKey' in b, false, 'must not send idempotencyKey');
      }
    });

    it('preserves HTTP 400 status and validation message', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Bad Request', message: 'projectId is required.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })) as any;

      const res = await downloadReport({ reportType: 'project_status', format: 'pptx' });
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.error, 'projectId is required.');
    });

    it('preserves HTTP 403 status and machine-readable code and dispatches MFA event when applicable', async () => {
      let mfaEventDetail: any = null;
      const listener = (e: any) => {
        mfaEventDetail = e.detail;
      };
      dom.window.addEventListener('echonote:mfa-policy-challenge', listener);

      try {
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              error: 'Forbidden',
              code: 'MFA_REQUIRED',
              message: 'Two-factor authentication required.',
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } }
          )) as any;

        const res = await downloadReport({
          reportType: 'project_status',
          format: 'pptx',
          projectId: 'proj_1',
        });

        assert.equal(res.ok, false);
        assert.equal(res.status, 403);
        assert.equal(res.code, 'MFA_REQUIRED');
        assert.equal(res.error, 'Two-factor authentication required.');
        assert.equal(mfaEventDetail?.code, 'MFA_REQUIRED');
      } finally {
        dom.window.removeEventListener('echonote:mfa-policy-challenge', listener);
      }
    });

    it('preserves HTTP 409 status and machine-readable code', async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'AI_REQUEST_ALREADY_SETTLED',
            code: 'AI_REQUEST_ALREADY_SETTLED',
            message: 'This idempotent AI synthesis request has already been completed and settled.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        )) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'pptx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'AI_REQUEST_ALREADY_SETTLED');
      assert.match(res.error || '', /already been completed/i);
    });

    it('preserves HTTP 429 status, code, and retryAfter from body and Retry-After header', async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'Too Many Requests',
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfter: 12,
          }),
          {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '12' },
          }
        )) as any;

      const res1 = await downloadReport({
        reportType: 'management_review',
        format: 'xlsx',
        includeAiSynthesis: true,
      });

      assert.equal(res1.ok, false);
      assert.equal(res1.status, 429);
      assert.equal(res1.code, 'RATE_LIMIT_EXCEEDED');
      assert.equal(res1.retryAfter, 12);

      // Header-only Retry-After fallback
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Too Many Requests', code: 'CONCURRENCY_LIMIT' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '7' },
        })) as any;

      const res2 = await downloadReport({
        reportType: 'management_review',
        format: 'xlsx',
        includeAiSynthesis: true,
      });
      assert.equal(res2.status, 429);
      assert.equal(res2.retryAfter, 7);
    });

    it('returns undefined retryAfter for invalid, zero, negative, and HTTP-date Retry-After values', async () => {
      const cases = [
        { body: { error: 'Too Many Requests', retryAfter: 0 }, header: '0' },
        { body: { error: 'Too Many Requests', retryAfter: -5 }, header: '-5' },
        { body: { error: 'Too Many Requests' }, header: 'not-a-number' },
        { body: { error: 'Too Many Requests' }, header: 'Wed, 21 Oct 2015 07:28:00 GMT' },
      ];

      for (const c of cases) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(c.body), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': c.header },
          })) as any;

        const res = await downloadReport({
          reportType: 'project_status',
          format: 'pptx',
          projectId: 'proj_1',
        });
        assert.equal(res.ok, false);
        assert.equal(res.status, 429);
        assert.equal(res.retryAfter, undefined, `expected undefined for header "${c.header}"`);
      }
    });

    it('handles HTTP 500 and malformed/non-JSON error responses safely without crashing', async () => {
      globalThis.fetch = (async () =>
        new Response('<html>502 Bad Gateway</html>', {
          status: 500,
          headers: { 'Content-Type': 'text/html' },
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.equal(res.error, 'Report generation failed (HTTP 500)');
    });

    it('preserves 401 token refresh retry in apiFetch and truncation/warning headers', async () => {
      let fetchCalls = 0;
      const originalCurrentUser = (auth as any).currentUser;
      (auth as any).currentUser = {
        uid: 'u1',
        getIdToken: async () => 'refreshed-token',
      };

      try {
        globalThis.fetch = (async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            return new Response(
              JSON.stringify({ code: 'auth/id-token-expired', message: 'Token expired' }),
              { status: 401, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(new Blob(['ok']), {
            status: 200,
            headers: {
              'X-Report-Truncated': 'true',
              'X-Report-Warnings': 'Tasks bounded; Decisions bounded',
              'Content-Disposition': 'attachment; filename="bounded.pptx"',
            },
          });
        }) as any;

        const res = await downloadReport({
          reportType: 'project_status',
          format: 'pptx',
          projectId: 'proj_1',
        });

        assert.equal(fetchCalls, 2);
        assert.equal(res.ok, true);
        assert.equal(res.truncated, true);
        assert.deepEqual(res.warnings, ['Tasks bounded', 'Decisions bounded']);
      } finally {
        (auth as any).currentUser = originalCurrentUser;
      }
    });
  });

  describe('UI Component: ReportExportModal', () => {
    it('shows AI opt-in unchecked by default for project_status, stays unchecked on management_review, and resets via meeting_summary', async () => {
      const sentPayloads: any[] = [];
      globalThis.fetch = (async (_url: any, init: any) => {
        sentPayloads.push(JSON.parse(init.body));
        return new Response(new Blob(['ok']), {
          status: 200,
          headers: { 'Content-Disposition': 'attachment; filename="report.pptx"' },
        });
      }) as any;

      const { getByLabelText, queryByLabelText, getByText, container } = render(
        React.createElement(ReportExportModal, {
          isOpen: true,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );

      // 1. Starts unchecked for project_status
      const projCheckbox = getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement;
      assert.equal(projCheckbox.checked, false, 'AI opt-in must default to OFF for project_status');

      // 2. Switching to management_review leaves it unchecked
      fireEvent.click(getByText('Management Review'));
      const mgmtCheckbox = getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement;
      assert.equal(mgmtCheckbox.checked, false, 'AI opt-in must remain OFF when switching to management_review');

      // 3. Enable AI opt-in on project_status -> switch to meeting_summary -> switch back to project_status
      fireEvent.click(getByText('Project Status'));
      fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
      assert.equal((getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement).checked, true);

      fireEvent.click(getByText('Meeting Summary'));
      assert.equal(queryByLabelText(/Include AI Intelligence Synthesis/i), null);

      const exportBtn = container.querySelector('#btn-confirm-export-report') as HTMLButtonElement;
      fireEvent.click(exportBtn);
      await waitFor(() => assert.equal(sentPayloads.length, 1));
      assert.equal('includeAiSynthesis' in sentPayloads[0], false, 'meeting_summary must never send includeAiSynthesis');

      fireEvent.click(getByText('Project Status'));
      assert.equal(
        (getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement).checked,
        false,
        'AI opt-in must remain unchecked after returning from meeting_summary to project_status'
      );

      // 4. Enable AI opt-in on management_review -> switch to meeting_summary -> switch back to management_review
      fireEvent.click(getByText('Management Review'));
      fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
      assert.equal((getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement).checked, true);

      fireEvent.click(getByText('Meeting Summary'));
      assert.equal(queryByLabelText(/Include AI Intelligence Synthesis/i), null);

      fireEvent.click(getByText('Management Review'));
      assert.equal(
        (getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement).checked,
        false,
        'AI opt-in must remain unchecked after returning from meeting_summary to management_review'
      );
    });

    it('resets AI opt-in to OFF when reopened in a new modal session', () => {
      const { getByLabelText, rerender } = render(
        React.createElement(ReportExportModal, {
          isOpen: true,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );

      const checkbox = getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement;
      fireEvent.click(checkbox);
      assert.equal(checkbox.checked, true);

      // Close and reopen
      rerender(
        React.createElement(ReportExportModal, {
          isOpen: false,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );
      rerender(
        React.createElement(ReportExportModal, {
          isOpen: true,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );

      const reopenedCheckbox = getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement;
      assert.equal(reopenedCheckbox.checked, false, 'stale AI selection must reset on reopen');
    });

    it('sends includeAiSynthesis: true only when opted in, attaches rep_ idempotencyKey only for AI synthesis, and omits both for non-AI and meeting_summary', async () => {
      const sentPayloads: any[] = [];
      globalThis.fetch = (async (_url: any, init: any) => {
        sentPayloads.push(JSON.parse(init.body));
        return new Response(new Blob(['ok']), {
          status: 200,
          headers: { 'Content-Disposition': 'attachment; filename="report.pptx"' },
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

      const exportBtn = container.querySelector('#btn-confirm-export-report') as HTMLButtonElement;

      // 1. Default OFF project_status
      fireEvent.click(exportBtn);
      await waitFor(() => assert.equal(sentPayloads.length, 1));
      assert.equal(sentPayloads[0].includeAiSynthesis, false);
      assert.equal('idempotencyKey' in sentPayloads[0], false);

      // 2. Opted IN project_status
      fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
      fireEvent.click(exportBtn);
      await waitFor(() => assert.equal(sentPayloads.length, 2));
      assert.equal(sentPayloads[1].includeAiSynthesis, true);
      assert.equal(typeof sentPayloads[1].idempotencyKey, 'string');
      assert.match(sentPayloads[1].idempotencyKey, /^rep_.+/);

      // 3. Switch to meeting_summary -> never sends includeAiSynthesis: true
      fireEvent.click(getByText('Meeting Summary'));
      fireEvent.click(exportBtn);
      await waitFor(() => assert.equal(sentPayloads.length, 3));
      assert.notEqual(sentPayloads[2].includeAiSynthesis, true);
      assert.equal('idempotencyKey' in sentPayloads[2], false);
    });

    it('does not claim AI synthesis succeeded or auto-close on AI-opt-in HTTP 200', async () => {
      let onCloseCalls = 0;
      globalThis.fetch = (async () =>
        new Response(new Blob(['ok']), {
          status: 200,
          headers: { 'Content-Disposition': 'attachment; filename="report.pptx"' },
        })) as any;

      const { getByLabelText, getByText, queryByText, container } = render(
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

      fireEvent.click(getByLabelText(/Include AI Intelligence Synthesis/i));
      fireEvent.click(exportBtn);
      await waitFor(() =>
        assert.ok(getByText(/AI Intelligence and Limitations sections inside the downloaded report/i))
      );
      assert.equal(queryByText(/AI synthesis completed successfully/i), null);
      assert.equal(onCloseCalls, 0, 'AI-opt-in HTTP 200 must not auto-close the modal');
    });

    it('auto-closes deterministic-only HTTP 200 after 1800ms using controlled timers', async (t) => {
      let onCloseCalls = 0;
      globalThis.fetch = (async () =>
        new Response(new Blob(['ok']), {
          status: 200,
          headers: { 'Content-Disposition': 'attachment; filename="report.pptx"' },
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
        // Flush async Blob/Response macrotasks and React state updates without advancing setTimeout
        for (let i = 0; i < 20 && !queryByText(/Report generated and downloaded successfully/i); i++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.ok(getByText(/Report generated and downloaded successfully/i));
        assert.equal(onCloseCalls, 0, 'must not close before 1800ms');

        t.mock.timers.tick(1800);
        assert.equal(onCloseCalls, 1, 'must auto-close after 1800ms for deterministic-only export');
      } finally {
        t.mock.timers.reset();
      }
    });

    it('renders modal-level 400, 403 entitlement, 404, 500, and 429 fallback messages without exposing internals', async () => {
      const { getByText, queryByText, container } = render(
        React.createElement(ReportExportModal, {
          isOpen: true,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );
      const exportBtn = container.querySelector('#btn-confirm-export-report') as HTMLButtonElement;

      // 400 Bad Request
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Bad Request', message: 'Invalid date range.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })) as any;
      fireEvent.click(exportBtn);
      await waitFor(() => assert.ok(getByText('Invalid date range.')));

      // 403 Entitlement / Authorization with code
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'Forbidden',
            code: 'SUBSCRIPTION_STATUS_INVALID',
            message: 'Active subscription required for AI synthesis.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )) as any;
      fireEvent.click(exportBtn);
      await waitFor(() =>
        assert.ok(getByText('Active subscription required for AI synthesis. (SUBSCRIPTION_STATUS_INVALID)'))
      );

      // 404 Not Found
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Not Found', message: 'Project not found.' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })) as any;
      fireEvent.click(exportBtn);
      await waitFor(() => assert.ok(getByText('Project not found.')));

      // 500 Internal Server Error (non-JSON HTML response should be sanitized)
      globalThis.fetch = (async () =>
        new Response('<html>Error: stack trace at server.ts:123</html>', {
          status: 500,
          headers: { 'Content-Type': 'text/html' },
        })) as any;
      fireEvent.click(exportBtn);
      await waitFor(() =>
        assert.ok(getByText('A server error occurred while generating the report. Please try again.'))
      );
      assert.equal(
        queryByText(/stack trace at server\.ts:123/i),
        null,
        'server stack trace must not be exposed in the UI'
      );

      // 429 with HTTP-date Retry-After falls back cleanly without NaN
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Too Many Requests', code: 'RATE_LIMIT_EXCEEDED' }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT',
          },
        })) as any;
      fireEvent.click(exportBtn);
      await waitFor(() =>
        assert.ok(getByText('Request rate-limited. Please wait a moment before trying again. (RATE_LIMIT_EXCEEDED)'))
      );
    });

    it('clears previous error status and resets AI opt-in when closed and reopened after a failed request', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Bad Request', message: 'Validation failed.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })) as any;

      const { getByLabelText, getByText, queryByText, container, rerender } = render(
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
      fireEvent.click(exportBtn);

      await waitFor(() => assert.ok(getByText('Validation failed.')));
      assert.equal((getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement).checked, true);

      // Close and reopen
      rerender(
        React.createElement(ReportExportModal, {
          isOpen: false,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );
      rerender(
        React.createElement(ReportExportModal, {
          isOpen: true,
          onClose: () => {},
          defaultType: 'project_status',
          projectId: 'proj_1',
          availableProjects: MOCK_PROJECTS,
          availableMeetings: MOCK_MEETINGS,
        })
      );

      assert.equal(queryByText('Validation failed.'), null, 'previous error message must be cleared on reopen');
      assert.equal(
        (getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement).checked,
        false,
        'AI opt-in must reset to unchecked on reopen after failure'
      );
    });

    it('preserves user selection on failed request and surfaces 429 rate-limit and 409 conflict accurately', async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'Too Many Requests',
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfter: 9,
          }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '9' } }
        )) as any;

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

      const checkbox = getByLabelText(/Include AI Intelligence Synthesis/i) as HTMLInputElement;
      fireEvent.click(checkbox);
      assert.equal(checkbox.checked, true);

      const exportBtn = container.querySelector('#btn-confirm-export-report') as HTMLButtonElement;
      fireEvent.click(exportBtn);

      await waitFor(() => assert.ok(getByText(/Request rate-limited.*wait 9s/i)));
      assert.equal(checkbox.checked, true, 'AI opt-in selection must survive failed request');

      // 409 conflict
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'AI_REQUEST_ALREADY_SETTLED',
            code: 'AI_REQUEST_ALREADY_SETTLED',
            message: 'Request already settled.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        )) as any;

      fireEvent.click(exportBtn);
      await waitFor(() => assert.ok(getByText(/Request already settled\. \(AI_REQUEST_ALREADY_SETTLED\)/i)));
      assert.equal(checkbox.checked, true);
    });
  });
});
