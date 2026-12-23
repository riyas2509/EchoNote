
import React, { useState, useEffect } from 'react';
import { 
  ChevronDown, 
  Check, 
  Plus, 
  Trash2, 
  User, 
  Mic2, 
  AudioLines, 
  Play, 
  Pause, 
  Download, 
  Info, 
  Loader2, 
  Minimize2, 
  Maximize2 
} from 'lucide-react';
import { synthesizeSpeech, pcmToWavUrl, audioToBlobUrl, audioToBlob } from '../services/geminiService';
import { uploadDurableAudioOnly } from '../services/durableUploadClient';
import { executeDownload } from '../services/downloadService';
import { TextToAudioRecord, AuthStatus, VoiceGender, PlaybackMetadata, PlaybackStatus, AppNotification, Project, UserProfile, OrgRole } from '../types';

interface TextToAudioViewProps {
  onSave: (record: TextToAudioRecord) => void;
  projects: Project[];
  authStatus: AuthStatus;
  userProfile?: UserProfile;
  onNewProject: () => void;
  lastCreatedProjectId?: string | null;
  activePlaybackId?: string;
  playbackStatus: PlaybackStatus;
  onPlay: (metadata: PlaybackMetadata) => void;
  onPause: () => void;
  onStop: () => void;
  addNotification: (notif: Omit<AppNotification, 'id' | 'timestamp' | 'isRead'>) => void;
  userOrgRole?: OrgRole;
}

const TextToAudioView: React.FC<TextToAudioViewProps> = ({ 
  onSave, projects, authStatus, userProfile, onNewProject, lastCreatedProjectId,
  activePlaybackId, playbackStatus, onPlay, onPause, addNotification, userOrgRole
}) => {
  const checkPermission = (groupName: string, action: 'edit' | 'delete') => {
    if (userOrgRole === 'owner' || userOrgRole === 'org_admin') return true;
    if (userOrgRole === 'viewer') return false;

    if (groupName === 'General') return true;
    if (authStatus === AuthStatus.GUEST) return false;
    
    const project = projects.find(p => p.name === groupName);
    if (!project) return true; // General group or unknown

    if (project.ownerEmail === userProfile?.email) return true;

    const member = project.members?.find(m => m.email === userProfile?.email);

    if (!member) return false;

    if (action === 'delete') {
      return member.role === 'owner';
    }

    if (action === 'edit') {
      return member.role === 'owner' || member.role === 'admin' || member.role === 'editor';
    }

    return false;
  };

  const [scripts, setScripts] = useState<{ id: string; text: string; gender: VoiceGender | null; group: string; isMinimized: boolean }[]>([
    { id: Math.random().toString(36).substr(2, 9), text: '', gender: null, group: 'General', isMinimized: false }
  ]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingIds, setProcessingIds] = useState<Set<string>>(new Set());
  const [expandedTextIds, setExpandedTextIds] = useState<Set<string>>(new Set());
  const [generatedAudios, setGeneratedAudios] = useState<TextToAudioRecord[]>([]);
  const [showGenderError, setShowGenderError] = useState<string | null>(null);

  // Real-time collaboration sync via Firestore is handled in App.tsx
  // Local scripts and generated audios are kept in component state for the current session
  
  const [activeDropdownId, setActiveDropdownId] = useState<string | null>(null);
  const [isGlobalDropdownOpen, setIsGlobalDropdownOpen] = useState(false);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.project-dropdown-container')) {
        setActiveDropdownId(null);
        setIsGlobalDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const ProjectDropdown = ({ 
    selected, 
    onSelect, 
    isOpen, 
    setIsOpen, 
    disabled = false,
    showLabel = true,
    className = ''
  }: { 
    selected: string; 
    onSelect: (name: string) => void; 
    isOpen: boolean; 
    setIsOpen: (open: boolean) => void;
    disabled?: boolean;
    showLabel?: boolean;
    className?: string;
  }) => (
    <div className={`flex flex-col relative project-dropdown-container ${className || 'w-full md:w-64'}`}>
      {showLabel && <label className="text-[8px] font-black text-slate-400 mb-1 ml-1 uppercase tracking-widest">Project</label>}
      <button 
        onClick={() => !disabled && setIsOpen(!isOpen)}
        disabled={disabled}
        className={`flex items-center justify-between w-full bg-white border border-brand-divider/20 px-4 py-2 text-[13px] font-medium rounded-lg transition-all ${disabled ? 'text-slate-400 cursor-not-allowed' : 'text-brand-primary hover:border-brand-primary/30'}`}
      >
        <span className="truncate">{selected}</span>
        <ChevronDown className={`w-3.5 h-3.5 text-slate-400 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isOpen && (
        <div className="absolute top-full left-0 right-0 mt-1 bg-white border border-brand-divider/20 rounded-xl shadow-2xl z-[100] py-2 overflow-hidden animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="px-4 py-2 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Projects</div>
          <div className="max-h-48 overflow-y-auto custom-scrollbar">
            {projects.map(p => (
              <button
                key={p.id}
                onClick={() => {
                  onSelect(p.name);
                  setIsOpen(false);
                }}
                className={`w-full flex items-center justify-between px-4 py-2 text-[13px] hover:bg-slate-50 transition-colors ${selected === p.name ? 'font-bold text-brand-primary' : 'text-slate-600'}`}
              >
                <span className="truncate">{p.name}</span>
                {selected === p.name && <Check className="w-3.5 h-3.5 text-brand-primary" />}
              </button>
            ))}
          </div>
          <div className="border-t border-brand-divider/10 mt-1 pt-1">
            <button
              onClick={() => {
                onNewProject();
                setIsOpen(false);
              }}
              className="w-full flex items-center gap-2 px-4 py-2 text-[13px] font-bold text-brand-primary hover:bg-slate-50 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create New Project</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );

  // Download state
  const [downloadModal, setDownloadModal] = useState<{ id: string; name: string; url: string } | null>(null);
  const [selectedFormat, setSelectedFormat] = useState('');

  const triggerDownload = (id: string, name: string, url: string) => {
    setDownloadModal({ id, name, url });
    setSelectedFormat('');
  };

  const handleDownloadConfirm = async () => {
    if (!downloadModal || !selectedFormat) return;
    try {
      await executeDownload(downloadModal.name, downloadModal.url, selectedFormat);
    } catch (err) {
      addNotification({
        title: 'System Error',
        message: 'File delivery interrupted. Please check network connection.',
        type: 'error'
      });
    }
    setDownloadModal(null);
    setSelectedFormat('');
  };

  const handleGroupChange = (id: string, value: string) => {
    if (!checkPermission(value, 'edit')) {
      addNotification({
        title: 'Permission Denied',
        message: 'You do not have permission to add assets to this project.',
        type: 'error'
      });
      return;
    }
    updateScript(id, { group: value });
  };

  const toggleTextExpansion = (id: string) => {
    setExpandedTextIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRecordGroupChange = (id: string, newGroup: string) => {
    const record = generatedAudios.find(r => r.id === id);
    if (!record) return;

    if (!checkPermission(record.group, 'edit')) {
      addNotification({
        title: 'Permission Denied',
        message: 'You do not have permission to move this asset.',
        type: 'error'
      });
      return;
    }

    // Check permission for the target group
    if (!checkPermission(newGroup, 'edit')) {
      addNotification({
        title: 'Permission Denied',
        message: 'You do not have permission to add assets to the target project.',
        type: 'error'
      });
      return;
    }

    const updatedRecord = { ...record, group: newGroup };
    setGeneratedAudios(prev => prev.map(r => r.id === id ? updatedRecord : r));
    
    if (authStatus === AuthStatus.LOGGED_IN) {
      onSave(updatedRecord);
    }
  };

  const handlePlayAudio = (item: TextToAudioRecord) => {
    if (!item.audioUrl) {
      addNotification({
        title: 'Playback Error',
        message: 'No audio source is available for this synthesis.',
        type: 'error'
      });
      return;
    }
    if (activePlaybackId === item.id && playbackStatus === 'playing') {
      onPause();
    } else {
      onPlay({ id: item.id, title: `Synthesis Result`, url: item.audioUrl });
    }
  };

  const addScript = () => {
    if (authStatus === AuthStatus.GUEST) {
      addNotification({
        title: 'Plan Limitation',
        message: 'Batch processing is available in Pro and Enterprise plans.',
        type: 'error'
      });
      return;
    }
    setScripts(prev => {
      const minimizedPrev = prev.map(s => ({ ...s, isMinimized: true }));
      return [...minimizedPrev, { id: Math.random().toString(36).substr(2, 9), text: '', gender: null, group: 'General', isMinimized: false }];
    });
  };

  const removeScript = (id: string) => {
    if (scripts.length > 1) {
      setScripts(prev => prev.filter(s => s.id !== id));
    }
  };

  const updateScript = (id: string, updates: Partial<{ text: string; gender: VoiceGender | null; group: string; isMinimized: boolean }>) => {
    setScripts(prev => prev.map(s => s.id === id ? { ...s, ...updates } : s));
  };

  const handleGenerateAll = async () => {
    const validScripts = scripts.filter(s => s.text.trim() && (authStatus === AuthStatus.GUEST || s.gender));
    if (validScripts.length === 0 || (authStatus !== AuthStatus.GUEST && validScripts.length < scripts.length)) {
      addNotification({
        title: 'Validation Error',
        message: 'Please ensure all scripts have text and a voice archetype selected.',
        type: 'error'
      });
      return;
    }

    if (authStatus === AuthStatus.GUEST && validScripts.length > 1) {
      addNotification({
        title: 'Feature Restricted',
        message: 'Batch processing is not available in Guest Mode. Please create an account to unlock.',
        type: 'error'
      });
      return;
    }

    const unauthorizedScripts = validScripts.filter(s => !checkPermission(s.group, 'edit'));
    if (unauthorizedScripts.length > 0) {
      addNotification({
        title: 'Permission Denied',
        message: 'You do not have permission to generate assets for some of the selected projects.',
        type: 'error'
      });
      return;
    }

    setIsProcessing(true);
    const validIds = validScripts.map(s => s.id);
    setProcessingIds(new Set(validIds));

    try {
      const generationPromises = validScripts.map(async (script) => {
        try {
          const targetGender = script.gender || 'male';
          const synthResult = await synthesizeSpeech(script.text, targetGender);
          
          const blob = audioToBlob(synthResult.data, synthResult.mimeType);
          const tempClientId = Math.random().toString(36).substr(2, 9);
          let recordId = tempClientId;
          let url = '';
          let tempObjectUrl: string | null = null;

          if (authStatus === AuthStatus.LOGGED_IN) {
            const fileName = `synthesis_${tempClientId}.mp3`;
            const matchedProject =
              script.group && script.group !== 'General'
                ? projects.find((p) => p.name === script.group)
                : undefined;
            const durableRes = await uploadDurableAudioOnly({
              file: blob,
              fileName,
              mimeType: synthResult.mimeType || blob.type || 'audio/mpeg',
              projectId: matchedProject?.id ?? null,
            });
            recordId = durableRes.recordingId;
            url = durableRes.audioUrl || `/api/recordings/${recordId}/audio`;
          } else {
            tempObjectUrl = URL.createObjectURL(blob);
            url = tempObjectUrl;
          }

          const record = {
            id: recordId,
            date: new Date().toLocaleString(),
            textPreview: script.text.length > 80 ? script.text.substring(0, 77) + '...' : script.text,
            fullText: script.text,
            audioUrl: url,
            gender: targetGender,
            group: script.group,
            collaborators: []
          };
          
          if (authStatus === AuthStatus.LOGGED_IN) {
            onSave(record);
          }
          if (tempObjectUrl && authStatus === AuthStatus.LOGGED_IN) {
            URL.revokeObjectURL(tempObjectUrl);
          }
          return record;
        } finally {
          setProcessingIds(prev => {
            const next = new Set(prev);
            next.delete(script.id);
            return next;
          });
        }
      });

      const results = await Promise.all(generationPromises);

      setGeneratedAudios(prev => [...results, ...prev]);
      setScripts([{ id: Math.random().toString(36).substr(2, 9), text: '', gender: null, group: 'General', isMinimized: false }]);
      
      addNotification({
        title: 'Synthesis Complete',
        message: `Successfully generated ${results.length} narrative asset(s).`,
        type: 'success',
        recordId: results[0].id
      });

      if (results.length > 0) {
        onPlay({ id: results[0].id, title: `Synthesis Result`, url: results[0].audioUrl });
      }
    } catch (error) {
      addNotification({
        title: 'Synthesis Failed',
        message: 'Failed to synthesize one or more scripts. Please try again.',
        type: 'error'
      });
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="w-full space-y-10 animate-in fade-in duration-500 pb-24 h-full relative">
      <header className="space-y-2 text-left">
        <h1 className="text-brand-primary tracking-tight text-[28px] md:text-[38px] font-semibold">Speech Synthesis</h1>
        <p className="text-slate-600 text-sm md:text-lg font-normal">High-fidelity corporate documentation narration with differentiated voice profiles.</p>
      </header>

      {downloadModal && (
        <div className="fixed inset-0 bg-brand-primary/60 backdrop-blur-sm z-[200] flex items-center justify-center p-4 sm:p-6">
          <div className="bg-white rounded-2xl p-6 sm:p-8 max-w-md w-full max-h-[85vh] flex flex-col space-y-6 shadow-2xl animate-in zoom-in-95">
            <div className="text-center space-y-1.5 shrink-0">
              <h2 className="text-brand-primary text-xl sm:text-2xl font-bold">Audio export</h2>
              <p className="text-slate-500 text-xs sm:text-sm font-normal">Asset: {downloadModal.name}</p>
            </div>
            <div className="grid grid-cols-2 gap-3 shrink-0">
              {['WAV', 'MP3'].map(fmt => (
                <button 
                  key={fmt} 
                  onClick={() => setSelectedFormat(fmt)} 
                  className={`py-3 rounded-xl text-xs font-bold border-2 transition-all ${selectedFormat === fmt ? 'bg-brand-primary text-white border-brand-primary scale-[1.02] shadow-sm' : 'bg-slate-50 text-slate-600 border-slate-200 hover:border-brand-primary/40'}`}
                >
                  {fmt}
                </button>
              ))}
            </div>
            <div className="flex flex-col space-y-3 shrink-0 pt-2">
              <button 
                onClick={handleDownloadConfirm} 
                disabled={!selectedFormat} 
                className="w-full py-3.5 bg-brand-primary text-white rounded-xl font-bold tracking-wider text-xs uppercase disabled:opacity-50 transition-all shadow-md active:scale-[0.98]"
              >
                Confirm & start download
              </button>
              <button 
                onClick={() => setDownloadModal(null)} 
                className="text-xs font-semibold text-slate-400 text-center hover:text-slate-600 transition-colors py-1"
              >
                Cancel Request
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="space-y-8">
        {scripts.map((script, index) => (
          <div key={script.id} className={`bg-white rounded-xl p-6 sm:p-8 lg:p-10 shadow-sm border transition-all space-y-6 sm:space-y-8 relative overflow-hidden animate-in slide-in-from-bottom-4 ${processingIds.has(script.id) ? 'border-brand-accent ring-1 ring-brand-accent/20' : 'border-brand-divider/20'}`}>
            {processingIds.has(script.id) && (
              <div className="absolute inset-0 bg-white/60 backdrop-blur-[1px] z-10 flex flex-col items-center justify-center space-y-4">
                <div className="w-10 h-10 border-4 border-brand-primary border-t-transparent rounded-full animate-spin"></div>
                <p className="text-[11px] font-medium text-brand-primary tracking-widest animate-pulse">Synthesizing narrative...</p>
              </div>
            )}
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-4">
                <h3 className="text-[11px] font-medium text-slate-400 tracking-widest">Asset workflow #{index + 1}</h3>
                <button 
                  onClick={() => updateScript(script.id, { isMinimized: !script.isMinimized })}
                  className="text-[11px] font-medium text-brand-primary hover:underline"
                >
                  {script.isMinimized ? 'Expand' : 'Minimize'}
                </button>
              </div>
              <div className="flex items-center space-x-3">
                {scripts.length > 1 && (
                  <button onClick={() => removeScript(script.id)} className="p-1.5 text-slate-400 hover:text-red-500 rounded-md hover:bg-red-50 transition-colors" title="Delete script">
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {!script.isMinimized && (
              <>
                {/* Step 1: Voice Selection */}
                <div className={`space-y-3 transition-all ${showGenderError === script.id ? 'animate-bounce' : ''}`}>
                  <div className="flex items-center justify-between">
                    <label className="block text-[11px] font-semibold text-slate-600 tracking-wider uppercase">
                      Step 1: Choose voice archetype
                    </label>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                     <button 
                       type="button"
                       onClick={() => authStatus !== AuthStatus.GUEST && updateScript(script.id, { gender: 'male' })}
                       disabled={authStatus === AuthStatus.GUEST}
                       className={`group relative p-4 rounded-xl text-left border transition-all flex items-center gap-4 ${script.gender === 'male' ? 'bg-brand-primary text-white border-brand-primary shadow-md ring-2 ring-brand-primary/20' : 'bg-brand-background text-slate-700 border-brand-divider/20 hover:border-brand-primary/30 hover:bg-white'} ${authStatus === AuthStatus.GUEST ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
                     >
                        <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-colors ${script.gender === 'male' ? 'bg-white/10 text-brand-accent' : 'bg-slate-100 text-slate-600 group-hover:bg-brand-primary/10 group-hover:text-brand-primary'}`}>
                          <User className="w-5 h-5" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between">
                            <span className="text-sm font-semibold truncate">Masculine Voice</span>
                            {script.gender === 'male' && <Check className="w-4 h-4 text-brand-accent shrink-0" />}
                          </div>
                          <p className={`text-xs mt-0.5 truncate ${script.gender === 'male' ? 'text-slate-300' : 'text-slate-500'}`}>Professional deep timbre narrative</p>
                        </div>
                     </button>
                     <button 
                       type="button"
                       onClick={() => authStatus !== AuthStatus.GUEST && updateScript(script.id, { gender: 'female' })}
                       disabled={authStatus === AuthStatus.GUEST}
                       className={`group relative p-4 rounded-xl text-left border transition-all flex items-center gap-4 ${script.gender === 'female' ? 'bg-brand-primary text-white border-brand-primary shadow-md ring-2 ring-brand-primary/20' : 'bg-brand-background text-slate-700 border-brand-divider/20 hover:border-brand-primary/30 hover:bg-white'} ${authStatus === AuthStatus.GUEST ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
                     >
                        <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-colors ${script.gender === 'female' ? 'bg-white/10 text-brand-accent' : 'bg-slate-100 text-slate-600 group-hover:bg-brand-primary/10 group-hover:text-brand-primary'}`}>
                          <Mic2 className="w-5 h-5" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between">
                            <span className="text-sm font-semibold truncate">Feminine Voice</span>
                            {script.gender === 'female' && <Check className="w-4 h-4 text-brand-accent shrink-0" />}
                          </div>
                          <p className={`text-xs mt-0.5 truncate ${script.gender === 'female' ? 'text-slate-300' : 'text-slate-500'}`}>Articulate clear conversational tone</p>
                        </div>
                     </button>
                  </div>
                </div>

                {/* Step 2 & 3: Project and Intelligence Details Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 pt-4 border-t border-brand-divider/20">
                  <div className="space-y-2 text-left">
                    <label className="block text-[11px] font-semibold text-slate-600 tracking-wider uppercase">
                      Step 2: Assign Project
                    </label>
                    <ProjectDropdown 
                      selected={script.group}
                      onSelect={(name) => handleGroupChange(script.id, name)}
                      isOpen={activeDropdownId === script.id}
                      setIsOpen={(open) => setActiveDropdownId(open ? script.id : null)}
                      disabled={authStatus === AuthStatus.GUEST}
                      showLabel={false}
                      className="w-full"
                    />
                  </div>

                  <div className="space-y-2 text-left">
                    <label className="block text-[11px] font-semibold text-slate-600 tracking-wider uppercase">
                      Step 3: Intelligence details
                    </label>
                    <div className="bg-brand-background border border-brand-divider/30 rounded-lg px-4 py-2.5 flex items-center justify-between min-h-[42px]">
                      <div className="flex flex-col">
                        <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wider">Target voice</span>
                        <span className={`text-xs font-semibold ${script.gender ? 'text-brand-primary' : 'text-slate-400'}`}>
                          {script.gender ? (script.gender === 'male' ? 'Masculine' : 'Feminine') : 'None selected'}
                        </span>
                      </div>
                      <div className="h-7 w-[1px] bg-brand-divider/20"></div>
                      <div className="flex flex-col text-right">
                        <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wider">Status</span>
                        <span className={`text-xs font-semibold ${!script.gender ? 'text-slate-400' : script.text.trim() ? 'text-emerald-600' : 'text-brand-primary'}`}>
                          {!script.gender ? 'Awaiting selection' : script.text.trim() ? 'Ready' : 'Pending input'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="space-y-3 text-left">
                  <div className="flex items-center justify-between">
                    <label className="block text-[11px] font-semibold text-slate-600 tracking-wider uppercase">Script content</label>
                    <span className="text-xs text-slate-500 font-mono">{script.text.length} characters</span>
                  </div>
                  <textarea
                    value={script.text}
                    onChange={(e) => updateScript(script.id, { text: e.target.value })}
                    placeholder="Enter professional script for narrative synthesis..."
                    className="w-full min-h-[180px] p-4 rounded-lg bg-brand-background border border-brand-divider/30 focus:bg-white focus:border-brand-primary focus:ring-2 focus:ring-brand-primary/10 focus:outline-none resize-y text-brand-primary placeholder:text-slate-400 transition-all text-sm leading-relaxed"
                  />
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-brand-divider/10 text-xs text-slate-500">
                  <span>Project target: <strong className="text-brand-primary font-medium">{script.group}</strong></span>
                  <span>{script.text.trim().split(/\s+/).filter(Boolean).length} words</span>
                </div>
              </>
            )}
          </div>
        ))}
      </div>

      <div className="flex flex-col sm:flex-row justify-end items-stretch sm:items-center gap-4">
        <button 
          type="button"
          onClick={addScript}
          className="text-xs font-semibold text-brand-primary bg-white border border-brand-divider/30 px-5 py-2.5 rounded-lg hover:bg-brand-background transition-all shadow-sm flex items-center justify-center gap-2"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add another script</span>
        </button>
        <div className="flex flex-col items-stretch sm:items-end gap-2">
          {scripts.some(s => !s.text.trim() || (authStatus !== AuthStatus.GUEST && !s.gender)) && (
            <p className="text-xs text-amber-700 font-medium flex items-center gap-1.5 bg-amber-50 px-3 py-1 rounded-md border border-amber-200">
              <Info className="w-3.5 h-3.5 shrink-0" />
              <span>Complete all scripts and voice selections to synthesize</span>
            </p>
          )}
          <button
            type="button"
            onClick={handleGenerateAll}
            disabled={isProcessing || scripts.some(s => !s.text.trim() || (authStatus !== AuthStatus.GUEST && !s.gender))}
            className={`flex items-center justify-center gap-3 px-8 py-3.5 rounded-xl font-semibold text-xs tracking-wider transition-all shadow-md active:scale-95 ${isProcessing || scripts.some(s => !s.text.trim() || (authStatus !== AuthStatus.GUEST && !s.gender)) ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : 'bg-brand-primary text-white shadow-brand-primary/20 hover:bg-brand-secondary'}`}
          >
            {isProcessing ? <Loader2 className="w-4 h-4 animate-spin" /> : <AudioLines className="w-4 h-4" />}
            <span>{isProcessing ? 'Synthesizing Narrative...' : `Synthesize ${scripts.length > 1 ? `Batch (${scripts.length})` : 'Speech'}`}</span>
          </button>
        </div>
      </div>

      {generatedAudios.length > 0 && (
        <div className="space-y-6">
          <h2 className="text-brand-primary tracking-tight text-left text-2xl font-semibold">Session intelligence</h2>
          <div className="space-y-4">
            {generatedAudios.map((item) => (
              <div key={item.id} className="bg-white border border-brand-divider/20 rounded-xl p-5 sm:p-6 shadow-sm space-y-4 animate-in slide-in-from-top-4">
                <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4 sm:gap-6">
                    <div className="flex flex-col space-y-3 text-left flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-4">
                          <div className="flex flex-col">
                            <ProjectDropdown 
                              selected={item.group}
                              onSelect={(name) => handleRecordGroupChange(item.id, name)}
                              isOpen={activeDropdownId === item.id}
                              setIsOpen={(open) => setActiveDropdownId(open ? item.id : null)}
                              disabled={authStatus === AuthStatus.GUEST || !checkPermission(item.group, 'edit')}
                            />
                          </div>
                          <div className="flex flex-col">
                            <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1 block">
                              Voice
                            </label>
                            <span className={`px-2.5 py-1 text-xs rounded-full font-semibold inline-flex items-center gap-1.5 ${item.gender === 'male' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
                              {item.gender === 'male' ? <User className="w-3 h-3" /> : <Mic2 className="w-3 h-3" />}
                              <span className="capitalize">{item.gender}</span>
                            </span>
                          </div>
                          <div className="flex flex-col">
                            <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1 block">
                              Date
                            </label>
                            <div className="flex items-center gap-2">
                              <p className="text-xs text-slate-500 font-mono">{item.date}</p>
                            </div>
                          </div>
                        </div>
                       <div className="space-y-2">
                         <p className={`text-slate-800 text-sm leading-relaxed ${expandedTextIds.has(item.id) ? '' : 'line-clamp-2 max-w-2xl'}`}>
                           "{item.fullText}"
                         </p>
                         {item.fullText.length > 100 && (
                           <button 
                             onClick={() => toggleTextExpansion(item.id)}
                             className="text-xs font-semibold text-brand-primary hover:underline inline-flex items-center gap-1"
                           >
                             {expandedTextIds.has(item.id) ? (
                               <><Minimize2 className="w-3.5 h-3.5" /> <span>Show less</span></>
                             ) : (
                               <><Maximize2 className="w-3.5 h-3.5" /> <span>Show full script</span></>
                             )}
                           </button>
                         )}
                       </div>
                    </div>
                  
                  <div className="flex items-center space-x-3 shrink-0">
                    <button 
                      onClick={() => handlePlayAudio(item)}
                      className={`flex items-center space-x-2 px-5 py-2.5 rounded-lg font-semibold text-xs transition-all shadow-sm ${activePlaybackId === item.id && playbackStatus === 'playing' ? 'bg-brand-secondary text-white' : 'bg-brand-primary text-white hover:bg-brand-secondary'}`}
                    >
                      {activePlaybackId === item.id && playbackStatus === 'playing' ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                      <span>{activePlaybackId === item.id && playbackStatus === 'playing' ? 'Pause' : 'Play'}</span>
                    </button>
                    <button 
                      onClick={() => triggerDownload(item.id, `Speech_${item.id}`, item.audioUrl)}
                      className="p-2.5 bg-slate-50 text-slate-600 rounded-lg hover:bg-brand-primary hover:text-white transition-all shadow-sm border border-slate-200"
                      title="Download synthesized audio"
                    >
                      <Download className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default TextToAudioView;
