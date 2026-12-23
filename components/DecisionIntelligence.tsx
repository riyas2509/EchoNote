
import React, { useState } from 'react';
import { Brain, Sparkles, Copy, RotateCcw, FileText, Lightbulb, AlertTriangle, HelpCircle, CheckCircle, ArrowRight, ChevronDown, Lock, FolderKanban } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { AudioToTextRecord, AuthStatus, UserProfile, DecisionIntelligenceResult, ProductEventName, Project } from '../types';
import { analyzeDecisionIntelligence } from '../services/geminiService';
import { saveProjectDecision } from '../lib/apiClient';
import { PLAN_FEATURES } from '../config/planConfig';
import UnresolvedTopicsDetector from './UnresolvedTopicsDetector';
import { logAction } from '../services/auditService';
import { trackProductEvent, trackDecisionSaved } from '../services/productAnalyticsService';
import { resolveSpeakerDisplayName } from '../lib/speakerMapping';

interface DecisionIntelligenceProps {
  audioHistory: AudioToTextRecord[];
  authStatus: AuthStatus;
  userProfile?: UserProfile;
  addNotification: (notif: any) => void;
  initialInput?: { text: string; type: 'transcript' | 'summary' };
  checkThinkingLimit: () => boolean;
  incrementThinkingUsage: () => Promise<void>;
  onLogActivity?: (projectId: string, actionType: any, description: string) => Promise<void>;
  orgId?: string;
  orgName?: string;
  projects?: Project[];
  projectId?: string;
}

const DecisionIntelligence: React.FC<DecisionIntelligenceProps> = ({
  audioHistory,
  authStatus,
  userProfile,
  addNotification,
  initialInput,
  checkThinkingLimit,
  incrementThinkingUsage,
  onLogActivity,
  orgId,
  orgName,
  projects,
  projectId
}) => {
  const [inputType, setInputType] = useState<'transcript' | 'summary'>(initialInput?.type || 'transcript');
  const [inputText, setInputText] = useState(initialInput?.text || '');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [result, setResult] = useState<DecisionIntelligenceResult | null>(null);
  const [showTranscriptPicker, setShowTranscriptPicker] = useState(false);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projectId || (projects && projects[0]?.id) || '');

  const handleAnalyze = async () => {
    if (!inputText.trim() || !userProfile) return;

    if (!checkThinkingLimit()) {
      addNotification({
        title: 'Thinking Limit Reached',
        message: 'You have reached your thinking engine limit.',
        type: 'error'
      });
      return;
    }
    
    setIsAnalyzing(true);
    trackProductEvent({
      eventName: ProductEventName.INTELLIGENCE_ANALYSIS_STARTED,
      userId: userProfile.uid,
      organizationId: orgId,
      plan: userProfile.plan,
      entityType: 'decision',
      source: inputType
    });

    try {
      const data = await analyzeDecisionIntelligence(
        inputText, 
        inputType, 
        userProfile.plan,
        userProfile.uid,
        userProfile.email
      );
      await incrementThinkingUsage();
      setResult(data);

      trackProductEvent({
        eventName: ProductEventName.INTELLIGENCE_ANALYSIS_COMPLETED,
        userId: userProfile.uid,
        organizationId: orgId,
        plan: userProfile.plan,
        entityType: 'decision',
        source: inputType,
        metadata: {
          decisionCount: data.keyDecisions?.length || 0,
          actionCount: data.nextActions?.length || 0
        }
      });

      trackProductEvent({
        eventName: ProductEventName.DECISION_VIEWED,
        userId: userProfile.uid,
        organizationId: orgId,
        plan: userProfile.plan,
        entityType: 'decision',
        source: inputType
      });

      // Save to Decision History via authenticated server route
      const title = inputText.split(/\s+/).slice(0, 10).join(' ') + (inputText.split(/\s+/).length > 10 ? '...' : '');

      let decisionProjectId = selectedProjectId || projectId || '';
      let effectiveRecordingId = selectedRecordId;

      if (!decisionProjectId) {
        const matchingRecord = audioHistory.find(r => 
          r.id === selectedRecordId || 
          (r.fileName && inputText.includes(r.fileName)) ||
          (r.transcriptText && r.transcriptText === inputText)
        );
        if (matchingRecord) {
          decisionProjectId = matchingRecord.projectId || (Array.isArray(matchingRecord.projectIds) && matchingRecord.projectIds[0]) || '';
          effectiveRecordingId = matchingRecord.id;
        }
      }

      if (!decisionProjectId && projects && projects.length > 0) {
        decisionProjectId = projects[0].id;
      }

      if (!decisionProjectId) {
        addNotification({
          title: 'Project Required',
          message: 'Please associate this decision analysis with a project to persist it.',
          type: 'warning'
        });
        return;
      }

      try {
        const saveRes = await saveProjectDecision(decisionProjectId, {
          title,
          inputType,
          inputText,
          output: data,
          recordingId: effectiveRecordingId || undefined
        });

        const savedDecisionId = saveRes.decision?.id || 'unknown';

        trackDecisionSaved({
          userId: userProfile.uid,
          organizationId: orgId,
          entityId: savedDecisionId,
          source: inputType,
          decisionCount: data.keyDecisions?.length || 1
        });

        if (onLogActivity) {
          const uName = userProfile.displayName || userProfile.email.split('@')[0] || 'Someone';
          await onLogActivity(
            decisionProjectId,
            'generate_decision',
            `${uName} recorded Decision Intelligence for "${title}"`
          );
        }

        if (orgId) {
          await logAction(orgId, {
            action: 'Decision Intelligence Generated',
            actor: userProfile?.email || 'Someone',
            project: saveRes.decision?.projectName || 'Project',
            details: `Generated strategic analysis/decision for "${title}" using type "${inputType}".`,
            organizationName: orgName
          });
        }

        addNotification({
          title: 'Analysis Complete',
          message: saveRes.isDuplicateReused
            ? 'Decision Intelligence processed; existing decision record reused.'
            : 'Decision Intelligence has processed your thinking and saved to history.',
          type: 'success'
        });
      } catch (saveError: any) {
        console.error('Failed to persist decision to project:', saveError);
        addNotification({
          title: 'Save Failed',
          message: saveError?.message || 'Failed to persist decision to project. The analysis is displayed below.',
          type: 'error'
        });
      }
    } catch (error) {
      console.error('Analysis failed:', error);
      addNotification({
        title: 'Analysis Failed',
        message: 'There was an error processing your request. Please try again.',
        type: 'error'
      });
    } finally {
      setIsAnalyzing(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    addNotification({
      title: 'Copied',
      message: 'Content copied to clipboard.',
      type: 'success'
    });
  };

  const handleUseTranscript = (record: AudioToTextRecord) => {
    setSelectedRecordId(record.id);
    const transcriptText = Array.isArray(record.transcript)
      ? record.transcript.map(s => `${resolveSpeakerDisplayName(record.speakerMap, s.speaker)}: ${s.text}`).join('\n')
      : (record.transcriptText || '');
    setInputText(transcriptText);
    const targetProj = record.projectId || (Array.isArray(record.projectIds) && record.projectIds[0]) || '';
    if (targetProj) {
      setSelectedProjectId(targetProj);
    }
    setShowTranscriptPicker(false);
  };

  return (
    <div className="w-full space-y-8 animate-in fade-in duration-500 pb-20">
      {/* Header */}
      <div className="space-y-2">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 bg-brand-primary/10 rounded-lg flex items-center justify-center text-brand-primary">
            <Brain size={24} />
          </div>
          <h1 className="text-3xl font-bold text-brand-primary tracking-tight">Decision Intelligence</h1>
        </div>
        <p className="text-slate-500 text-lg">
          Transform conversations and ideas into structured, actionable decisions.
        </p>
      </div>

      {/* Input Section */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-6 space-y-6">
          {/* Toggle and Project Selector */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex bg-slate-100 p-1 rounded-xl">
              <button
                onClick={() => setInputType('transcript')}
                className={`px-6 py-2 rounded-lg text-sm font-semibold transition-all ${
                  inputType === 'transcript'
                    ? 'bg-white text-brand-primary shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                Transcript
              </button>
              <button
                onClick={() => setInputType('summary')}
                className={`px-6 py-2 rounded-lg text-sm font-semibold transition-all ${
                  inputType === 'summary'
                    ? 'bg-white text-brand-primary shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                Summary / Idea
              </button>
            </div>

            <div className="flex items-center space-x-3">
              {projects && projects.length > 0 && (
                <div className="flex items-center space-x-2">
                  <FolderKanban size={16} className="text-slate-400" />
                  <span className="text-xs font-bold text-slate-500">Project:</span>
                  <select
                    value={selectedProjectId || (projects[0]?.id || '')}
                    onChange={(e) => setSelectedProjectId(e.target.value)}
                    className="text-xs font-semibold bg-slate-100 border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-700 focus:outline-none focus:ring-1 focus:ring-brand-primary cursor-pointer"
                  >
                    {projects.map(p => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </div>
              )}

              {inputType === 'transcript' && (
                <div className="relative">
                  <button
                    onClick={() => setShowTranscriptPicker(!showTranscriptPicker)}
                    className="flex items-center space-x-2 text-brand-primary text-sm font-bold hover:underline"
                  >
                    <FileText size={16} />
                    <span>Use from Transcript</span>
                    <ChevronDown size={14} className={`transition-transform ${showTranscriptPicker ? 'rotate-180' : ''}`} />
                  </button>
                  
                  <AnimatePresence>
                    {showTranscriptPicker && (
                      <motion.div
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 10 }}
                        className="absolute right-0 mt-2 w-72 bg-white border border-slate-200 rounded-xl shadow-xl z-50 overflow-hidden"
                      >
                        <div className="p-2 space-y-1 max-h-60 overflow-y-auto custom-scrollbar">
                          {audioHistory.length === 0 ? (
                            <p className="text-slate-400 text-xs italic text-center py-4">No transcripts found.</p>
                          ) : (
                            audioHistory.filter(h => !h.deletedAt).map(record => (
                              <button
                                key={record.id}
                                onClick={() => handleUseTranscript(record)}
                                className="w-full text-left p-3 rounded-lg hover:bg-slate-50 transition-all group"
                              >
                                <div className="flex flex-col">
                                  <span className="text-xs font-bold text-slate-700 group-hover:text-brand-primary truncate">{record.fileName}</span>
                                  <span className="text-[9px] text-slate-400 uppercase font-bold tracking-widest">{new Date(record.date).toLocaleDateString()}</span>
                                </div>
                              </button>
                            ))
                          )}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              )}
            </div>
          </div>

          {/* Textarea */}
          <div className="relative">
            <textarea
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder={
                inputType === 'transcript'
                  ? "Paste your meeting transcript here..."
                  : "Describe your idea, decision, or situation..."
              }
              className="w-full h-64 bg-slate-50 border border-slate-200 rounded-xl p-6 text-slate-700 placeholder:text-slate-400 outline-none focus:ring-2 focus:ring-brand-primary/20 transition-all resize-none font-medium"
            />
          </div>

          {/* Action Button */}
          <div className="flex justify-end">
            <button
              onClick={handleAnalyze}
              disabled={isAnalyzing || !inputText.trim()}
              className={`flex items-center space-x-3 px-10 py-4 rounded-xl font-bold tracking-widest text-sm uppercase transition-all shadow-xl active:scale-95 ${
                isAnalyzing || !inputText.trim()
                  ? 'bg-slate-200 text-slate-400 cursor-not-allowed'
                  : 'bg-brand-primary text-white hover:opacity-90'
              }`}
            >
              {isAnalyzing ? (
                <>
                  <RotateCcw size={18} className="animate-spin" />
                  <span>Analyzing Thinking...</span>
                </>
              ) : (
                <>
                  <Sparkles size={18} />
                  <span>Analyze Thinking</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Output Section */}
      <AnimatePresence>
        {result && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            className="space-y-8"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-4">
              <h2 className="text-2xl font-bold text-brand-primary">Analysis Results</h2>
              <button
                onClick={handleAnalyze}
                className="flex items-center space-x-2 text-slate-500 hover:text-brand-primary text-sm font-bold transition-colors"
              >
                <RotateCcw size={16} />
                <span>Regenerate</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {/* Key Decisions */}
              <ResultCard
                title="Key Decisions"
                icon={<CheckCircle size={20} className="text-emerald-500" />}
                items={result.keyDecisions}
                onCopy={() => copyToClipboard(result.keyDecisions.join('\n'))}
              />

              {/* Next Actions */}
              <ResultCard
                title="Next Actions"
                icon={<ArrowRight size={20} className="text-brand-primary" />}
                items={result.nextActions}
                onCopy={() => copyToClipboard(result.nextActions.join('\n'))}
              />

              {/* Risks & Gaps */}
              <ResultCard
                title="Risks & Gaps"
                icon={<AlertTriangle size={20} className="text-amber-500" />}
                items={result.risksAndGaps}
                onCopy={() => copyToClipboard(result.risksAndGaps.join('\n'))}
              />

              {/* Assumptions */}
              <ResultCard
                title="Assumptions"
                icon={<Lightbulb size={20} className="text-blue-500" />}
                items={result.assumptions}
                onCopy={() => copyToClipboard(result.assumptions.join('\n'))}
              />

              {/* Alternative Perspectives */}
              <ResultCard
                title="Alternative Perspectives"
                icon={<Sparkles size={20} className="text-purple-500" />}
                items={result.alternativePerspectives}
                onCopy={() => copyToClipboard(result.alternativePerspectives.join('\n'))}
              />

              {/* Ignored Questions */}
              <ResultCard
                title="Ignored Questions"
                icon={<HelpCircle size={20} className="text-slate-500" />}
                items={result.ignoredQuestions}
                onCopy={() => copyToClipboard(result.ignoredQuestions.join('\n'))}
              />
            </div>

            {/* Unresolved Topics Detector Module */}
            <UnresolvedTopicsDetector unresolvedTopics={result.unresolvedTopics} />

            {/* Decision Clarity */}
            <div className="bg-brand-primary/5 border border-brand-primary/10 rounded-2xl p-8 space-y-4">
              <div className="flex items-center space-x-3">
                <Brain size={24} className="text-brand-primary" />
                <h3 className="text-xl font-bold text-brand-primary">Decision Clarity Assessment</h3>
              </div>
              <p className="text-slate-700 text-lg leading-relaxed font-medium italic">
                "{result.decisionClarity}"
              </p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

interface ResultCardProps {
  title: string;
  icon: React.ReactNode;
  items: string[];
  onCopy: () => void;
}

const ResultCard: React.FC<ResultCardProps> = ({ title, icon, items, onCopy }) => {
  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4 flex flex-col h-full">
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-3">
          {icon}
          <h3 className="text-lg font-bold text-slate-800">{title}</h3>
        </div>
        <button
          onClick={onCopy}
          className="text-slate-400 hover:text-brand-primary transition-colors p-2 hover:bg-slate-50 rounded-lg"
          title="Copy to clipboard"
        >
          <Copy size={16} />
        </button>
      </div>
      <ul className="space-y-3 flex-1">
        {items.map((item, idx) => (
          <li key={idx} className="flex items-start space-x-3 text-slate-600 text-sm font-medium leading-relaxed">
            <span className="w-1.5 h-1.5 rounded-full bg-slate-300 mt-2 flex-shrink-0" />
            <span>{item}</span>
          </li>
        ))}
        {items.length === 0 && (
          <li className="text-slate-400 text-sm italic">No specific items identified.</li>
        )}
      </ul>
    </div>
  );
};

export default DecisionIntelligence;
