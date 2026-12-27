import assert from "node:assert/strict";
import { verifyIdentityPlatformProvider } from "../lib/identityPlatformProviderReadiness.ts";

async function run() {
  assert.equal(await verifyIdentityPlatformProvider({}, "OIDC", undefined), false);
  assert.equal(await verifyIdentityPlatformProvider({
    getOIDCProviderConfig: async (id) => ({ enabled: id === "oidc.org-a" }),
  }, "OIDC", "oidc.org-a"), true);
  assert.equal(await verifyIdentityPlatformProvider({
    getOIDCProviderConfig: async () => ({ enabled: false }),
  }, "OIDC", "oidc.org-a"), false);
  assert.equal(await verifyIdentityPlatformProvider({
    getSAMLProviderConfig: async () => ({ enabled: true }),
  }, "SAML", "saml.org-a"), true);
  assert.equal(await verifyIdentityPlatformProvider({
    getOIDCProviderConfig: async () => { throw Object.assign(new Error("missing"), { code: "auth/configuration-not-found" }); },
  }, "OIDC", "oidc.missing"), false);
  assert.equal(await verifyIdentityPlatformProvider({
    getOIDCProviderConfig: async () => { throw Object.assign(new Error("permission"), { code: "permission-denied" }); },
  }, "OIDC", "oidc.unknown"), null);
  console.log("PASS: Identity Platform provider readiness distinguishes enabled, disabled, missing and unverifiable providers.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
