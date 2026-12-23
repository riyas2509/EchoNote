import { apiFetch, safeApiJson } from '../lib/apiClient';

export interface AuditLog {
  id: string;
  action: string;
  actor: string;
  project: string;
  organization: string;
  ip: string;
  details: string;
  timestamp: string;
}

/**
 * Logs a significant administrative or operational action under the corporate organization profile
 * through the authenticated backend audit endpoint.
 */
export async function logAction(orgId: string, payload: {
  action: string;
  actor: string;
  project?: string;
  organizationName?: string;
  ip?: string;
  details: string;
}): Promise<void> {
  if (!orgId) return;

  const res = await apiFetch(`/api/organizations/${encodeURIComponent(orgId)}/audit-logs`, {
    method: 'POST',
    body: JSON.stringify({
      action: payload.action,
      project: payload.project || 'Global',
      organizationName: payload.organizationName || orgId,
      details: payload.details
    })
  });

  await safeApiJson<{ success: boolean; auditLog?: AuditLog }>(res);
}
