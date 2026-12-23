import React, { useState, useEffect } from 'react';
import { Project } from '../types';
import { validateProjectScheduleDates } from '../lib/projectScheduling';

export interface CreateProjectFormValues {
  name: string;
  startDate?: string;
  endDate?: string;
}

interface CreateProjectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (values: CreateProjectFormValues) => Promise<string | null>;
  organizationName?: string | null;
  organizationId?: string | null;
  existingProjects?: Project[];
  onSelectExistingProject?: (project: Project) => void;
}

/**
 * Standard & Organization Project Creation Modal with optional scheduling dates.
 */
export const CreateProjectModal: React.FC<CreateProjectModalProps> = ({
  isOpen,
  onClose,
  onSubmit,
  organizationName,
  organizationId = null,
  existingProjects = [],
  onSelectExistingProject
}) => {
  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [duplicateProject, setDuplicateProject] = useState<Project | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setName('');
      setStartDate('');
      setEndDate('');
      setError(null);
      setDuplicateProject(null);
      setIsSubmitting(false);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const findDuplicate = (trimmedName: string): Project | null => {
    const targetOrgId = organizationId || null;
    return (
      existingProjects.find(
        (p) =>
          p.name.toLowerCase() === trimmedName.toLowerCase() &&
          (p.organizationId || null) === targetOrgId
      ) || null
    );
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || isSubmitting) return;

    const existing = findDuplicate(trimmedName);
    if (existing) {
      setDuplicateProject(existing);
      setError(
        `A project named "${existing.name}" already exists in this workspace. Choose a different name or open the existing project.`
      );
      return;
    }

    const scheduleCheck = validateProjectScheduleDates({
      startDate: startDate ? startDate : undefined,
      endDate: endDate ? endDate : undefined
    });

    if (!scheduleCheck.valid) {
      setDuplicateProject(null);
      setError(scheduleCheck.error || 'Invalid project schedule dates.');
      return;
    }

    setError(null);
    setDuplicateProject(null);
    setIsSubmitting(true);
    try {
      const createdId = await onSubmit({
        name: trimmedName,
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {})
      });
      if (typeof createdId !== 'string' || !createdId.trim()) {
        return;
      }
      setName('');
      setStartDate('');
      setEndDate('');
      setDuplicateProject(null);
      onClose();
    } catch (err: any) {
      if (err?.existingProject) {
        setDuplicateProject(err.existingProject);
      }
      setError(err?.message || 'Failed to create project.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-brand-primary/60 backdrop-blur-sm z-[300] flex items-center justify-center p-6"
      data-testid="create-project-modal"
    >
      <form
        onSubmit={handleSubmit}
        className="bg-white rounded-xl p-8 max-w-md w-full space-y-6 shadow-2xl animate-in zoom-in-95"
      >
        <div className="space-y-2">
          <h2 className="text-brand-primary text-2xl font-semibold">Create New Project</h2>
          <p className="text-slate-500 text-sm">
            {organizationName
              ? `Organize your assets into a new workspace in ${organizationName}.`
              : 'Organize your assets into a new workspace.'}
          </p>
        </div>

        <div className="space-y-4">
          <div>
            <label
              htmlFor="create-project-name"
              className="block text-xs font-medium text-slate-500 uppercase tracking-widest mb-2"
            >
              Project Name
            </label>
            <input
              id="create-project-name"
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
                if (duplicateProject) setDuplicateProject(null);
              }}
              placeholder="e.g. Marketing Q2, Personal Notes..."
              className="w-full px-4 py-3 rounded-lg bg-slate-50 border border-slate-200 focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary focus:outline-none transition-all"
              autoFocus
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="create-project-start-date"
                className="block text-xs font-medium text-slate-500 uppercase tracking-widest mb-2"
              >
                Start Date <span className="text-slate-400 normal-case font-normal">(Optional)</span>
              </label>
              <input
                id="create-project-start-date"
                aria-label="Project Start Date"
                type="date"
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-sm text-slate-800 focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary focus:outline-none transition-all"
              />
            </div>
            <div>
              <label
                htmlFor="create-project-end-date"
                className="block text-xs font-medium text-slate-500 uppercase tracking-widest mb-2"
              >
                End Date <span className="text-slate-400 normal-case font-normal">(Optional)</span>
              </label>
              <input
                id="create-project-end-date"
                aria-label="Project End Date"
                type="date"
                value={endDate}
                onChange={(e) => {
                  setEndDate(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-sm text-slate-800 focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary focus:outline-none transition-all"
              />
            </div>
          </div>

          {error && (
            <div
              role="alert"
              data-testid="create-project-error"
              className="text-xs font-medium text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 space-y-2"
            >
              <p>{error}</p>
              {duplicateProject && onSelectExistingProject && (
                <button
                  type="button"
                  data-testid="btn-open-existing-project"
                  onClick={() => {
                    onSelectExistingProject(duplicateProject);
                    onClose();
                  }}
                  className="inline-flex items-center px-2.5 py-1 rounded-md bg-white border border-rose-300 text-rose-700 hover:bg-rose-100 font-semibold transition-colors"
                >
                  Open Existing Project ({duplicateProject.name})
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="flex-1 py-3 text-sm font-medium text-slate-500 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!name.trim() || isSubmitting}
            data-testid="btn-submit-create-project"
            className="flex-1 py-3 bg-brand-primary text-white rounded-lg font-medium text-sm disabled:opacity-50 transition-all shadow-lg active:scale-[0.98]"
          >
            {isSubmitting ? 'Creating...' : 'Create Project'}
          </button>
        </div>
      </form>
    </div>
  );
};
