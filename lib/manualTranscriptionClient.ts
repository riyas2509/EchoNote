/**
 * Pure client-side request-building and persisted-recording resolution helpers
 * for manual transcription (`POST /api/ai/transcribe-audio`).
 */

export interface TranscribeAudioOptions {
  recordingId?: string;
  projectId?: string;
}

export function resolvePersistedRecordingContext(params: {
  isAuthenticated: boolean;
  isGuest: boolean;
  userId?: string | null;
  candidateRecordId?: string | null;
  persistedRecords?: Array<{ id: string; userId?: string; projectId?: string }>;
}): TranscribeAudioOptions | undefined {
  const { isAuthenticated, isGuest, userId, candidateRecordId, persistedRecords } = params;
  if (!isAuthenticated || isGuest) return undefined;
  if (typeof userId !== 'string' || userId.trim().length === 0) {
    return undefined;
  }
  if (typeof candidateRecordId !== 'string' || candidateRecordId.trim().length === 0) {
    return undefined;
  }
  const authenticatedUserId = userId.trim();
  const trimmedId = candidateRecordId.trim();
  const match = (persistedRecords || []).find((r) => r && r.id === trimmedId);
  if (!match) return undefined;
  if (typeof match.userId !== 'string' || match.userId.trim().length === 0) {
    return undefined;
  }
  if (match.userId.trim() !== authenticatedUserId) {
    return undefined;
  }
  return {
    recordingId: match.id,
    ...(match.projectId && match.projectId !== 'general' ? { projectId: match.projectId } : {}),
  };
}

export function buildTranscribeAudioRequestPayload(params: {
  base64Data: string;
  mimeType: string;
  targetLanguage: 'original' | 'english';
  fileName?: string;
  allowDuplicate?: boolean;
  isGuest: boolean;
  options?: TranscribeAudioOptions;
}): Record<string, unknown> {
  const { base64Data, mimeType, targetLanguage, fileName, allowDuplicate, isGuest, options } = params;
  const payload: Record<string, unknown> = {
    base64Data,
    mimeType,
    targetLanguage,
    fileName,
    allowDuplicate: Boolean(allowDuplicate),
  };
  if (!isGuest && typeof options?.recordingId === 'string' && options.recordingId.trim().length > 0) {
    payload.recordingId = options.recordingId.trim();
  }
  if (!isGuest && typeof options?.projectId === 'string' && options.projectId.trim().length > 0) {
    payload.projectId = options.projectId.trim();
  }
  return payload;
}
