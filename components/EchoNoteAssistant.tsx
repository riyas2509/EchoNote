
import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { MessageCircle, X, Send, Minus, Maximize2, Sparkles, Layout, FileText, Brain, CheckSquare, BarChart2 } from 'lucide-react';
import { apiFetch } from '../lib/apiClient';
import { ProductEventName } from '../types';
import { trackProductEvent, trackDecisionRetrieved } from '../services/productAnalyticsService';

interface AssistantContext {
  current_page: string;
  current_project: string;
  selected_file_name: string;
  transcript_text: string;
  summary: string;
  user_plan: string;
  minutes_used: number;
  minutes_remaining: number;
}

interface AssistantActions {
  summarizeTranscript: () => void;
  runThinkingEngine: () => void;
  extractDecisions: () => void;
  assignToProject: () => void;
}

interface EchoNoteAssistantProps {
  context: AssistantContext;
  actions: AssistantActions;
  isPlayerActive?: boolean;
}

const EchoNoteAssistant: React.FC<EchoNoteAssistantProps> = ({ context, actions, isPlayerActive = false }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isShortViewport, setIsShortViewport] = useState(false);

  // Viewport height listener for dynamic compact fallback
  // At H < 420px with isPlayerActive, the expanded panel cannot fit inside the viewport alongside player and FAB.
  useEffect(() => {
    const checkViewportHeight = () => {
      const height = window.innerHeight || document.documentElement.clientHeight || 0;
      setIsShortViewport(height > 0 && height < 420);
    };

    checkViewportHeight();
    window.addEventListener('resize', checkViewportHeight);
    return () => window.removeEventListener('resize', checkViewportHeight);
  }, []);

  // When viewport is too short (< 420px) AND player is active, force effective minimization
  // so the panel renders its accessible compact header bar without pushing outside the viewport.
  // The user's explicit `isMinimized` preference is preserved when returning to taller viewports.
  const effectiveMinimized = isMinimized || (isShortViewport && isPlayerActive);

  const [message, setMessage] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [chatHistory, setChatHistory] = useState<{role: 'user' | 'assistant', text: string, timestamp: number}[]>([
    { role: 'assistant', text: 'Hi! I\'m your EchoNote Assistant. How can I help you today?', timestamp: Date.now() }
  ]);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [chatHistory, isOpen, isTyping]);

  const handleSendMessage = async (e?: React.FormEvent, overrideMessage?: string) => {
    if (e) e.preventDefault();
    const textToSend = overrideMessage || message;
    if (!textToSend.trim()) return;

    const newUserMsg = { role: 'user' as const, text: textToSend, timestamp: Date.now() };
    setChatHistory(prev => [...prev, newUserMsg]);
    setMessage('');
    setIsTyping(true);

    trackProductEvent({
      eventName: ProductEventName.DECISION_SEARCHED,
      entityType: 'search',
      source: 'ask_echonote',
      metadata: {
        searchQueryLength: textToSend.trim().length
      }
    });

    try {
      const response = await apiFetch('/api/ai/assistant-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: textToSend,
          context
        })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || 'Assistant service failed to respond');
      }

      const data = await response.json();
      
      setChatHistory(prev => [...prev, { 
        role: 'assistant', 
        text: data.reply, 
        timestamp: Date.now() 
      }]);

      // Execute actions based on intent
      if (data.intent === 'summarize') actions.summarizeTranscript();
      if (data.intent === 'analyze thinking') {
        actions.runThinkingEngine();
        trackDecisionRetrieved({
          entityId: context.selected_file_name || 'assistant_retrieval',
          source: 'ask_echonote'
        });
      }
      if (data.intent === 'decisions') {
        actions.extractDecisions();
        trackDecisionRetrieved({
          entityId: context.selected_file_name || 'assistant_retrieval',
          source: 'ask_echonote'
        });
      }
      if (data.intent === 'add to project') actions.assignToProject();
      if (data.intent === 'usage / minutes') {
        // Handled by reply
      }

    } catch (error) {
      console.error('AI Assistant Error:', error);
      setChatHistory(prev => [...prev, { 
        role: 'assistant', 
        text: "I can help with transcripts, summaries, decisions, and projects. Try asking: 'Summarize this call' or 'What decisions were made?'", 
        timestamp: Date.now() 
      }]);
    } finally {
      setIsTyping(false);
    }
  };

  const quickActions = [
    { label: 'Summarize', icon: FileText, action: () => handleSendMessage(undefined, 'Summarize this call') },
    { label: 'Analyze Thinking', icon: Brain, action: () => handleSendMessage(undefined, 'Analyze the thinking in this transcript') },
    { label: 'Extract Decisions', icon: CheckSquare, action: () => handleSendMessage(undefined, 'What decisions were made?') },
    { label: 'Add to Project', icon: Layout, action: () => handleSendMessage(undefined, 'Add this to a project') },
  ];

  // Responsive & safe-area aware bottom positioning offsets:
  // Compact arrangement (viewport height < 420px AND player active):
  // Anchor at 200px (12.5rem) + safe-area.
  // 64px offset + 128px player = 192px player top edge.
  // 200px bottom anchor provides exactly 8px clearance above the player top (200 - 192 = 8px).
  // Standard active mobile (H >= 420px): 13rem (208px) + safe-area (16px clearance).
  // Inactive mobile: 5rem (80px) + safe-area (20px clearance over 60px mobile nav).
  // Desktop active: 5.5rem (88px) + safe-area (16px clearance over 72px player bar).
  // Desktop inactive: 1.5rem (24px).
  const isCompactActiveLayout = isShortViewport && isPlayerActive;

  const containerPositionClass = isCompactActiveLayout
    ? "bottom-[calc(12.5rem+env(safe-area-inset-bottom,0px))] md:bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-2 md:right-6"
    : isPlayerActive
      ? "bottom-[calc(13rem+env(safe-area-inset-bottom,0px))] md:bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-4 md:right-6"
      : "bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] md:bottom-6 right-4 md:right-6";

  // Dynamic viewport-aware height constraint calculation
  // Desktop: reserve 160px (10rem) for player (72px) / header margins
  // Mobile inactive: reserve 160px (10rem) for bottom-nav (60px) + FAB (56px) + margin (16px) + top buffer (28px)
  // Mobile active: reserve 288px (18rem) for player & nav (192px) + FAB (56px) + margin (16px) + top buffer (24px)
  const expandedMaxHeightClass = isPlayerActive
    ? "max-h-[calc(100dvh-18rem-env(safe-area-inset-bottom,0px))] md:max-h-[calc(100dvh-10rem)]"
    : "max-h-[calc(100dvh-10rem-env(safe-area-inset-bottom,0px))] md:max-h-[calc(100dvh-8rem)]";

  const targetHeight = effectiveMinimized
    ? (isCompactActiveLayout ? '56px' : '64px')
    : isPlayerActive
      ? 'min(460px, calc(100dvh - 18rem - env(safe-area-inset-bottom, 0px)))'
      : 'min(500px, calc(100dvh - 10rem - env(safe-area-inset-bottom, 0px)))';

  const panelMarginBottomClass = isCompactActiveLayout ? "mb-2" : "mb-4";
  const fabDimensionClass = isCompactActiveLayout ? "w-12 h-12" : "w-14 h-14";
  const headerPaddingClass = isCompactActiveLayout ? "p-2.5" : "p-4";

  return (
    <div className={`fixed ${containerPositionClass} z-[105] flex flex-col items-end transition-all duration-300 ease-in-out`}>
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, scale: 0.9, y: 20 }}
            animate={{ 
              opacity: 1, 
              scale: 1, 
              y: 0,
              height: targetHeight
            }}
            exit={{ opacity: 0, scale: 0.9, y: 20 }}
            className={`${panelMarginBottomClass} w-[calc(100vw-2rem)] max-w-[380px] ${expandedMaxHeightClass} min-h-[56px] bg-white rounded-2xl shadow-[0_20px_50px_rgba(0,0,0,0.15)] border border-brand-divider/20 overflow-hidden flex flex-col`}
          >
            {/* Header */}
            <div className={`bg-brand-primary ${headerPaddingClass} flex items-center justify-between text-white shrink-0`}>
              <div className="flex items-center space-x-2.5">
                <div className={`${isCompactActiveLayout ? 'w-7 h-7' : 'w-8 h-8'} rounded-full bg-brand-accent flex items-center justify-center text-brand-primary shrink-0`}>
                  <Sparkles size={isCompactActiveLayout ? 15 : 18} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold truncate">EchoNote Assistant</h3>
                  {!effectiveMinimized && <p className="text-[10px] text-white/60">Action-driven AI Intelligence</p>}
                  {effectiveMinimized && isShortViewport && isPlayerActive && (
                    <p className="text-[9px] text-brand-accent font-medium truncate">Compact mode (active playback)</p>
                  )}
                </div>
              </div>
              <div className="flex items-center space-x-1.5 shrink-0">
                <button 
                  onClick={() => setIsMinimized(!effectiveMinimized)}
                  className="p-1 hover:bg-white/10 rounded-lg transition-colors"
                  title={effectiveMinimized ? "Expand Assistant" : "Minimize Assistant"}
                >
                  {effectiveMinimized ? <Maximize2 size={16} /> : <Minus size={16} />}
                </button>
                <button 
                  onClick={() => setIsOpen(false)}
                  className="p-1 hover:bg-white/10 rounded-lg transition-colors"
                  title="Close Assistant"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {!effectiveMinimized && (
              <>
                {/* Chat Area */}
                <div 
                  ref={scrollRef}
                  className="flex-1 p-4 overflow-y-auto bg-brand-background space-y-4 scroll-smooth"
                >
                  {/* Quick Actions */}
                  {chatHistory.length === 1 && (
                    <div className="grid grid-cols-2 gap-2 mb-4">
                      {quickActions.map((qa, i) => (
                        <button
                          key={i}
                          onClick={qa.action}
                          className="flex items-center space-x-2 p-3 bg-white border border-brand-divider/10 rounded-xl text-[11px] font-medium text-brand-primary hover:bg-brand-accent/10 transition-colors text-left"
                        >
                          <qa.icon size={14} className="text-brand-accent shrink-0" />
                          <span>{qa.label}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {chatHistory.map((msg, i) => (
                    <div 
                      key={i} 
                      className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                    >
                      <div className={`max-w-[85%] p-3 rounded-2xl text-sm leading-relaxed ${
                        msg.role === 'user' 
                          ? 'bg-brand-primary text-white rounded-tr-none' 
                          : 'bg-white text-brand-primary border border-brand-divider/10 rounded-tl-none shadow-sm'
                      }`}>
                        {msg.text}
                        <div className={`text-[9px] mt-1 ${msg.role === 'user' ? 'text-white/40' : 'text-brand-secondary/40'}`}>
                          {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </div>
                      </div>
                    </div>
                  ))}
                  {isTyping && (
                    <div className="flex justify-start">
                      <div className="bg-white p-3 rounded-2xl rounded-tl-none border border-brand-divider/10 shadow-sm">
                        <div className="flex space-x-1">
                          <div className="w-1.5 h-1.5 bg-brand-accent rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                          <div className="w-1.5 h-1.5 bg-brand-accent rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                          <div className="w-1.5 h-1.5 bg-brand-accent rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Input Area */}
                <form onSubmit={handleSendMessage} className="p-4 bg-white border-t border-brand-divider/10 flex items-center space-x-2">
                  <input
                    type="text"
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    placeholder="Ask me to summarize, analyze..."
                    className="flex-1 bg-brand-background border border-brand-divider/20 rounded-xl px-4 py-2 text-sm focus:outline-none focus:border-brand-primary transition-colors"
                  />
                  <button 
                    type="submit"
                    disabled={!message.trim() || isTyping}
                    className="w-10 h-10 rounded-xl bg-brand-primary text-white flex items-center justify-center hover:opacity-90 transition-opacity disabled:opacity-50"
                  >
                    <Send size={18} />
                  </button>
                </form>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Toggle Button */}
      <motion.button
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        onClick={() => setIsOpen(!isOpen)}
        className={`${fabDimensionClass} rounded-full flex items-center justify-center shadow-2xl transition-all duration-300 ${
          isOpen ? 'bg-white text-brand-primary rotate-90' : 'bg-brand-primary text-white'
        }`}
      >
        {isOpen ? <X size={isCompactActiveLayout ? 20 : 24} /> : <Sparkles size={isCompactActiveLayout ? 20 : 24} />}
      </motion.button>
    </div>
  );
};

export default EchoNoteAssistant;
