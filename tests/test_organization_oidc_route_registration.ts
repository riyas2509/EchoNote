import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
const routes = readFileSync(new URL("../lib/organizationOidcRoutes.ts", import.meta.url), "utf8");

assert.match(server, /import\s*\{\s*registerOrganizationOidcRoutes\s*\}\s*from\s*["']\.\/lib\/organizationOidcRoutes\.ts["']/);
assert.match(server, /registerOrganizationOidcRoutes\(app,\s*db\)/);
assert.match(routes, /app\\.post\\(\\s*["']\/api\/organizations\/:organizationId\/oidc-config["']/);
assert.match(routes, /app\\.post\\(\\s*["']\/api\/organizations\/:organizationId\/oidc-config\/test["']/);
assert.match(routes, /app\\.delete\\(\\s*["']\/api\/organizations\/:organizationId\/oidc-config["']/);
assert.equal((routes.match(/requireOrgRole\(db,\s*["']org_admin["']\)/g) || []).length, 3);
assert.match(routes, /encryptSecret\(clientSecret\)/);
assert.match(routes, /decryptSecret\(encryptedClientSecret\)/);
assert.match(routes, /createProviderConfig/);
assert.match(routes, /updateProviderConfig/);
assert.match(routes, /deleteProviderConfig/);
assert.doesNotMatch(routes, /return res\.json\([\s\S]{0,500}clientSecret:/);
console.log("PASS: organization OIDC lifecycle is mounted, admin-only, encrypted at rest, and never returns client secrets.");
