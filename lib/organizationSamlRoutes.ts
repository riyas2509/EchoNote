import type express from "express";
import admin from "firebase-admin";
import {
  requireAuth,
  requireOrgRole,
  recordOrgAuditEvent,
  type AuthenticatedRequest,
} from "../middleware/auth.ts";

function cleanText(value: unknown, maxLength = 2048): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function normalizeCertificates(value: unknown): string[] {
  const candidates = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return candidates
    .map((entry) => cleanText(entry, 12000))
    .filter((entry) => entry.length > 0);
}

function isValidCertificate(value: string): boolean {
  return /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(value);
}

function resolveSamlProviderId(orgId: string, configuredId?: unknown): string {
  const configured = cleanText(configuredId, 128);
  if (configured.startsWith("saml.") && /^[a-zA-Z0-9._-]+$/.test(configured)) return configured;
  const slug = orgId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return `saml.${slug || "organization"}`.slice(0, 128);
}

function getIdentityPlatformAuth(tenantId?: string): any {
  const auth: any = admin.auth();
  return tenantId ? auth.tenantManager().authForTenant(tenantId) : auth;
}

function isMissingProviderError(error: any): boolean {
  const code = String(error?.code || "");
  return code.includes("configuration-not-found") || code.includes("not-found");
}

export function registerOrganizationSamlRoutes(app: express.Express, db: admin.firestore.Firestore): void {
  app.post(
    "/api/organizations/:organizationId/saml-config",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const organizationId = cleanText(req.params.organizationId, 128);
      const body = req.body || {};
      const displayName = cleanText(body.displayName, 128) || "Corporate SAML";
      const entityId = cleanText(body.entityId, 2048);
      const ssoUrl = cleanText(body.ssoUrl, 2048);
      const certificates = normalizeCertificates(body.x509Certificates);
      const enabled = body.enabled === true;
      const enforceSso = body.enforceSso === true;

      if (!entityId || !/^https:\/\//i.test(ssoUrl) || certificates.length === 0 || certificates.some(cert => !isValidCertificate(cert)) || (enforceSso && !enabled)) {
        return res.status(400).json({
          error: "INVALID_SAML_CONFIGURATION",
          message: "Provide an IdP Entity ID, an HTTPS SSO URL, and at least one valid PEM X.509 certificate. SSO enforcement also requires the provider to be enabled."
        });
      }

      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) return res.status(404).json({ error: "ORGANIZATION_NOT_FOUND", message: "Organization not found." });
        const org = orgSnap.data() || {};
        const security = org.securitySettings || {};
        const tenantId = cleanText(org.identityPlatformTenantId || security.identityPlatformTenantId, 128) || undefined;
        const providerId = resolveSamlProviderId(organizationId);
        const projectId = cleanText(process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID, 128);
        const callbackURL = cleanText(process.env.IDENTITY_PLATFORM_SAML_CALLBACK_URL, 2048)
          || (projectId ? `https://${projectId}.firebaseapp.com/__/auth/handler` : "");
        const rpEntityId = cleanText(process.env.IDENTITY_PLATFORM_SAML_RP_ENTITY_ID, 2048) || callbackURL;

        if (!callbackURL || !rpEntityId) {
          return res.status(503).json({
            error: "SAML_SERVICE_PROVIDER_METADATA_MISSING",
            message: "Identity Platform SAML callback metadata is unavailable. Configure IDENTITY_PLATFORM_SAML_CALLBACK_URL and IDENTITY_PLATFORM_SAML_RP_ENTITY_ID on the API service."
          });
        }

        const providerAuth = getIdentityPlatformAuth(tenantId);
        const providerOptions = {
          displayName,
          enabled,
          idpEntityId: entityId,
          ssoURL: ssoUrl,
          x509Certificates: certificates,
          rpEntityId,
          callbackURL,
        };

        let providerConfig: any;
        try {
          await providerAuth.getSAMLProviderConfig(providerId);
          providerConfig = await providerAuth.updateSAMLProviderConfig(providerId, providerOptions);
        } catch (lookupError: any) {
          if (!isMissingProviderError(lookupError)) throw lookupError;
          providerConfig = await providerAuth.createSAMLProviderConfig({ providerId, ...providerOptions });
        }

        const confirmedConfig = await providerAuth.getSAMLProviderConfig(providerId);
        if (!confirmedConfig || confirmedConfig.enabled !== enabled) {
          throw new Error("Identity Platform did not confirm the requested SAML provider state.");
        }

        const samlProvider = {
          providerId,
          displayName,
          entityId,
          ssoUrl,
          x509Certificates: certificates,
          enabled,
          status: enabled ? "active" : "configured",
          identityPlatformStatus: "synced",
          updatedAt: new Date().toISOString(),
        };

        await orgRef.update({
          "securitySettings.samlProvider": samlProvider,
          "securitySettings.samlStatus": enabled ? "enabled" : "disabled",
          "securitySettings.samlEntityId": entityId,
          "securitySettings.samlSsoUrl": ssoUrl,
          "securitySettings.samlCertificate": certificates[0],
          "securitySettings.ssoProtocol": "SAML",
          "securitySettings.ssoStatus": enabled ? "enabled" : "disabled",
          "securitySettings.ssoProviderType": "SAML",
          "securitySettings.enforceSso": enforceSso,
          updatedAt: new Date().toISOString(),
        });

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SAML_PROVIDER_CONFIGURED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: `SAML Identity Platform provider ${providerId} was ${enabled ? "enabled" : "configured disabled"}.`,
        });

        return res.json({
          success: true,
          samlProvider,
          identityPlatform: { configured: Boolean(confirmedConfig?.enabled === enabled), providerId },
          message: "SAML provider configuration was synchronized with Google Identity Platform. Complete an end-to-end sign-in test with the identity provider before enforcing SSO.",
        });
      } catch (error: any) {
        console.error("[OrganizationSAML] Provider synchronization failed:", error?.code || error?.message || error);
        return res.status(502).json({
          error: "SAML_PROVIDER_SYNC_FAILED",
          message: "Google Identity Platform could not synchronize this SAML provider. The organization configuration was not marked as synchronized.",
        });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/saml-config/test",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const organizationId = cleanText(req.params.organizationId, 128);
      try {
        const orgSnap = await db.collection("organizations").doc(organizationId).get();
        if (!orgSnap.exists) return res.status(404).json({ success: false, message: "Organization not found." });
        const org = orgSnap.data() || {};
        const security = org.securitySettings || {};
        const provider = security.samlProvider || {};
        const providerId = cleanText(provider.providerId, 128);
        if (!providerId || provider.identityPlatformStatus !== "synced") {
          return res.status(409).json({ success: false, message: "No synchronized SAML provider is saved for this organization." });
        }
        const tenantId = cleanText(org.identityPlatformTenantId || security.identityPlatformTenantId, 128) || undefined;
        const providerAuth = getIdentityPlatformAuth(tenantId);
        const config = await providerAuth.getSAMLProviderConfig(providerId);
        const success = Boolean(config?.enabled === true && provider.enabled === true);
        return res.status(success ? 200 : 409).json({
          success,
          providerId,
          providerEnabled: Boolean(config?.enabled),
          identityPlatformStatus: success ? "synced" : "disabled_or_mismatched",
          message: success
            ? "Google Identity Platform confirms the SAML provider exists and is enabled. A real SAML assertion sign-in is still required to validate the external IdP end to end."
            : "The saved SAML provider is not enabled in Google Identity Platform.",
        });
      } catch (error: any) {
        const missing = isMissingProviderError(error);
        return res.status(missing ? 404 : 502).json({
          success: false,
          message: missing
            ? "The SAML provider does not exist in Google Identity Platform."
            : "The SAML provider readiness check could not be completed.",
        });
      }
    }
  );

  app.delete(
    "/api/organizations/:organizationId/saml-config",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const organizationId = cleanText(req.params.organizationId, 128);
      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) return res.status(404).json({ error: "ORGANIZATION_NOT_FOUND", message: "Organization not found." });
        const org = orgSnap.data() || {};
        const security = org.securitySettings || {};
        if (security.enforceSso === true) {
          return res.status(409).json({
            error: "SSO_ENFORCEMENT_ACTIVE",
            message: "Disable SSO enforcement before deleting the organization's SAML provider. This prevents accidental lockout."
          });
        }
        const provider = security.samlProvider || {};
        const providerId = cleanText(provider.providerId, 128);
        if (providerId) {
          const tenantId = cleanText(org.identityPlatformTenantId || security.identityPlatformTenantId, 128) || undefined;
          const providerAuth = getIdentityPlatformAuth(tenantId);
          try {
            await providerAuth.deleteProviderConfig(providerId);
          } catch (error: any) {
            if (!isMissingProviderError(error)) throw error;
          }
        }
        await orgRef.update({
          "securitySettings.samlProvider": admin.firestore.FieldValue.delete(),
          "securitySettings.samlStatus": "disabled",
          "securitySettings.ssoStatus": "disabled",
          "securitySettings.enforceSso": false,
          updatedAt: new Date().toISOString(),
        });
        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SAML_PROVIDER_DELETED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: "SAML Identity Platform provider was removed.",
        });
        return res.json({ success: true });
      } catch (error: any) {
        console.error("[OrganizationSAML] Provider deletion failed:", error?.code || error?.message || error);
        return res.status(502).json({ error: "SAML_PROVIDER_DELETE_FAILED", message: "Google Identity Platform could not remove the SAML provider." });
      }
    }
  );
}
