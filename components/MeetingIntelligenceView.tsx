
import React, { useState } from 'react';
import {
  Target,
  Zap,
  CheckCircle,
  AlertTriangle,
  Sparkles,
  TrendingUp,
  Info,
  Tag,
  Clock,
  Users,
  AlertCircle,
  Loader2
} from 'lucide-react';
import { motion } from 'motion/react';
import {
  MeetingIntelligence,
  MeetingKeywordIntelligence,
  KeywordAnalysisStatus,
  MeetingKeywordRecord
} from '../types';
import { hasValidRecordingKeywordProvenance } from '../lib/keywordProvenance';

export interface MeetingIntelligenceViewProps {
  intelligence?: MeetingIntelligence;
  keywordIntelligence?: MeetingKeywordIntelligence;
  keywordAnalysisStatus?: KeywordAnalysisStatus;
  activeTranscriptVersion?: number;
  contentHash?: string;
}

export interface ResolvedKeywordPresentation {
  effectiveStatus: KeywordAnalysisStatus | 'unprocessed';
  keywordIntelligence?: MeetingKeywordIntelligence;
  totalUniqueKeywords: number;
  totalKeywordOccurrences: number;
  keywords: MeetingKeywordRecord[];
  isAvailable: boolean;
  isPending: boolean;
  isFailed: boolean;
}

export function formatTimestamp(seconds: number): string {
  if (isNaN(seconds) || seconds < 0) return '00:00';
  const totalSeconds = Math.floor(seconds);
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function getCategoryBadgeClass(category?: string): string {
  switch (category?.toLowerCase()) {
    case 'technical':
      return 'bg-sky-50 text-sky-700 border-sky-200';
    case 'decision':
      return 'bg-purple-50 text-purple-700 border-purple-200';
    case 'action':
      return 'bg-amber-50 text-amber-700 border-amber-200';
    case 'business':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'risk':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

export function resolveEffectiveKeywordPresentation(
  intelligence?: MeetingIntelligence,
  keywordIntelligence?: MeetingKeywordIntelligence,
  keywordAnalysisStatus?: KeywordAnalysisStatus,
  activeTranscriptVersion?: number,
  contentHash?: string
): ResolvedKeywordPresentation {
  const isFailed = keywordAnalysisStatus === 'failed';
  const isPending = keywordAnalysisStatus === 'pending';

  // Canonical root-level keywordIntelligence takes precedence over nested intelligence.keywordIntelligence.
  const rawIntelligence = keywordIntelligence ?? intelligence?.keywordIntelligence;
  const hasValidProvenance = hasValidRecordingKeywordProvenance({
    keywordIntelligence: rawIntelligence,
    keywordAnalysisStatus,
    activeTranscriptVersion,
    contentHash,
  });

  // Suppress intelligence when pending, failed, or failing version/hash provenance checks.
  const effectiveIntelligence = hasValidProvenance ? rawIntelligence : undefined;

  let effectiveStatus: KeywordAnalysisStatus | 'unprocessed';
  if (isFailed) {
    effectiveStatus = 'failed';
  } else if (isPending) {
    effectiveStatus = 'pending';
  } else if (keywordAnalysisStatus === 'completed') {
    effectiveStatus = hasValidProvenance ? 'completed' : 'unprocessed';
  } else if (effectiveIntelligence) {
    effectiveStatus = 'completed';
  } else {
    effectiveStatus = 'unprocessed';
  }

  const keywords = (effectiveStatus === 'completed' && effectiveIntelligence?.keywords)
    ? effectiveIntelligence.keywords
    : [];
  const totalUniqueKeywords = effectiveStatus === 'completed'
    ? (effectiveIntelligence?.totalUniqueKeywords ?? keywords.length)
    : 0;
  const totalKeywordOccurrences = effectiveStatus === 'completed'
    ? (effectiveIntelligence?.totalKeywordOccurrences ??
      keywords.reduce((acc, k) => acc + (k.frequency || 0), 0))
    : 0;

  return {
    effectiveStatus,
    keywordIntelligence: effectiveIntelligence,
    totalUniqueKeywords,
    totalKeywordOccurrences,
    keywords,
    isAvailable: effectiveStatus === 'completed' && keywords.length > 0,
    isPending,
    isFailed
  };
}

const MeetingIntelligenceView: React.FC<MeetingIntelligenceViewProps> = ({
  intelligence,
  keywordIntelligence,
  keywordAnalysisStatus,
  activeTranscriptVersion,
  contentHash
}) => {
  const presentation = resolveEffectiveKeywordPresentation(
    intelligence,
    keywordIntelligence,
    keywordAnalysisStatus,
    activeTranscriptVersion,
    contentHash
  );

  const [selectedKeywordIndex, setSelectedKeywordIndex] = useState<number | null>(0);

  const scores = intelligence ? [
    { 
      label: 'Productivity', 
      score: intelligence.productivityScore, 
      explanation: intelligence.productivityExplanation,
      icon: <Zap size={20} className="text-amber-500" />,
      color: 'bg-amber-500'
    },
    { 
      label: 'Clarity', 
      score: intelligence.clarityScore, 
      explanation: intelligence.clarityExplanation,
      icon: <Target size={20} className="text-blue-500" />,
      color: 'bg-blue-500'
    },
    { 
      label: 'Actionability', 
      score: intelligence.actionabilityScore, 
      explanation: intelligence.actionabilityExplanation,
      icon: <TrendingUp size={20} className="text-emerald-500" />,
      color: 'bg-emerald-500'
    }
  ] : [];

  const selectedKeyword: MeetingKeywordRecord | undefined =
    selectedKeywordIndex !== null && presentation.keywords[selectedKeywordIndex]
      ? presentation.keywords[selectedKeywordIndex]
      : undefined;

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
      {/* Overall Effectiveness (from Gemini Meeting Intelligence) */}
      {intelligence && (
        <div className="bg-brand-primary/5 border border-brand-primary/10 rounded-2xl p-8 space-y-4">
          <div className="flex items-center space-x-3">
            <Sparkles size={24} className="text-brand-primary" />
            <h3 className="text-xl font-bold text-brand-primary uppercase tracking-widest">Meeting Effectiveness</h3>
          </div>
          <p className="text-slate-700 text-lg leading-relaxed font-medium italic">
            "{intelligence.effectivenessSummary}"
          </p>
        </div>
      )}

      {/* Scores Grid (Productivity / Clarity / Actionability) */}
      {scores.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {scores.map((s, idx) => (
            <motion.div 
              key={idx}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: idx * 0.1 }}
              className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-4 flex flex-col"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-3">
                  {s.icon}
                  <h4 className="text-sm font-bold text-slate-800 uppercase tracking-widest">{s.label}</h4>
                </div>
                <div className="text-2xl font-black text-slate-900">{s.score}<span className="text-xs text-slate-400 font-bold">/100</span></div>
              </div>
              
              {/* Progress Bar */}
              <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                <motion.div 
                  initial={{ width: 0 }}
                  animate={{ width: `${s.score}%` }}
                  transition={{ duration: 1, delay: 0.5 }}
                  className={`h-full ${s.color}`}
                />
              </div>

              <div className="flex-1">
                <div className="flex items-start space-x-2">
                  <Info size={14} className="text-slate-400 mt-1 flex-shrink-0" />
                  <p className="text-slate-600 text-xs font-medium leading-relaxed italic">
                    {s.explanation}
                  </p>
                </div>
              </div>
            </motion.div>
          ))}
        </div>
      )}

      {/* Strengths & Weaknesses */}
      {intelligence && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          <div className="bg-white border border-slate-200 rounded-2xl p-8 space-y-6">
            <div className="flex items-center space-x-3 border-b border-slate-100 pb-4">
              <CheckCircle size={20} className="text-emerald-500" />
              <h4 className="text-sm font-bold text-slate-800 uppercase tracking-widest">Key Strengths</h4>
            </div>
            <ul className="space-y-4">
              {intelligence.keyStrengths.map((strength, i) => (
                <li key={i} className="flex items-start space-x-3 text-sm font-medium text-slate-600 leading-relaxed">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 mt-2 flex-shrink-0" />
                  <span>{strength}</span>
                </li>
              ))}
              {intelligence.keyStrengths.length === 0 && (
                <li className="text-slate-400 text-sm italic">No specific strengths identified.</li>
              )}
            </ul>
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl p-8 space-y-6">
            <div className="flex items-center space-x-3 border-b border-slate-100 pb-4">
              <AlertTriangle size={20} className="text-amber-500" />
              <h4 className="text-sm font-bold text-slate-800 uppercase tracking-widest">Key Weaknesses</h4>
            </div>
            <ul className="space-y-4">
              {intelligence.keyWeaknesses.map((weakness, i) => (
                <li key={i} className="flex items-start space-x-3 text-sm font-medium text-slate-600 leading-relaxed">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 mt-2 flex-shrink-0" />
                  <span>{weakness}</span>
                </li>
              ))}
              {intelligence.keyWeaknesses.length === 0 && (
                <li className="text-slate-400 text-sm italic">No specific weaknesses identified.</li>
              )}
            </ul>
          </div>
        </div>
      )}

      {/* Canonical Keyword Intelligence Section */}
      <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-sm space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-5">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-brand-primary/10 flex items-center justify-center text-brand-primary">
              <Tag size={20} />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 tracking-tight flex items-center gap-2">
                Keyword Intelligence
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Deterministic keyword frequency, speaker attribution & occurrence timeline
              </p>
            </div>
          </div>

          {/* Status Badge */}
          <div className="flex items-center">
            {presentation.effectiveStatus === 'completed' && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                Analyzed
              </span>
            )}
            {presentation.effectiveStatus === 'pending' && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                <Loader2 size={13} className="animate-spin text-amber-600" />
                Analysis in progress...
              </span>
            )}
            {presentation.effectiveStatus === 'failed' && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-600 border border-slate-200">
                <AlertCircle size={13} className="text-slate-500" />
                Keywords unavailable
              </span>
            )}
            {presentation.effectiveStatus === 'unprocessed' && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-500 border border-slate-200">
                Not analyzed
              </span>
            )}
          </div>
        </div>

        {/* Pending State Card */}
        {presentation.isPending && (
          <div className="bg-amber-50/50 border border-amber-200/60 rounded-xl p-6 text-center space-y-2">
            <Loader2 size={24} className="text-amber-500 animate-spin mx-auto" />
            <h4 className="text-sm font-bold text-amber-900">Analysis In Progress</h4>
            <p className="text-xs text-amber-700/80 max-w-md mx-auto">
              Keyword intelligence is currently being generated. Check back shortly.
            </p>
          </div>
        )}

        {/* Failed State Card */}
        {presentation.isFailed && (
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-6 text-center space-y-2">
            <AlertCircle size={24} className="text-slate-400 mx-auto" />
            <h4 className="text-sm font-bold text-slate-800">Keywords Unavailable</h4>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Keyword intelligence is unavailable for this recording.
            </p>
          </div>
        )}

        {/* Unprocessed / Missing State Card */}
        {presentation.effectiveStatus === 'unprocessed' && (
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-6 text-center space-y-2">
            <Tag size={24} className="text-slate-400 mx-auto" />
            <h4 className="text-sm font-bold text-slate-800">Not Analyzed</h4>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Keyword intelligence has not been generated for this recording.
            </p>
          </div>
        )}

        {/* Completed State with Empty Keywords */}
        {presentation.effectiveStatus === 'completed' && presentation.keywords.length === 0 && (
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-6 text-center space-y-2">
            <Info size={24} className="text-slate-400 mx-auto" />
            <h4 className="text-sm font-bold text-slate-800">No Keywords Detected</h4>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              No significant keywords were identified in this transcript.
            </p>
          </div>
        )}

        {/* Active / Completed Keywords Presentation */}
        {presentation.isAvailable && (
          <div className="space-y-6">
            {/* Summary Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="bg-slate-50 border border-slate-100 rounded-xl p-4">
                <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider block">
                  Unique Keywords
                </span>
                <span className="text-2xl font-black text-slate-900 mt-1 block">
                  {presentation.totalUniqueKeywords}
                </span>
              </div>
              <div className="bg-slate-50 border border-slate-100 rounded-xl p-4">
                <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider block">
                  Total Occurrences
                </span>
                <span className="text-2xl font-black text-slate-900 mt-1 block">
                  {presentation.totalKeywordOccurrences}
                </span>
              </div>
            </div>

            {/* Keyword Chips Grid */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                  Extracted Keywords ({presentation.keywords.length})
                </span>
                <span className="text-[10px] text-slate-400 font-medium">
                  Select a keyword to inspect occurrences
                </span>
              </div>

              <div className="flex flex-wrap gap-2.5">
                {presentation.keywords.map((kw, idx) => {
                  const isSelected = selectedKeywordIndex === idx;
                  return (
                    <button
                      key={kw.normalizedKeyword || kw.keyword || idx}
                      type="button"
                      onClick={() => setSelectedKeywordIndex(isSelected ? null : idx)}
                      className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all border break-words max-w-full text-left cursor-pointer ${
                        isSelected
                          ? 'bg-brand-primary text-white border-brand-primary shadow-sm ring-2 ring-brand-primary/20'
                          : 'bg-white hover:bg-slate-50 text-slate-800 border-slate-200'
                      }`}
                    >
                      <span className="break-all">{kw.keyword}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        isSelected ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                      }`}>
                        {kw.frequency}×
                      </span>
                      {kw.category && (
                        <span className={`px-1.5 py-0.5 rounded text-[9px] uppercase tracking-wider font-bold border ${
                          isSelected ? 'bg-white/10 text-white border-white/20' : getCategoryBadgeClass(kw.category)
                        }`}>
                          {kw.category}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Selected Keyword Inspector */}
            {selectedKeyword && (
              <div className="bg-slate-50/70 border border-slate-200 rounded-xl p-5 space-y-4 animate-in fade-in duration-200">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/60 pb-3">
                  <div className="flex items-center space-x-2">
                    <Tag size={16} className="text-brand-primary flex-shrink-0" />
                    <span className="text-sm font-bold text-slate-900 break-words">{selectedKeyword.keyword}</span>
                    <span className="text-xs text-slate-500 font-medium">
                      ({selectedKeyword.frequency} {selectedKeyword.frequency === 1 ? 'occurrence' : 'occurrences'})
                    </span>
                  </div>
                  {selectedKeyword.category && (
                    <span className={`px-2 py-0.5 rounded text-[10px] uppercase tracking-wider font-bold border ${getCategoryBadgeClass(selectedKeyword.category)}`}>
                      {selectedKeyword.category}
                    </span>
                  )}
                </div>

                {/* Speaker Distribution */}
                <div className="space-y-2">
                  <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
                    <Users size={13} className="text-slate-400" /> Speaker Distribution
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(selectedKeyword.speakerDistribution || {}).map(([speaker, count]) => (
                      <span
                        key={speaker}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-white border border-slate-200 text-slate-700 shadow-2xs"
                      >
                        <span className="font-semibold text-slate-900">{speaker}:</span>
                        <span className="font-bold text-brand-primary">{count}</span>
                      </span>
                    ))}
                    {Object.keys(selectedKeyword.speakerDistribution || {}).length === 0 && (
                      <span className="text-xs text-slate-400 italic">No speaker attribution recorded</span>
                    )}
                  </div>
                </div>

                {/* Timeline Occurrences */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
                      <Clock size={13} className="text-slate-400" /> Timeline Occurrences
                    </span>
                    <span className="text-[10px] text-slate-400 italic">Informational only</span>
                  </div>
                  <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                    {(selectedKeyword.occurrences || []).map((occ, idx) => (
                      <div
                        key={idx}
                        className="bg-white border border-slate-200/80 rounded-lg p-3 text-xs space-y-1 shadow-2xs"
                      >
                        <div className="flex items-center justify-between text-slate-500">
                          <span className="font-semibold text-slate-800">{occ.speaker || 'Unknown Speaker'}</span>
                          <span className="font-mono text-[11px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
                            {formatTimestamp(occ.startTime)} - {formatTimestamp(occ.endTime)}
                          </span>
                        </div>
                        {occ.matchedText && (
                          <p className="text-slate-600 italic text-[11px] leading-relaxed break-words">
                            "{occ.matchedText}"
                          </p>
                        )}
                      </div>
                    ))}
                    {(!selectedKeyword.occurrences || selectedKeyword.occurrences.length === 0) && (
                      <div className="text-xs text-slate-400 italic py-2">No timestamped occurrences available</div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default MeetingIntelligenceView;
