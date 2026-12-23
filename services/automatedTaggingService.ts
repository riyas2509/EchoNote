import { detectAndAssignTeamMentions } from './geminiService';
import { ProjectTask, ProjectMember, AutomatedTaggingDetection, AutomatedTaggingResult } from '../types';
import { isActiveTask } from '../lib/executionMetrics';

export interface RunAutomatedTaggingOptions {
  transcript: any;
  projectId?: string;
  recordingId?: string;
  members: ProjectMember[];
  tasks: ProjectTask[];
  currentUser?: {
    uid?: string;
    email?: string;
    displayName?: string;
  };
  autoApply?: boolean;
  autoCreateTasks?: boolean;
}

export const runAutomatedTaggingService = async (
  options: RunAutomatedTaggingOptions
): Promise<AutomatedTaggingResult> => {
  const {
    transcript,
    projectId,
    recordingId,
    members,
    tasks,
    currentUser,
    autoApply = false,
    autoCreateTasks = false
  } = options;

  if (!transcript || (Array.isArray(transcript) && transcript.length === 0)) {
    throw new Error('No transcript provided to analyze for team member mentions.');
  }

  // Map known members for backend payload
  const teamMembersPayload = members.map(m => ({
    name: m.displayName || (m as any).name || m.email.split('@')[0],
    email: m.email.toLowerCase(),
    role: m.role || 'member',
    uid: m.uid || (m as any).userId || ''
  }));

  // Map active existing tasks for backend payload (exclude fulfilled completed & terminal tasks)
  const tasksPayload = tasks.filter(isActiveTask).map(t => ({
    id: t.id,
    title: t.title,
    description: t.description || '',
    assigneeEmail: (t.assigneeEmail || '').toLowerCase(),
    assigneeName: t.assigneeName || '',
    status: t.status,
    dueDate: t.dueDate || ''
  }));

  try {
    // 1. Call Gemini-powered backend service
    const apiResult = await detectAndAssignTeamMentions({
      transcript,
      recordingId,
      projectId,
      teamMembers: teamMembersPayload,
      tasks: tasksPayload,
      autoApply,
      autoCreateTasks
    });

    const detections: AutomatedTaggingDetection[] = apiResult.detections || [];
    const updatedTasksCount = apiResult.updatedTasksCount || 0;
    const updatedTaskIds = [...(apiResult.updatedTaskIds || [])];
    const createdTasksCount = apiResult.createdTasksCount || 0;
    const createdTaskIds = [...(apiResult.createdTaskIds || [])];

    return {
      success: Boolean(apiResult.success ?? true),
      detections,
      updatedTasksCount,
      createdTasksCount,
      updatedTaskIds,
      createdTaskIds,
      failedCount: apiResult.failedCount || 0,
      failedItems: apiResult.failedItems || [],
      message: apiResult.message || `Assigned ${updatedTasksCount} task(s) based on transcript mentions.`
    };
  } catch (err: any) {
    console.error('[automatedTaggingService] Error executing automated tagging:', err);
    throw err;
  }
};
