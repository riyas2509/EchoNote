import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
const routes = readFileSync(new URL("../lib/organizationSamlRoutes.ts", import.meta.url), "utf8");

assert.match(server, /import\s*\{\s*registerOrganizationSamlRoutes\s*\}\s*from\s*["']\.\/lib\/organizationSamlRoutes\.ts["']/);
assert.match(server, /registerOrganizationSamlRoutes\(app,\s*db\)/);
assert.match(routes, /app\\.post\\(\\s*["']\/api\/organizations\/:organizationId\/saml-config["']/);
assert.match(routes, /app\\.post\\(\\s*["']\/api\/organizations\/:organizationId\/saml-config\/test["']/);
assert.match(routes, /app\\.delete\\(\\s*["']\/api\/organizations\/:organizationId\/saml-config["']/);
assert.equal((routes.match(/requireOrgRole\(db,\s*["']org_admin["']\)/g) || []).length, 3);
assert.match(routes, /createProviderConfig/);
assert.match(routes, /updateProviderConfig/);
assert.match(routes, /deleteProviderConfig/);
console.log("PASS: authenticated organization SAML create/update/test/delete routes are mounted in the production API.");
