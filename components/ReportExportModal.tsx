import React, { useState, useEffect, useRef } from 'react';
import { 
  FileText, 
  Presentation, 
  FileSpreadsheet, 
  Download, 
  X, 
  Calendar, 
  AlertCircle, 
  CheckCircle2, 
  Layers, 
  Sparkles,
  Info
} from 'lucide-react';
import { ReportType, ReportFormat, GenerateReportRequest, Project, AudioToTextRecord, ReportAiReason } from '../types';
import { downloadReport, type DownloadReportResult } from '../lib/apiClient';

function formatAiFailureReason(reason?: ReportAiReason): string {
  switch (reason) {
    case 'quota_exhausted':
      return 'your AI request quota has been reached';
    case 'provider_unconfigured':
      return 'the AI synthesis provider is not configured';
    case 'provider_timeout':
      return 'the AI synthesis request timed out';
    case 'provider_non_execution':
      return 'the AI provider could not execute the request';
    case 'provider_error':
      return 'the AI provider encountered a temporary error';
    case 'malformed_output':
      return 'the AI provider returned malformed output';
    case 'validation_failed':
      return 'the AI output failed evidence validation checks';
    case 'insufficient_evidence':
      return 'available evidence was insufficient';
    default:
      return 'an unexpected synthesis error occurred';
  }
}

function describeAiOutcome(res: DownloadReportResult): { isWarning: boolean; text: string } {
  if (res.aiStatus === 'not_requested' || res.aiRequested === false) {
    return {
      isWarning: true,
      text: 'AI synthesis status metadata was inconsistent (the server reported that AI synthesis was not requested). Inspect the AI Intelligence and Limitations sections inside the downloaded report; AI completion is not confirmed.',
    };
  }

  if (res.aiRequested === true) {
    switch (res.aiStatus) {
      case 'complete':
        return {
          isWarning: false,
          text: 'AI synthesis completed and is included in the report. AI conclusions are interpretive, not verified facts, and recommendations require human review.',
        };
      case 'partial': {
        const detail =
          res.aiReason === 'partial_validation'
            ? 'Some AI-generated items were excluded because they could not be validated against authorized evidence.'
            : res.aiReason === 'insufficient_evidence'
              ? 'Available evidence was incomplete for full synthesis.'
              : 'Review the AI Intelligence and Limitations sections inside the downloaded report for coverage disclosures.';
        return {
          isWarning: true,
          text: `AI synthesis completed only partially; some conclusions or recommendations may be omitted. ${detail}`,
        };
      }
      case 'truncated':
        return {
          isWarning: true,
          text: 'AI synthesis output was truncated due to bounded evidence or output limits. Review the AI Intelligence and Limitations sections inside the downloaded report for scope disclosures.',
        };
      case 'insufficient_data':
        return {
          isWarning: true,
          text: 'AI synthesis could not run because available authorized data was insufficient. Deterministic report sections were still generated.',
        };
      case 'unsupported_report_type':
        return {
          isWarning: true,
          text: 'AI synthesis is not supported for this report type and was skipped. Deterministic report sections were still generated.',
        };
      case 'failed':
        return {
          isWarning: true,
          text: `AI synthesis did not complete because ${formatAiFailureReason(res.aiReason)}. Deterministic report sections were still generated.`,
        };
      default:
        break;
    }
  }

  return {
    isWarning: true,
    text: 'AI synthesis status metadata was not provided or could not be verified. Inspect the AI Intelligence and Limitations sections inside the downloaded report for synthesis results, disclosures, and human-review notices.',
  };
}

function buildReportExportOutcomeMessage(
  res: DownloadReportResult,
  format: ReportFormat,
  aiRequested: boolean
): { type: 'success' | 'warning'; text: string; shouldAutoClose: boolean } {
  const hasReportTruncation = Boolean(res.truncated);
  const reportWarnings = Array.isArray(res.warnings)
    ? res.warnings.map((w) => w.trim()).filter(Boolean)
    : [];
  const hasReportIssues = hasReportTruncation || reportWarnings.length > 0;

  const reportPrefix = hasReportTruncation
    ? `Report downloaded as .${format}, but report data was truncated due to report limits.${reportWarnings.length > 0 ? ` Report warnings: ${reportWarnings.join(' ')}` : ''}`
    : hasReportIssues
      ? `Report downloaded as .${format} with report warnings: ${reportWarnings.join(' ')}`
      : '';

  if (!aiRequested) {
    if (hasReportIssues) {
      return { type: 'warning', text: reportPrefix, shouldAutoClose: false };
    }
    return {
      type: 'success',
      text: `Report generated and downloaded successfully as .${format}!`,
      shouldAutoClose: true,
    };
  }

  const aiOutcome = describeAiOutcome(res);
  const downloadPart = hasReportIssues ? reportPrefix : `Report downloaded as .${format}.`;
  return {
    type: hasReportIssues || aiOutcome.isWarning ? 'warning' : 'success',
    text: `${downloadPart} ${aiOutcome.text}`,
    shouldAutoClose: false,
  };
}

function formatReportErrorMessage(res: DownloadReportResult, format: ReportFormat): string {
  const status = res.status;
  const baseMessage = res.error?.trim() || `Failed to export ${format.toUpperCase()} report.`;

  if (status === 429) {
    const retryText =
      typeof res.retryAfter === 'number' && res.retryAfter > 0
        ? ` Please wait ${res.retryAfter}s before trying again.`
        : ' Please wait a moment before trying again.';
    return `Request rate-limited.${retryText}${res.code ? ` (${res.code})` : ''}`;
  }

  if (status === 409) {
    return res.code ? `${baseMessage} (${res.code})` : baseMessage;
  }

  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return res.code && status === 403 ? `${baseMessage} (${res.code})` : baseMessage;
  }

  if (typeof status === 'number' && status >= 500) {
    return baseMessage.includes('HTTP 5')
      ? 'A server error occurred while generating the report. Please try again.'
      : baseMessage;
  }

  return baseMessage;
}

interface ReportExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultType?: ReportType;
  projectId?: string;
  projectName?: string;
  meetingId?: string;
  meetingTitle?: string;
  availableProjects?: Project[];
  availableMeetings?: AudioToTextRecord[];
}

export const ReportExportModal: React.FC<ReportExportModalProps> = ({
  isOpen,
  onClose,
  defaultType = 'project_status',
  projectId: initialProjectId,
  projectName: initialProjectName,
  meetingId: initialMeetingId,
  meetingTitle: initialMeetingTitle,
  availableProjects = [],
  availableMeetings = []
}) => {
  const [reportType, setReportType] = useState<ReportType>(defaultType);
  const [format, setFormat] = useState<ReportFormat>('pptx');
  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectId || (availableProjects[0]?.id || ''));
  const [selectedMeetingId, setSelectedMeetingId] = useState<string>(initialMeetingId || (availableMeetings[0]?.id || ''));
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [includeAiSynthesis, setIncludeAiSynthesis] = useState<boolean>(false);
  
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'error' | 'success' | 'warning'; text: string } | null>(null);
  const pendingAiIdempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  const supportsAiSynthesis = reportType === 'project_status' || reportType === 'management_review';

  // Sync state whenever modal is opened or target identifiers change
  useEffect(() => {
    if (isOpen) {
      setReportType(defaultType);
      setSelectedProjectId(initialProjectId || (availableProjects[0]?.id || ''));
      setSelectedMeetingId(initialMeetingId || (availableMeetings[0]?.id || ''));
      setIncludeAiSynthesis(false);
      setStatusMessage(null);
      pendingAiIdempotencyRef.current = null;
    }
  }, [isOpen, defaultType, initialProjectId, initialMeetingId, availableProjects, availableMeetings]);

  if (!isOpen) return null;

  const handleExport = async () => {
    setStatusMessage(null);
    setIsExporting(true);

    try {
      const payload: GenerateReportRequest = {
        reportType,
        format,
        startDate: startDate || undefined,
        endDate: endDate || undefined
      };

      if (reportType === 'meeting_summary') {
        if (!selectedMeetingId) {
          throw new Error('Please select a meeting to generate the summary report.');
        }
        payload.meetingId = selectedMeetingId;
      } else if (reportType === 'project_status') {
        if (!selectedProjectId) {
          throw new Error('Please select a project for the status report.');
        }
        payload.projectId = selectedProjectId;
        payload.includeAiSynthesis = Boolean(includeAiSynthesis);
      } else if (reportType === 'management_review') {
        // Optional project filter
        if (selectedProjectId) {
          payload.projectId = selectedProjectId;
        }
        payload.includeAiSynthesis = Boolean(includeAiSynthesis);
      }

      const aiRequested = Boolean(payload.includeAiSynthesis);
      if (aiRequested) {
        const signature = JSON.stringify([
          payload.reportType,
          payload.format,
          payload.projectId || '',
          payload.meetingId || '',
          payload.startDate || '',
          payload.endDate || '',
        ]);
        if (pendingAiIdempotencyRef.current?.signature !== signature) {
          const generatedKey =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? `rep_${crypto.randomUUID()}`
              : `rep_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
          pendingAiIdempotencyRef.current = { signature, key: generatedKey };
        }
        payload.idempotencyKey = pendingAiIdempotencyRef.current.key;
      } else {
        pendingAiIdempotencyRef.current = null;
      }

      const res = await downloadReport(payload);
      if (!res.ok) {
        throw new Error(formatReportErrorMessage(res, format));
      }
      pendingAiIdempotencyRef.current = null;
      const outcome = buildReportExportOutcomeMessage(res, format, aiRequested);
      setStatusMessage({
        type: outcome.type,
        text: outcome.text
      });
      if (outcome.shouldAutoClose) {
        setTimeout(() => {
          onClose();
        }, 1800);
      }
    } catch (err: any) {
      console.error('Report export failure:', err);
      setStatusMessage({
        type: 'error',
        text: err.message || 'Failed to generate report. Please try again.'
      });
    } finally {
      setIsExporting(false);
    }
  };

  const getFormatDescription = () => {
    if (format === 'pptx') {
      return 'Generates an editable 16:9 widescreen PowerPoint presentation with EchoNote theme, KPI summary cards, structured slides, and source references.';
    }
    return 'Generates an enterprise Excel workbook with summary KPI sheets, detailed data tables, frozen headers, and auto-filters. Sanitized against formula injection.';
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-slate-950/70 backdrop-blur-xs animate-in fade-in duration-200">
      <div 
        className="relative w-full max-w-2xl max-h-[85vh] bg-white rounded-3xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-export-modal-title"
      >
        {/* Header */}
        <div className="px-6 py-5 bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white flex items-center justify-between border-b border-indigo-900/40 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shadow-inner">
              <FileText className="w-5 h-5 text-indigo-300" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 id="report-export-modal-title" className="text-base font-black uppercase tracking-tight text-white">Generate Executive Report</h3>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-widest bg-indigo-500/30 text-indigo-200 border border-indigo-400/30">
                  AH.184
                </span>
              </div>
              <p className="text-xs text-indigo-200/70 truncate max-w-md font-medium">
                Export meeting intelligence, project progress, and management reviews to PowerPoint and Excel
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            disabled={isExporting}
            className="w-8 h-8 rounded-xl bg-white/10 hover:bg-white/20 text-white/80 hover:text-white flex items-center justify-center transition-all disabled:opacity-50"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form Body */}
        <div className="p-6 space-y-6 overflow-y-auto custom-scrollbar flex-1">
          {/* Report Type Selector */}
          <div>
            <label className="block text-xs font-black uppercase tracking-wider text-slate-700 mb-2">
              1. Select Report Type
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button
                type="button"
                onClick={() => setReportType('project_status')}
                className={`p-3.5 rounded-2xl border-2 text-left transition-all ${
                  reportType === 'project_status'
                    ? 'border-indigo-600 bg-indigo-50/60 text-indigo-950 shadow-sm'
                    : 'border-slate-200 hover:border-slate-300 bg-slate-50/50 text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-sm mb-1">
                  <Layers className="w-4 h-4 text-indigo-600" />
                  <span>Project Status</span>
                </div>
                <p className="text-xs text-slate-500">
                  Task counts, upcoming deadlines, dependency risks, and meeting outcomes.
                </p>
              </button>

              <button
                type="button"
                onClick={() => {
                  setReportType('meeting_summary');
                  setIncludeAiSynthesis(false);
                }}
                className={`p-3.5 rounded-2xl border-2 text-left transition-all ${
                  reportType === 'meeting_summary'
                    ? 'border-indigo-600 bg-indigo-50/60 text-indigo-950 shadow-sm'
                    : 'border-slate-200 hover:border-slate-300 bg-slate-50/50 text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-sm mb-1">
                  <Sparkles className="w-4 h-4 text-purple-600" />
                  <span>Meeting Summary</span>
                </div>
                <p className="text-xs text-slate-500">
                  Topic recap, key discussion points, recorded decisions, and action items.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setReportType('management_review')}
                className={`p-3.5 rounded-2xl border-2 text-left transition-all ${
                  reportType === 'management_review'
                    ? 'border-indigo-600 bg-indigo-50/60 text-indigo-950 shadow-sm'
                    : 'border-slate-200 hover:border-slate-300 bg-slate-50/50 text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-sm mb-1">
                  <FileText className="w-4 h-4 text-emerald-600" />
                  <span>Management Review</span>
                </div>
                <p className="text-xs text-slate-500">
                  High-level executive briefing, overdue blockers, and strategic milestones.
                </p>
              </button>
            </div>
          </div>

          {/* Format Selector */}
          <div>
            <label className="block text-xs font-black uppercase tracking-wider text-slate-700 mb-2">
              2. Select Export Format
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setFormat('pptx')}
                className={`p-3.5 rounded-2xl border-2 flex items-center gap-3 transition-all ${
                  format === 'pptx'
                    ? 'border-orange-500 bg-orange-50/60 text-orange-950 shadow-sm'
                    : 'border-slate-200 hover:border-slate-300 bg-slate-50/50 text-slate-700'
                }`}
              >
                <div className="w-10 h-10 rounded-xl bg-orange-100 flex items-center justify-center text-orange-600">
                  <Presentation className="w-5 h-5" />
                </div>
                <div className="text-left">
                  <div className="font-bold text-sm">PowerPoint Presentation</div>
                  <div className="text-xs text-slate-500">Editable .pptx slides with KPI cards</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setFormat('xlsx')}
                className={`p-3.5 rounded-2xl border-2 flex items-center gap-3 transition-all ${
                  format === 'xlsx'
                    ? 'border-emerald-600 bg-emerald-50/60 text-emerald-950 shadow-sm'
                    : 'border-slate-200 hover:border-slate-300 bg-slate-50/50 text-slate-700'
                }`}
              >
                <div className="w-10 h-10 rounded-xl bg-emerald-100 flex items-center justify-center text-emerald-600">
                  <FileSpreadsheet className="w-5 h-5" />
                </div>
                <div className="text-left">
                  <div className="font-bold text-sm">Excel Workbook</div>
                  <div className="text-xs text-slate-500">Tabular .xlsx with frozen headers &amp; filters</div>
                </div>
              </button>
            </div>
            <p className="text-xs text-slate-500 mt-2 flex items-center gap-1.5">
              <Info className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span>{getFormatDescription()}</span>
            </p>
          </div>

          {/* Context Scope Selection */}
          <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/80 space-y-4">
            <h4 className="text-xs font-black uppercase tracking-wider text-slate-700">
              3. Report Scope &amp; Target
            </h4>

            {reportType === 'meeting_summary' && (
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  Select Meeting Recording
                </label>
                {availableMeetings.length > 0 ? (
                  <select
                    value={selectedMeetingId}
                    onChange={(e) => setSelectedMeetingId(e.target.value)}
                    className="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-sm font-medium text-slate-800 outline-none focus:border-indigo-500"
                  >
                    {availableMeetings.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.fileName || m.id} ({new Date(m.createdAt).toLocaleDateString()})
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="text-xs text-slate-500 italic">
                    {initialMeetingTitle ? `Meeting: ${initialMeetingTitle}` : 'No meeting recordings available in this view.'}
                  </div>
                )}
              </div>
            )}

            {(reportType === 'project_status' || reportType === 'management_review') && (
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  Target Project {reportType === 'management_review' && '(Optional)'}
                </label>
                {availableProjects.length > 0 ? (
                  <select
                    value={selectedProjectId}
                    onChange={(e) => setSelectedProjectId(e.target.value)}
                    className="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-sm font-medium text-slate-800 outline-none focus:border-indigo-500"
                  >
                    {reportType === 'management_review' && (
                      <option value="">All Authorized Projects</option>
                    )}
                    {availableProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="text-xs text-slate-500 italic">
                    {initialProjectName ? `Project: ${initialProjectName}` : 'All authorized organization projects.'}
                  </div>
                )}
              </div>
            )}

            {/* Optional Date Range Filter */}
            <div className="grid grid-cols-2 gap-3 pt-2">
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  Start Date (Optional)
                </label>
                <div className="relative">
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  End Date (Optional)
                </label>
                <div className="relative">
                  <input
                    type="date"
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="w-full bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Optional AI Synthesis Opt-In (Project Status & Management Review only) */}
          {supportsAiSynthesis && (
            <div className="p-4 bg-indigo-50/50 rounded-2xl border border-indigo-200/80 space-y-2.5">
              <label
                htmlFor="checkbox-include-ai-synthesis"
                className="flex items-start gap-3 cursor-pointer select-none"
              >
                <input
                  id="checkbox-include-ai-synthesis"
                  type="checkbox"
                  checked={includeAiSynthesis}
                  onChange={(e) => setIncludeAiSynthesis(e.target.checked)}
                  disabled={isExporting}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-indigo-600 shrink-0" />
                    <span className="text-xs font-black uppercase tracking-wider text-slate-800">
                      Include AI Intelligence Synthesis (Optional)
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Optional add-on that consumes your AI request quota. AI-generated conclusions are interpretive, not verified facts, and recommendations require human review and approval before execution. If AI synthesis cannot be completed, a deterministic report may still be generated and downloaded.
                  </p>
                </div>
              </label>
            </div>
          )}

          {/* Feedback messages */}
          {statusMessage && (
            <div
              className={`p-3.5 rounded-2xl flex items-center gap-2.5 text-xs font-semibold ${
                statusMessage.type === 'success'
                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                  : statusMessage.type === 'warning'
                    ? 'bg-amber-50 text-amber-900 border border-amber-200'
                    : 'bg-rose-50 text-rose-800 border border-rose-200'
              }`}
            >
              {statusMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertCircle className={`w-4 h-4 shrink-0 ${statusMessage.type === 'warning' ? 'text-amber-600' : 'text-rose-600'}`} />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between">
          <div className="text-xs text-slate-500">
            Export format: <span className="font-bold uppercase text-slate-700">.{format}</span>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isExporting}
              className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-200 transition-all disabled:opacity-50"
            >
              {statusMessage?.type === 'success' || statusMessage?.type === 'warning' ? 'Close' : 'Cancel'}
            </button>
            <button
              type="button"
              id="btn-confirm-export-report"
              onClick={handleExport}
              disabled={isExporting}
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs uppercase tracking-wider rounded-xl transition-all shadow-md shadow-indigo-500/20 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className={`w-4 h-4 ${isExporting ? 'animate-bounce' : ''}`} />
              <span>{isExporting ? 'Generating Report...' : `Export .${format.toUpperCase()}`}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
