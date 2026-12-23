/**
 * components/GoogleDriveCallbackView.tsx
 *
 * Dedicated OAuth callback receiver for Google Drive integration.
 * Mounted at: /app/integrations/google-drive/callback
 *
 * Security & Reliability Requirements:
 *  1. Extracts code, state, and error from URL search parameters on mount.
 *  2. Strips sensitive OAuth parameters from the address bar immediately.
 *  3. Handles Google cancellation/denial without triggering backend exchange.
 *  4. Validates parameters before attempting exchange.
 *  5. Awaits Firebase authentication readiness via useFirebase().
 *  6. Redirects unauthenticated visitors to /auth without leaking OAuth parameters.
 *  7. Uses a ref-based execution guard to prevent duplicate submission under React StrictMode.
 *  8. Single-use backend state tokens: duplicate requests are strictly blocked.
 *  9. Enforces open-redirect protection on post-callback return URLs.
 * 10. Avoids logging sensitive codes, state tokens, or credentials.
 */

import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useFirebase } from './FirebaseProvider';
import { exchangeCallback, GoogleDriveCallbackResponse } from '../services/googleDriveClient';
import {
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Loader2,
  ArrowRight,
  RefreshCw,
  HardDrive,
  ShieldAlert,
} from 'lucide-react';

export type CallbackViewStatus =
  | 'initializing'
  | 'exchanging'
  | 'success'
  | 'google_canceled'
  | 'missing_parameters'
  | 'error';

/**
 * Validates that a return URL is an internal, safe relative application path.
 * Disallows protocol-relative URLs (//), backslashes (\), external schemes, or control characters.
 */
export function isSafeInternalReturnUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2048 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return false;
  }
  // Disallow scheme indicators or control characters
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || /[\x00-\x1F\x7F]/.test(trimmed)) {
    return false;
  }
  return true;
}

export const GoogleDriveCallbackView: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, isAuthReady } = useFirebase();

  // Snapshot initial search params on first render
  const initialParamsRef = useRef<{
    code: string | null;
    state: string | null;
    error: string | null;
    errorDescription: string | null;
  } | null>(null);

  if (initialParamsRef.current === null) {
    const searchParams = new URLSearchParams(location.search);
    initialParamsRef.current = {
      code: searchParams.get('code'),
      state: searchParams.get('state'),
      error: searchParams.get('error'),
      errorDescription: searchParams.get('error_description'),
    };

    // Strip OAuth parameters from the address bar immediately while preserving history state
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }

  const { code, state, error, errorDescription } = initialParamsRef.current;

  const [status, setStatus] = useState<CallbackViewStatus>(() => {
    if (error) return 'google_canceled';
    if (!code || !state) return 'missing_parameters';
    return 'initializing';
  });

  const [errorMessage, setErrorMessage] = useState<string | null>(() => {
    if (error) {
      return errorDescription
        ? `Google authorization error: ${errorDescription} (${error})`
        : `Google authorization was canceled or denied (${error}).`;
    }
    if (!code || !state) {
      return 'Missing required OAuth authorization code or state token in callback URL.';
    }
    return null;
  });

  const [errorCode, setErrorCode] = useState<string | null>(error || null);
  const [callbackData, setCallbackData] = useState<GoogleDriveCallbackResponse | null>(null);
  const [destinationUrl, setDestinationUrl] = useState<string>('/app');

  // Ref-based guard to ensure exchangeCallback runs strictly once across StrictMode remounts
  const hasExecutedRef = useRef(false);

  useEffect(() => {
    // 1. If Google canceled or parameters are missing, do not attempt exchange
    if (error || !code || !state) {
      return;
    }

    // 2. Wait for Firebase authentication readiness
    if (!isAuthReady) {
      return;
    }

    // 3. If auth is ready but no user is logged in, redirect to auth without exposing OAuth parameters
    if (!user) {
      navigate('/auth', { replace: true });
      return;
    }

    // 4. Prevent duplicate execution under React StrictMode
    if (hasExecutedRef.current) {
      return;
    }
    hasExecutedRef.current = true;

    // 5. Execute code and state exchange with backend
    setStatus('exchanging');

    exchangeCallback(code, state)
      .then((res) => {
        if (res.ok && res.data?.success) {
          setCallbackData(res.data);
          setStatus('success');

          // Validate internal return destination if provided by backend
          const safeReturn = isSafeInternalReturnUrl(res.data.returnUrl)
            ? res.data.returnUrl!
            : '/app';
          setDestinationUrl(safeReturn);
        } else {
          setStatus('error');
          setErrorCode(res.code || 'OAUTH_CALLBACK_FAILED');
          setErrorMessage(
            res.error ||
              'Failed to complete Google Drive connection. The authorization token cannot be reused.'
          );
        }
      })
      .catch((err) => {
        setStatus('error');
        setErrorCode('UNEXPECTED_ERROR');
        setErrorMessage(
          err?.message ||
            'An unexpected error occurred while completing Google Drive connection.'
        );
      });
  }, [code, state, error, isAuthReady, user, navigate]);

  const handleReturnToApp = () => {
    navigate(destinationUrl, { replace: true });
  };

  return (
    <div className="min-h-screen bg-brand-background flex flex-col justify-center items-center p-4 sm:p-6 lg:p-8">
      {/* EchoNote Header Branding */}
      <div className="flex items-center gap-3 mb-8">
        <img
          src="/Logo-2.png"
          alt="EchoNote"
          className="h-10 w-auto object-contain"
        />
        <span className="text-2xl font-bold text-[#1B2A4E] tracking-tight">
          EchoNote
        </span>
      </div>

      {/* Main Status Container */}
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-xl border border-slate-200/80 p-6 sm:p-8 space-y-6">
        {/* Loading / Initializing State */}
        {(status === 'initializing' || status === 'exchanging') && (
          <div className="flex flex-col items-center text-center space-y-4 py-6">
            <div className="w-16 h-16 rounded-full bg-indigo-50 flex items-center justify-center text-indigo-600 animate-spin">
              <Loader2 className="w-8 h-8" />
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-bold text-slate-900">
                {status === 'initializing'
                  ? 'Verifying Session'
                  : 'Connecting Google Drive'}
              </h1>
              <p className="text-sm text-slate-500 max-w-sm">
                {status === 'initializing'
                  ? 'Awaiting authenticated session readiness...'
                  : 'Exchanging authorization code and securing workspace credentials...'}
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-400 pt-2">
              <HardDrive className="w-4 h-4 text-indigo-500" />
              <span>Google Drive Folder Monitoring Integration</span>
            </div>
          </div>
        )}

        {/* Success State */}
        {status === 'success' && (
          <div className="flex flex-col items-center text-center space-y-4 py-4">
            <div className="w-16 h-16 rounded-full bg-emerald-50 flex items-center justify-center text-emerald-600">
              <CheckCircle2 className="w-9 h-9" />
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-bold text-slate-900">
                Google Drive Connected
              </h1>
              <p className="text-sm text-slate-600 max-w-sm">
                Your Google Drive account has been securely connected to EchoNote.
              </p>
            </div>

            {callbackData?.connectedAccountEmail && (
              <div className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-left space-y-1">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  Connected Account
                </span>
                <p className="text-sm font-medium text-slate-800 break-all">
                  {callbackData.connectedAccountEmail}
                </p>
              </div>
            )}

            <button
              type="button"
              onClick={handleReturnToApp}
              className="w-full mt-4 flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-indigo-600 text-white font-semibold hover:bg-indigo-700 transition-colors shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
            >
              <span>Continue to Workspace</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Google Cancellation State */}
        {status === 'google_canceled' && (
          <div className="flex flex-col items-center text-center space-y-4 py-4">
            <div className="w-16 h-16 rounded-full bg-amber-50 flex items-center justify-center text-amber-600">
              <AlertTriangle className="w-9 h-9" />
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-bold text-slate-900">
                Google Authorization Canceled
              </h1>
              <p className="text-sm text-slate-600 max-w-sm">
                {errorMessage ||
                  'The Google authorization process was canceled or permission was denied.'}
              </p>
            </div>
            <p className="text-xs text-slate-400">
              No credentials were saved. You can restart the connection at any time from the Integrations tab.
            </p>
            <button
              type="button"
              onClick={handleReturnToApp}
              className="w-full mt-4 flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-slate-900 text-white font-semibold hover:bg-slate-800 transition-colors shadow-sm"
            >
              <span>Return to Workspace</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Missing Parameters State */}
        {status === 'missing_parameters' && (
          <div className="flex flex-col items-center text-center space-y-4 py-4">
            <div className="w-16 h-16 rounded-full bg-rose-50 flex items-center justify-center text-rose-600">
              <ShieldAlert className="w-9 h-9" />
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-bold text-slate-900">
                Invalid Callback Request
              </h1>
              <p className="text-sm text-slate-600 max-w-sm">
                {errorMessage ||
                  'Missing required authorization code or state token in the callback URL.'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleReturnToApp}
              className="w-full mt-4 flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-slate-900 text-white font-semibold hover:bg-slate-800 transition-colors shadow-sm"
            >
              <span>Return to Workspace</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Backend Exchange Error State */}
        {status === 'error' && (
          <div className="flex flex-col items-center text-center space-y-4 py-4">
            <div className="w-16 h-16 rounded-full bg-rose-50 flex items-center justify-center text-rose-600">
              <XCircle className="w-9 h-9" />
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-bold text-slate-900">
                Connection Failed
              </h1>
              <p className="text-sm text-slate-600 max-w-sm">
                {errorMessage || 'Unable to complete Google Drive connection.'}
              </p>
            </div>

            {errorCode && (
              <div className="inline-block px-3 py-1 rounded-full bg-rose-100/60 text-rose-700 text-xs font-mono font-medium">
                {errorCode}
              </div>
            )}

            <div className="w-full bg-amber-50/70 border border-amber-200/60 rounded-xl p-3 text-left text-xs text-amber-800 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Single-Use Authorization State</span>
              </div>
              <p>
                OAuth state tokens can only be consumed once. To try again, please restart the connection from your workspace Integrations settings.
              </p>
            </div>

            <button
              type="button"
              onClick={handleReturnToApp}
              className="w-full mt-4 flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-slate-900 text-white font-semibold hover:bg-slate-800 transition-colors shadow-sm"
            >
              <span>Return to Workspace</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
