import type express from "express";
import admin from "firebase-admin";
import {
  requireAuth,
  requireOrgRole,
  recordOrgAuditEvent,
  type AuthenticatedRequest,
} from "../middleware/auth.ts";
import { decryptSecret, encryptSecret, type EncryptedPayload } from "./integrationSecurity.ts";

function cleanText(value: unknown, maxLength = 2048): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function resolveOidcProviderId(orgId: string): string {
  const slug = orgId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return `oidc.${slug || "organization"}`.slice(0, 128);
}

function getIdentityPlatformAuth(tenantId?: string): any {
  const auth: any = admin.auth();
  return tenantId ? auth.tenantManager().authForTenant(tenantId) : auth;
}

function isMissingProviderError(error: any): boolean {
  const code = String(error?.code || "");
  return code.includes("configuration-not-found") || code.includes("not-found");
}

export function registerOrganizationOidcRoutes(app: express.Express, db: admin.firestore.Firestore): void {
  app.post(
    "/api/organizations/:organizationId/oidc-config",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const organizationId = cleanText(req.params.organizationId, 128);
      const body = req.body || {};
      const issuer = cleanText(body.issuer, 2048);
      const clientId = cleanText(body.clientId, 512);
      const displayName = cleanText(body.displayName, 128) || "Enterprise OIDC";
      const enabled = body.enabled !== false;
      const enforceSso = body.enforceSso === true;

      if (!/^https:\/\//i.test(issuer) || !clientId || (enforceSso && !enabled)) {
        return res.status(400).json({
          error: "INVALID_OIDC_CONFIGURATION",
          message: "Provide a valid HTTPS OIDC issuer and client ID. SSO enforcement requires an enabled provider."
        });
      }

      try {
        const orgRef = db.collection("organizations").doc(organizationId);
        const orgSnap = await orgRef.get();
        if (!orgSnap.exists) return res.status(404).json({ error: "ORGANIZATION_NOT_FOUND", message: "Organization not found." });
        const org = orgSnap.data() || {};
        const security = org.securitySettings || {};
        const tenantId = cleanText(org.identityPlatformTenantId || security.identityPlatformTenantId, 128) || undefined;
        const providerId = resolveOidcProviderId(organizationId);

        const secretsRef = orgRef.collection("securitySecrets").doc("sso_oauth");
        const secretsSnap = await secretsRef.get();
        const storedSecrets = secretsSnap.exists ? secretsSnap.data() || {} : {};
        let clientSecret = cleanText(body.clientSecret, 4096);
        let encryptedClientSecret: EncryptedPayload | undefined;

        if (clientSecret) {
          encryptedClientSecret = encryptSecret(clientSecret);
        } else if (storedSecrets.oidcClientSecretEncrypted) {
          encryptedClientSecret = storedSecrets.oidcClientSecretEncrypted as EncryptedPayload;
          clientSecret = decryptSecret(encryptedClientSecret);
        }

        if (!clientSecret) {
          return res.status(400).json({
            error: "OIDC_CLIENT_SECRET_REQUIRED",
            message: "Enter the OIDC client secret. It is stored encrypted and is never returned to the browser."
          });
        }

        const providerAuth = getIdentityPlatformAuth(tenantId);
        const providerOptions = {
          providerId,
          displayName,
          enabled,
          issuer,
          clientId,
          clientSecret,
          responseType: { code: true, idToken: false },
        };

        try {
          await providerAuth.getProviderConfig(providerId);
          await providerAuth.updateProviderConfig(providerId, {
            displayName,
            enabled,
            issuer,
            clientId,
            clientSecret,
            responseType: { code: true, idToken: false },
          });
        } catch (lookupError: any) {
          if (!isMissingProviderError(lookupError)) throw lookupError;
          await providerAuth.createProviderConfig(providerOptions);
        }

        const confirmedConfig = await providerAuth.getProviderConfig(providerId);
        if (!confirmedConfig || confirmedConfig.enabled !== enabled) {
          throw new Error("Identity Platform did not confirm the requested OIDC provider state.");
        }

        await secretsRef.set({
          oidcClientSecretEncrypted: encryptedClientSecret,
          updatedAt: new Date().toISOString(),
          updatedBy: req.user!.uid,
        }, { merge: true });

        const oidcProvider = {
          providerId,
          displayName,
          issuer,
          clientId,
          enabled,
          hasClientSecret: true,
          status: enabled ? "active" : "configured",
          identityPlatformStatus: "synced",
          updatedAt: new Date().toISOString(),
        };
        await orgRef.update({
          "securitySettings.oidcProvider": oidcProvider,
          "securitySettings.ssoConfig.providerId": providerId,
          "securitySettings.ssoConfig.protocol": "OIDC",
          "securitySettings.ssoProtocol": "OIDC",
          "securitySettings.ssoStatus": enabled ? "enabled" : "disabled",
          "securitySettings.ssoProviderType": "OIDC",
          "securitySettings.ssoIdpUrl": issuer,
          "securitySettings.enforceSso": enforceSso,
          updatedAt: new Date().toISOString(),
        });

        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SECURITY_UPDATED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: `OIDC Identity Platform provider ${providerId} was ${enabled ? "enabled" : "configured disabled"}.`,
        });

        return res.json({
          success: true,
          oidcProvider,
          identityPlatform: { configured: true, providerId },
          message: "OIDC provider synchronized with Google Identity Platform. Complete a real IdP sign-in test before enforcing SSO.",
        });
      } catch (error: any) {
        const message = String(error?.message || "");
        if (message.includes("ENCRYPTION_KEY_REQUIRED")) {
          return res.status(503).json({
            error: "OIDC_SECRET_ENCRYPTION_UNAVAILABLE",
            message: "OIDC client-secret encryption is not configured on this server. Configure the integration encryption key before saving provider credentials."
          });
        }
        console.error("[OrganizationOIDC] Provider synchronization failed:", error?.code || message || error);
        return res.status(502).json({
          error: "OIDC_PROVIDER_SYNC_FAILED",
          message: "Google Identity Platform could not synchronize this OIDC provider. The organization configuration was not marked as synchronized."
        });
      }
    }
  );

  app.post(
    "/api/organizations/:organizationId/oidc-config/test",
    requireAuth,
    requireOrgRole(db, "org_admin"),
    async (req: AuthenticatedRequest, res: express.Response) => {
      const organizationId = cleanText(req.params.organizationId, 128);
      try {
        const orgSnap = await db.collection("organizations").doc(organizationId).get();
        if (!orgSnap.exists) return res.status(404).json({ success: false, message: "Organization not found." });
        const org = orgSnap.data() || {};
        const security = org.securitySettings || {};
        const provider = security.oidcProvider || {};
        const providerId = cleanText(provider.providerId, 128);
        if (!providerId || provider.identityPlatformStatus !== "synced") {
          return res.status(409).json({ success: false, message: "No synchronized OIDC provider is saved for this organization." });
        }
        const tenantId = cleanText(org.identityPlatformTenantId || security.identityPlatformTenantId, 128) || undefined;
        const config = await getIdentityPlatformAuth(tenantId).getProviderConfig(providerId);
        const success = Boolean(
          config?.enabled === true
          && provider.enabled === true
          && config?.clientId === provider.clientId
          && config?.issuer === provider.issuer
        );
        return res.status(success ? 200 : 409).json({
          success,
          providerId,
          providerEnabled: Boolean(config?.enabled),
          identityPlatformStatus: success ? "synced" : "disabled_or_mismatched",
          message: success
            ? "Google Identity Platform confirms the OIDC provider exists, is enabled, and matches the saved issuer/client ID. A real IdP sign-in is still required to validate the full flow."
            : "The OIDC provider is disabled or does not match the saved organization configuration."
        });
      } catch (error: any) {
        const missing = isMissingProviderError(error);
        return res.status(missing ? 404 : 502).json({
          success: false,
          message: missing ? "The OIDC provider does not exist in Google Identity Platform." : "The OIDC provider readiness check could not be completed."
        });
      }
    }
  );

  app.delete(
    "/api/organizations/:organizationId/oidc-config",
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
            message: "Disable SSO enforcement before deleting the organization's OIDC provider. This prevents accidental lockout."
          });
        }
        const providerId = cleanText(security.oidcProvider?.providerId, 128);
        const tenantId = cleanText(org.identityPlatformTenantId || security.identityPlatformTenantId, 128) || undefined;
        if (providerId) {
          const providerAuth = getIdentityPlatformAuth(tenantId);
          try {
            await providerAuth.deleteProviderConfig(providerId);
          } catch (error: any) {
            if (!isMissingProviderError(error)) throw error;
          }
        }
        await orgRef.collection("securitySecrets").doc("sso_oauth").set({
          oidcClientSecretEncrypted: admin.firestore.FieldValue.delete(),
          updatedAt: new Date().toISOString(),
          updatedBy: req.user!.uid,
        }, { merge: true });
        await orgRef.update({
          "securitySettings.oidcProvider": admin.firestore.FieldValue.delete(),
          "securitySettings.ssoConfig.providerId": admin.firestore.FieldValue.delete(),
          "securitySettings.ssoStatus": "disabled",
          "securitySettings.enforceSso": false,
          updatedAt: new Date().toISOString(),
        });
        await recordOrgAuditEvent(db, {
          organizationId,
          actorUserId: req.user!.uid,
          actorEmail: req.user!.email || "Admin",
          action: "SECURITY_UPDATED",
          timestamp: new Date().toISOString(),
          source: "api",
          details: "OIDC Identity Platform provider was removed.",
        });
        return res.json({ success: true });
      } catch (error: any) {
        console.error("[OrganizationOIDC] Provider deletion failed:", error?.code || error?.message || error);
        return res.status(502).json({ error: "OIDC_PROVIDER_DELETE_FAILED", message: "Google Identity Platform could not remove the OIDC provider." });
      }
    }
  );
}
