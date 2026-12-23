import { auth } from '../firebase';

/**
 * Validates an explicit API URL string, strictly checking:
 * 1. Valid absolute URL format (parsed via standard URL constructor).
 * 2. Supported protocols (strictly https: for remote backends; http: only permitted for localhost/127.0.0.1).
 * 3. Disallows embedded credentials (username/password).
 * 4. Disallows query parameters or URL fragments/hashes.
 * 5. Disallows unapproved custom ports (only default 443/empty for remote https; dev ports for localhost).
 * 6. Validates the parsed hostname using exact allowlists (no substring or query/path matching).
 * 7. Enforces strict environment boundaries (staging frontend cannot target prod backend; prod frontend cannot target staging backend).
 * 8. Prevents untrusted frontend hosts from routing to Cloud Run backends.
 * 9. Returns clean base URL without trailing slashes, or empty string for Cloud Run same-origin.
 */
export function validateAndResolveApiUrl(
  trimmed: string,
  frontendHost: string,
  frontendOrigin: string
): string {
  // Check for malformed absolute URL before parsing
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`EchoNote API Configuration Error: Malformed API URL "${trimmed}".`);
  }

  // 1. Validate credentials: reject URLs containing username or password
  if (parsed.username || parsed.password) {
    throw new Error('EchoNote API Configuration Error: API URL cannot contain credentials.');
  }

  // 2. Disallow query parameters or URL hash fragments
  if (parsed.search || parsed.hash) {
    throw new Error('EchoNote API Configuration Error: API URL cannot contain query parameters or fragments.');
  }

  const apiHost = normalizeHostname(parsed.hostname);
  const isApiDevHost = apiHost === 'localhost' || apiHost === '127.0.0.1';

  // 3. Protocol validation: must be https: for remote hosts; http: only allowed for localhost development
  if (isApiDevHost) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`EchoNote API Configuration Error: Unsupported protocol "${parsed.protocol}".`);
    }
  } else {
    if (parsed.protocol !== 'https:') {
      throw new Error(`EchoNote API Configuration Error: Insecure or unsupported protocol "${parsed.protocol}". Only HTTPS is allowed for remote backends.`);
    }
  }

  // 4. Port validation: remote HTTPS backends must use default port 443 (or empty)
  if (!isApiDevHost && parsed.port && parsed.port !== '443') {
    throw new Error(`EchoNote API Configuration Error: Unapproved port "${parsed.port}" in API URL.`);
  }

  // 5. Same-origin detection:
  // If API destination matches frontend origin, handle rerouting or relative routing
  const cleanBase = trimmed.replace(/\/+$/, '');
  if (frontendOrigin) {
    const cleanOrigin = parsed.origin.toLowerCase();
    const windowOrigin = frontendOrigin.trim().toLowerCase().replace(/\/+$/, '');
    if (cleanOrigin === windowOrigin) {
      if (isApprovedStagingCloudRunHost(frontendHost) || isApprovedProductionCloudRunHost(frontendHost)) {
        return '';
      }
      if (APPROVED_PRODUCTION_HOSTS.includes(frontendHost)) {
        console.warn(
          "⚠️ [EchoNote Config] VITE_API_URL points to the frontend origin. " +
          "Automatically rerouting API requests to the approved production Cloud Run backend."
        );
        return CLOUD_RUN_PRODUCTION_BACKEND;
      }
      if (APPROVED_STAGING_HOSTS.includes(frontendHost)) {
        console.warn(
          "⚠️ [EchoNote Config] VITE_API_URL points to the frontend origin. " +
          "Automatically rerouting API requests to the approved staging Cloud Run backend."
        );
        return CLOUD_RUN_STAGING_BACKEND;
      }
      // Untrusted frontend host pointing at frontend origin: FAIL CLOSED!
      throw new Error(
        `EchoNote API Configuration Error: Untrusted frontend host "${frontendHost}". Cannot safely resolve Cloud Run backend.`
      );
    }
  }

  // 6. Hostname allowlist & environment boundary checks
  const isFrontendProd = isApprovedProductionHost(frontendHost);
  const isFrontendStaging = isApprovedStagingHost(frontendHost);
  const isFrontendDev = frontendHost === 'localhost' || frontendHost === '127.0.0.1';

  const isApiTargetProd = isApprovedProductionHost(apiHost);
  const isApiTargetStaging = isApprovedStagingHost(apiHost);

  // Untrusted frontend hosts cannot route to Cloud Run backends
  if (!isFrontendProd && !isFrontendStaging && !isFrontendDev && (isApiTargetProd || isApiTargetStaging)) {
    throw new Error(`EchoNote API Configuration Error: Untrusted host "${frontendHost}" cannot route to Cloud Run backend.`);
  }

  // Remote API destination must be an approved host (staging, production, or localhost)
  if (!isApiTargetProd && !isApiTargetStaging && !isApiDevHost) {
    throw new Error(`EchoNote API Configuration Error: Untrusted API destination host "${apiHost}".`);
  }

  // Untrusted frontend hosts cannot route to any approved backend
  if (!isFrontendProd && !isFrontendStaging && !isFrontendDev) {
    throw new Error(`EchoNote API Configuration Error: Untrusted host "${frontendHost}" cannot route to Cloud Run backend.`);
  }

  // Cross-environment boundary checks
  if (isFrontendProd && isApiTargetStaging) {
    throw new Error('EchoNote API Configuration Error: Production frontend host cannot target staging backend.');
  }
  if (isFrontendStaging && isApiTargetProd) {
    throw new Error('EchoNote API Configuration Error: Staging frontend host cannot target production backend.');
  }

  // 7. Path validation: permit only the root path ('/' or empty) for remote API base URLs
  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  if (!isApiDevHost && cleanPathname !== '') {
    throw new Error(`EchoNote API Configuration Error: Non-root path "${parsed.pathname}" is not permitted in API base URL.`);
  }

  // 8. If approved Cloud Run host targets its own service hostname, return "" for same-origin relative paths
  if (
    (isApprovedStagingCloudRunHost(frontendHost) && isApprovedStagingCloudRunHost(apiHost)) ||
    (isApprovedProductionCloudRunHost(frontendHost) && isApprovedProductionCloudRunHost(apiHost))
  ) {
    if (apiHost === frontendHost) {
      return '';
    }
  }

  return cleanBase;
}

export const APPROVED_PRODUCTION_HOSTS: readonly string[] = [
  'echonote-25.vercel.app',
  'echonote.vercel.app',
  'echotechai.in',
  'www.echotechai.in'
];

export const APPROVED_STAGING_HOSTS: readonly string[] = [
  'echonote-staging.vercel.app',
  'echonote-stage.vercel.app'
];

export const APPROVED_STAGING_CLOUD_RUN_SERVICES: readonly string[] = [
  'echonote-staging-3fgo4kkjgq-uw.a.run.app',
  'echonote-staging-113524085497.us-west1.run.app'
];

export const APPROVED_PRODUCTION_CLOUD_RUN_SERVICES: readonly string[] = [
  'echonote-zfo2izdqla-uw.a.run.app'
];

export const CLOUD_RUN_PRODUCTION_BACKEND = 'https://echonote-zfo2izdqla-uw.a.run.app';
export const CLOUD_RUN_STAGING_BACKEND = 'https://echonote-staging-3fgo4kkjgq-uw.a.run.app';

/**
 * Validates whether a revision tag conforms to Cloud Run DNS label requirements:
 * 1-63 chars, lowercase alphanumeric and hyphens, cannot start or end with a hyphen.
 */
export function isValidCloudRunRevisionTag(tag: string): boolean {
  if (!tag || tag.length > 63) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(tag);
}

/**
 * Checks whether a hostname matches an approved Cloud Run service hostname,
 * either exactly or with a valid optional revision tag prefix (<tag>---<service-host>).
 */
export function isApprovedCloudRunHost(hostname: string, approvedServices: readonly string[]): boolean {
  if (!hostname || typeof hostname !== 'string') return false;
  const rawClean = hostname.trim().replace(/:d+$/, '').replace(/\.+$/, '');
  const clean = normalizeHostname(hostname);
  if (!clean) return false;

  // 1. Direct match with exact service hostname
  if (approvedServices.includes(clean)) {
    return true;
  }

  // 2. Tagged revision match: <tag>---<service-host>
  const tripleDashIndex = rawClean.indexOf('---');
  if (tripleDashIndex === -1) {
    return false;
  }

  const tag = rawClean.substring(0, tripleDashIndex);
  const serviceHost = clean.substring(clean.indexOf('---') + 3);

  if (!isValidCloudRunRevisionTag(tag)) {
    return false;
  }

  return approvedServices.includes(serviceHost);
}

export function isApprovedStagingCloudRunHost(hostname: string): boolean {
  return isApprovedCloudRunHost(hostname, APPROVED_STAGING_CLOUD_RUN_SERVICES);
}

export function isApprovedProductionCloudRunHost(hostname: string): boolean {
  return isApprovedCloudRunHost(hostname, APPROVED_PRODUCTION_CLOUD_RUN_SERVICES);
}

export function isApprovedStagingHost(hostname: string): boolean {
  const clean = normalizeHostname(hostname);
  return APPROVED_STAGING_HOSTS.includes(clean) || isApprovedStagingCloudRunHost(clean);
}

export function isApprovedProductionHost(hostname: string): boolean {
  const clean = normalizeHostname(hostname);
  return APPROVED_PRODUCTION_HOSTS.includes(clean) || isApprovedProductionCloudRunHost(clean);
}

/**
 * Normalizes a hostname by trimming, lowercasing, stripping any port suffix,
 * and removing trailing FQDN dots to ensure exact domain comparison.
 */
export function normalizeHostname(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '') // Strip unexpected port suffix if passed in hostname
    .replace(/\.+$/, ''); // Strip trailing FQDN dot
}

/**
 * Returns the base API URL configured in the environment, or empty string for same-origin requests.
 * Safely trims and strips trailing slashes to prevent double slashes.
 * Implements strict, fail-closed environment routing.
 */
export function getApiBaseUrl(): string {
  const envUrl = (typeof import.meta !== 'undefined' && (import.meta as any)?.env)
    ? (import.meta as any).env.VITE_API_URL
    : (typeof process !== 'undefined' && process.env ? process.env.VITE_API_URL : undefined);

  if (typeof envUrl === 'string') {
    const trimmed = envUrl.trim();
    if (
      trimmed.length > 0 &&
      trimmed.toUpperCase() !== 'NA' &&
      trimmed.toLowerCase() !== 'undefined' &&
      trimmed.toLowerCase() !== 'null'
    ) {
      // In browser environment, strictly validate explicit API URL against active frontend host
      if (typeof window !== 'undefined' && window.location && window.location.hostname) {
        const frontendHost = normalizeHostname(window.location.hostname);
        const frontendOrigin = window.location.origin || '';
        return validateAndResolveApiUrl(trimmed, frontendHost, frontendOrigin);
      }

      // In Node.js / test environments without window.location, strip trailing slashes
      return trimmed.replace(/\/+$/, '');
    }
  }

  // Browser environment fallback when VITE_API_URL is unset or empty
  if (typeof window !== 'undefined' && window.location && window.location.hostname) {
    const hostname = normalizeHostname(window.location.hostname);

    // 1. Approved Cloud Run Hosts (Staging or Production) -> Same-origin relative URLs ("")
    // Ensures candidate revisions call their own backend directly rather than baseline.
    if (isApprovedStagingCloudRunHost(hostname) || isApprovedProductionCloudRunHost(hostname)) {
      return '';
    }

    // 2. Approved Production Vercel Hosts -> Production Cloud Run
    if (APPROVED_PRODUCTION_HOSTS.includes(hostname)) {
      return CLOUD_RUN_PRODUCTION_BACKEND;
    }

    // 3. Approved Staging Vercel Hosts -> Staging Cloud Run
    if (APPROVED_STAGING_HOSTS.includes(hostname)) {
      return CLOUD_RUN_STAGING_BACKEND;
    }

    // 4. Local Development Hosts -> Same-origin relative URLs forwarded by Vite dev proxy
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      return '';
    }

    // 5. Unknown Vercel preview hosts, forks, arbitrary domains -> FAIL CLOSED!
    throw new Error(
      `EchoNote API Configuration Error: Untrusted host "${hostname}". Unknown frontend host cannot resolve API backend.`
    );
  }

  // Node.js / test environments default to same-origin relative URLs
  return '';
}

export interface WebhookUrlResolution {
  url: string | null;
  status: 'resolved' | 'unavailable';
  reason?: string;
}

/**
 * Resolves the confirmed public Zoom webhook endpoint URL.
 * Safely fails closed if the host is untrusted, invalid, or cannot be determined.
 * Never falls back to window.location.origin after an untrusted host exception.
 */
export function resolveZoomWebhookUrl(options?: {
  hostname?: string;
  origin?: string;
  baseUrl?: string;
}): WebhookUrlResolution {
  try {
    // 1. If explicit baseUrl provided in options, validate and use it
    if (options?.baseUrl) {
      const trimmed = options.baseUrl.trim().replace(/\/+$/, '');
      if (trimmed && trimmed.startsWith('http')) {
        return { url: `${trimmed}/api/webhooks/zoom`, status: 'resolved' };
      }
    }

    // 2. Resolve active host parameters
    let apiBase = '';
    const hasWindow = typeof window !== 'undefined' && Boolean(window.location);
    const activeHostname = options?.hostname ?? (hasWindow ? window.location.hostname : '');
    const activeOrigin = options?.origin ?? (hasWindow ? window.location.origin : '');

    if (options?.hostname) {
      // Direct host parameter simulation (unit tests and custom invocation)
      const normHost = normalizeHostname(options.hostname);
      if (isApprovedStagingCloudRunHost(normHost) || isApprovedProductionCloudRunHost(normHost)) {
        apiBase = activeOrigin || `https://${normHost}`;
      } else if (APPROVED_PRODUCTION_HOSTS.includes(normHost)) {
        apiBase = CLOUD_RUN_PRODUCTION_BACKEND;
      } else if (APPROVED_STAGING_HOSTS.includes(normHost)) {
        apiBase = CLOUD_RUN_STAGING_BACKEND;
      } else if (normHost === 'localhost' || normHost === '127.0.0.1') {
        apiBase = activeOrigin || `http://${normHost}:3000`;
      } else {
        return {
          url: null,
          status: 'unavailable',
          reason: `Untrusted host "${normHost}" cannot resolve confirmed public webhook endpoint`
        };
      }
    } else {
      // Runtime browser/Node resolution via getApiBaseUrl()
      try {
        apiBase = getApiBaseUrl();
      } catch (err: any) {
        // Strict fail-closed: never fall back to window.location.origin after an untrusted host exception
        return {
          url: null,
          status: 'unavailable',
          reason: err?.message || 'Untrusted host environment'
        };
      }

      // If getApiBaseUrl returned empty string (same-origin Cloud Run or localhost), use activeOrigin
      if (!apiBase && hasWindow) {
        const normHost = normalizeHostname(window.location.hostname);
        if (normHost === 'localhost' || normHost === '127.0.0.1' || isApprovedStagingCloudRunHost(normHost) || isApprovedProductionCloudRunHost(normHost)) {
          apiBase = window.location.origin || '';
        }
      }
    }

    if (!apiBase || !apiBase.startsWith('http')) {
      return {
        url: null,
        status: 'unavailable',
        reason: 'Public API base URL cannot be determined'
      };
    }

    const cleanBase = apiBase.replace(/\/+$/, '');
    return {
      url: `${cleanBase}/api/webhooks/zoom`,
      status: 'resolved'
    };
  } catch (err: any) {
    return {
      url: null,
      status: 'unavailable',
      reason: err?.message || 'Resolution failed safely'
    };
  }
}

/**
 * Safely masks a Microsoft Teams incoming webhook URL by preserving only the domain
 * and top-level path prefix, while stripping and masking all query parameters, tokens,
 * and sensitive channel signature identifiers.
 */
export function maskHistoricalTeamsWebhookUrl(rawUrl: string | undefined | null): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    const host = parsed.host;
    const pathSegments = parsed.pathname.split('/').filter(Boolean);
    const firstSegment = pathSegments.length > 0 ? `/${pathSegments[0]}` : '';
    return `${parsed.protocol}//${host}${firstSegment}/••••••••••••••••`;
  } catch {
    return trimmed.slice(0, 15) + '••••••••••••••••';
  }
}

export interface MfaPolicyChallengeDetail {
  code: 'MFA_ENROLLMENT_REQUIRED' | 'MFA_REQUIRED';
  message: string;
  mfaRequirement: 'MFA_REQUIRED_ADMINS' | 'MFA_ENFORCED_ALL' | string;
  mfaEnrolled?: boolean;
  organizationId?: string;
  role?: string;
}

export function isMfaPolicyError(err: any): boolean {
  if (!err) return false;
  const code = err.code || err.data?.code;
  return code === 'MFA_ENROLLMENT_REQUIRED' || code === 'MFA_REQUIRED';
}

export interface ApiResponse<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
  code?: string;
}

/**
 * Robust response parser that safely reads the response text, distinguishes
 * successful/unsuccessful JSON, empty responses, and HTML/text fallbacks.
 * Prevents "Unexpected end of JSON input" errors.
 */
export async function parseApiResponse<T = any>(response: Response): Promise<ApiResponse<T>> {
  const status = response.status;
  const isOk = response.ok;

  let rawText = '';
  try {
    rawText = await response.text();
  } catch (err: any) {
    return {
      ok: false,
      status,
      data: null,
      error: `Network error reading response (HTTP ${status}): ${err?.message || 'Unknown read error'}`
    };
  }

  // Handle empty body (e.g. 204 or empty response)
  if (!rawText || rawText.trim().length === 0) {
    if (isOk) {
      return { ok: true, status, data: {} as T };
    }
    
    // Provide explicit, actionable diagnosis for HTTP 405 Method Not Allowed
    let errorDetail = `Server returned an empty error response (HTTP ${status})`;
    if (status === 405) {
      const hasApiUrl = Boolean(getApiBaseUrl());
      const isVercelHost = typeof window !== 'undefined' && window.location.hostname.endsWith('.vercel.app');
      errorDetail = `Server returned an empty error response (HTTP 405 Method Not Allowed). ${
        !hasApiUrl
          ? "The request was routed to the Vercel static frontend host because VITE_API_URL is not configured. Please set VITE_API_URL in your Vercel Project Settings to your Cloud Run backend URL and redeploy."
          : isVercelHost && getApiBaseUrl().includes('vercel.app')
          ? "VITE_API_URL is configured to the Vercel frontend host instead of the Cloud Run backend URL. Please point VITE_API_URL to your Cloud Run backend URL."
          : "The requested endpoint does not allow this HTTP method or was intercepted by a static web server."
      }`;
    }

    return {
      ok: false,
      status,
      data: null,
      error: errorDetail,
      code: status === 405 ? 'METHOD_NOT_ALLOWED' : undefined
    };
  }

  // Attempt JSON parsing
  try {
    const json = JSON.parse(rawText);
    const hasError = !isOk || Boolean(json.error) || json.success === false;
    const errorMsg = hasError
      ? (json.message || json.error || json.details || `Request failed with HTTP ${status}`)
      : undefined;

    return {
      ok: !hasError,
      status,
      data: json,
      error: errorMsg,
      code: json.code
    };
  } catch (parseErr) {
    // Non-JSON response (e.g., HTML fallback or plaintext error)
    if (status === 405) {
      const hasApiUrl = Boolean(getApiBaseUrl());
      const safeMsg = `Server returned HTTP 405 Method Not Allowed. ${
        !hasApiUrl
          ? "The request reached the Vercel static hosting layer because VITE_API_URL is not set. Please set VITE_API_URL to your Cloud Run backend URL in Vercel and redeploy."
          : "The static server rejected the request method. Check that VITE_API_URL points to the Cloud Run backend."
      }`;
      return {
        ok: false,
        status,
        data: null,
        error: safeMsg,
        code: "METHOD_NOT_ALLOWED"
      };
    }

    const isHtml = /<!DOCTYPE|<html/i.test(rawText);
    const preview = rawText.length > 150 ? rawText.slice(0, 150) + '...' : rawText;

    const safeMsg = isHtml
      ? `Server returned an HTML page (HTTP ${status}) instead of JSON. The backend service may be down, misconfigured, or unreachable at this route.`
      : `Server returned non-JSON response (HTTP ${status}): ${preview}`;

    return {
      ok: false,
      status,
      data: null,
      error: safeMsg
    };
  }
}

/**
 * Safely parses the response as JSON or throws a clean, descriptive Error with status & code.
 */
export async function safeApiJson<T = any>(response: Response): Promise<T> {
  const parsed = await parseApiResponse<T>(response);
  if (!parsed.ok || !parsed.data) {
    const err: any = new Error(parsed.error || `Request failed with HTTP ${parsed.status}`);
    err.status = parsed.status;
    err.code = parsed.code;
    err.data = parsed.data;
    throw err;
  }
  return parsed.data;
}

/**
 * Constructs a fully qualified or clean relative URL for an API endpoint.
 * Ensures consistent routing regardless of same-origin or multi-origin deployment.
 * Completely eliminates double slashes.
 */
export function getApiUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    try {
      const parsed = new URL(path);
      parsed.pathname = parsed.pathname.replace(/\/+/g, '/');
      return parsed.toString();
    } catch {
      return path;
    }
  }
  const cleanPath = '/' + path.replace(/^\/+/, '');
  const baseUrl = getApiBaseUrl();
  return baseUrl ? `${baseUrl}${cleanPath}` : cleanPath;
}

/**
 * Custom Error type representing network connectivity, offline state, or CORS issues.
 */
export class ApiNetworkError extends Error {
  public endpoint: string;
  public isNetworkError: boolean = true;
  public isCorsOrOffline: boolean;
  public safeMessage: string;

  constructor(endpoint: string, originalError: any) {
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const baseUrl = getApiBaseUrl();
    const safeEndpoint = endpoint.replace(/(\?|&)(token|key|secret|password)=[^&]*/gi, '');
    
    let message = isOffline
      ? `You appear to be offline. Unable to reach EchoNote server at ${safeEndpoint}.`
      : `Unable to reach EchoNote API at ${safeEndpoint}. Check API base URL (${baseUrl || 'same-origin'}), server status, or network connection.`;

    super(message);
    this.name = 'ApiNetworkError';
    this.endpoint = safeEndpoint;
    this.isCorsOrOffline = isOffline;
    this.safeMessage = message;
  }
}

/**
 * Performs a lightweight health check against the backend server.
 */
export async function checkApiHealth(): Promise<{ ok: boolean; status?: string; latencyMs?: number; error?: string }> {
  const start = Date.now();
  const url = getApiUrl('/api/health');
  try {
    const res = await fetch(url, { method: 'GET', cache: 'no-store' });
    const latencyMs = Date.now() - start;
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: true, status: data.status || 'ok', latencyMs };
    }
    return { ok: false, status: `HTTP_${res.status}`, latencyMs, error: `HTTP ${res.status}: ${res.statusText}` };
  } catch (err: any) {
    return { ok: false, latencyMs: Date.now() - start, error: err?.message || 'Network unreachable' };
  }
}

/**
 * Retrieves the current Firebase Auth ID Token for the logged-in user.
 * Returns null if the user is not authenticated.
 */
export async function getAuthToken(): Promise<string | null> {
  try {
    if (!auth) return null;

    // 1. If currentUser is already present, return token directly
    if (auth.currentUser) {
      return await auth.currentUser.getIdToken();
    }

    // 2. Wait for initial Firebase Auth state resolution if authStateReady is available
    if (typeof (auth as any).authStateReady === 'function') {
      try {
        await (auth as any).authStateReady();
      } catch (readyErr) {
        console.warn("authStateReady error:", readyErr);
      }
    }

    // 3. Fallback: If still null, wait briefly with onAuthStateChanged listener
    if (!auth.currentUser && typeof (auth as any).onAuthStateChanged === 'function') {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          unsubscribe();
          resolve();
        }, 1500);

        const unsubscribe = (auth as any).onAuthStateChanged(() => {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        });
      });
    }

    if (!auth.currentUser) return null;
    return await auth.currentUser.getIdToken();
  } catch (error) {
    console.warn("⚠️ Failed to retrieve auth token:", error);
    return null;
  }
}

/**
 * Returns common headers including Authorization: Bearer <token> if available.
 */
export async function getAuthHeaders(extraHeaders: Record<string, string> = {}): Promise<HeadersInit> {
  const token = await getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return headers;
}

/**
 * Safe frontend diagnostic helper that reports configuration status without leaking any secrets.
 */
export interface FrontendDiagnostic {
  apiBaseUrlConfigured: boolean;
  apiBaseUrlOrigin: string | null;
  firebaseConfigured: boolean;
  clientOrigin: string;
}

export function getFrontendDiagnostic(): FrontendDiagnostic {
  const baseUrl = getApiBaseUrl();
  let apiBaseUrlOrigin: string | null = null;
  if (baseUrl) {
    try {
      apiBaseUrlOrigin = new URL(baseUrl).origin;
    } catch {
      apiBaseUrlOrigin = baseUrl;
    }
  }

  const clientOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  return {
    apiBaseUrlConfigured: Boolean(baseUrl && baseUrl.length > 0),
    apiBaseUrlOrigin,
    firebaseConfigured: Boolean(auth && auth.app),
    clientOrigin
  };
}

if (typeof window !== 'undefined') {
  (window as any).__ECHONOTE_DIAGNOSTICS__ = getFrontendDiagnostic;
}

// In-memory single-use MFA Recovery Ticket for active recovery session (TTL 10 min)
let activeRecoveryTicket: string | null = null;

export function setRecoveryTicket(ticket: string | null): void {
  activeRecoveryTicket = ticket;
}

export function getRecoveryTicket(): string | null {
  return activeRecoveryTicket;
}

export function clearRecoveryTicket(): void {
  activeRecoveryTicket = null;
}

/* ==========================================================================
   AUTHENTICATION TOKEN REFRESH & SAFE RETRY (Phase 2, Step A.2)
   ========================================================================== */

export interface InternalApiFetchOptions extends RequestInit {
  _isRetry?: boolean;
}

export const RECOGNIZED_TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
  'auth/invalid-token',
  'auth/user-token-revoked',
]);

export const CANONICAL_AUTH_ERROR_MESSAGES: ReadonlySet<string> = new Set([
  'invalid, expired, or revoked authentication token.',
]);

/**
 * Determines whether a 401 error response payload indicates a recognized Firebase
 * ID token expiration, invalidity, or revocation that can safely be resolved by
 * refreshing the client-side ID token.
 */
export function isFirebaseTokenAuthError(errorData: any): boolean {
  if (!errorData || typeof errorData !== 'object') return false;

  const rawCode = typeof errorData.code === 'string' ? errorData.code.trim().toLowerCase() : '';
  // Explicitly disallow argument errors (e.g. malformed inputs / bad arguments)
  if (rawCode === 'auth/argument-error') {
    return false;
  }

  if (rawCode && RECOGNIZED_TOKEN_ERROR_CODES.has(rawCode)) {
    return true;
  }

  const rawMessage = typeof errorData.message === 'string' ? errorData.message.trim().toLowerCase() : '';
  if (rawMessage && CANONICAL_AUTH_ERROR_MESSAGES.has(rawMessage)) {
    return true;
  }

  if (
    /firebase.*id.*token.*expired/i.test(rawMessage) ||
    /id.*token.*(?:has\s+)?expired/i.test(rawMessage) ||
    /token.*(?:has\s+)?expired/i.test(rawMessage) ||
    /id.*token.*revoked/i.test(rawMessage)
  ) {
    return true;
  }

  return false;
}

/**
 * Verifies whether the request body can be safely replayed on retry without consuming
 * or duplicating non-rewindable streams.
 */
export function isReplayableRequestBody(body: any, input: RequestInfo | URL): boolean {
  // If input is a Request whose body has already been consumed or is streaming
  if (typeof Request !== 'undefined' && input instanceof Request) {
    if (input.bodyUsed) return false;
    if (input.body !== null && input.body !== undefined && body === undefined) {
      return false;
    }
  }

  if (body === undefined || body === null) {
    return true;
  }

  if (typeof body === 'string') {
    return true;
  }

  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return true;
  }

  if (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
    return true;
  }

  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return true;
  }

  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return true;
  }

  // ReadableStream or any object with reader/stream interface is not replayable
  if (
    typeof (body as any).getReader === 'function' ||
    typeof (body as any).pipe === 'function' ||
    typeof (body as any).pipeTo === 'function'
  ) {
    return false;
  }

  return false;
}

interface InFlightRefresh {
  uid: string;
  promise: Promise<string | null>;
}

let inFlightTokenRefresh: InFlightRefresh | null = null;

/**
 * Force-refreshes the Firebase ID token for the current user using auth.currentUser.getIdToken(true).
 * Coalesces concurrent calls for the same authenticated UID into a single shared refresh promise.
 */
export async function getRefreshedAuthToken(expectedUid: string): Promise<string | null> {
  const currentUser = auth?.currentUser;
  if (!currentUser || currentUser.uid !== expectedUid) {
    return null;
  }

  if (inFlightTokenRefresh && inFlightTokenRefresh.uid === expectedUid) {
    return inFlightTokenRefresh.promise;
  }

  const refreshPromise = (async () => {
    try {
      if (typeof currentUser.getIdToken !== 'function') {
        return null;
      }
      const token = await currentUser.getIdToken(true);
      return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null;
    } catch (err: any) {
      // Never log or leak sensitive credentials or error traces
      console.warn('[apiClient] Forced Firebase ID token refresh failed:', err?.message || 'Token refresh failed');
      return null;
    } finally {
      if (inFlightTokenRefresh?.promise === refreshPromise) {
        inFlightTokenRefresh = null;
      }
    }
  })();

  inFlightTokenRefresh = {
    uid: expectedUid,
    promise: refreshPromise,
  };

  return refreshPromise;
}

export function _resetInFlightTokenRefreshForTesting(): void {
  inFlightTokenRefresh = null;
}

/**
 * Wrapper around standard fetch that:
 * 1. Automatically resolves relative endpoints via getApiUrl()
 * 2. Automatically attaches the Firebase ID token in Authorization header
 * 3. Recovery tickets are strictly NEVER attached automatically to general API requests (dedicated recovery calls only)
 * 4. Provides clean error wrapping on network failure without leaking secrets
 * 5. Automatically handles one-time safe Firebase ID token refresh and replay on 401 token expiration
 */
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const isRetry = Boolean((init as InternalApiFetchOptions)._isRetry);
  const isRequestInput = typeof Request !== 'undefined' && input instanceof Request;
  let finalInput: RequestInfo | URL = input;
  let targetUrlStr = typeof input === 'string' ? input : input.toString();

  if (typeof input === 'string') {
    if (input.startsWith('/') || (!input.startsWith('http://') && !input.startsWith('https://'))) {
      finalInput = getApiUrl(input);
      targetUrlStr = finalInput;
    }
  } else if (isRequestInput) {
    targetUrlStr = (input as Request).url;
  }

  // Pre-capture replay clone if input is a Request before fetch consumes its body
  let requestCloneForRetry: Request | null = null;
  if (isRequestInput && !isRetry) {
    const req = input as Request;
    if (req.body === null) {
      requestCloneForRetry = req;
    } else if (!req.bodyUsed) {
      try {
        requestCloneForRetry = req.clone();
      } catch {
        requestCloneForRetry = null;
      }
    }
  }

  // Capture user ID at request dispatch time to prevent cross-account replay after switch
  const initialUser = auth?.currentUser;
  const initialUid = initialUser?.uid || null;

  // Build merged headers: inherit from Request if present, then layer init.headers
  const headers = new Headers();
  if (isRequestInput) {
    for (const [k, v] of (input as Request).headers.entries()) {
      headers.set(k, v);
    }
  }
  if (init.headers) {
    const initHeaders = new Headers(init.headers);
    for (const [k, v] of initHeaders.entries()) {
      headers.set(k, v);
    }
  }

  if (!headers.has('Content-Type') && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  if (!headers.has('Authorization')) {
    const token = await getAuthToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  // Strip internal retry options before passing to native fetch
  const { _isRetry, ...fetchInit } = init as InternalApiFetchOptions;

  try {
    const res = await fetch(finalInput, {
      ...fetchInit,
      headers,
    });

    if (res.status === 403) {
      try {
        const clone = res.clone();
        const json = await clone.json();
        if (json && (json.code === 'MFA_ENROLLMENT_REQUIRED' || json.code === 'MFA_REQUIRED')) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('echonote:mfa-policy-challenge', {
              detail: {
                code: json.code,
                message: json.message || 'Two-factor authentication required by organization policy.',
                mfaRequirement: json.mfaRequirement || 'MFA_REQUIRED',
                mfaEnrolled: Boolean(json.mfaEnrolled),
                organizationId: json.organizationId,
                role: json.role
              }
            }));
          }
        }
      } catch {
        // Safe ignore non-JSON error bodies
      }
      return res;
    }

    // One-time automatic token refresh & safe retry on 401
    if (res.status === 401 && !isRetry) {
      // 1. Must have an authenticated user matching original caller
      if (!initialUid || !auth?.currentUser || auth.currentUser.uid !== initialUid) {
        return res;
      }

      // 2. Request body must be safely replayable without stream consumption
      if (isRequestInput) {
        const req = input as Request;
        // If request had a body, no init.body was passed, and request could not be cloned (e.g. already consumed or non-replayable)
        if (req.body !== null && init.body === undefined && !requestCloneForRetry) {
          return res;
        }
        if (init.body !== undefined && !isReplayableRequestBody(init.body, input)) {
          return res;
        }
      } else {
        if (!isReplayableRequestBody(init.body, input)) {
          return res;
        }
      }

      // 3. Inspect cloned response body for recognized Firebase token error
      let isTokenError = false;
      try {
        const clone = res.clone();
        const errorJson = await clone.json();
        isTokenError = isFirebaseTokenAuthError(errorJson);
      } catch {
        isTokenError = false;
      }

      if (!isTokenError) {
        return res;
      }

      // 4. Force-refresh token via Firebase Client SDK
      const refreshedToken = await getRefreshedAuthToken(initialUid);
      if (!refreshedToken) {
        return res; // Refresh failed; preserve original 401
      }

      // 5. Verify user has not changed during async refresh
      if (!auth?.currentUser || auth.currentUser.uid !== initialUid) {
        return res; // User switched or logged out; abort replay
      }

      // 6. Build retry headers with refreshed Authorization bearer token
      const retryHeaders = new Headers(headers);
      retryHeaders.set('Authorization', `Bearer ${refreshedToken}`);

      // 7. Replay original request exactly once
      const retryInit: InternalApiFetchOptions = {
        ...init,
        headers: retryHeaders,
        _isRetry: true,
      };

      if (isRequestInput && requestCloneForRetry) {
        const retryRequest = new Request(requestCloneForRetry, {
          ...fetchInit,
          headers: retryHeaders,
        });
        return await apiFetch(retryRequest, retryInit);
      }

      return await apiFetch(input, retryInit);
    }

    return res;
  } catch (err: any) {
    // Preserve intentional AbortController cancellations without wrapping in ApiNetworkError
    if (err?.name === 'AbortError' || fetchInit?.signal?.aborted) {
      if (err?.name === 'AbortError') {
        throw err;
      }
      const abortErr = new Error(err?.message || 'Request aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    // If the browser threw TypeError: Failed to fetch, wrap it in a descriptive ApiNetworkError
    console.error(`[apiClient] Network request failed for ${targetUrlStr}:`, err?.message || err);
    throw new ApiNetworkError(targetUrlStr, err);
  }
}

/* ==========================================================================
   RECORDING COMMENTS API METHODS (Phase 1, Step 4B)
   ========================================================================== */

export interface CreateCommentPayload {
  content: string;
  timestampSeconds?: number;
  parentCommentId?: string;
}

export interface UpdateCommentPayload {
  content: string;
}

/**
 * Fetches all comments associated with a specific recording.
 * Requires authenticated session and VIEW permission on the enclosing project.
 */
export async function getRecordingComments(recordingId: string): Promise<{ comments: import('../types').Comment[] }> {
  const res = await apiFetch(`/api/recordings/${encodeURIComponent(recordingId)}/comments`, {
    method: 'GET',
  });
  return safeApiJson<{ comments: import('../types').Comment[] }>(res);
}

/**
 * Creates a new comment or reply attached to a recording.
 * Requires authenticated session and COMMENT permission on the enclosing project.
 * Derives userId, userEmail, userName, projectId, and orgId server-side.
 */
export async function createRecordingComment(
  recordingId: string,
  payload: CreateCommentPayload
): Promise<{ success: boolean; comment: import('../types').Comment }> {
  const res = await apiFetch(`/api/recordings/${encodeURIComponent(recordingId)}/comments`, {
    method: 'POST',
    body: JSON.stringify({
      content: payload.content,
      timestampSeconds: payload.timestampSeconds,
      parentCommentId: payload.parentCommentId,
    }),
  });
  return safeApiJson<{ success: boolean; comment: import('../types').Comment }>(res);
}

/**
 * Updates an existing comment's text content.
 * Authorized for author (with COMMENT permission) or moderator (admin/owner/platform_admin).
 */
export async function updateComment(
  commentId: string,
  payload: UpdateCommentPayload
): Promise<{ success: boolean; comment: import('../types').Comment }> {
  const res = await apiFetch(`/api/comments/${encodeURIComponent(commentId)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      content: payload.content,
    }),
  });
  return safeApiJson<{ success: boolean; comment: import('../types').Comment }>(res);
}

/**
 * Permanently deletes a comment.
 * Authorized for author (with COMMENT permission) or moderator (admin/owner/platform_admin).
 */
export async function deleteComment(
  commentId: string
): Promise<{ success: boolean; message: string; commentId: string }> {
  const res = await apiFetch(`/api/comments/${encodeURIComponent(commentId)}`, {
    method: 'DELETE',
  });
  return safeApiJson<{ success: boolean; message: string; commentId: string }>(res);
}

/* ==========================================================================
   ORGANIZATION ADMINISTRATION API METHODS (Phase 1A, Step 5D)
   ========================================================================== */

/**
 * Cancels a pending organization invitation.
 * Server-authoritative endpoint enforcing owner/org_admin role and tenant boundary.
 */
export async function cancelOrgInvitation(
  organizationId: string,
  inviteId: string
): Promise<{ success: boolean; message: string }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(inviteId)}`,
    {
      method: 'DELETE'
    }
  );
  return safeApiJson<{ success: boolean; message: string }>(res);
}

/**
 * Assigns or clears a member's department.
 * Server-authoritative endpoint enforcing owner/org_admin role and tenant boundary.
 */
export async function assignMemberDepartment(
  organizationId: string,
  memberId: string,
  departmentId: string | null
): Promise<{ success: boolean; memberId: string; departmentId: string; message: string }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}/department`,
    {
      method: 'PATCH',
      body: JSON.stringify({ departmentId })
    }
  );
  return safeApiJson<{ success: boolean; memberId: string; departmentId: string; message: string }>(res);
}

/**
 * Deactivates an organization member.
 * Server-authoritative endpoint enforcing owner/org_admin role; owner cannot be deactivated.
 */
export async function deactivateMember(
  organizationId: string,
  memberId: string
): Promise<{ success: boolean; memberId: string; status: 'deactivated' }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}/deactivate`,
    {
      method: 'POST'
    }
  );
  return safeApiJson<{ success: boolean; memberId: string; status: 'deactivated' }>(res);
}

/**
 * Reactivates a deactivated organization member.
 * Server-authoritative endpoint enforcing owner/org_admin role.
 */
export async function reactivateMember(
  organizationId: string,
  memberId: string
): Promise<{ success: boolean; memberId: string; status: 'active' }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}/reactivate`,
    {
      method: 'POST'
    }
  );
  return safeApiJson<{ success: boolean; memberId: string; status: 'active' }>(res);
}

/**
 * Transfers organization ownership to an active eligible member.
 * Strictly owner-only endpoint.
 */
export async function transferOrgOwnership(
  organizationId: string,
  payload: { targetMemberId?: string; targetEmail?: string; targetUserId?: string }
): Promise<{ success: boolean; previousOwner: string; newOwner: string; message: string }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/transfer-ownership`,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
  return safeApiJson<{ success: boolean; previousOwner: string; newOwner: string; message: string }>(res);
}

/**
 * Removes a member from an organization and cleans up their project memberships.
 * Enforces owner/org_admin permissions.
 */
export async function removeOrgMember(
  organizationId: string,
  memberId: string
): Promise<{ success: boolean; memberId: string; cleanedProjectMemberships: number; message: string }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}`,
    {
      method: 'DELETE'
    }
  );
  return safeApiJson<{ success: boolean; memberId: string; cleanedProjectMemberships: number; message: string }>(res);
}

/**
 * Updates an organization member's role.
 * Server-authoritative endpoint enforcing owner/org_admin role.
 */
export async function updateMemberRole(
  organizationId: string,
  memberId: string,
  role: string
): Promise<{ success: boolean; memberId: string; role: string; message: string }> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}/role`,
    {
      method: 'PATCH',
      body: JSON.stringify({ role })
    }
  );
  return safeApiJson<{ success: boolean; memberId: string; role: string; message: string }>(res);
}

/**
 * Sends an organization invitation via the authoritative server API.
 */
export async function sendOrgInvite(
  organizationId: string,
  payload: { email: string; role: string; departmentId?: string; teamId?: string; resend?: boolean }
): Promise<{ 
  success: boolean; 
  message?: string; 
  emailSent?: boolean; 
  emailError?: string; 
  emailErrorCode?: string; 
  warning?: string; 
  invite?: any 
}> {
  const res = await apiFetch(
    `/api/organizations/${encodeURIComponent(organizationId)}/invite`,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
  return safeApiJson<{ 
    success: boolean; 
    message?: string; 
    emailSent?: boolean; 
    emailError?: string; 
    emailErrorCode?: string; 
    warning?: string; 
    invite?: any 
  }>(res);
}

export interface OrgInvitationPreview {
  valid: boolean;
  status: 'pending' | 'accepted' | 'cancelled' | 'rejected' | 'expired' | 'invalid' | 'unavailable';
  organizationName?: string;
  orgId?: string;
  invitedBy?: string;
  recipientEmail?: string;
  role?: string;
  expiresAt?: string;
  message?: string;
}

/**
 * Safely previews non-sensitive organization invitation metadata (Step 6D & 6G).
 * Accurately detects non-JSON/HTML responses (e.g. from static host SPA catch-all rewrites)
 * and distinguishes API unavailability from invalid invitations without logging tokens.
 */
export async function previewOrgInvite(inviteId: string): Promise<OrgInvitationPreview> {
  const safeServiceErrorMessage = 'EchoNote could not connect to the invitation service. Please try again.';

  let res: Response;
  try {
    res = await apiFetch(`/api/organizations/invitation-preview/${encodeURIComponent(inviteId)}`, {
      method: 'GET'
    });
  } catch (netErr: any) {
    console.error("⚠️ [apiClient] Invitation preview network failure:", netErr?.safeMessage || netErr?.message || 'Network unreachable');
    return {
      valid: false,
      status: 'unavailable',
      message: safeServiceErrorMessage
    };
  }

  const contentType = res.headers.get('content-type') || '';
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    console.error("⚠️ [apiClient] Failed to read invitation preview response stream");
    return {
      valid: false,
      status: 'unavailable',
      message: safeServiceErrorMessage
    };
  }

  // Detect HTML response (e.g. static hosting SPA fallback or proxy error pages)
  const isHtml = /<!DOCTYPE|<html/i.test(rawText) || contentType.toLowerCase().includes('text/html');
  if (isHtml) {
    console.error(
      `⚠️ [apiClient] Expected JSON from invitation preview, but received HTML (HTTP ${res.status}). ` +
      `Verify that VITE_API_URL is configured in your frontend host environment.`
    );
    return {
      valid: false,
      status: 'unavailable',
      message: safeServiceErrorMessage
    };
  }

  // Attempt JSON parsing
  let data: any = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    console.error(`⚠️ [apiClient] Failed to parse JSON response for invitation preview (HTTP ${res.status})`);
    return {
      valid: false,
      status: 'unavailable',
      message: safeServiceErrorMessage
    };
  }

  if (!res.ok) {
    if (res.status === 404) {
      return {
        valid: false,
        status: 'invalid',
        message: data?.message || data?.error || 'Invitation not found. Please request a new invitation.'
      };
    }

    if (data?.status === 'expired' || data?.status === 'cancelled' || data?.status === 'rejected' || data?.status === 'accepted') {
      return {
        valid: false,
        status: data.status,
        message: data.message || data.error
      };
    }

    if (res.status >= 500) {
      return {
        valid: false,
        status: 'unavailable',
        message: safeServiceErrorMessage
      };
    }

    return {
      valid: false,
      status: data?.status || 'invalid',
      message: data?.message || data?.error || 'Failed to resolve invitation.'
    };
  }

  if (!data || typeof data !== 'object' || !data.status) {
    console.error("⚠️ [apiClient] Invitation preview returned unexpected response structure");
    return {
      valid: false,
      status: 'unavailable',
      message: safeServiceErrorMessage
    };
  }

  return data;
}

/**
 * Accepts an organization invitation via authoritative server API (Step 6D).
 * The server is authoritative for role, orgId, and recipient identity.
 */
export async function acceptOrgInvite(inviteId: string): Promise<{
  success: boolean;
  memberId: string;
  orgId: string;
  role: string;
  message?: string;
}> {
  const res = await apiFetch('/api/organizations/accept-invite', {
    method: 'POST',
    body: JSON.stringify({ inviteId })
  });
  return safeApiJson(res);
}

/* ==========================================================================
   MFA RECOVERY CODES API METHODS (Step 3B.4.2)
   ========================================================================== */

export interface RecoveryCodesStatus {
  configured: boolean;
  remainingCodes: number;
  totalCodes: number;
  createdAt: string | null;
}

export interface GeneratedRecoveryCodesResponse {
  success: boolean;
  codes: string[];
  totalCodes: number;
  message: string;
}

export interface RedeemRecoveryCodeResponse {
  success: boolean;
  message: string;
  recoveryTicket: string;
  remainingCodes: number;
}

/**
 * Fetches status of user's MFA recovery codes (count and whether configured).
 * Does not leak codes or verifiers.
 */
export async function getRecoveryCodesStatus(): Promise<RecoveryCodesStatus> {
  const res = await apiFetch('/api/auth/mfa/recovery-codes/status', {
    method: 'GET'
  });
  return safeApiJson<RecoveryCodesStatus>(res);
}

/**
 * Generates or regenerates a fresh set of 10 single-use recovery codes.
 * Requires recent reauthentication. Codes are only shown once.
 */
export async function generateRecoveryCodes(): Promise<GeneratedRecoveryCodesResponse> {
  const res = await apiFetch('/api/auth/mfa/recovery-codes/generate', {
    method: 'POST'
  });
  return safeApiJson<GeneratedRecoveryCodesResponse>(res);
}

/**
 * Atomically redeems a single-use recovery code and sets active recovery ticket.
 */
export async function redeemRecoveryCode(code: string): Promise<RedeemRecoveryCodeResponse> {
  const res = await apiFetch('/api/auth/mfa/recovery/redeem', {
    method: 'POST',
    body: JSON.stringify({ code })
  });
  const data = await safeApiJson<RedeemRecoveryCodeResponse>(res);
  if (data?.recoveryTicket) {
    setRecoveryTicket(data.recoveryTicket);
  }
  return data;
}

/**
 * Explicitly sends the recovery ticket to the dedicated recovery reset endpoint.
 * This is the ONLY endpoint permitted to consume the recovery ticket.
 */
export async function resetLostFactorWithRecovery(recoveryTicket?: string): Promise<{ success: boolean; message: string }> {
  const ticket = recoveryTicket || getRecoveryTicket();
  if (!ticket) {
    throw new Error("No recovery ticket available. Please redeem a recovery code first.");
  }

  const res = await apiFetch('/api/auth/mfa/recovery/reset-factors', {
    method: 'POST',
    headers: {
      'X-MFA-Recovery-Ticket': ticket
    }
  });

  const data = await safeApiJson<{ success: boolean; message: string }>(res);
  // Clear the ticket in-memory immediately after successful single-use factor reset
  clearRecoveryTicket();
  return data;
}

// =========================================================================
// TASK DEADLINE PROPAGATION CLIENT (AH.181)
// =========================================================================

export interface AffectedTaskPreviewItem {
  taskId: string;
  title: string;
  status: string;
  currentStartDate: string | null;
  currentDueDate: string | null;
  proposedStartDate: string | null;
  proposedDueDate: string | null;
  shiftDays: number | null;
  durationDays: number | null;
  isDirectTarget: boolean;
  isCompleted: boolean;
  warnings?: string[];
}

export interface PropagationPreviewResultData {
  targetTaskId: string;
  scheduleVersionToken?: string;
  hasConflicts: boolean;
  hasWarnings: boolean;
  conflicts: string[];
  warnings: string[];
  affectedTasks: AffectedTaskPreviewItem[];
  unaffectedCount: number;
  totalProjectTasks: number;
  affectedCompletedTasks: Array<{ taskId: string; title: string }>;
  unresolvedTasks: Array<{ taskId: string; title: string; reason: string }>;
}

export interface PropagationPreviewResponse {
  success: boolean;
  preview: PropagationPreviewResultData;
  error?: string;
  message?: string;
}

export interface PropagationExecuteRequest {
  newStartDate?: string | null;
  newDueDate?: string | null;
  scheduleVersionToken: string;
}

export interface PropagationExecuteResponse {
  success: boolean;
  message: string;
  targetTaskId: string;
  updatedTaskCount: number;
  updatedTasks: Array<{
    taskId: string;
    title: string;
    startDate?: string | null;
    dueDate?: string | null;
    shiftDays?: number | null;
  }>;
  notificationsCreated: number;
  error?: string;
  code?: string;
}

/**
 * Requests a deterministic, non-mutating preview of deadline propagation
 * for a target task in a project.
 */
export async function previewDeadlinePropagation(
  projectId: string,
  taskId: string,
  proposed: { newStartDate?: string | null; newDueDate?: string | null }
): Promise<PropagationPreviewResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/propagate/preview`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(proposed)
  });
  return safeApiJson<PropagationPreviewResponse>(res);
}

/**
 * Atomically executes deadline propagation across dependent tasks in a project
 * using optimistic concurrency control with scheduleVersionToken.
 */
export async function executeDeadlinePropagation(
  projectId: string,
  taskId: string,
  payload: PropagationExecuteRequest
): Promise<PropagationExecuteResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/propagate`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  return safeApiJson<PropagationExecuteResponse>(res);
}


// ============================================================================
// REQUIREMENT 23: REASONING MEETING COMPLETION CLIENT METHOD
// ============================================================================

import type {
  CompleteReasoningMeetingRequest,
  CompleteReasoningMeetingResponse
} from '../types';

export type {
  CompleteReasoningMeetingRequest,
  CompleteReasoningMeetingResponse
};

/**
 * Completes a scheduled reasoning meeting for an incomplete task.
 * Records root cause, updates agreed task deadlines, resolves exceptions,
 * and conditionally reschedules downstream dependencies with optimistic concurrency control.
 */
export async function completeReasoningMeeting(
  meetingId: string,
  payload: CompleteReasoningMeetingRequest
): Promise<CompleteReasoningMeetingResponse> {
  const endpoint = `/api/follow-ups/${encodeURIComponent(meetingId)}/complete-reasoning`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  return safeApiJson<CompleteReasoningMeetingResponse>(res);
}

// ============================================================================
// AH.183: MULTI-PROJECT RECORDING ASSOCIATION CLIENT METHODS
// ============================================================================

import type {
  RecordingProjectsResponse,
  AddRecordingProjectResponse,
  RemoveRecordingProjectResponse
} from '../types';

export type {
  RecordingProjectsResponse,
  AddRecordingProjectResponse,
  RemoveRecordingProjectResponse
};

/**
 * Retrieves the projects associated with a canonical recording.
 */
export async function getRecordingProjects(recordingId: string): Promise<ApiResponse<RecordingProjectsResponse>> {
  const endpoint = `/api/recordings/${encodeURIComponent(recordingId)}/projects`;
  const res = await apiFetch(endpoint, {
    method: 'GET'
  });
  return parseApiResponse<RecordingProjectsResponse>(res);
}

/**
 * Associates an existing canonical recording with an additional project.
 */
export async function addRecordingToProject(
  recordingId: string,
  projectId: string
): Promise<ApiResponse<AddRecordingProjectResponse>> {
  const endpoint = `/api/recordings/${encodeURIComponent(recordingId)}/projects`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify({ projectId })
  });
  return parseApiResponse<AddRecordingProjectResponse>(res);
}

/**
 * Removes a project association from a canonical recording.
 * Note: This never deletes the canonical recording itself.
 */
export async function removeRecordingFromProject(
  recordingId: string,
  projectId: string
): Promise<ApiResponse<RemoveRecordingProjectResponse>> {
  const endpoint = `/api/recordings/${encodeURIComponent(recordingId)}/projects/${encodeURIComponent(projectId)}`;
  const res = await apiFetch(endpoint, {
    method: 'DELETE'
  });
  return parseApiResponse<RemoveRecordingProjectResponse>(res);
}

export interface UpdateRecordingSpeakersResponse {
  ok: boolean;
  recordingId: string;
  speakerMap: Record<string, string>;
}

/**
 * Atomically updates meeting-local speaker display names for a recording.
 */
export async function updateRecordingSpeakers(
  recordingId: string,
  speakerMap: Record<string, string>
): Promise<ApiResponse<UpdateRecordingSpeakersResponse>> {
  const endpoint = `/api/recordings/${encodeURIComponent(recordingId)}/speakers`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ speakerMap }),
  });
  return parseApiResponse<UpdateRecordingSpeakersResponse>(res);
}

export async function saveRecordingArchiveViaApi(
  recordingId: string,
  payload: {
    record: Record<string, any>;
    mode?: 'merge' | 'replace';
    allowCreate?: boolean;
    expectedLifecycleId?: string;
  }
): Promise<ApiResponse<{ ok: boolean; recording: Record<string, any> }>> {
  const endpoint = `/api/recordings/${encodeURIComponent(recordingId)}/archive`;
  const res = await apiFetch(endpoint, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseApiResponse<{ ok: boolean; recording: Record<string, any> }>(res);
}

export async function setRecordingTrashStateViaApi(
  recordingId: string,
  trashed: boolean,
  expectedLifecycleId?: string
): Promise<ApiResponse<{ ok: boolean; id: string; deletedAt: string | null; lifecycleId: string }>> {
  const endpoint = `/api/recordings/${encodeURIComponent(recordingId)}/trash`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed, ...(expectedLifecycleId ? { expectedLifecycleId } : {}) }),
  });
  return parseApiResponse<{ ok: boolean; id: string; deletedAt: string | null; lifecycleId: string }>(res);
}

// ============================================================================
// AH.184: REPORT GENERATION CLIENT METHODS
// ============================================================================

import type { GenerateReportRequest, ReportAiReason, ReportAiStatus } from '../types';

export type { GenerateReportRequest };

export interface DownloadReportResult {
  ok: boolean;
  error?: string;
  status?: number;
  code?: string;
  retryAfter?: number;
  truncated?: boolean;
  warnings?: string[];
  aiRequested?: boolean;
  aiStatus?: ReportAiStatus;
  aiReason?: ReportAiReason;
}

const VALID_REPORT_AI_STATUSES: ReadonlySet<ReportAiStatus> = new Set<ReportAiStatus>([
  'not_requested',
  'unsupported_report_type',
  'complete',
  'partial',
  'truncated',
  'insufficient_data',
  'failed',
]);

const VALID_REPORT_AI_REASONS: ReadonlySet<ReportAiReason> = new Set<ReportAiReason>([
  'quota_exhausted',
  'provider_unconfigured',
  'insufficient_evidence',
  'provider_timeout',
  'provider_non_execution',
  'provider_error',
  'malformed_output',
  'validation_failed',
  'partial_validation',
  'truncated_data',
  'unsupported_report_type',
]);

function readResponseHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof (headers as { get?: unknown }).get !== 'function') {
    return undefined;
  }
  try {
    const getter = (headers as { get: (headerName: string) => string | null | undefined }).get;
    const direct = getter.call(headers, name);
    if (typeof direct === 'string') {
      return direct;
    }
    const lower = getter.call(headers, name.toLowerCase());
    return typeof lower === 'string' ? lower : undefined;
  } catch {
    return undefined;
  }
}

function parseReportAiOutcomeHeaders(headers: unknown): {
  aiRequested?: boolean;
  aiStatus?: ReportAiStatus;
  aiReason?: ReportAiReason;
} {
  const rawRequested = readResponseHeader(headers, 'X-Report-AI-Requested');
  const normalizedRequested =
    typeof rawRequested === 'string' ? rawRequested.trim().toLowerCase() : '';
  const aiRequested: boolean | undefined =
    normalizedRequested === 'true'
      ? true
      : normalizedRequested === 'false'
        ? false
        : undefined;

  if (aiRequested === undefined) {
    return {};
  }

  const rawStatus = readResponseHeader(headers, 'X-Report-AI-Status');
  const trimmedStatus = typeof rawStatus === 'string' ? rawStatus.trim() : '';
  const candidateStatus = VALID_REPORT_AI_STATUSES.has(trimmedStatus as ReportAiStatus)
    ? (trimmedStatus as ReportAiStatus)
    : undefined;

  if (candidateStatus === undefined) {
    return { aiRequested };
  }

  if (aiRequested === false && candidateStatus !== 'not_requested') {
    return { aiRequested };
  }

  if (aiRequested === true && candidateStatus === 'not_requested') {
    return { aiRequested };
  }

  if (candidateStatus === 'complete' || candidateStatus === 'not_requested') {
    return { aiRequested, aiStatus: candidateStatus };
  }

  const rawReason = readResponseHeader(headers, 'X-Report-AI-Reason');
  const trimmedReason = typeof rawReason === 'string' ? rawReason.trim() : '';
  const aiReason = VALID_REPORT_AI_REASONS.has(trimmedReason as ReportAiReason)
    ? (trimmedReason as ReportAiReason)
    : undefined;

  return {
    aiRequested,
    aiStatus: candidateStatus,
    ...(aiReason !== undefined ? { aiReason } : {}),
  };
}

function parsePositiveRetryAfter(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.ceil(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.ceil(parsed);
    }
  }
  return undefined;
}

/**
 * Generates and triggers download of a PowerPoint or Excel report.
 * Receives the raw blob from POST /api/reports/generate, parses Content-Disposition
 * filename, and triggers native browser file download.
 */
export async function downloadReport(
  request: GenerateReportRequest
): Promise<DownloadReportResult> {
  try {
    const res = await apiFetch('/api/reports/generate', {
      method: 'POST',
      body: JSON.stringify(request)
    });

    if (!res.ok) {
      let errObj: Record<string, any> | null = null;
      try {
        const parsed = await res.json();
        if (parsed && typeof parsed === 'object') {
          errObj = parsed as Record<string, any>;
        }
      } catch {
        errObj = null;
      }

      const code =
        typeof errObj?.code === 'string' && errObj.code.trim()
          ? errObj.code.trim()
          : undefined;

      const retryAfterHeader =
        typeof res.headers?.get === 'function' ? res.headers.get('Retry-After') : null;
      const retryAfter =
        parsePositiveRetryAfter(errObj?.retryAfter) ??
        parsePositiveRetryAfter(retryAfterHeader);

      const message =
        typeof errObj?.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : typeof errObj?.error === 'string' && errObj.error.trim()
            ? `${errObj.error.trim()} (HTTP ${res.status})`
            : `Report generation failed (HTTP ${res.status})`;

      return {
        ok: false,
        error: message,
        status: res.status,
        ...(code ? { code } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {})
      };
    }

    const truncated = readResponseHeader(res.headers, 'X-Report-Truncated') === 'true';
    const warningsHeader = readResponseHeader(res.headers, 'X-Report-Warnings') || '';
    const warnings = warningsHeader
      ? warningsHeader.split(/[;|]/).map((w) => w.trim()).filter(Boolean)
      : [];
    const aiOutcome = parseReportAiOutcomeHeaders(res.headers);

    const disposition = readResponseHeader(res.headers, 'Content-Disposition') || '';
    let filename = `EchoNote_Report.${request.format}`;
    const filenameMatch = disposition.match(/filename\*?=['"]?(?:UTF-\d['"]*)?([^;\r\n"']+)['"]?/i);
    if (filenameMatch && filenameMatch[1]) {
      try {
        filename = decodeURIComponent(filenameMatch[1].trim().replace(/^['"]|['"]$/g, ''));
      } catch {
        filename = filenameMatch[1].trim().replace(/^['"]|['"]$/g, '');
      }
    }

    const contentType = readResponseHeader(res.headers, 'Content-Type') || (
      request.format === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    );

    const blob = await res.blob();
    const typedBlob = blob.type ? blob : new Blob([blob], { type: contentType });

    if (typeof window !== 'undefined') {
      const downloadUrl = window.URL.createObjectURL(typedBlob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = filename;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => {
        try {
          window.URL.revokeObjectURL(downloadUrl);
        } catch {}
      }, 1500);
    }

    return {
      ok: true,
      status: res.status,
      truncated,
      warnings,
      ...aiOutcome,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Report download network error' };
  }
}

// ============================================================================
// AH.185: UNIFIED PROJECT SEARCH & SEARCH HISTORY CLIENT METHODS
// ============================================================================

import type {
  ProjectSearchResponse,
  ProjectSearchResultType,
  SearchHistoryEntry,
  SearchHistoryListResponse,
  SearchHistoryFilters
} from '../types';

export interface ProjectSearchParams {
  q?: string;
  type?: ProjectSearchResultType[];
  startDate?: string | null;
  endDate?: string | null;
  page?: number;
  limit?: number;
}

/**
 * Searches across meetings, transcripts, decisions, tasks, and unresolved topics within an authorized project.
 */
export async function searchProject(
  projectId: string,
  params: ProjectSearchParams = {},
  signal?: AbortSignal
): Promise<ApiResponse<ProjectSearchResponse>> {
  const query = new URLSearchParams();
  if (params.q) query.set('q', params.q);
  if (params.type && params.type.length > 0) query.set('type', params.type.join(','));
  if (params.startDate) query.set('startDate', params.startDate);
  if (params.endDate) query.set('endDate', params.endDate);
  if (params.page) query.set('page', params.page.toString());
  if (params.limit) query.set('limit', params.limit.toString());

  const queryString = query.toString();
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/search${queryString ? `?${queryString}` : ''}`;
  const res = await apiFetch(endpoint, { method: 'GET', signal });
  return parseApiResponse<ProjectSearchResponse>(res);
}

/**
 * Retrieves the authenticated user's search history entries.
 */
export async function getSearchHistory(options?: {
  scope?: 'global' | 'project';
  projectId?: string;
  limit?: number;
}): Promise<ApiResponse<SearchHistoryListResponse>> {
  const query = new URLSearchParams();
  if (options?.scope) query.set('scope', options.scope);
  if (options?.projectId) query.set('projectId', options.projectId);
  if (options?.limit) query.set('limit', options.limit.toString());

  const queryString = query.toString();
  const endpoint = `/api/search-history${queryString ? `?${queryString}` : ''}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return parseApiResponse<SearchHistoryListResponse>(res);
}

/**
 * Records a search query into the authenticated user's search history.
 */
export async function recordSearchHistory(payload: {
  query: string;
  scope?: 'global' | 'project';
  projectId?: string | null;
  filters?: SearchHistoryFilters;
}): Promise<ApiResponse<{ success: boolean; entry: SearchHistoryEntry; isDuplicate: boolean }>> {
  const res = await apiFetch('/api/search-history', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  return parseApiResponse<{ success: boolean; entry: SearchHistoryEntry; isDuplicate: boolean }>(res);
}

/**
 * Deletes a single search history entry owned by the authenticated caller.
 */
export async function deleteSearchHistoryEntry(historyId: string): Promise<ApiResponse<{ success: boolean; message: string }>> {
  const res = await apiFetch(`/api/search-history/${encodeURIComponent(historyId)}`, {
    method: 'DELETE'
  });
  return parseApiResponse<{ success: boolean; message: string }>(res);
}

/**
 * Clears search history for the authenticated caller, optionally scoped to a project.
 */
export async function clearSearchHistory(options?: {
  scope?: 'global' | 'project';
  projectId?: string;
}): Promise<ApiResponse<{ success: boolean; message: string; clearedCount?: number }>> {
  const query = new URLSearchParams();
  if (options?.scope) query.set('scope', options.scope);
  if (options?.projectId) query.set('projectId', options.projectId);

  const queryString = query.toString();
  const endpoint = `/api/search-history${queryString ? `?${queryString}` : ''}`;
  const res = await apiFetch(endpoint, { method: 'DELETE' });
  return parseApiResponse<{ success: boolean; message: string; clearedCount?: number }>(res);
}

// ============================================================================
// AH.186: PROJECT TEMPLATES & END-TO-END PROJECT WORKFLOW CLIENT METHODS
// ============================================================================

/**
 * Lists available project templates (starters, custom, organization).
 */
export async function getTemplates(options?: {
  scope?: 'starter' | 'custom' | 'organization' | 'public';
  organizationId?: string;
}): Promise<ApiResponse<{ success: boolean; count: number; templates: any[] }>> {
  const query = new URLSearchParams();
  if (options?.scope) query.set('scope', options.scope);
  if (options?.organizationId) query.set('organizationId', options.organizationId);

  const queryString = query.toString();
  const endpoint = `/api/templates${queryString ? `?${queryString}` : ''}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return parseApiResponse<{ success: boolean; count: number; templates: any[] }>(res);
}

/**
 * Retrieves a single project template by ID.
 */
export async function getTemplateDetail(templateId: string): Promise<ApiResponse<{ success: boolean; template: any }>> {
  const res = await apiFetch(`/api/templates/${encodeURIComponent(templateId)}`, { method: 'GET' });
  return parseApiResponse<{ success: boolean; template: any }>(res);
}

/**
 * Creates a custom project template.
 */
export async function createTemplate(payload: {
  name: string;
  description?: string;
  category?: string;
  scope?: 'project' | 'organization' | 'public';
  visibility?: 'private' | 'organization' | 'public';
  organizationId?: string | null;
  projectId?: string | null;
  tasks: any[];
}): Promise<ApiResponse<{ success: boolean; message: string; template: any }>> {
  const res = await apiFetch('/api/templates', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  return parseApiResponse<{ success: boolean; message: string; template: any }>(res);
}

/**
 * Updates an existing custom template.
 */
export async function updateTemplate(templateId: string, updates: {
  name?: string;
  description?: string;
  tasks?: any[];
}): Promise<ApiResponse<{ success: boolean; message: string; template: any }>> {
  const res = await apiFetch(`/api/templates/${encodeURIComponent(templateId)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates)
  });
  return parseApiResponse<{ success: boolean; message: string; template: any }>(res);
}

/**
 * Duplicates an existing template (starter or custom) into a new custom template.
 */
export async function duplicateTemplate(templateId: string, newName?: string): Promise<ApiResponse<{ success: boolean; message: string; template: any }>> {
  const res = await apiFetch(`/api/templates/${encodeURIComponent(templateId)}/duplicate`, {
    method: 'POST',
    body: JSON.stringify({ newName })
  });
  return parseApiResponse<{ success: boolean; message: string; template: any }>(res);
}

/**
 * Deletes a custom template.
 */
export async function deleteTemplate(templateId: string): Promise<ApiResponse<{ success: boolean; message: string; templateId: string }>> {
  const res = await apiFetch(`/api/templates/${encodeURIComponent(templateId)}`, {
    method: 'DELETE'
  });
  return parseApiResponse<{ success: boolean; message: string; templateId: string }>(res);
}

import type { Project } from '../types';

export interface UpdateProjectPayload {
  name?: string;
  description?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}

export interface UpdateProjectResponse {
  success: boolean;
  message: string;
  project: Project;
}

export interface CreateProjectPayload {
  name: string;
  description?: string;
  isDefault?: boolean;
  organizationId?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}

export interface CreateProjectResponse {
  success: boolean;
  message: string;
  project: Project;
}

/**
 * Creates a standard or organization project via the authoritative backend endpoint.
 * Calls POST /api/projects
 */
export async function createProject(
  payload: CreateProjectPayload
): Promise<CreateProjectResponse> {
  const res = await apiFetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<CreateProjectResponse>(res);
}

/**
 * Updates project metadata and scheduling dates via the authoritative backend endpoint.
 * Calls PATCH /api/projects/:projectId
 */
export async function updateProject(
  projectId: string,
  updates: UpdateProjectPayload
): Promise<UpdateProjectResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates)
  });
  return safeApiJson<UpdateProjectResponse>(res);
}

/**
 * Creates a new project and instantiates its tasks atomically from a template.
 */
export async function createProjectFromTemplate(templateId: string, payload: {
  projectName: string;
  projectDescription?: string;
  anchorDate?: string;
  startDate?: string | null;
  endDate?: string | null;
  organizationId?: string | null;
  roleMappings?: Record<string, { email: string; name?: string; userId?: string }>;
}): Promise<ApiResponse<{
  success: boolean;
  message: string;
  project: {
    id: string;
    name: string;
    description?: string;
    organizationId?: string | null;
    startDate?: string;
    endDate?: string;
    templateId: string;
    templateName: string;
    createdAt: string;
  };
  createdTasksCount: number;
  createdTaskIds: string[];
  tasks: any[];
}>> {
  const res = await apiFetch(`/api/templates/${encodeURIComponent(templateId)}/create-project`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  return parseApiResponse(res);
}



// ============================================================================
// PROJECT MEETINGS CLIENT METHODS
// ============================================================================

import type {
  UnassociatedMeetingItem,
  UnassociatedMeetingsResponse,
  AssociateMeetingResponse
} from '../types';

export interface ProjectMeetingsResponse {
  success: boolean;
  projectId: string;
  meetings: UnassociatedMeetingItem[];
  count: number;
}

/**
 * Retrieves all meeting sessions associated with the given project.
 */
export async function getProjectMeetings(
  projectId: string
): Promise<ApiResponse<ProjectMeetingsResponse>> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/meetings`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return parseApiResponse<ProjectMeetingsResponse>(res);
}

/**
 * Retrieves unassociated meetings available to the current user / organization.
 */
export async function getUnassociatedMeetings(
  limit?: number
): Promise<ApiResponse<UnassociatedMeetingsResponse>> {
  const query = limit && !isNaN(limit) && limit > 0 ? `?limit=${encodeURIComponent(limit)}` : '';
  const res = await apiFetch(`/api/meetings/unassociated${query}`, { method: 'GET' });
  return parseApiResponse<UnassociatedMeetingsResponse>(res);
}

/**
 * Associates or disassociates a meeting session with a project.
 */
export async function associateMeeting(
  sessionId: string,
  projectId: string | null
): Promise<ApiResponse<AssociateMeetingResponse>> {
  const endpoint = `/api/meetings/${encodeURIComponent(sessionId)}/associate`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify({ projectId })
  });
  return parseApiResponse<AssociateMeetingResponse>(res);
}

// ==========================================
// Requirement 24.3 - Recurring Schedule API Client Helpers
// ==========================================

import type {
  RecurringSchedule,
  CreateRecurringScheduleRequest,
  UpdateRecurringScheduleRequest,
  DecisionIntelligenceResult,
  DecisionHistoryItem
} from '../types.ts';

export interface ListRecurringSchedulesResponse {
  success: boolean;
  schedules: RecurringSchedule[];
  total: number;
}

export interface CreateRecurringScheduleResponse {
  success: boolean;
  message: string;
  schedule: RecurringSchedule;
}

export interface UpdateRecurringScheduleResponse {
  success: boolean;
  message: string;
  schedule: RecurringSchedule;
}

export interface DeleteRecurringScheduleResponse {
  success: boolean;
  message: string;
  scheduleId: string;
}

/**
 * Lists all recurring schedules for a project.
 */
export async function listRecurringSchedules(
  projectId: string
): Promise<ListRecurringSchedulesResponse> {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/recurring-schedules';
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<ListRecurringSchedulesResponse>(res);
}

/**
 * Creates a new recurring schedule for a project.
 */
export async function createRecurringSchedule(
  projectId: string,
  payload: CreateRecurringScheduleRequest
): Promise<CreateRecurringScheduleResponse> {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/recurring-schedules';
  const res = await apiFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return safeApiJson<CreateRecurringScheduleResponse>(res);
}

/**
 * Updates an existing recurring schedule for a project.
 */
export async function updateRecurringSchedule(
  projectId: string,
  scheduleId: string,
  payload: UpdateRecurringScheduleRequest
): Promise<UpdateRecurringScheduleResponse> {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/recurring-schedules/' + encodeURIComponent(scheduleId);
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return safeApiJson<UpdateRecurringScheduleResponse>(res);
}

/**
 * Deletes a recurring schedule for a project.
 */
export async function deleteRecurringSchedule(
  projectId: string,
  scheduleId: string
): Promise<DeleteRecurringScheduleResponse> {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/recurring-schedules/' + encodeURIComponent(scheduleId);
  const res = await apiFetch(endpoint, { method: 'DELETE' });
  return safeApiJson<DeleteRecurringScheduleResponse>(res);
}


export interface RecurringScheduleOccurrenceHistoryItem {
  id: string;
  scheduleId: string;
  projectId: string;
  organizationId: string | null;
  scheduledFor: string;
  status: 'pending' | 'processing' | 'succeeded' | 'failed' | 'skipped';
  artifacts: Array<{
    id: string;
    format: 'pptx' | 'xlsx';
    storagePath: string;
    fileSizeBytes: number;
    downloadUrl?: string;
  }>;
  meetingId?: string | null;
  error?: string | null;
  retryCount: number;
  completedAt?: string | null;
  deliveries: Array<{
    id: string;
    notificationType: 'report_ready' | 'report_failed';
    recipientEmail: string;
    status: 'queued' | 'processing' | 'sent' | 'retryable_failure' | 'permanent_failure';
    attempts: number;
    maxAttempts: number;
    lastError?: string | null;
    sentAt?: string | null;
    createdAt: string;
  }>;
}

export interface GetRecurringScheduleHistoryResponse {
  scheduleId: string;
  occurrences: RecurringScheduleOccurrenceHistoryItem[];
}

/**
 * Requirement 24.6 - Get occurrence and delivery history for a recurring schedule.
 */
export async function getRecurringScheduleHistory(
  projectId: string,
  scheduleId: string
): Promise<GetRecurringScheduleHistoryResponse> {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/recurring-schedules/' + encodeURIComponent(scheduleId) + '/history';
  const res = await apiFetch(endpoint, {
    method: 'GET',
  });
  return safeApiJson<GetRecurringScheduleHistoryResponse>(res);
}

export interface SaveProjectDecisionPayload {
  title?: string;
  inputType: 'transcript' | 'summary';
  inputText: string;
  output: DecisionIntelligenceResult | Record<string, any>;
  recordingId?: string;
  sourceRecordingId?: string;
  meetingSessionId?: string;
  sourceMeetingSessionId?: string;
  idempotencyKey?: string;
}

export interface SaveProjectDecisionResponse {
  success: boolean;
  message: string;
  decision: DecisionHistoryItem & { [key: string]: any };
  isDuplicateReused?: boolean;
}

/**
 * Step 3.1B — Server-Authoritative Decision Persistence.
 * Persists decision intelligence record to an authorized project via POST /api/projects/:projectId/decisions.
 */
export async function saveProjectDecision(
  projectId: string,
  payload: SaveProjectDecisionPayload
): Promise<SaveProjectDecisionResponse> {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/decisions';
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<SaveProjectDecisionResponse>(res);
}

// ============================================================================
// Step 3.1D — Authoritative Execution Synchronization and Task Operations
// ============================================================================

import type { ProjectTask, SubTask } from '../types';

export interface SyncMeetingExecutionOptions {
  syncDecisions?: boolean;
  syncActionItems?: boolean;
  candidateOverrides?: Record<string, {
    assigneeEmail?: string;
    priority?: 'low' | 'medium' | 'high' | 'urgent';
    startDate?: string;
    dueDate?: string;
    prerequisiteTaskIds?: string[];
  }>;
}

export interface SyncMeetingExecutionTaskSummary {
  taskId: string;
  sourceType: string;
  sourceId: string;
  status: 'created' | 'reused';
  title: string;
}

export interface SyncMeetingExecutionSkippedItem {
  sourceId: string;
  title: string;
  reason: string;
  message: string;
}

export interface SyncMeetingExecutionResponse {
  success: boolean;
  message: string;
  projectId: string;
  meetingId: string;
  summary: {
    eligibleDecisionsFound: number;
    eligibleActionItemsFound: number;
    totalEligibleFound: number;
    createdTasksCount: number;
    reusedTasksCount: number;
    skippedItemsCount: number;
  };
  tasks: SyncMeetingExecutionTaskSummary[];
  skipped: SyncMeetingExecutionSkippedItem[];
}

/**
 * Step 3.1C / 3.1D — Synchronizes extracted meeting decisions and action items into authoritative project tasks.
 * Calls POST /api/projects/:projectId/meetings/:meetingId/sync-execution
 */
export async function syncMeetingExecution(
  projectId: string,
  meetingId: string,
  options: SyncMeetingExecutionOptions = {}
): Promise<SyncMeetingExecutionResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/meetings/${encodeURIComponent(meetingId)}/sync-execution`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options)
  });
  return safeApiJson<SyncMeetingExecutionResponse>(res);
}

export interface GetProjectTasksParams {
  status?: 'pending' | 'in_progress' | 'completed';
  assigneeId?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  scheduleFilter?: 'all' | 'overdue' | 'due_soon' | 'starting_soon' | 'unscheduled';
  sortBy?: 'dueDate' | 'startDate' | 'priority' | 'createdAt' | 'status';
  sortOrder?: 'asc' | 'desc';
}

export interface GetProjectTasksResponse {
  success: boolean;
  projectId: string;
  tasks: ProjectTask[];
  executionStats?: {
    totalTasks: number;
    activeOrFulfilledTasks?: number;
    fulfilledCompletedTasks?: number;
    completedTasks: number;
    activeTasks?: number;
    pendingTasks: number;
    inProgressTasks: number;
    supersededOrCancelledTasks?: number;
    overdueTasks: number;
    dueSoonTasks: number;
    startingSoonTasks: number;
    unscheduledTasks: number;
    assignedTasks: number;
    unassignedTasks: number;
    completionRate: number;
    delayRate?: number;
  };
}

/**
 * Step 3.1D — Queries authoritative project tasks with server filters and metrics.
 * Calls GET /api/projects/:projectId/tasks
 */
export async function getProjectTasks(
  projectId: string,
  params?: GetProjectTasksParams
): Promise<GetProjectTasksResponse> {
  let endpoint = `/api/projects/${encodeURIComponent(projectId)}/tasks`;
  if (params) {
    const q = new URLSearchParams();
    if (params.status) q.append('status', params.status);
    if (params.assigneeId) q.append('assigneeId', params.assigneeId);
    if (params.priority) q.append('priority', params.priority);
    if (params.scheduleFilter) q.append('scheduleFilter', params.scheduleFilter);
    if (params.sortBy) q.append('sortBy', params.sortBy);
    if (params.sortOrder) q.append('sortOrder', params.sortOrder);
    const queryString = q.toString();
    if (queryString) {
      endpoint += `?${queryString}`;
    }
  }
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<GetProjectTasksResponse>(res);
}

export interface CreateTaskPayload {
  title: string;
  description?: string;
  assigneeEmail?: string;
  status?: 'pending' | 'in_progress' | 'completed';
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  dueDate?: string;
  startDate?: string;
  prerequisiteTaskIds?: string[];
  sourceType?: 'manual' | 'meeting_action_item' | 'meeting_decision';
  sourceMeetingSessionId?: string;
  sourceRecordingId?: string;
  sourceDecisionId?: string;
  sourceActionItem?: string;
  isAiSuggested?: boolean;
  createdBy?: string;
}

export interface CreateTaskResponse {
  success: boolean;
  message: string;
  task: ProjectTask;
  isDuplicateReused?: boolean;
}

/**
 * Creates a task via the authoritative backend endpoint.
 * Calls POST /api/projects/:projectId/tasks
 */
export async function createTask(
  projectId: string,
  payload: CreateTaskPayload
): Promise<CreateTaskResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/tasks`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<CreateTaskResponse>(res);
}

export interface UpdateTaskPayload {
  title?: string;
  description?: string;
  assigneeEmail?: string;
  status?: 'pending' | 'in_progress' | 'completed';
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  dueDate?: string;
  startDate?: string;
  subTasks?: SubTask[];
  acceptAiSuggested?: boolean;
  prerequisiteTaskIds?: string[];
}

export interface UpdateTaskResponse {
  success: boolean;
  message: string;
  task: ProjectTask;
  completionNotifications?: any;
}

/**
 * Step 3.1D — Updates task status, assignee, priority, dates, description, or prerequisites.
 * Calls PATCH /api/tasks/:taskId
 */
export async function updateTask(
  taskId: string,
  updates: UpdateTaskPayload
): Promise<UpdateTaskResponse> {
  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates)
  });
  return safeApiJson<UpdateTaskResponse>(res);
}

export interface DeleteTaskResponse {
  success: boolean;
  message: string;
}

/**
 * Deletes a task via the authoritative backend endpoint.
 * Calls DELETE /api/tasks/:taskId
 */
export async function deleteTask(taskId: string): Promise<DeleteTaskResponse> {
  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}`;
  const res = await apiFetch(endpoint, {
    method: 'DELETE'
  });
  return safeApiJson<DeleteTaskResponse>(res);
}

export interface TaskLifecycleActionResponse {
  success: boolean;
  message: string;
  task: ProjectTask;
  replacementTask?: ProjectTask;
  downstreamBlockedCount?: number;
}

export async function cancelTask(
  taskId: string,
  reason: string
): Promise<TaskLifecycleActionResponse> {
  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/cancel`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
  return safeApiJson<TaskLifecycleActionResponse>(res);
}

export async function supersedeTask(
  taskId: string,
  replacementTaskId: string,
  reason: string
): Promise<TaskLifecycleActionResponse> {
  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/supersede`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ replacementTaskId, reason })
  });
  return safeApiJson<TaskLifecycleActionResponse>(res);
}

export async function reopenTask(
  taskId: string,
  targetStatus: 'pending' | 'in_progress' = 'pending',
  reason?: string
): Promise<TaskLifecycleActionResponse> {
  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/reopen`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetStatus, ...(reason ? { reason } : {}) })
  });
  return safeApiJson<TaskLifecycleActionResponse>(res);
}

export async function logProjectActivity(
  projectId: string,
  actionType: string,
  description: string,
  metadata?: Record<string, any>
): Promise<{ success: boolean; id?: string }> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/activities`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionType, description, ...(metadata ? { metadata } : {}) })
  });
  return safeApiJson<{ success: boolean; id?: string }>(res);
}

import type {
  TaskTemplate,
  TaskTemplateItem,
  TaskException,
  TaskExceptionType,
  TaskExceptionSeverity,
  TaskExceptionStatus
} from '../types';

export interface ListProjectTaskTemplatesResponse {
  success: boolean;
  projectId: string;
  organizationId: string | null;
  templates: TaskTemplate[];
}

/**
 * Lists task templates available to a project (project-scoped + organization-scoped).
 * Calls GET /api/projects/:projectId/task-templates
 */
export async function listProjectTaskTemplates(
  projectId: string
): Promise<ListProjectTaskTemplatesResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/task-templates`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<ListProjectTaskTemplatesResponse>(res);
}

export interface CreateProjectTaskTemplatePayload {
  name: string;
  description?: string;
  scope?: 'project' | 'organization';
  tasks: TaskTemplateItem[];
}

export interface CreateProjectTaskTemplateResponse {
  success: boolean;
  message: string;
  template: TaskTemplate;
}

/**
 * Creates a reusable task template for a project or its organization.
 * Calls POST /api/projects/:projectId/task-templates
 */
export async function createProjectTaskTemplate(
  projectId: string,
  payload: CreateProjectTaskTemplatePayload
): Promise<CreateProjectTaskTemplateResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/task-templates`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<CreateProjectTaskTemplateResponse>(res);
}

export interface ApplyTaskTemplatePayload {
  anchorDate?: string;
  assigneeEmail?: string;
}

export interface ApplyTaskTemplateResponse {
  success: boolean;
  message: string;
  templateId: string;
  templateName: string;
  createdTasksCount: number;
  createdTaskIds: string[];
  tasks: ProjectTask[];
}

/**
 * Instantiates a task template into a project via the authoritative backend endpoint.
 * Calls POST /api/projects/:projectId/task-templates/:templateId/apply
 */
export async function applyTaskTemplate(
  projectId: string,
  templateId: string,
  payload?: ApplyTaskTemplatePayload
): Promise<ApplyTaskTemplateResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/task-templates/${encodeURIComponent(templateId)}/apply`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  return safeApiJson<ApplyTaskTemplateResponse>(res);
}

// ============================================================================
// Step 3.5 — Task Exception Handling Client Wrappers
// ============================================================================

export interface ListProjectTaskExceptionsFilters {
  status?: TaskExceptionStatus;
  severity?: TaskExceptionSeverity;
  type?: TaskExceptionType;
  assignedToEmail?: string;
  taskId?: string;
}

export interface TaskExceptionMetrics {
  total: number;
  open: number;
  acknowledged: number;
  in_progress: number;
  resolved: number;
  dismissed: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  activeTotal: number;
}

export interface ListProjectTaskExceptionsResponse {
  success: boolean;
  projectId: string;
  exceptions: TaskException[];
  metrics: TaskExceptionMetrics;
}

/**
 * Lists project task exceptions with optional server-side filters and metrics.
 * Calls GET /api/projects/:projectId/exceptions
 */
export async function listProjectTaskExceptions(
  projectId: string,
  filters?: ListProjectTaskExceptionsFilters
): Promise<ListProjectTaskExceptionsResponse> {
  const params = new URLSearchParams();
  if (filters?.status) params.set('status', filters.status);
  if (filters?.severity) params.set('severity', filters.severity);
  if (filters?.type) params.set('type', filters.type);
  if (filters?.assignedToEmail) params.set('assignedToEmail', filters.assignedToEmail);
  if (filters?.taskId) params.set('taskId', filters.taskId);
  const qs = params.toString();
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/exceptions${qs ? `?${qs}` : ''}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<ListProjectTaskExceptionsResponse>(res);
}

export interface GetTaskExceptionDetailResponse {
  success: boolean;
  exception: TaskException;
  taskSnapshot: {
    id: string;
    title: string;
    status: string;
    priority: string;
    assigneeName?: string;
    assigneeEmail?: string;
    dueDate?: string;
    startDate?: string;
    dependencyStatus?: string;
  } | null;
}

/**
 * Retrieves detailed information and audit history for a single task exception.
 * Calls GET /api/exceptions/:exceptionId
 */
export async function getTaskExceptionDetail(
  exceptionId: string
): Promise<GetTaskExceptionDetailResponse> {
  const endpoint = `/api/exceptions/${encodeURIComponent(exceptionId)}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<GetTaskExceptionDetailResponse>(res);
}

export interface CreateTaskExceptionPayload {
  type: TaskExceptionType;
  title: string;
  description?: string;
  severity?: TaskExceptionSeverity;
  assignedToEmail?: string;
}

export interface TaskExceptionMutationResponse {
  success: boolean;
  message: string;
  exception: TaskException;
}

/**
 * Creates an operational exception for a task in an authorized project.
 * Calls POST /api/projects/:projectId/tasks/:taskId/exceptions
 */
export async function createTaskException(
  projectId: string,
  taskId: string,
  payload: CreateTaskExceptionPayload
): Promise<TaskExceptionMutationResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/exceptions`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<TaskExceptionMutationResponse>(res);
}

export interface UpdateTaskExceptionPayload {
  status?: TaskExceptionStatus;
  severity?: TaskExceptionSeverity;
  description?: string;
  title?: string;
  assignedToEmail?: string | null;
  notes?: string;
}

/**
 * Updates exception status, severity, title, description, or assignee.
 * Calls PATCH /api/exceptions/:exceptionId
 */
export async function updateTaskException(
  exceptionId: string,
  payload: UpdateTaskExceptionPayload
): Promise<TaskExceptionMutationResponse> {
  const endpoint = `/api/exceptions/${encodeURIComponent(exceptionId)}`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<TaskExceptionMutationResponse>(res);
}

/**
 * Resolves an active exception with a required resolution summary.
 * Calls POST /api/exceptions/:exceptionId/resolve
 */
export async function resolveTaskException(
  exceptionId: string,
  payload: { resolutionSummary: string }
): Promise<TaskExceptionMutationResponse> {
  const endpoint = `/api/exceptions/${encodeURIComponent(exceptionId)}/resolve`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<TaskExceptionMutationResponse>(res);
}

/**
 * Dismisses an active exception with a required dismissal reason.
 * Calls POST /api/exceptions/:exceptionId/dismiss
 */
export async function dismissTaskException(
  exceptionId: string,
  payload: { dismissalReason: string }
): Promise<TaskExceptionMutationResponse> {
  const endpoint = `/api/exceptions/${encodeURIComponent(exceptionId)}/dismiss`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<TaskExceptionMutationResponse>(res);
}

/**
 * Reopens a resolved or dismissed exception.
 * Calls POST /api/exceptions/:exceptionId/reopen
 */
export async function reopenTaskException(
  exceptionId: string,
  payload?: { reason?: string }
): Promise<TaskExceptionMutationResponse> {
  const endpoint = `/api/exceptions/${encodeURIComponent(exceptionId)}/reopen`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  return safeApiJson<TaskExceptionMutationResponse>(res);
}

// ============================================================================
// Step 3.2 — Meeting-to-Meeting Continuity & Unresolved Commitment Tracking
// ============================================================================

import type {
  ContinuityItem,
  GetMeetingContinuityResponse,
  ResolveContinuityItemPayload,
  ResolveContinuityItemResponse
} from '../types';

export type {
  ContinuityItem,
  GetMeetingContinuityResponse,
  ResolveContinuityItemPayload,
  ResolveContinuityItemResponse
};

/**
 * Step 3.2 — Retrieves unresolved commitments, decisions, deferred topics, and blockers from prior meetings.
 * Calls GET /api/projects/:projectId/meetings/:meetingId/continuity (or /api/projects/:projectId/continuity if no meetingId)
 */
export async function getMeetingContinuity(
  projectId: string,
  meetingId?: string
): Promise<GetMeetingContinuityResponse> {
  const endpoint = meetingId
    ? `/api/projects/${encodeURIComponent(projectId)}/meetings/${encodeURIComponent(meetingId)}/continuity`
    : `/api/projects/${encodeURIComponent(projectId)}/continuity`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<GetMeetingContinuityResponse>(res);
}

/**
 * Step 3.2 — Explicitly updates or resolves a carried-forward continuity item (e.g. resolved, superseded, deferred, cancelled).
 * Calls POST /api/projects/:projectId/meetings/:meetingId/continuity/resolve
 */
export async function resolveContinuityItem(
  projectId: string,
  meetingId: string,
  payload: ResolveContinuityItemPayload
): Promise<ResolveContinuityItemResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/meetings/${encodeURIComponent(meetingId)}/continuity/resolve`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<ResolveContinuityItemResponse>(res);
}

// ============================================================================
// Step 3.3D — Persistent Follow-Up Recommendations & Human Approval Lifecycle
// ============================================================================

import type {
  FollowUpRecommendationType,
  FollowUpRecommendationStatus,
  FollowUpRecommendationApplyAction,
  FollowUpRecommendationRecord,
  FollowUpRecommendationHistoryEntry,
  ListFollowUpRecommendationsResponse,
  GenerateFollowUpRecommendationsResponse,
  ApplyFollowUpRecommendationPayload,
  FollowUpRecommendationActionResponse
} from '../types';

export type {
  FollowUpRecommendationType,
  FollowUpRecommendationStatus,
  FollowUpRecommendationApplyAction,
  FollowUpRecommendationRecord,
  FollowUpRecommendationHistoryEntry,
  ListFollowUpRecommendationsResponse,
  GenerateFollowUpRecommendationsResponse,
  ApplyFollowUpRecommendationPayload,
  FollowUpRecommendationActionResponse
};

export async function listProjectRecommendations(
  projectId: string,
  params?: {
    status?: string;
    type?: string;
    priority?: string;
    limit?: number;
    offset?: number;
  }
): Promise<ListFollowUpRecommendationsResponse> {
  let endpoint = `/api/projects/${encodeURIComponent(projectId)}/recommendations`;
  if (params) {
    const q = new URLSearchParams();
    if (params.status) q.append('status', params.status);
    if (params.type) q.append('type', params.type);
    if (params.priority) q.append('priority', params.priority);
    if (typeof params.limit === 'number') q.append('limit', String(params.limit));
    if (typeof params.offset === 'number') q.append('offset', String(params.offset));
    const qs = q.toString();
    if (qs) endpoint += `?${qs}`;
  }
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<ListFollowUpRecommendationsResponse>(res);
}

export async function generateProjectRecommendations(
  projectId: string
): Promise<GenerateFollowUpRecommendationsResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/recommendations/generate`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  return safeApiJson<GenerateFollowUpRecommendationsResponse>(res);
}

export async function approveRecommendation(
  projectId: string,
  recommendationId: string,
  payload?: { note?: string; expectedVersion?: number }
): Promise<FollowUpRecommendationActionResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/recommendations/${encodeURIComponent(recommendationId)}/approve`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  return safeApiJson<FollowUpRecommendationActionResponse>(res);
}

export async function dismissRecommendation(
  projectId: string,
  recommendationId: string,
  payload?: { reason?: string; expectedVersion?: number }
): Promise<FollowUpRecommendationActionResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/recommendations/${encodeURIComponent(recommendationId)}/dismiss`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  return safeApiJson<FollowUpRecommendationActionResponse>(res);
}

export async function snoozeRecommendation(
  projectId: string,
  recommendationId: string,
  payload: { snoozedUntil: string; reason?: string; expectedVersion?: number }
): Promise<FollowUpRecommendationActionResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/recommendations/${encodeURIComponent(recommendationId)}/snooze`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<FollowUpRecommendationActionResponse>(res);
}

export async function applyRecommendation(
  projectId: string,
  recommendationId: string,
  payload: ApplyFollowUpRecommendationPayload
): Promise<FollowUpRecommendationActionResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/recommendations/${encodeURIComponent(recommendationId)}/apply`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<FollowUpRecommendationActionResponse>(res);
}

// ============================================================================
// Step 3.3E — Continuity-Aware Follow-Up Agenda Generation
// ============================================================================

import type {
  FollowUpAgendaCategory,
  FollowUpAgendaItem,
  FollowUpManualAgendaItem,
  StructuredFollowUpAgenda,
  GenerateFollowUpAgendaRequest,
  GenerateFollowUpAgendaResponse
} from '../types';

export type {
  FollowUpAgendaCategory,
  FollowUpAgendaItem,
  FollowUpManualAgendaItem,
  StructuredFollowUpAgenda,
  GenerateFollowUpAgendaRequest,
  GenerateFollowUpAgendaResponse
};

export async function previewFollowUpAgenda(
  projectId: string,
  params?: {
    targetMeetingId?: string;
    followUpDraftId?: string;
    referenceDate?: string;
    maxItems?: number;
    maxPerCategory?: number;
    includeCategories?: FollowUpAgendaCategory[];
  }
): Promise<GenerateFollowUpAgendaResponse> {
  let endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups/agenda-preview`;
  if (params) {
    const q = new URLSearchParams();
    if (params.targetMeetingId) q.append('targetMeetingId', params.targetMeetingId);
    if (params.followUpDraftId) q.append('followUpDraftId', params.followUpDraftId);
    if (params.referenceDate) q.append('referenceDate', params.referenceDate);
    if (typeof params.maxItems === 'number') q.append('maxItems', String(params.maxItems));
    if (typeof params.maxPerCategory === 'number') q.append('maxPerCategory', String(params.maxPerCategory));
    if (params.includeCategories?.length) q.append('includeCategories', params.includeCategories.join(','));
    const qs = q.toString();
    if (qs) endpoint += `?${qs}`;
  }
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<GenerateFollowUpAgendaResponse>(res);
}

export async function generateOrSaveFollowUpAgenda(
  projectId: string,
  payload: GenerateFollowUpAgendaRequest
): Promise<GenerateFollowUpAgendaResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups/agenda`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  return safeApiJson<GenerateFollowUpAgendaResponse>(res);
}

export async function getFollowUpMeetingAgenda(
  projectId: string,
  followUpId: string
): Promise<{
  success: boolean;
  projectId: string;
  followUpId: string;
  status: string;
  generatedAgenda: string;
  userAuthoredAgenda?: string | null;
  structuredAgenda?: StructuredFollowUpAgenda | null;
  agendaGeneratedAt?: string | null;
  agendaReferenceDate?: string | null;
}> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups/${encodeURIComponent(followUpId)}/agenda`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson(res);
}

export async function updateFollowUpDraftManualAgenda(
  projectId: string,
  followUpId: string,
  payload: {
    manualItems?: FollowUpManualAgendaItem[];
    userAuthoredAgenda?: string;
  }
): Promise<{ success: boolean; message: string; meeting: any }> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups/${encodeURIComponent(followUpId)}/agenda`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson(res);
}

// ============================================================================
// Step 3.3F — Notification Routing & Escalation Outcomes
// ============================================================================

import type {
  EscalationTier,
  EscalationRoutingRole,
  NotificationRoutingOutcome
} from '../types';

export type {
  EscalationTier,
  EscalationRoutingRole,
  NotificationRoutingOutcome
};

export async function getProjectNotificationOutcomes(
  projectId: string
): Promise<{
  success: boolean;
  projectId: string;
  count: number;
  outcomes: NotificationRoutingOutcome[];
}> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/notifications/outcomes`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson(res);
}

// ============================================================================
// Step 3.6 — Follow-Up Meetings & Rescheduling
// ============================================================================

import type {
  FollowUpMeeting,
  FollowUpMeetingStatus,
  FollowUpRecommendationItem,
  FollowUpRecommendationsResponse,
  FollowUpListCounts,
  FollowUpListResponse,
  CreateFollowUpRequest,
  UpdateFollowUpRequest,
  RescheduleFollowUpRequest,
  FollowUpActionResponse
} from '../types';

export type {
  FollowUpMeeting,
  FollowUpMeetingStatus,
  FollowUpRecommendationItem,
  FollowUpRecommendationsResponse,
  FollowUpListCounts,
  FollowUpListResponse,
  CreateFollowUpRequest,
  UpdateFollowUpRequest,
  RescheduleFollowUpRequest,
  FollowUpActionResponse
};

export async function listProjectFollowUps(
  projectId: string,
  filters?: { status?: FollowUpMeetingStatus; taskId?: string; exceptionId?: string }
): Promise<FollowUpListResponse> {
  const q = new URLSearchParams();
  if (filters?.status) q.append('status', filters.status);
  if (filters?.taskId) q.append('taskId', filters.taskId);
  if (filters?.exceptionId) q.append('exceptionId', filters.exceptionId);
  const qs = q.toString();
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups${qs ? `?${qs}` : ''}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<FollowUpListResponse>(res);
}

export async function listFollowUpRecommendations(
  projectId: string
): Promise<FollowUpRecommendationsResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups/recommendations`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return safeApiJson<FollowUpRecommendationsResponse>(res);
}

export async function createFollowUpMeeting(
  projectId: string,
  payload: CreateFollowUpRequest
): Promise<FollowUpActionResponse> {
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/follow-ups`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<FollowUpActionResponse>(res);
}

export async function updateFollowUpMeeting(
  meetingId: string,
  payload: UpdateFollowUpRequest
): Promise<FollowUpActionResponse> {
  const endpoint = `/api/follow-ups/${encodeURIComponent(meetingId)}`;
  const res = await apiFetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<FollowUpActionResponse>(res);
}

export async function confirmFollowUpMeeting(
  meetingId: string
): Promise<FollowUpActionResponse> {
  const endpoint = `/api/follow-ups/${encodeURIComponent(meetingId)}/confirm`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userConfirmed: true })
  });
  return safeApiJson<FollowUpActionResponse>(res);
}

export async function rescheduleFollowUpMeeting(
  meetingId: string,
  payload: RescheduleFollowUpRequest
): Promise<FollowUpActionResponse> {
  const endpoint = `/api/follow-ups/${encodeURIComponent(meetingId)}/reschedule`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return safeApiJson<FollowUpActionResponse>(res);
}

export async function cancelFollowUpMeeting(
  meetingId: string,
  reason?: string
): Promise<FollowUpActionResponse> {
  const endpoint = `/api/follow-ups/${encodeURIComponent(meetingId)}/cancel`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(reason ? { reason } : {}) })
  });
  return safeApiJson<FollowUpActionResponse>(res);
}

export async function completeFollowUpMeeting(
  meetingId: string,
  outcomeNotes?: string
): Promise<FollowUpActionResponse> {
  const endpoint = `/api/follow-ups/${encodeURIComponent(meetingId)}/complete`;
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(outcomeNotes ? { outcomeNotes } : {}) })
  });
  return safeApiJson<FollowUpActionResponse>(res);
}



