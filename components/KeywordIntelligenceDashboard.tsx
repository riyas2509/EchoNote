import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, BarChart3, CalendarDays, FileAudio, Hash, RefreshCw, Search, Users } from 'lucide-react';
import { auth } from '../firebase';
import { apiFetch } from '../lib/apiClient';
import type { MeetingKeywordIntelligence, MeetingKeywordRecord } from '../types';

type IntelligenceRecording = {
  id: string;
  fileName: string;
  date: string | null;
  sourceType: string | null;
  provider: string | null;
  duration: number | null;
  projectId: string | null;
  keywordIntelligence: MeetingKeywordIntelligence;
  activeTranscriptVersion: number | null;
  contentHash: string | null;
};

type FeedResponse = {
  recordings: IntelligenceRecording[];
  pagination: { limit: number; hasMore: boolean; nextCursor: string | null };
  diagnostics?: {
    scanned: number;
    deleted: number;
    frozen: number;
    inaccessible: number;
    scopeMismatch: number;
    purgeGuarded: number;
    missing_intelligence: number;
    pending: number;
    failed: number;
    status_incomplete: number;
    transcript_version_mismatch: number;
    invalid_content_hash: number;
    content_hash_mismatch: number;
  };
  scope: { type: 'personal' | 'project'; projectId?: string };
};

type TabId = 'overview' | 'keywords' | 'recordings' | 'speakers' | 'timeline' | 'sources';

interface KeywordIntelligenceDashboardProps {
  onNavigateToTranscript?: (recordingId: string) => void;
}

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'keywords', label: 'All Keywords' },
  { id: 'recordings', label: 'Recordings & Files' },
  { id: 'speakers', label: 'Speakers' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'sources', label: 'Sources' },
];

function formatDate(value: string | null | undefined): string {
  if (!value) return 'Date unavailable';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
}

function getOccurrenceTotal(keyword: MeetingKeywordRecord): number {
  return Number.isFinite(keyword.frequency) ? keyword.frequency : keyword.occurrences?.length ?? 0;
}

export const KeywordIntelligenceDashboard: React.FC<KeywordIntelligenceDashboardProps> = ({
  onNavigateToTranscript,
}) => {
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const [recordings, setRecordings] = useState<IntelligenceRecording[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [feedDiagnostics, setFeedDiagnostics] = useState<FeedResponse['diagnostics']>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [scopeProjectId, setScopeProjectId] = useState('');
  const requestGeneration = useRef(0);

  const loadPage = useCallback(async (cursor?: string, append = false) => {
    const generation = ++requestGeneration.current;
    if (append) setLoadingMore(true);
    else {
      setLoading(true);
      setError(null);
    }
    try {
      const user = auth.currentUser;
      if (!user) throw new Error('Sign in to view persistent keyword intelligence.');
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) params.set('cursor', cursor);
      if (scopeProjectId.trim()) params.set('projectId', scopeProjectId.trim());
      const response = await apiFetch(`/api/keyword-intelligence/recordings?${params.toString()}`, {
        method: 'GET',
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(typeof payload?.message === 'string' ? payload.message : 'Unable to load keyword intelligence.');
      }
      const data = payload as FeedResponse;
      if (!Array.isArray(data.recordings) || !data.pagination) {
        throw new Error('The keyword intelligence service returned an invalid response.');
      }
      if (generation !== requestGeneration.current) return;
      setRecordings((current) => append ? [...current, ...data.recordings] : data.recordings);
      setNextCursor(data.pagination.nextCursor);
      setHasMore(data.pagination.hasMore);
      setFeedDiagnostics(data.diagnostics);
    } catch (loadError: any) {
      if (generation === requestGeneration.current) {
        setError(loadError?.message || 'Unable to load keyword intelligence.');
        if (!append) setRecordings([]);
      }
    } finally {
      if (generation === requestGeneration.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [scopeProjectId]);

  useEffect(() => {
    setRecordings([]);
    setNextCursor(null);
    setHasMore(false);
    setFeedDiagnostics(undefined);
    void loadPage();
    return () => { requestGeneration.current++; };
  }, [loadPage]);

  const keywordRows = useMemo(() => {
    const aggregate = new Map<string, {
      keyword: string;
      normalizedKeyword: string;
      category: string;
      occurrences: number;
      recordingIds: Set<string>;
      speakers: Map<string, number>;
      examples: Array<{ recordingId: string; fileName: string; timestamp: number; speaker: string; matchedText: string }>;
    }>();
    for (const recording of recordings) {
      for (const keyword of recording.keywordIntelligence?.keywords ?? []) {
        const key = keyword.normalizedKeyword || keyword.keyword.toLocaleLowerCase();
        const current = aggregate.get(key) ?? {
          keyword: keyword.keyword,
          normalizedKeyword: key,
          category: keyword.category || 'general',
          occurrences: 0,
          recordingIds: new Set<string>(),
          speakers: new Map<string, number>(),
          examples: [],
        };
        current.occurrences += getOccurrenceTotal(keyword);
        current.recordingIds.add(recording.id);
        for (const [speaker, count] of Object.entries(keyword.speakerDistribution ?? {})) {
          const numericCount = typeof count === 'number' && Number.isFinite(count) ? count : 0;
          current.speakers.set(speaker, (current.speakers.get(speaker) ?? 0) + numericCount);
        }
        for (const occurrence of keyword.occurrences ?? []) {
          if (current.examples.length < 5) current.examples.push({
            recordingId: recording.id,
            fileName: recording.fileName,
            timestamp: occurrence.startTime,
            speaker: occurrence.speaker,
            matchedText: occurrence.matchedText,
          });
        }
        aggregate.set(key, current);
      }
    }
    return [...aggregate.values()]
      .filter((item) => !search.trim() || item.keyword.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
      .sort((a, b) => b.occurrences - a.occurrences || a.keyword.localeCompare(b.keyword));
  }, [recordings, search]);

  const speakerRows = useMemo(() => {
    const speakers = new Map<string, { name: string; occurrences: number; recordingIds: Set<string> }>();
    for (const row of keywordRows) {
      for (const [name, count] of row.speakers) {
        const speaker = speakers.get(name) ?? { name, occurrences: 0, recordingIds: new Set<string>() };
        speaker.occurrences += count;
        for (const id of row.recordingIds) speaker.recordingIds.add(id);
        speakers.set(name, speaker);
      }
    }
    return [...speakers.values()].sort((a, b) => b.occurrences - a.occurrences);
  }, [keywordRows]);

  const totalOccurrences = recordings.reduce((sum, recording) =>
    sum + (recording.keywordIntelligence?.totalKeywordOccurrences ?? 0), 0);
  const sourceCounts = recordings.reduce<Record<string, number>>((counts, recording) => {
    const source = recording.provider || recording.sourceType || 'unknown';
    counts[source] = (counts[source] ?? 0) + 1;
    return counts;
  }, {});

  const refresh = () => { void loadPage(); };

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-[#FAF8F5] text-[#112250]">
      <div className="mx-auto max-w-7xl space-y-6 p-5 md:p-8">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#687894]">Workspace intelligence</p>
            <h1 className="mt-2 text-3xl font-semibold tracking-tight">Keyword Intelligence</h1>
            <p className="mt-2 max-w-2xl text-sm text-slate-600">Explore recurring themes, terminology, speakers and keyword activity across your published recordings.</p>
          </div>
          <button onClick={refresh} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold hover:bg-slate-50 disabled:opacity-50">
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </header>

        <div className="flex flex-wrap items-center gap-3">
          <label className="relative min-w-[220px] flex-1">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search keywords..." className="w-full rounded-lg border border-slate-200 bg-white py-2.5 pl-9 pr-3 text-sm outline-none focus:border-[#3C507D]" />
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-500">
            Project ID
            <input value={scopeProjectId} onChange={(event) => setScopeProjectId(event.target.value)} placeholder="Personal scope" className="w-44 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 outline-none focus:border-[#3C507D]" />
          </label>
        </div>

        <nav className="flex gap-1 overflow-x-auto border-b border-slate-200" aria-label="Keyword intelligence sections">
          {TABS.map((tab) => (
            <button key={tab.id} onClick={() => setActiveTab(tab.id)} className={`whitespace-nowrap border-b-2 px-4 py-3 text-sm font-semibold transition-colors ${activeTab === tab.id ? 'border-[#3C507D] text-[#112250]' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
              {tab.label}
            </button>
          ))}
        </nav>

        {error && (
          <div role="alert" className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            <AlertCircle size={18} className="mt-0.5 shrink-0" />
            <div><p className="font-semibold">Keyword intelligence could not be loaded</p><p className="mt-1">{error}</p></div>
          </div>
        )}

        {!loading && !error && feedDiagnostics && recordings.length === 0 && (
          <section role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-950">
            <h2 className="font-semibold">No verified keyword records in this page</h2>
            <p className="mt-1 text-amber-900">Scanned {feedDiagnostics.scanned} recordings. {feedDiagnostics.pending} are awaiting keyword analysis, {feedDiagnostics.failed} have failed analysis, {feedDiagnostics.missing_intelligence} have no saved keyword intelligence, and {feedDiagnostics.transcript_version_mismatch + feedDiagnostics.invalid_content_hash + feedDiagnostics.content_hash_mismatch + feedDiagnostics.status_incomplete} have provenance that needs investigation.</p>
            <p className="mt-2 text-xs text-amber-900">Deleted, frozen, inaccessible and purge-guarded recordings are excluded for safety. No unverified keyword data is displayed.</p>
          </section>
        )}

        {loading ? (
          <div className="rounded-xl border border-slate-200 bg-white p-12 text-center text-sm text-slate-500">Loading verified keyword intelligence…</div>
        ) : (
          <>
            {activeTab === 'overview' && (
              <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {[
                  { label: 'Indexed recordings', value: recordings.length, icon: FileAudio },
                  { label: 'Unique keywords', value: keywordRows.length, icon: Hash },
                  { label: 'Keyword occurrences', value: totalOccurrences, icon: BarChart3 },
                  { label: 'Speakers identified', value: speakerRows.length, icon: Users },
                ].map((metric) => {
                  const Icon = metric.icon;
                  return <div key={metric.label} className="rounded-xl border border-slate-200 bg-white p-5"><Icon size={19} className="text-[#3C507D]" /><p className="mt-4 text-sm text-slate-500">{metric.label}</p><p className="mt-1 text-3xl font-semibold tabular-nums">{metric.value.toLocaleString()}</p></div>;
                })}
                <div className="sm:col-span-2 lg:col-span-4 rounded-xl border border-slate-200 bg-white p-5">
                  <h2 className="font-semibold">Most frequent keywords</h2>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {keywordRows.slice(0, 12).map((item) => <button key={item.normalizedKeyword} onClick={() => setActiveTab('keywords')} className="rounded-full bg-[#EEF1F6] px-3 py-1.5 text-sm text-[#263B64] hover:bg-[#E2E8F1]">{item.keyword} <span className="ml-1 text-xs text-slate-500">{item.occurrences}</span></button>)}
                    {keywordRows.length === 0 && <p className="text-sm text-slate-500">No validated keyword records are available in this scope yet.</p>}
                  </div>
                </div>
              </section>
            )}

            {activeTab === 'keywords' && (
              <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                <div className="border-b border-slate-100 px-5 py-4"><h2 className="font-semibold">All Keywords</h2><p className="mt-1 text-xs text-slate-500">{keywordRows.length} keywords in the loaded recording pages</p></div>
                {keywordRows.length ? keywordRows.map((item) => (
                  <div key={item.normalizedKeyword} className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 last:border-0">
                    <div><p className="font-semibold">{item.keyword}</p><p className="mt-1 text-xs text-slate-500">{item.category} · {item.recordingIds.size} recordings</p></div>
                    <p className="text-sm font-semibold tabular-nums">{item.occurrences.toLocaleString()} occurrences</p>
                  </div>
                )) : <p className="p-6 text-sm text-slate-500">No keywords match this search.</p>}
              </section>
            )}

            {activeTab === 'recordings' && (
              <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                {recordings.map((recording) => (
                  <button key={recording.id} onClick={() => onNavigateToTranscript?.(recording.id)} className="flex w-full items-center justify-between gap-4 border-b border-slate-100 px-5 py-4 text-left last:border-0 hover:bg-slate-50">
                    <div className="flex min-w-0 items-center gap-3"><FileAudio size={19} className="shrink-0 text-[#3C507D]" /><div className="min-w-0"><p className="truncate text-sm font-semibold">{recording.fileName}</p><p className="mt-1 text-xs text-slate-500">{formatDate(recording.date)} · {recording.keywordIntelligence.totalUniqueKeywords} keywords</p></div></div>
                    <span className="shrink-0 text-xs font-semibold text-[#3C507D]">Open recording →</span>
                  </button>
                ))}
                {!recordings.length && <p className="p-6 text-sm text-slate-500">No recordings with validated keyword intelligence found.</p>}
              </section>
            )}

            {activeTab === 'speakers' && (
              <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                {speakerRows.map((speaker) => <div key={speaker.name} className="flex items-center justify-between border-b border-slate-100 px-5 py-4 last:border-0"><div><p className="font-semibold">{speaker.name}</p><p className="mt-1 text-xs text-slate-500">{speaker.recordingIds.size} recordings</p></div><p className="text-sm font-semibold">{speaker.occurrences} keyword mentions</p></div>)}
                {!speakerRows.length && <p className="p-6 text-sm text-slate-500">Speaker-level keyword attribution is not available in the loaded recordings.</p>}
              </section>
            )}

            {activeTab === 'timeline' && (
              <section className="space-y-3">
                {recordings.slice().sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? ''))).map((recording) => <div key={recording.id} className="flex gap-4 rounded-xl border border-slate-200 bg-white p-4"><CalendarDays size={18} className="mt-0.5 text-[#3C507D]" /><div><p className="text-sm font-semibold">{formatDate(recording.date)}</p><p className="mt-1 text-sm text-slate-600">{recording.fileName} · {recording.keywordIntelligence.totalKeywordOccurrences} occurrences</p></div></div>)}
                {!recordings.length && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">No keyword activity to display yet.</p>}
              </section>
            )}

            {activeTab === 'sources' && (
              <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {Object.entries(sourceCounts).map(([source, count]) => <div key={source} className="rounded-xl border border-slate-200 bg-white p-5"><p className="text-sm capitalize text-slate-500">{source === 'unknown' ? 'Unspecified source' : source}</p><p className="mt-2 text-2xl font-semibold">{count}</p><p className="mt-1 text-xs text-slate-500">recordings with validated keyword intelligence</p></div>)}
                {!Object.keys(sourceCounts).length && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">No indexed sources are available yet.</p>}
              </section>
            )}
          </>
        )}

        {!loading && hasMore && nextCursor && (
          <div className="flex justify-center">
            <button onClick={() => void loadPage(nextCursor, true)} disabled={loadingMore} className="rounded-lg border border-slate-200 bg-white px-5 py-2.5 text-sm font-semibold hover:bg-slate-50 disabled:opacity-50">
              {loadingMore ? 'Loading…' : 'Load more recordings'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default KeywordIntelligenceDashboard;
