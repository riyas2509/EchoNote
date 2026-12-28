import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const serverSource = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
const routeSource = readFileSync(new URL("../lib/speakerRoutes.ts", import.meta.url), "utf8");

assert.match(serverSource, /import\s*\{\s*registerSpeakerRoutes\s*\}\s*from\s*["']\.\/lib\/speakerRoutes\.ts["']/);
assert.match(serverSource, /registerSpeakerRoutes\(\s*\{[\s\S]*?app,\s*db,\s*requireAuth,\s*authorizeRecordingAccess,\s*recordAuthAuditEvent,[\s\S]*?\}\s*\)/);
assert.match(routeSource, /app\.patch\(["']\/api\/recordings\/:id\/speakers["']/);
assert.match(routeSource, /requiredAction:\s*["']EDIT_CONTENT["']/);
console.log("PASS: production Express server mounts the authenticated speaker identity PATCH route.");
