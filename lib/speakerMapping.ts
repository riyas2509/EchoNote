import type { SpeakerMapping, TranscriptSegment } from '../types';

export const MAX_SPEAKER_DISPLAY_NAME_LENGTH = 80;

const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function resolveSpeakerDisplayName(
  speakerMap?: SpeakerMapping | null,
  diarizationLabel?: string | null
): string {
  const rawLabel = typeof diarizationLabel === 'string' ? diarizationLabel.trim() : '';
  if (speakerMap && rawLabel && typeof speakerMap[rawLabel] === 'string') {
    const mapped = speakerMap[rawLabel].trim();
    if (mapped) return mapped;
  }
  return rawLabel || 'Speaker';
}

export function getRecordingDiarizationKeys(record: {
  transcript?: Array<Pick<TranscriptSegment, 'speaker'>>;
  speakers?: string[];
}): string[] {
  const keys = new Set<string>();
  if (Array.isArray(record.transcript)) {
    for (const seg of record.transcript) {
      if (typeof seg?.speaker === 'string' && seg.speaker.trim()) {
        keys.add(seg.speaker.trim());
      }
    }
  }
  if (Array.isArray(record.speakers)) {
    for (const sp of record.speakers) {
      if (typeof sp === 'string' && sp.trim()) {
        keys.add(sp.trim());
      }
    }
  }
  return Array.from(keys);
}

export class SpeakerValidationError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = 'INVALID_SPEAKER_UPDATE') {
    super(message);
    this.name = 'SpeakerValidationError';
    this.status = status;
    this.code = code;
  }
}

export function validateAndBuildSpeakerMapUpdate(params: {
  existingSpeakerMap?: SpeakerMapping | null;
  allowedKeys: string[];
  updates: unknown;
}): {
  nextSpeakerMap: SpeakerMapping;
  normalizedUpdates: SpeakerMapping;
} {
  const { existingSpeakerMap, allowedKeys, updates } = params;

  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new SpeakerValidationError('speakerMap must be a non-empty object mapping diarization labels to display names.');
  }

  const entries = Object.entries(updates as Record<string, unknown>);
  if (entries.length === 0) {
    throw new SpeakerValidationError('At least one speaker mapping update is required.');
  }

  const allowedSet = new Set(allowedKeys);
  const normalizedUpdates: SpeakerMapping = {};

  for (const [key, rawValue] of entries) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new SpeakerValidationError(`Invalid speaker key: ${key}`);
    }
    if (!allowedSet.has(key)) {
      throw new SpeakerValidationError(`Speaker diarization key "${key}" does not exist in this recording.`);
    }
    if (typeof rawValue !== 'string') {
      throw new SpeakerValidationError(`Display name for "${key}" must be a string.`);
    }
    if (CONTROL_CHARS_RE.test(rawValue)) {
      throw new SpeakerValidationError(`Display name for "${key}" contains invalid control characters.`);
    }
    const trimmed = rawValue.trim();
    if (!trimmed) {
      throw new SpeakerValidationError(`Display name for "${key}" cannot be empty.`);
    }
    if (trimmed.length > MAX_SPEAKER_DISPLAY_NAME_LENGTH) {
      throw new SpeakerValidationError(
        `Display name for "${key}" exceeds maximum length of ${MAX_SPEAKER_DISPLAY_NAME_LENGTH} characters.`
      );
    }
    normalizedUpdates[key] = trimmed;
  }

  const nextSpeakerMap: SpeakerMapping = {};
  if (existingSpeakerMap && typeof existingSpeakerMap === 'object') {
    for (const [k, v] of Object.entries(existingSpeakerMap)) {
      if (!FORBIDDEN_KEYS.has(k) && typeof v === 'string' && v.trim()) {
        nextSpeakerMap[k] = v.trim();
      }
    }
  }
  for (const [k, v] of Object.entries(normalizedUpdates)) {
    nextSpeakerMap[k] = v;
  }

  // Enforce uniqueness of effective display names across distinct diarization keys in this recording
  const seenNames = new Map<string, string>();
  const keysToCheck = new Set([...allowedKeys, ...Object.keys(nextSpeakerMap)]);
  for (const key of keysToCheck) {
    const effectiveName = (nextSpeakerMap[key] || key).trim();
    const canonical = effectiveName.toLowerCase();
    const existingOwner = seenNames.get(canonical);
    if (existingOwner && existingOwner !== key) {
      throw new SpeakerValidationError(
        `Duplicate speaker display name "${effectiveName}" is already assigned to "${existingOwner}" in this recording.`,
        409,
        'DUPLICATE_SPEAKER_NAME'
      );
    }
    seenNames.set(canonical, key);
  }

  return { nextSpeakerMap, normalizedUpdates };
}

