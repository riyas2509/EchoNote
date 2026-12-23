import React from 'react';
import { AlertTriangle, Clock, Folder, Database, RefreshCw, X, FileAudio, ListFilter } from 'lucide-react';
import { AudioToTextRecord } from '../types';
import { DuplicateMatchType, DuplicateSourceContext } from '../lib/audioDuplicateUtils';

export interface DuplicateAudioModalProps {
  isOpen: boolean;
  matchType: DuplicateMatchType;
  matchingRecord?: AudioToTextRecord;
  candidateFileName: string;
  sourceContext?: DuplicateSourceContext;
  onViewInHistory: (record: AudioToTextRecord) => void;
  onTranscribeAgain: () => void;
  onCancel: () => void;
}

export const DuplicateAudioModal: React.FC<DuplicateAudioModalProps> = ({
  isOpen,
  matchType,
  matchingRecord,
  candidateFileName,
  sourceContext = 'history',
  onViewInHistory,
  onTranscribeAgain,
  onCancel
}) => {
  if (!isOpen || !matchingRecord) return null;

  const isExact = matchType === 'exact';
  const isQueue = sourceContext === 'queue_pending' || sourceContext === 'queue_processing' || sourceContext === 'batch_selection';

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[250] flex items-center justify-center p-4 sm:p-6 animate-in fade-in duration-200">
      <div 
        className="bg-white rounded-2xl max-w-lg w-full max-h-[85vh] flex flex-col p-6 sm:p-8 space-y-6 shadow-2xl border border-slate-200/80 animate-in zoom-in-95 duration-200"
        role="dialog"
        aria-labelledby="duplicate-audio-title"
        aria-modal="true"
      >
        {/* Header */}
        <div className="flex items-start justify-between shrink-0">
          <div className="flex items-center space-x-3">
            <div className={`w-12 h-12 rounded-xl flex items-center justify-center ${
              isExact ? 'bg-amber-50 text-amber-600 border border-amber-200' : 'bg-blue-50 text-blue-600 border border-blue-200'
            }`}>
              <AlertTriangle size={24} />
            </div>
            <div>
              <h3 id="duplicate-audio-title" className="text-lg font-bold text-slate-900 leading-tight">
                {isExact ? 'Duplicate Audio Detected' : 'Potential Duplicate Notice'}
              </h3>
              <p className="text-xs font-semibold text-slate-500 mt-0.5">
                {isExact 
                  ? (isQueue ? 'Identical audio already in queue' : 'Exact content match identified')
                  : 'Same file name as earlier recording'}
              </p>
            </div>
          </div>
          <button
            onClick={onCancel}
            className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
            aria-label="Close dialog"
          >
            <X size={18} />
          </button>
        </div>

        {/* Content Body */}
        <div className="space-y-4 overflow-y-auto custom-scrollbar flex-1 pr-1">
          <p className="text-sm text-slate-600 leading-relaxed">
            {isExact ? (
              isQueue ? (
                <>
                  An identical audio file is already present in your current processing queue. You can cancel this duplicate entry or choose to transcribe it again.
                </>
              ) : (
                <>
                  An identical audio file was previously transcribed and saved in your account. You can view the saved transcription in History or proceed with a new transcription.
                </>
              )
            ) : (
              <>
                An earlier recording named <span className="font-semibold text-slate-800">"{matchingRecord.fileName}"</span> was saved without cryptographic hash metadata. EchoNote cannot confirm whether the audio bytes are identical.
              </>
            )}
          </p>

          {/* Matched Record Card */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2 text-xs font-bold text-slate-700 truncate">
                <FileAudio size={15} className="text-brand-primary shrink-0" />
                <span className="truncate">{matchingRecord.fileName}</span>
              </div>
              {isQueue && (
                <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-amber-100 text-amber-800 uppercase tracking-wider shrink-0">
                  In Queue
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] text-slate-500 font-medium">
              <div className="flex items-center space-x-1.5">
                <Clock size={13} className="text-slate-400" />
                <span>{matchingRecord.date || 'Unknown date'}</span>
              </div>
              <div className="flex items-center space-x-1.5">
                <Folder size={13} className="text-slate-400" />
                <span className="truncate">Project: {matchingRecord.group || 'General'}</span>
              </div>
            </div>

            {matchingRecord.summary?.mainTopic && (
              <p className="text-[11px] text-slate-600 italic pt-1 border-t border-slate-200/60 line-clamp-2">
                "{matchingRecord.summary.mainTopic}"
              </p>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-col sm:flex-row items-center justify-end gap-2.5 pt-3 border-t border-slate-100 shrink-0">
          <button
            type="button"
            onClick={onCancel}
            className="w-full sm:w-auto px-4 py-2.5 text-xs font-bold text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-all cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onTranscribeAgain}
            className="w-full sm:w-auto px-4 py-2.5 text-xs font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-xl transition-all flex items-center justify-center space-x-1.5 cursor-pointer"
          >
            <RefreshCw size={14} />
            <span>Transcribe Again</span>
          </button>
          {!isQueue && (
            <button
              type="button"
              onClick={() => onViewInHistory(matchingRecord)}
              className="w-full sm:w-auto px-5 py-2.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition-all shadow-sm flex items-center justify-center space-x-1.5 cursor-pointer"
            >
              <Database size={14} />
              <span>View in History</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
