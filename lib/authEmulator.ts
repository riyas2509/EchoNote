import { Auth, connectAuthEmulator } from 'firebase/auth';

const DEFAULT_AUTH_EMULATOR_HOST = '127.0.0.1:9099';

function parseLoopbackHost(rawHost: string): { host: string; port: number } {
  const trimmed = rawHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const parts = trimmed.split(':');
  if (parts.length !== 2) {
    throw new Error(`[Firebase Auth Emulator]: Invalid host "${rawHost}". Expected "host:port".`);
  }
  const host = parts[0].trim().toLowerCase();
  const port = parseInt(parts[1].trim(), 10);
  if (isNaN(port) || port <= 0 || port > 65535) {
    throw new Error(`[Firebase Auth Emulator]: Invalid port in "${rawHost}".`);
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`[Firebase Auth Emulator]: Non-loopback host "${host}" is not permitted.`);
  }
  return { host, port };
}

let isAuthEmulatorConnected = false;

/**
 * Opt-in local Firebase Auth Emulator connection.
 * Only activates when explicitly requested via VITE_USE_FIREBASE_AUTH_EMULATOR=true
 * in non-production environments, keeping default local dev decoupled unless opted in.
 */
export function maybeConnectLocalAuthEmulator(
  authInstance: Auth,
  optInFlag?: string,
  rawHost?: string,
  isProd: boolean = false
): boolean {
  if (isProd || optInFlag !== 'true' || isAuthEmulatorConnected) {
    return isAuthEmulatorConnected;
  }
  const effectiveHost = rawHost?.trim() || DEFAULT_AUTH_EMULATOR_HOST;
  const { host, port } = parseLoopbackHost(effectiveHost);
  connectAuthEmulator(authInstance, `http://${host}:${port}`, { disableWarnings: true });
  isAuthEmulatorConnected = true;
  return true;
}
