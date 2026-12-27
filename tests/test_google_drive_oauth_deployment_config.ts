import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const deploy = readFileSync(new URL("../scripts/deploy-cloud-run.sh", import.meta.url), "utf8");
const setup = readFileSync(new URL("../scripts/setup-google-drive-oauth-secrets.sh", import.meta.url), "utf8");
const redirectUri = "https://echonote-25.vercel.app/app/integrations/google-drive/callback";

for (const name of [
  "echonote-google-drive-oauth-client-id",
  "echonote-google-drive-oauth-client-secret",
  "echonote-google-drive-oauth-state-secret",
]) {
  assert.ok(deploy.includes(name), `Cloud Run deployment must bind ${name}`);
  assert.ok(setup.includes(name), `Secret setup must provision ${name}`);
}
assert.ok(deploy.includes(`GOOGLE_DRIVE_OAUTH_REDIRECT_URI=${redirectUri}`));
assert.ok(deploy.includes("validate_google_drive_oauth_secrets"));
assert.ok(setup.includes("read -r -s"));
assert.ok(setup.includes('openssl rand -hex 32'));
assert.ok(setup.includes("roles/secretmanager.secretAccessor"));
assert.ok(!setup.includes("gcloud run deploy"));
assert.ok(!setup.includes("update-traffic"));

execFileSync("bash", ["-n", new URL("../scripts/deploy-cloud-run.sh", import.meta.url).pathname]);
execFileSync("bash", ["-n", new URL("../scripts/setup-google-drive-oauth-secrets.sh", import.meta.url).pathname]);
console.log("PASS: Google Drive OAuth production secrets, callback URL and deployment scripts are safely wired and syntactically valid.");
