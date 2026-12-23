/**
 * tests/test_ws2_phase5f2_batch3_api_client_ai_headers.ts
 *
 * EchoNote — Workstream 2, Phase 5F.2, Batch 3
 * Unit tests for DownloadReportResult & downloadReport() X-Report-AI-* header parsing,
 * allowlist validation, defensive combination rules, and legacy compatibility.
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.VITE_API_URL;

const { downloadReport } = await import('../lib/apiClient.ts');

function mockSuccessResponse(headers: HeadersInit): Response {
  return new Response(new Blob(['PK-mock-report']), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="report.xlsx"',
      ...(headers as Record<string, string>),
    },
  });
}

describe('Workstream 2 Phase 5F.2 Batch 3 — downloadReport() AI Outcome Header Parsing', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('A. Valid headers', () => {
    it('parses requested=true + complete (with whitespace/case normalization on requested)', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': ' TRUE ',
          'X-Report-AI-Status': 'complete',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'complete');
      assert.equal(res.aiReason, undefined);
    });

    it('parses requested=true + partial + valid reason', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'partial',
          'X-Report-AI-Reason': 'partial_validation',
        })) as any;

      const res = await downloadReport({
        reportType: 'management_review',
        format: 'pptx',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'partial');
      assert.equal(res.aiReason, 'partial_validation');
    });

    it('parses requested=true + truncated + valid reason', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'truncated',
          'X-Report-AI-Reason': 'truncated_data',
        })) as any;

      const res = await downloadReport({
        reportType: 'management_review',
        format: 'xlsx',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'truncated');
      assert.equal(res.aiReason, 'truncated_data');
    });

    it('parses requested=true + insufficient_data + valid reason', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'insufficient_data',
          'X-Report-AI-Reason': 'insufficient_evidence',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'insufficient_data');
      assert.equal(res.aiReason, 'insufficient_evidence');
    });

    it('parses requested=true + failed + valid reason', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'failed',
          'X-Report-AI-Reason': 'quota_exhausted',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'pptx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'failed');
      assert.equal(res.aiReason, 'quota_exhausted');
    });

    it('parses requested=true + unsupported_report_type + valid reason', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'unsupported_report_type',
          'X-Report-AI-Reason': 'unsupported_report_type',
        })) as any;

      const res = await downloadReport({
        reportType: 'meeting_summary',
        format: 'xlsx',
        meetingId: 'mtg_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'unsupported_report_type');
      assert.equal(res.aiReason, 'unsupported_report_type');
    });

    it('parses requested=false + not_requested', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': ' False ',
          'X-Report-AI-Status': 'not_requested',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: false,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, false);
      assert.equal(res.aiStatus, 'not_requested');
      assert.equal(res.aiReason, undefined);
    });
  });

  describe('B. Legacy compatibility', () => {
    it('leaves aiRequested, aiStatus, aiReason undefined when all AI headers are missing (no false success)', async () => {
      globalThis.fetch = (async () => mockSuccessResponse({})) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(res.aiRequested, undefined);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
      assert.notEqual(res.aiStatus, 'complete');
    });

    it('preserves aiRequested when only requested header is present', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses aiStatus when only status header is present without requested header', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Status': 'complete',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, undefined);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('accepts valid status when reason header is missing', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'failed',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'failed');
      assert.equal(res.aiReason, undefined);
    });
  });

  describe('C. Tampered values', () => {
    it('rejects unknown status values such as "hacked"', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'hacked',
          'X-Report-AI-Reason': 'provider_error',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('rejects unknown reason values while preserving valid non-complete status', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'failed',
          'X-Report-AI-Reason': 'tampered_reason_code',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'failed');
      assert.equal(res.aiReason, undefined);
    });

    it('rejects empty and whitespace-only AI header values', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': '   ',
          'X-Report-AI-Status': '   ',
          'X-Report-AI-Reason': '',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, undefined);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('rejects invalid requested values ("yes", "1", arbitrary strings) and suppresses status/reason', async () => {
      for (const badRequested of ['yes', '1', '0', 'enabled', 'true; injected']) {
        globalThis.fetch = (async () =>
          mockSuccessResponse({
            'X-Report-AI-Requested': badRequested,
            'X-Report-AI-Status': 'complete',
            'X-Report-AI-Reason': 'provider_error',
          })) as any;

        const res = await downloadReport({
          reportType: 'project_status',
          format: 'xlsx',
          projectId: 'proj_1',
        });

        assert.equal(res.ok, true);
        assert.equal(res.aiRequested, undefined, `Expected undefined for "${badRequested}"`);
        assert.equal(res.aiStatus, undefined);
        assert.equal(res.aiReason, undefined);
      }
    });
  });

  describe('D. Invalid combinations', () => {
    it('suppresses status when requested=false and status=complete', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'false',
          'X-Report-AI-Status': 'complete',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, false);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses status and reason when requested=false and status=failed', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'false',
          'X-Report-AI-Status': 'failed',
          'X-Report-AI-Reason': 'provider_error',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, false);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses status when requested=true and status=not_requested', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'not_requested',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses status when requested is missing and status=complete', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Status': 'complete',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, undefined);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses status and reason when requested is missing and status=failed', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Status': 'failed',
          'X-Report-AI-Reason': 'provider_timeout',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, undefined);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses aiReason when status=complete + reason is present', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'complete',
          'X-Report-AI-Reason': 'provider_error',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'complete');
      assert.equal(res.aiReason, undefined);
    });

    it('suppresses aiReason when status=not_requested + reason is present', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-AI-Requested': 'false',
          'X-Report-AI-Status': 'not_requested',
          'X-Report-AI-Reason': 'validation_failed',
        })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, false);
      assert.equal(res.aiStatus, 'not_requested');
      assert.equal(res.aiReason, undefined);
    });
  });

  describe('E. Existing compatibility', () => {
    it('preserves X-Report-Truncated and X-Report-Warnings alongside AI headers', async () => {
      globalThis.fetch = (async () =>
        mockSuccessResponse({
          'X-Report-Truncated': 'true',
          'X-Report-Warnings': 'Task limit reached; Meeting limit reached',
          'X-Report-AI-Requested': 'true',
          'X-Report-AI-Status': 'truncated',
          'X-Report-AI-Reason': 'truncated_data',
        })) as any;

      const res = await downloadReport({
        reportType: 'management_review',
        format: 'xlsx',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(res.truncated, true);
      assert.deepEqual(res.warnings, ['Task limit reached', 'Meeting limit reached']);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'truncated');
      assert.equal(res.aiReason, 'truncated_data');
    });

    it('preserves non-2xx JSON error parsing, status, code, and retryAfter without adding AI fields', async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'Too Many Requests',
            code: 'RATE_LIMITED',
            message: 'Report generation rate limit reached.',
          }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '45',
              'X-Report-AI-Requested': 'true',
              'X-Report-AI-Status': 'complete',
            },
          }
        )) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'pptx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 429);
      assert.equal(res.code, 'RATE_LIMITED');
      assert.equal(res.retryAfter, 45);
      assert.equal(res.error, 'Report generation rate limit reached.');
      assert.equal(res.aiRequested, undefined);
      assert.equal(res.aiStatus, undefined);
      assert.equal(res.aiReason, undefined);
    });

    it('supports case-sensitive custom Map header mocks (legacy test pattern)', async () => {
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        headers: new Map([
          ['Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
          ['Content-Disposition', 'attachment; filename="legacy_map.xlsx"'],
          ['x-report-ai-requested', 'true'],
          ['x-report-ai-status', 'complete'],
        ]),
        blob: async () => new Blob(['PK-map']),
      })) as any;

      const res = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
        includeAiSynthesis: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.aiRequested, true);
      assert.equal(res.aiStatus, 'complete');
      assert.equal(res.aiReason, undefined);
    });

    it('does not break report download when headers object or .get() method is missing, or when AI headers are malformed', async () => {
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        headers: undefined,
        blob: async () => new Blob(['PK-no-headers']),
      })) as any;

      const noHeadersRes = await downloadReport({
        reportType: 'project_status',
        format: 'xlsx',
        projectId: 'proj_1',
      });

      assert.equal(noHeadersRes.ok, true);
      assert.equal(noHeadersRes.truncated, false);
      assert.deepEqual(noHeadersRes.warnings, []);
      assert.equal(noHeadersRes.aiRequested, undefined);
      assert.equal(noHeadersRes.aiStatus, undefined);
      assert.equal(noHeadersRes.aiReason, undefined);

      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        headers: { get: undefined },
        blob: async () => new Blob(['PK-no-get']),
      })) as any;

      const noGetRes = await downloadReport({
        reportType: 'project_status',
        format: 'pptx',
        projectId: 'proj_1',
      });

      assert.equal(noGetRes.ok, true);
      assert.equal(noGetRes.aiRequested, undefined);
      assert.equal(noGetRes.aiStatus, undefined);
      assert.equal(noGetRes.aiReason, undefined);
    });
  });
});
