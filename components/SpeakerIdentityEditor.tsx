import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SpeakerMapping, TranscriptSegment } from '../types';
import { updateRecordingSpeakers } from '../lib/apiClient';
import {
  getRecordingDiarizationKeys,
  MAX_SPEAKER_DISPLAY_NAME_LENGTH,
  SpeakerValidationError,
  validateAndBuildSpeakerMapUpdate,
} from '../lib/speakerMapping';

interface SpeakerIdentityEditorProps {
  recordingId: string;
  transcript?: TranscriptSegment[];
  speakers?: string[];
  speakerMap?: SpeakerMapping | null;
  canEdit: boolean;
  isGuest: boolean;
  isPersisted: boolean;
  onSpeakerMapUpdated: (nextSpeakerMap: SpeakerMapping) => void;
  focusedSpeakerKey?: string | null;
  onFocusedSpeakerCleared?: () => void;
}

export const SpeakerIdentityEditor: React.FC<SpeakerIdentityEditorProps> = ({
  recordingId,
  transcript,
  speakers,
  speakerMap,
  canEdit,
  isGuest,
  isPersisted,
  onSpeakerMapUpdated,
  focusedSpeakerKey,
  onFocusedSpeakerCleared,
}) => {
  const diarizationKeys = useMemo(
    () => getRecordingDiarizationKeys({ transcript, speakers }),
    [transcript, speakers]
  );

  const [draftMap, setDraftMap] = useState<SpeakerMapping>({});
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    if (focusedSpeakerKey && inputRefs.current[focusedSpeakerKey]) {
      const el = inputRefs.current[focusedSpeakerKey];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        el.focus();
        el.select();
      }
    }
  }, [focusedSpeakerKey]);

  useEffect(() => {
    const initial: SpeakerMapping = {};
    for (const key of diarizationKeys) {
      initial[key] = speakerMap?.[key] || '';
    }
    setDraftMap(initial);
    setErrorMsg(null);
    setSuccessMsg(null);
  }, [recordingId, speakerMap, diarizationKeys.join('|')]);

  const changedUpdates = useMemo(() => {
    const updates: SpeakerMapping = {};
    for (const key of diarizationKeys) {
      const currentPersisted = (speakerMap?.[key] || '').trim();
      const draftVal = draftMap[key] ?? '';
      if (draftVal.trim() !== currentPersisted || (draftVal !== '' && draftVal !== draftVal.trim())) {
        updates[key] = draftVal;
      }
    }
    return updates;
  }, [diarizationKeys, draftMap, speakerMap]);

  const hasChanges = Object.keys(changedUpdates).length > 0;
  const isLocked = isGuest || !canEdit;

  const handleSave = async () => {
    if (isSaving || isLocked || !hasChanges) return;

    setErrorMsg(null);
    setSuccessMsg(null);

    let validated: { nextSpeakerMap: SpeakerMapping; normalizedUpdates: SpeakerMapping };
    try {
      validated = validateAndBuildSpeakerMapUpdate({
        existingSpeakerMap: speakerMap || {},
        allowedKeys: diarizationKeys,
        updates: changedUpdates,
      });
    } catch (err: any) {
      setErrorMsg(err instanceof SpeakerValidationError ? err.message : 'Invalid speaker name.');
      return;
    }

    if (!isPersisted) {
      onSpeakerMapUpdated(validated.nextSpeakerMap);
      setSuccessMsg('Speaker identities updated.');
      return;
    }

    setIsSaving(true);
    try {
      const res = await updateRecordingSpeakers(recordingId, validated.normalizedUpdates);
      if (!res.ok || !res.data?.speakerMap) {
        const msg = res.error || 'Failed to save speaker identities.';
        setErrorMsg(res.status === 403 ? `Permission denied: ${msg}` : msg);
        return;
      }
      onSpeakerMapUpdated(res.data.speakerMap);
      setSuccessMsg('Speaker identities saved.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error while saving speaker identities.');
    } finally {
      setIsSaving(false);
    }
  };

  if (diarizationKeys.length === 0) {
    return null;
  }

  return (
    <div className={`bg-gray-50 p-6 rounded-3xl border border-gray-100 shadow-inner relative ${isGuest ? 'opacity-75' : ''}`}>
      {isGuest && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/40 backdrop-blur-[1px] rounded-3xl cursor-not-allowed">
          <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Locked</span>
        </div>
      )}
      <div className="flex items-center justify-between mb-4">
        <h4 className="text-[10px] font-black text-slate-500 tracking-widest uppercase">Identities</h4>
        {isPersisted && (
          <span className="text-[9px] font-semibold text-slate-400">Meeting-local</span>
        )}
      </div>
      <div className="space-y-4">
        {diarizationKeys.map((label) => {
          const isTargetFocused = focusedSpeakerKey === label;
          return (
            <div key={label} className="space-y-1">
              <label className={`text-[9px] font-bold block transition-colors ${isTargetFocused ? 'text-brand-primary' : 'text-slate-400'}`}>
                {label}
              </label>
              <input
                ref={(el) => {
                  inputRefs.current[label] = el;
                }}
                className={`w-full bg-white border rounded-xl px-3 py-2 text-xs text-slate-900 focus:ring-1 focus:ring-brand-primary outline-none transition-all ${
                  isTargetFocused ? 'border-brand-primary ring-2 ring-brand-primary/20 shadow-sm' : 'border-gray-100'
                } ${
                  isLocked || isSaving ? 'bg-slate-50 cursor-not-allowed text-slate-400' : ''
                }`}
                placeholder="Assign name..."
                maxLength={MAX_SPEAKER_DISPLAY_NAME_LENGTH}
                value={draftMap[label] ?? ''}
                onChange={(e) => {
                  if (isLocked || isSaving) return;
                  setErrorMsg(null);
                  setSuccessMsg(null);
                  const val = e.target.value;
                  setDraftMap((prev) => ({ ...prev, [label]: val }));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                onBlur={() => {
                  if (focusedSpeakerKey === label) {
                    onFocusedSpeakerCleared?.();
                  }
                }}
                readOnly={isLocked || isSaving}
                disabled={isSaving}
                title={!canEdit ? 'You do not have permission to edit this asset' : 'Enter speaker name'}
                autoComplete="off"
              />
            </div>
          );
        })}

        {errorMsg && (
          <p className="text-[11px] font-medium text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2" role="alert">
            {errorMsg}
          </p>
        )}

        {successMsg && !errorMsg && (
          <p className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
            {successMsg}
          </p>
        )}

        <button
          type="button"
          onClick={handleSave}
          disabled={isLocked || isSaving || !hasChanges}
          className="w-full py-2.5 px-4 rounded-xl bg-brand-primary text-white text-[11px] font-bold uppercase tracking-widest transition-all shadow-sm hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {isSaving ? 'Saving...' : 'Save Identities'}
        </button>
      </div>
    </div>
  );
};

