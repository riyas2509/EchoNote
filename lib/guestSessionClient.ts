/**
 * lib/guestSessionClient.ts
 *
 * Client-side helper to obtain, cache, and clear the server-signed guest session
 * token (`x-guest-token`) for Guest Sandbox transcription.
 */

import { auth } from '../firebase';
import { apiFetch } from './apiClient';

const GUEST_TOKEN_STORAGE_KEY = 'echonote_guest_token';

export function isGuestTranscriptionSession(): boolean {
  if (auth?.currentUser) return false;
  if (typeof localStorage === 'undefined') return false;
  return localStorage.getItem('guest') === 'true';
}

export function getStoredGuestSessionToken(): string | null {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const s = sessionStorage.getItem(GUEST_TOKEN_STORAGE_KEY);
      if (s) return s;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(GUEST_TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

export function storeGuestSessionToken(token: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(GUEST_TOKEN_STORAGE_KEY, token);
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(GUEST_TOKEN_STORAGE_KEY, token);
    }
  } catch {
    // ignore storage access errors
  }
}

export function clearGuestSessionToken(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(GUEST_TOKEN_STORAGE_KEY);
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(GUEST_TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage access errors
  }
}

export async function ensureGuestSessionToken(): Promise<string> {
  const existing = getStoredGuestSessionToken();
  if (existing) return existing;

  const response = await apiFetch('/api/guest/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(
      errData.message || errData.error || 'Unable to initialize guest transcription session.'
    );
  }

  const data = await response.json();
  if (!data?.guestToken || typeof data.guestToken !== 'string') {
    throw new Error('Guest session response did not include a valid token.');
  }

  storeGuestSessionToken(data.guestToken);
  return data.guestToken;
}
