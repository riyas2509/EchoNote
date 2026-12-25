import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { Crown, Settings, Building2, CreditCard } from 'lucide-react';
import { AppWorkflow, AuthStatus, UserProfile, AppNotification, UsageStats, Project, CollaborationRole, OrgRole } from '../types';
import { PLAN_FEATURES } from '../config/planConfig';
import { db, collection, query, where, getDocs, onSnapshot } from '../firebase';
import { getMinutesUsage, getThinkingUsage, formatRefreshDate } from '../lib/usageUtils';

export interface NavigationTabItem {
  id: AppWorkflow;
  label: string;
  icon: string;
  ariaLabel: string;
}

export interface NavigationHubConfig {
  key: 'dashboard' | 'capture' | 'projects' | 'archive' | 'organization' | 'admin';
  title: string;
  items: NavigationTabItem[];
}

export function isNavigationTabLocked(tabId: AppWorkflow, authStatus: AuthStatus): boolean {
  if (authStatus === AuthStatus.GUEST) {
    const restricted = [
      AppWorkflow.HISTORY,
      AppWorkflow.DECISION_HISTORY,
      AppWorkflow.DECISION_INTELLIGENCE,
      AppWorkflow.COLLABORATION_DASHBOARD,
      AppWorkflow.ORGANIZATION_DASHBOARD,
      AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE,
      AppWorkflow.KEYWORD_INTELLIGENCE
    ];
    return restricted.includes(tabId);
  }
  return false;
}

export function getNavigationHubs(
  authStatus: AuthStatus,
  userProfile?: UserProfile
): {
  dashboardTabs: NavigationTabItem[];
  captureStudioTabs: NavigationTabItem[];
  projectsExecutionTabs: NavigationTabItem[];
  knowledgeArchiveTabs: NavigationTabItem[];
  organizationTabs: NavigationTabItem[];
  adminTabs: NavigationTabItem[];
} {
  // 1. Dashboard
  const dashboardTabs: NavigationTabItem[] = [
    {
      id: AppWorkflow.HOME,
      label: 'Workspace Home',
      icon: 'fa-house',
      ariaLabel: 'Navigate to Workspace Home',
    },
  ];

  // 2. Capture Studio
  const captureStudioTabs: NavigationTabItem[] = [
    {
      id: AppWorkflow.AUDIO_TO_TEXT,
      label: 'Transcription Studio',
      icon: 'fa-microphone',
      ariaLabel: 'Open Transcription Studio',
    },
    {
      id: AppWorkflow.TEXT_TO_AUDIO,
      label: 'Speech Synthesis',
      icon: 'fa-keyboard',
      ariaLabel: 'Open Speech Synthesis',
    },
  ];

  // 3. Projects & Execution (Projects Overview)
  const projectsExecutionTabs: NavigationTabItem[] = authStatus === AuthStatus.LOGGED_IN
    ? [
        {
          id: AppWorkflow.COLLABORATION_DASHBOARD,
          label: 'Projects Overview',
          icon: 'fa-folder-tree',
          ariaLabel: 'Navigate to Projects Overview',
        },
      ]
    : [];

  // 4. Knowledge Archive
  const knowledgeArchiveTabs: NavigationTabItem[] = [
    {
      id: AppWorkflow.HISTORY,
      label: 'Intelligence Archive',
      icon: 'fa-box-archive',
      ariaLabel: 'Search Intelligence Archive',
    },
    {
      id: AppWorkflow.DECISION_HISTORY,
      label: 'Decision History',
      icon: 'fa-clock-rotate-left',
      ariaLabel: 'View Decision History',
    },
    {
      id: AppWorkflow.DECISION_INTELLIGENCE,
      label: 'Strategic Analysis',
      icon: 'fa-brain',
      ariaLabel: 'Open Strategic Analysis',
    },
    {
      id: AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE,
      label: 'Drive Ingestion',
      icon: 'fa-cloud-arrow-up',
      ariaLabel: 'View Google Drive Ingestion Dashboard',
    },
    {
      id: AppWorkflow.KEYWORD_INTELLIGENCE,
      label: 'Keyword Intelligence',
      icon: 'fa-hashtag',
      ariaLabel: 'Open Universal Keyword Intelligence',
    },
  ];

  // 5. Organization & Settings (Secondary Lower Sidebar Section)
  const organizationTabs: NavigationTabItem[] = authStatus === AuthStatus.LOGGED_IN
    ? [
        {
          id: AppWorkflow.ORGANIZATION_DASHBOARD,
          label: 'Organization Dashboard',
          icon: 'fa-building',
          ariaLabel: 'Manage Organization',
        },
      ]
    : [];

  // Administration (Platform Admins Only)
  const adminTabs: NavigationTabItem[] = userProfile?.role === 'admin'
    ? [
        {
          id: AppWorkflow.ADMIN_TRACKER,
          label: 'Admin Cost Tracker',
          icon: 'fa-shield',
          ariaLabel: 'View Admin Cost Tracker',
        },
        {
          id: AppWorkflow.PRODUCT_ANALYTICS,
          label: 'Product Analytics',
          icon: 'fa-chart-line',
          ariaLabel: 'View Product Telemetry',
        },
      ]
    : [];

  return {
    dashboardTabs,
    captureStudioTabs,
    projectsExecutionTabs,
    knowledgeArchiveTabs,
    organizationTabs,
    adminTabs,
  };
}

interface NavigationProps {
  currentTab: AppWorkflow;
  setTab: (tab: AppWorkflow) => void;
  groups: string[];
  projects: Project[];
  onSelectGroup: (name: string, projectId?: string) => void;
  onSelectProject?: (projectId: string, projectName: string) => void;
  selectedProjectId?: string | null;
  onRenameGroup?: (old: string, next: string) => void;
  onDeleteGroup: (name: string, deleteAssets: boolean) => void;
  onInviteToProject: (projectName: string, email: string, role: CollaborationRole) => void;
  selectedGroupFilter: string | null;
  authStatus: AuthStatus;
  userProfile?: UserProfile;
  onSignInClick: () => void;
  onAddGroup: () => void;
  onOpenSettings?: () => void;
  isSettingsOpen?: boolean;
  isInvalidRoute?: boolean;
  onOpenUpgrade?: () => void;
  notifications?: AppNotification[];
  onMarkNotificationRead?: (id: string) => void;
  onClearNotifications?: () => void;
  usageStats: UsageStats;
  isCollapsed: boolean;
  setIsCollapsed: (collapsed: boolean) => void;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  userOrgRole?: OrgRole;
}

const Navigation: React.FC<NavigationProps> = ({ 
  currentTab, setTab, groups, projects, onSelectGroup, onSelectProject, selectedProjectId, onRenameGroup, onDeleteGroup, onInviteToProject, selectedGroupFilter, authStatus, userProfile, onSignInClick, onAddGroup, onOpenSettings, isSettingsOpen = false, isInvalidRoute = false,
  notifications, onMarkNotificationRead, onClearNotifications, onOpenUpgrade, usageStats,
  isCollapsed, setIsCollapsed, isOpen, setIsOpen, userOrgRole
}) => {
  const isGuestMode = usageStats.mode === 'guest';
  const minutesUsage = getMinutesUsage(usageStats);
  const thinkingUsageRes = getThinkingUsage(usageStats);

  const [editingGroup, setEditingGroup] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [isProjectsCollapsed, setIsProjectsCollapsed] = useState(false);

  const isProjectShortcutActive =
    !isSettingsOpen &&
    !isInvalidRoute &&
    currentTab === AppWorkflow.COLLABORATION_DASHBOARD &&
    Boolean(selectedProjectId || selectedGroupFilter);

  useEffect(() => {
    if (isProjectShortcutActive && isProjectsCollapsed) {
      setIsProjectsCollapsed(false);
    }
  }, [isProjectShortcutActive, isProjectsCollapsed]);
  
  const [projectToManage, setProjectToManage] = useState<Project | null>(null);
  const [projectMembers, setProjectMembers] = useState<any[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [isInviting, setIsInviting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<CollaborationRole>('viewer');

  // Accessibility: Close mobile navigation drawer on Escape
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, setIsOpen]);

  useEffect(() => {
    if (!projectToManage) {
      setProjectMembers([]);
      return;
    }

    setLoadingMembers(true);
    const q = query(
      collection(db, 'projectMembers'),
      where('projectId', '==', projectToManage.id)
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const members = snapshot.docs.map(doc => doc.data());
      setProjectMembers(members);
      setLoadingMembers(false);
    }, (err) => {
      console.error("Error fetching members:", err);
      setLoadingMembers(false);
    });

    return () => unsubscribe();
  }, [projectToManage]);

  const {
    dashboardTabs,
    captureStudioTabs,
    projectsExecutionTabs,
    knowledgeArchiveTabs,
    organizationTabs,
    adminTabs,
  } = getNavigationHubs(authStatus, userProfile);

  const startRename = (e: React.MouseEvent, group: string) => {
    e.stopPropagation();
    setEditingGroup(group);
    setRenameValue(group);
  };

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (editingGroup && renameValue.trim() && renameValue !== editingGroup && onRenameGroup) {
      onRenameGroup(editingGroup, renameValue.trim());
    }
    setEditingGroup(null);
  };

  const renderNavButton = (tab: NavigationTabItem) => {
    const isProjectOverviewTab = tab.id === AppWorkflow.COLLABORATION_DASHBOARD;
    const isActive =
      !isSettingsOpen &&
      !isInvalidRoute &&
      currentTab === tab.id &&
      (isProjectOverviewTab ? (selectedGroupFilter === null && !selectedProjectId) : true);
    const locked = isNavigationTabLocked(tab.id, authStatus);
    return (
      <button
        key={tab.id}
        onClick={() => {
          setTab(tab.id);
          if (window.innerWidth < 1024) setIsOpen(false);
        }}
        aria-label={tab.ariaLabel}
        aria-current={isActive ? 'page' : undefined}
        className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-200 group text-sm md:text-base font-medium tracking-wide ${isCollapsed ? 'justify-center' : ''} ${
          isActive
            ? 'bg-brand-secondary text-white shadow-lg shadow-black/10 font-bold' 
            : 'hover:bg-brand-secondary/60 text-white/70 hover:text-white'
        }`}
        title={isCollapsed ? tab.label : ''}
      >
        <i className={`fa-solid ${tab.icon} w-5 text-center shrink-0 ${isActive ? 'text-amber-400' : 'text-white/60 group-hover:text-white'}`}></i>
        {!isCollapsed && <span className="truncate">{tab.label}</span>}
        {!isCollapsed && locked && (
          <i className="fa-solid fa-lock text-[10px] ml-auto text-white/40" title="Locked feature"></i>
        )}
      </button>
    );
  };

  return (
    <>
      {/* Mobile Overlay Backdrop */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setIsOpen(false)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
                setIsOpen(false);
              }
            }}
            role="button"
            tabIndex={0}
            aria-label="Close navigation menu"
            className="fixed inset-0 bg-black/50 z-[55] lg:hidden backdrop-blur-sm cursor-pointer focus:outline-none"
          />
        )}
      </AnimatePresence>

      <nav className={`
        bg-[#1B2A4E] h-screen h-[100dvh] max-h-screen max-h-[100dvh] fixed top-0 left-0 z-[60]
        flex flex-col shrink-0 border-r border-white/10 shadow-lg overflow-hidden custom-scrollbar
        transition-all duration-300 ease-in-out
        ${isOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}
        ${isCollapsed ? 'w-20' : 'w-72 lg:w-64 xl:w-72'}
        ${!isOpen ? 'hidden lg:flex' : 'flex'}
      `}>
        {/* Fixed Header */}
        <div className={`p-4 flex items-center justify-between relative shrink-0 ${isCollapsed ? 'flex-col gap-4' : ''}`}>
          <Link to="/" className={`flex items-center gap-3 px-2 py-2 cursor-pointer group hover:bg-white/5 rounded-xl transition-all duration-200 ${isCollapsed ? 'justify-center' : ''}`}>
            <div className="bg-white/10 p-1 rounded-xl shadow-md group-hover:scale-105 transition-transform shrink-0">
              <img 
                src="/Logo-2.png" 
                alt="EchoNote"
                className="h-8 w-8 md:h-10 md:w-10 object-contain"
              />
            </div>

            {!isCollapsed && (
              <span className="text-white font-semibold text-sm md:text-base tracking-wide truncate">
                EchoNote
              </span>
            )}
          </Link>
          
          {/* Toggle Button (Desktop Only) */}
          <button 
            onClick={() => setIsCollapsed(!isCollapsed)}
            className="hidden lg:flex w-8 h-8 rounded-lg items-center justify-center text-white/70 hover:text-white hover:bg-white/10 transition-all shrink-0"
            title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <i className={`fa-solid ${isCollapsed ? 'fa-chevron-right' : 'fa-chevron-left'} text-sm`}></i>
          </button>
        </div>
        
        {/* Scrollable Body */}
        <div className={`flex-1 min-h-0 overflow-y-auto custom-scrollbar flex flex-col justify-between py-4 ${isCollapsed ? 'px-2' : 'px-4 md:px-6'}`}>
          <div className="space-y-4">
            {/* 1. Dashboard */}
            <div>
              <div className={`px-4 flex items-center justify-between mb-1.5 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                {!isCollapsed ? (
                  <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-white/40">Dashboard</p>
                ) : (
                  <div className="h-px w-8 bg-white/10" />
                )}
              </div>
              <div className="space-y-1">
                {dashboardTabs.map(renderNavButton)}
              </div>
            </div>

            {/* 2. Capture Studio */}
            <div>
              <div className={`px-4 flex items-center justify-between mb-1.5 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                {!isCollapsed ? (
                  <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-white/40">Capture Studio</p>
                ) : (
                  <div className="h-px w-8 bg-white/10" />
                )}
              </div>
              <div className="space-y-1">
                {captureStudioTabs.map(renderNavButton)}
              </div>
            </div>

            {/* 3. Projects & Execution */}
            <div>
              <div className={`px-4 flex items-center justify-between mb-1.5 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                {!isCollapsed ? (
                  <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-white/40">Projects & Execution</p>
                ) : (
                  <div className="h-px w-8 bg-white/10" />
                )}
              </div>
              <div className="space-y-1">
                {projectsExecutionTabs.map(renderNavButton)}
              </div>

              {/* Project Shortcuts within Projects & Execution */}
              {authStatus === AuthStatus.LOGGED_IN && (
                <div className="mt-3 pt-2 border-t border-white/5">
                  <div className={`px-4 flex items-center justify-between mb-2 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                    {!isCollapsed ? (
                      <>
                        <p className="text-[9px] md:text-[10px] font-bold uppercase tracking-widest text-white/30">Project Shortcuts</p>
                        <div className="flex items-center space-x-3">
                          <button 
                            onClick={() => onAddGroup()} 
                            className="text-brand-accent hover:scale-110 transition-transform"
                            title="New Project"
                            aria-label="Create New Project"
                          >
                            <i className="fa-solid fa-plus text-[8px] md:text-[10px]"></i>
                          </button>
                          <button 
                            onClick={() => setIsProjectsCollapsed(!isProjectsCollapsed)}
                            className="text-white/30 hover:text-white transition-colors"
                            aria-label={isProjectsCollapsed ? "Expand Project Shortcuts" : "Collapse Project Shortcuts"}
                          >
                            <i className={`fa-solid ${isProjectsCollapsed ? 'fa-plus' : 'fa-minus'} text-[8px] md:text-[10px]`}></i>
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="h-px w-6 bg-white/10" />
                    )}
                  </div>

                  {!isProjectsCollapsed && (
                    <div className="space-y-1 max-h-52 overflow-y-auto custom-scrollbar">
                      {[...groups].sort((a, b) => {
                        if (a === 'General') return -1;
                        if (b === 'General') return 1;
                        return a.localeCompare(b);
                      }).map(group => {
                        const project = projects.find(p => p.name === group);
                        const isOwner = userOrgRole === 'owner' || userOrgRole === 'org_admin' || project?.ownerEmail === userProfile?.email;
                        const member = project?.members?.find(m => m.email === userProfile?.email);
                        const isProjectAdmin = member?.role === 'admin' || member?.role === 'editor';
                        const isEditor = isOwner || isProjectAdmin;
                        const isDefault = project?.isDefault || group === 'General';
                        
                        const isCollaborationEnabled = usageStats.mode !== 'guest';
                        const canInvite = isCollaborationEnabled && (isOwner || isEditor) && userOrgRole !== 'viewer';
                        const canDelete = isOwner && !isDefault && userOrgRole !== 'viewer';

                        const isSelected =
                          !isSettingsOpen &&
                          !isInvalidRoute &&
                          currentTab === AppWorkflow.COLLABORATION_DASHBOARD &&
                          (selectedProjectId
                            ? (project && project.id === selectedProjectId) || (!project && group === 'General' && selectedProjectId === 'general')
                            : selectedGroupFilter === group);

                        return (
                          <div key={group} className="relative group">
                            {editingGroup === group ? (
                              <form onSubmit={handleRenameSubmit} className="px-2">
                                <input 
                                  autoFocus
                                  onBlur={() => setEditingGroup(null)}
                                  className="w-full bg-white/10 border border-brand-accent rounded-lg px-2 py-1.5 text-[12px] md:text-[13px] text-white outline-none shadow-md"
                                  value={renameValue}
                                  onChange={(e) => setRenameValue(e.target.value)}
                                />
                              </form>
                            ) : (
                              <div className="flex items-center group/item">
                                <button
                                  onClick={() => {
                                    const projId = project?.id || (group === 'General' ? 'general' : group);
                                    if (onSelectProject) {
                                      onSelectProject(projId, group);
                                    } else {
                                      onSelectGroup(group);
                                    }
                                    if (window.innerWidth < 1024) setIsOpen(false);
                                  }}
                                  className={`flex-1 flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-200 text-sm md:text-base font-medium tracking-wide ${isCollapsed ? 'justify-center' : ''} ${
                                    isSelected
                                      ? 'bg-brand-secondary text-white shadow-lg shadow-black/10'
                                      : 'hover:bg-brand-secondary text-white/70 hover:text-white'
                                  }`}
                                  aria-current={isSelected ? 'page' : undefined}
                                  title={isCollapsed ? group : ''}
                                >
                                  <i className="fa-solid fa-folder text-[10px] md:text-xs w-5 text-center opacity-60 shrink-0"></i>
                                  {!isCollapsed && (
                                    <span className="truncate flex-1 text-left flex items-center gap-2">
                                      {group}
                                      {isDefault && (
                                        <span className={`text-[7px] md:text-[8px] px-1.5 py-0.5 rounded-sm font-black uppercase tracking-[0.1em] border transition-colors ${
                                          isSelected 
                                            ? 'bg-white text-brand-secondary border-white' 
                                            : 'bg-slate-100 text-slate-500 border-slate-200'
                                        }`}>
                                          Default
                                        </span>
                                      )}
                                    </span>
                                  )}
                                </button>
                                
                                {!isDefault && !isCollapsed && (
                                  <div className="flex items-center pr-2 space-x-1 opacity-0 group-hover/item:opacity-100 transition-opacity">
                                    <button 
                                      onClick={(e) => { e.stopPropagation(); setProjectToManage(project || null); }}
                                      className="p-1.5 text-white/40 hover:text-brand-accent transition-colors"
                                      title="Collaboration & Invites"
                                    >
                                      <i className="fa-solid fa-user-group text-[10px]"></i>
                                    </button>
                                    {canDelete && (
                                      <button 
                                        onClick={(e) => { e.stopPropagation(); setShowDeleteConfirm(group); }}
                                        className="p-1.5 text-white/40 hover:text-red-400 transition-colors"
                                        title="Delete Project"
                                      >
                                        <i className="fa-solid fa-trash-can text-[10px]"></i>
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 4. Knowledge Archive */}
            <div>
              <div className={`px-4 flex items-center justify-between mb-1.5 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                {!isCollapsed ? (
                  <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-white/40">Knowledge Archive</p>
                ) : (
                  <div className="h-px w-8 bg-white/10" />
                )}
              </div>
              <div className="space-y-1">
                {knowledgeArchiveTabs.map(renderNavButton)}
              </div>
            </div>

            {/* Administration Section (Platform Admins Only) */}
            {adminTabs.length > 0 && (
              <div>
                <div className={`px-4 flex items-center justify-between mb-1.5 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                  {!isCollapsed ? (
                    <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-white/40">Administration</p>
                  ) : (
                    <div className="h-px w-8 bg-white/10" />
                  )}
                </div>
                <div className="space-y-1">
                  {adminTabs.map(renderNavButton)}
                </div>
              </div>
            )}
          </div>

          {/* 5. Organization & Settings (Secondary Lower Sidebar Section) */}
          {organizationTabs.length > 0 && (
            <div className="mt-5 pt-3 border-t border-white/10">
              <div className={`px-4 flex items-center justify-between mb-1.5 ${isCollapsed ? 'justify-center px-0' : ''}`}>
                {!isCollapsed ? (
                  <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-white/40">Organization & Settings</p>
                ) : (
                  <div className="h-px w-8 bg-white/10" />
                )}
              </div>
              <div className="space-y-1">
                {organizationTabs.map(renderNavButton)}
                {onOpenSettings && (
                  <button
                    onClick={() => {
                      onOpenSettings();
                      if (window.innerWidth < 1024) setIsOpen(false);
                    }}
                    aria-label="Open Profile Settings"
                    aria-current={isSettingsOpen ? 'page' : undefined}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-200 group text-sm md:text-base font-medium tracking-wide ${isCollapsed ? 'justify-center' : ''} ${
                      isSettingsOpen
                        ? 'bg-brand-secondary text-white shadow-lg shadow-black/10 font-bold'
                        : 'text-white/70 hover:text-white hover:bg-brand-secondary/60'
                    }`}
                    title={isCollapsed ? 'Profile Settings' : ''}
                  >
                    <i className={`fa-solid fa-user-gear w-5 text-center shrink-0 ${isSettingsOpen ? 'text-amber-400' : 'text-white/60 group-hover:text-white'}`}></i>
                    {!isCollapsed && <span className="truncate">Profile Settings</span>}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Usage Meter & Subscription */}
          <div className="mt-6 shrink-0">
            {!isCollapsed ? (
              <div className="p-5 rounded-[1.5rem] bg-white/10 border border-white/10 space-y-6">
                {isGuestMode && (
                  <div className="flex items-center space-x-2 px-4 py-2 bg-black/40 border border-white/5 rounded-xl">
                    <div className="w-1.5 h-1.5 bg-[#00D1FF] rounded-full shadow-[0_0_8px_rgba(0,209,255,0.6)]" />
                    <span className="text-[10px] font-black text-[#00D1FF] uppercase tracking-[0.2em]">Guest Mode</span>
                  </div>
                )}
                {/* Transcription Section */}
                <div className="space-y-3">
                  <div className="flex justify-between text-[10px] font-black uppercase tracking-[0.2em] text-white/40">
                    <span>Transcription</span>
                    <span className="text-yellow-400">
                      {Math.round(minutesUsage.monthlyPercentage)}% used
                    </span>
                  </div>

                  <div className="w-full h-2 bg-white/5 rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-yellow-400 transition-all duration-1000 ease-out shadow-[0_0_10px_rgba(250,204,21,0.4)]"
                      style={{ width: `${minutesUsage.monthlyPercentage}%` }}
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex justify-between items-center">
                      <div className="text-[11px] text-white/60 font-bold">
                        Monthly: {minutesUsage.monthlyUsed} / {minutesUsage.monthlyLimit} mins
                      </div>
                      {minutesUsage.isExceeded && (
                        <div className="text-[9px] text-yellow-400 font-bold animate-pulse">
                          Limit exceeded
                        </div>
                      )}
                    </div>
                    <div className="text-[10px] text-[#00D1FF] font-black uppercase tracking-wider">
                      Top-Up: {minutesUsage.topupBalance} mins
                    </div>
                  </div>

                  {minutesUsage.isExceeded && (
                    <div className="bg-red-500/10 border border-red-500/20 rounded-xl p-3 text-left space-y-1 mt-2 animate-in fade-in duration-300">
                      <p className="text-[10px] text-red-300 font-medium leading-relaxed font-sans">
                        You've exceeded your <span className="uppercase font-bold">{usageStats.plan}</span> Plan limit. Your usage will reset on <span className="font-bold">{formatRefreshDate(userProfile?.nextRefreshDate)}</span>, or you can upgrade at any time.
                      </p>
                    </div>
                  )}
                </div>

                {/* Thinking Engine Section */}
                <div className="space-y-3 pt-2 border-t border-white/5">
                  <div className="flex justify-between text-[10px] font-black uppercase tracking-[0.2em] text-white/40">
                    <span>AI Requests</span>
                    <span className="text-purple-400">
                      {isGuestMode ? (
                        "NOT AVAILABLE IN GUEST MODE"
                      ) : (
                        `${Math.round(thinkingUsageRes.monthlyPercentage)}% used`
                      )}
                    </span>
                  </div>

                  <div className="w-full h-2 bg-white/5 rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-purple-500 transition-all duration-1000 ease-out shadow-[0_0_10px_rgba(168,85,247,0.4)]"
                      style={{ width: `${thinkingUsageRes.monthlyPercentage}%` }}
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex justify-between items-center">
                      <div className="text-[11px] text-white/60 font-bold">
                        {!isGuestMode && (
                          `Monthly: ${thinkingUsageRes.monthlyUsed} / ${thinkingUsageRes.monthlyLimit === 'unlimited' ? '∞' : thinkingUsageRes.monthlyLimit}`
                        )}
                      </div>
                      {!isGuestMode && thinkingUsageRes.isExceeded && (
                        <div className="text-[9px] text-purple-400 font-bold animate-pulse">
                          Limit exceeded
                        </div>
                      )}
                    </div>
                    {!isGuestMode && (
                      <div className="text-[10px] text-[#00D1FF] font-black uppercase tracking-wider">
                        Top-Up: {thinkingUsageRes.topupBalance} AI Requests
                      </div>
                    )}
                  </div>
                </div>

                {/* Upgrade/Manage Subscription button */}
                <div className="pt-2 space-y-3">
                  <button 
                    onClick={onOpenUpgrade}
                    className="w-full p-2.5 rounded-lg bg-amber-400/20 border border-amber-400/40 text-center hover:bg-amber-400 transition-all group shadow-xs"
                  >
                    <p className="text-[10px] text-amber-300 group-hover:text-slate-900 font-black uppercase tracking-widest flex items-center justify-center gap-2 transition-colors">
                      {(() => {
                        const plan = (userProfile?.plan || 'free').toLowerCase();
                        if (plan === 'pro' || plan === 'team') {
                          return (
                            <>
                              <CreditCard size={12} className="text-amber-300 group-hover:text-slate-900 transition-colors" />
                              <span>Manage Plan</span>
                            </>
                          );
                        } else if (plan === 'enterprise') {
                          return (
                            <>
                              <Building2 size={12} className="text-amber-300 group-hover:text-slate-900 transition-colors" />
                              <span>Manage Enterprise</span>
                            </>
                          );
                        } else {
                          return (
                            <>
                              <Crown size={12} className="text-amber-300 group-hover:text-slate-900 transition-colors" />
                              <span>Upgrade</span>
                            </>
                          );
                        }
                      })()}
                    </p>
                  </button>
                  
                  <div className="pt-2 text-center text-[10px] text-white/30 font-bold uppercase tracking-widest leading-[1.4]">
                    <div className="opacity-50 text-[9px]">Refreshes On</div>
                    <div className="text-white/60 font-extrabold mt-0.5">
                      {formatRefreshDate(userProfile?.nextRefreshDate)}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex justify-center pb-2">
                <div className="w-10 h-10 rounded-full bg-white/10 text-white/40 flex items-center justify-center shadow-lg">
                  <i className="fa-solid fa-chart-pie text-sm"></i>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Project Deletion Modal */}
        {showDeleteConfirm && (
          <div className="fixed inset-0 bg-brand-primary/60 backdrop-blur-sm z-[250] flex items-center justify-center p-6">
            <div className="bg-white rounded-lg p-10 max-w-md w-full space-y-8 shadow-2xl animate-in zoom-in-95">
              <div className="text-center space-y-4">
                <div className="w-20 h-20 bg-red-50 rounded-full flex items-center justify-center mx-auto">
                  <i className="fa-solid fa-triangle-exclamation text-red-500 text-3xl"></i>
                </div>
                <h2 className="text-[26px] font-medium text-brand-primary tracking-[-0.01em] leading-tight">Delete Project</h2>
                <p className="text-slate-500 text-[16px] font-medium">How would you like to handle the assets within <span className="text-brand-primary font-bold">{showDeleteConfirm}</span>?</p>
              </div>

              <div className="space-y-3">
                <button 
                  onClick={() => { onDeleteGroup(showDeleteConfirm, false); setShowDeleteConfirm(null); }}
                  className="w-full flex items-center justify-between p-4 rounded-lg border-2 border-brand-divider/20 hover:border-brand-primary hover:bg-brand-primary/5 transition-all group"
                >
                  <div className="text-left">
                    <p className="font-bold text-slate-900 text-sm">Delete project only</p>
                    <p className="text-xs text-slate-500">Assets will be moved to <span className="font-bold">General</span></p>
                  </div>
                  <i className="fa-solid fa-arrow-right-to-bracket text-slate-300 group-hover:text-brand-primary"></i>
                </button>
                
                <button 
                  onClick={() => { onDeleteGroup(showDeleteConfirm, true); setShowDeleteConfirm(null); }}
                  className="w-full flex items-center justify-between p-4 rounded-lg border-2 border-red-100 hover:border-red-500 hover:bg-red-50 transition-all group"
                >
                  <div className="text-left">
                    <p className="font-bold text-red-600 text-sm">Delete project and assets</p>
                    <p className="text-xs text-red-400">All transcripts will be moved to trash</p>
                  </div>
                  <i className="fa-solid fa-trash-can text-red-200 group-hover:text-red-500"></i>
                </button>
              </div>
              
              <button 
                onClick={() => setShowDeleteConfirm(null)}
                className="w-full py-4 text-slate-400 font-semibold tracking-widest text-[11px] hover:text-slate-600 transition-colors"
              >
                CANCEL DELETION
              </button>
            </div>
          </div>
        )}

        {/* Collaboration Settings Modal */}
        {projectToManage && (
          <div className="fixed inset-0 bg-brand-primary/60 backdrop-blur-sm z-[250] flex items-center justify-center p-4 sm:p-6">
            <div 
              role="dialog"
              aria-modal="true"
              aria-labelledby="nav-collab-modal-title"
              className="bg-white rounded-2xl p-6 sm:p-7 max-w-md w-full max-h-[85vh] flex flex-col shadow-2xl animate-in zoom-in-95 border border-brand-divider/20"
            >
              <div className="flex items-start justify-between shrink-0 pb-4 border-b border-slate-100">
                <div className="space-y-1">
                  <h2 id="nav-collab-modal-title" className="text-xl sm:text-[22px] font-black text-brand-primary tracking-tight leading-tight uppercase">Project Collaboration</h2>
                  <p className="text-slate-500 text-[12px] font-bold leading-tight">
                    Manage access for <span className="text-brand-primary font-black uppercase">{projectToManage.name}</span>
                  </p>
                </div>
                <button 
                  onClick={() => setProjectToManage(null)} 
                  className="text-slate-400 hover:text-brand-primary transition-colors p-1"
                  aria-label="Close collaboration modal"
                >
                  <i className="fa-solid fa-xmark text-xl"></i>
                </button>
              </div>

              <div className="space-y-6 overflow-y-auto custom-scrollbar flex-1 py-4 pr-1">
                {/* Invite Section */}
                {(() => {
                  const isOwner = projectToManage.ownerEmail === userProfile?.email;
                  const member = projectToManage.members?.find(m => m.email === userProfile?.email);
                  const isEditor = member?.role === 'admin' || member?.role === 'editor';
                  const canInvite = isOwner || (usageStats.plan === 'enterprise' && isEditor);

                  if (!canInvite) {
                    return (
                      <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 text-center">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Read-only project view</p>
                      </div>
                    );
                  }

                  return (
                    <div className="space-y-3 text-left">
                      <label className="text-[10px] font-black text-slate-400 uppercase tracking-[0.15em]">Invite new member</label>
                      <div className="space-y-2.5">
                        <input 
                          type="email"
                          placeholder="colleague@company.com"
                          className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-[13px] font-medium outline-none focus:ring-2 focus:ring-brand-primary/30 transition-all placeholder:text-slate-400"
                          value={inviteEmail}
                          onChange={(e) => setInviteEmail(e.target.value)}
                        />
                        <div className="flex flex-col sm:flex-row gap-2">
                          <div className="relative flex-1">
                            <select 
                              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-[12px] font-black text-brand-primary outline-none focus:ring-2 focus:ring-brand-primary/30 transition-all appearance-none cursor-pointer uppercase tracking-widest"
                              value={inviteRole}
                              onChange={(e) => setInviteRole(e.target.value as CollaborationRole)}
                            >
                              <option value="viewer">Viewer</option>
                              <option value="commenter">Commenter</option>
                              <option value="admin">Project Admin</option>
                            </select>
                            <div className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-brand-primary opacity-50">
                              <i className="fa-solid fa-chevron-down text-[10px]"></i>
                            </div>
                          </div>
                          <button 
                            disabled={isInviting || !inviteEmail.trim()}
                            onClick={async () => {
                              if (inviteEmail.trim()) {
                                setIsInviting(true);
                                try {
                                  await onInviteToProject(projectToManage.name, inviteEmail.trim(), inviteRole);
                                  setInviteEmail('');
                                } finally {
                                  setIsInviting(false);
                                }
                              }
                            }}
                            className="bg-brand-primary text-slate-900 px-5 py-3 rounded-xl text-[11px] font-black uppercase tracking-[0.1em] hover:bg-blue-400 active:scale-95 transition-all shadow-md shadow-brand-primary/20 disabled:opacity-50 shrink-0"
                          >
                            {isInviting ? '...' : 'INVITE'}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Members List */}
                <div className="space-y-3 text-left">
                  <label className="text-[10px] font-black text-slate-400 uppercase tracking-[0.15em]">Team members</label>
                  <div className="space-y-2 max-h-56 overflow-y-auto custom-scrollbar pr-1">
                    <div className="flex items-center justify-between p-3 bg-slate-50 rounded-xl border border-slate-100">
                      <div className="flex items-center space-x-3 min-w-0">
                        <div className="w-9 h-9 bg-brand-primary text-slate-900 rounded-xl flex items-center justify-center text-[12px] font-black shadow-lg shadow-brand-primary/20 overflow-hidden shrink-0">
                          {projectToManage.ownerEmail === userProfile?.email && (userProfile?.photoURL || userProfile?.avatarUrl) ? (
                            <img 
                              src={userProfile.photoURL || userProfile.avatarUrl} 
                              alt="Owner" 
                              className="w-full h-full object-cover"
                              referrerPolicy="no-referrer"
                            />
                          ) : (
                            <span>{(projectToManage.ownerEmail?.charAt(0) || 'U').toUpperCase()}</span>
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="text-[13px] font-black text-brand-primary leading-tight truncate">{projectToManage.ownerEmail === userProfile?.email ? 'You' : (projectToManage as any).ownerName || projectToManage.ownerEmail?.split('@')[0]}</p>
                          <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">Project Owner</p>
                        </div>
                      </div>
                    </div>

                    {loadingMembers ? (
                      <div className="flex justify-center py-4">
                        <div className="w-5 h-5 border-2 border-brand-primary border-t-transparent rounded-full animate-spin" />
                      </div>
                    ) : projectMembers.map((member, i) => (
                      <div key={i} className="flex items-center justify-between p-3 bg-white rounded-xl border border-slate-100">
                        <div className="flex items-center space-x-3 min-w-0">
                          <div className="w-9 h-9 bg-slate-100 text-slate-400 rounded-xl flex items-center justify-center text-[11px] font-black border border-slate-200 uppercase overflow-hidden shrink-0">
                            {member.photoURL || member.avatarUrl ? (
                              <img 
                                src={member.photoURL || member.avatarUrl} 
                                alt="Member" 
                                className="w-full h-full object-cover"
                                referrerPolicy="no-referrer"
                              />
                            ) : (
                              <span>{(member.displayName?.charAt(0) || member.email?.charAt(0) || 'U').toUpperCase()}</span>
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-[13px] font-black text-brand-primary leading-tight truncate">{member.email === userProfile?.email ? 'You' : (member as any).displayName || member.email?.split('@')[0]}</p>
                            <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">{member.role}</p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="pt-4 border-t border-slate-100 shrink-0">
                <button 
                  onClick={() => setProjectToManage(null)}
                  className="w-full py-3.5 bg-brand-primary text-slate-900 rounded-xl font-black tracking-[0.2em] text-[12px] shadow-2xl shadow-brand-primary/30 hover:bg-blue-400 active:scale-[0.98] transition-all uppercase"
                >
                  DONE
                </button>
              </div>
            </div>
          </div>
        )}
      </nav>
    </>
  );
};

export default Navigation;
