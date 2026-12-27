export type IdentityProviderProtocol = "OIDC" | "SAML";

export interface IdentityPlatformAuthLike {
  getProviderConfig?: (providerId: string) => Promise<{ enabled?: boolean }>;
  getOIDCProviderConfig?: (providerId: string) => Promise<{ enabled?: boolean }>;
  getSAMLProviderConfig?: (providerId: string) => Promise<{ enabled?: boolean }>;
}

/**
 * Returns true only when Firebase Identity Platform confirms the exact provider
 * is enabled. False means missing/disabled; null means readiness could not be
 * established (for example missing IAM permission or unsupported SDK method).
 */
export async function verifyIdentityPlatformProvider(
  auth: IdentityPlatformAuthLike,
  protocol: IdentityProviderProtocol,
  providerId: string | undefined
): Promise<boolean | null> {
  const cleanProviderId = String(providerId || "").trim();
  if (!cleanProviderId) return false;

  const method = cleanProviderId === "microsoft.com" || cleanProviderId === "google.com"
    ? auth.getProviderConfig
    : protocol === "SAML"
      ? auth.getSAMLProviderConfig
      : auth.getOIDCProviderConfig;

  if (typeof method !== "function") return null;

  try {
    const config = await method.call(auth, cleanProviderId);
    return Boolean(config && config.enabled === true);
  } catch (error: any) {
    const code = String(error?.code || "");
    if (code.includes("configuration-not-found") || code.includes("not-found")) return false;
    return null;
  }
}
