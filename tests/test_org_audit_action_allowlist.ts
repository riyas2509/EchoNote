import assert from "node:assert/strict";
import { CLIENT_ALLOWED_AUDIT_ACTIONS } from "../lib/organizationSecurityRoutes.ts";

const allowedClientActions = [
  "Transcript Generated",
  "Project Created",
  "Decision Intelligence Generated"
];
for (const action of allowedClientActions) {
  assert.equal(CLIENT_ALLOWED_AUDIT_ACTIONS.has(action), true, `Expected legitimate client action: ${action}`);
}

const serverOwnedActions = [
  "Subscription Changed",
  "Payment Completed",
  "API Key Generated",
  "API Key Revoked",
  "Organization Created",
  "Update Billing Contact",
  "AUTH_PERMITTED",
  "AUTH_DENIED_TENANT_ISOLATION",
  "SECURITY_EVENT_RESOLVED",
  "Anything Invented by a Client"
];
for (const action of serverOwnedActions) {
  assert.equal(CLIENT_ALLOWED_AUDIT_ACTIONS.has(action), false, `Client must not forge server-owned action: ${action}`);
}

for (const adminAction of ["Role Changed", "Integration Enabled", "Integration Disabled", "Integration Configured"]) {
  assert.equal(CLIENT_ALLOWED_AUDIT_ACTIONS.has(adminAction), true);
}

console.log("PASS: organization client audit actions are allowlisted; server-owned event names cannot be forged");
