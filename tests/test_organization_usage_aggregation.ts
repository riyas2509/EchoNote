import assert from "node:assert/strict";
import { aggregateOrganizationUsage } from "../lib/organizationUsageRoutes.ts";

function makeDb(data: Record<string, Record<string, any>>, recordingsOverride?: any[]) {
  const collections: Record<string, any[]> = {
    organizations: [{ id: "org_a", data: { ownerId: "owner_a" } }],
    orgMembers: [
      { id: "m1", data: { orgId: "org_a", userId: "owner_a", status: "active" } },
      { id: "m2", data: { orgId: "org_a", userId: "staff_a", status: "active" } },
      { id: "m3", data: { orgId: "org_a", userId: "inactive_a", status: "deactivated" } },
      { id: "m4", data: { orgId: "org_other", userId: "foreign_a", status: "active" } },
    ],
    recordings: recordingsOverride || [
      { id: "r1", data: { userId: "owner_a", storagePath: "recordings/owner/a.wav", fileSize: 1024, status: "completed" } },
      { id: "r2", data: { userId: "staff_a", storagePath: "recordings/staff/b.wav", fileSizeBytes: 2048, status: "processing" } },
      { id: "r3", data: { userId: "inactive_a", storagePath: "recordings/inactive/c.wav", fileSize: 4096 } },
      { id: "r4", data: { userId: "owner_a", storagePath: "recordings/owner/deleted.wav", fileSize: 8192, deletedAt: "2026-01-01" } },
    ],
    aiUsageLogs: [
      { id: "log1", data: { userId: "owner_a", estimatedCost: 0.10, timestamp: new Date() } },
      { id: "log2", data: { userId: "staff_a", estimatedCost: 0.20, timestamp: new Date() } },
      { id: "log-old", data: { userId: "owner_a", estimatedCost: 9.99, timestamp: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) - 1) } },
      { id: "log-foreign", data: { userId: "foreign_a", estimatedCost: 50, timestamp: new Date() } },
    ],
  };
  return {
    collection(name: string) {
      const rows = collections[name] || [];
      return {
        doc(id: string) {
          const value = data[name]?.[id] ?? rows.find((row) => row.id === id)?.data;
          return { get: async () => ({ exists: value !== undefined, data: () => value }) };
        },
        where(field: string, op: string, value: any) {
          const filters: Array<[string, string, any]> = [[field, op, value]];
          const query: any = {
            where(nextField: string, nextOp: string, nextValue: any) {
              filters.push([nextField, nextOp, nextValue]);
              return query;
            },
            get: async () => ({
              docs: rows
                .filter((row) => filters.every(([filterField, filterOp, filterValue]) => {
                  const actual = row.data?.[filterField];
                  if (filterOp === "==") return actual === filterValue;
                  if (filterOp === "in") return Array.isArray(filterValue) && filterValue.includes(actual);
                  if (filterOp === ">=") return actual instanceof Date ? actual >= filterValue : new Date(actual).getTime() >= filterValue.getTime();
                  if (filterOp === "<") return actual instanceof Date ? actual < filterValue : new Date(actual).getTime() < filterValue.getTime();
                  return false;
                }))
                .map((row) => ({ id: row.id, data: () => row.data })),
            }),
          };
          return query;
        },
      };
    },
  };
}

async function run() {
  const db = makeDb({
    organizations: { org_a: { ownerId: "owner_a" } },
    users: {
      owner_a: { monthlyMinutesUsed: 12.5 },
      staff_a: { monthlyMinutesUsed: 4 },
      inactive_a: { monthlyMinutesUsed: 900 },
    },
    userAnalytics: {
      owner_a: { totalAIRequests: 3, totalInputTokens: 100, totalOutputTokens: 50, monthlyAICost: 0.25 },
      staff_a: { intelligenceRequestsUsed: 2, totalInputTokens: 30, totalOutputTokens: 20, monthlyAICost: 0.5 },
      inactive_a: { totalAIRequests: 99 },
    },
  });

  const summary = await aggregateOrganizationUsage(db as any, "org_a");
  assert.ok(summary);
  assert.equal(summary.activeMemberCount, 2);
  assert.equal(summary.monthlyMinutesUsed, 16.5);
  assert.equal(summary.aiRequestsProcessed, 5);
  assert.equal(summary.aiTokensProcessed, 200);
  assert.equal(summary.monthlyAiCost, 0.30);
  assert.equal(summary.recordedAudioBytes, 3072);
  assert.equal(summary.recordedAudioInventoryComplete, true);

  const incompleteDb = makeDb({
    organizations: { org_a: { ownerId: "owner_a" } },
    users: { owner_a: { monthlyMinutesUsed: 0 }, staff_a: { monthlyMinutesUsed: 0 } },
    userAnalytics: {},
  }, [{ id: "r-missing-size", data: { userId: "owner_a", storagePath: "recordings/owner/unknown.wav" } }]);
  const incomplete = await aggregateOrganizationUsage(incompleteDb as any, "org_a");
  assert.ok(incomplete);
  assert.equal(incomplete.monthlyMinutesUsed, 0);
  assert.equal(incomplete.aiRequestsProcessed, 0);
  assert.equal(incomplete.recordedAudioBytes, null);
  assert.equal(incomplete.recordedAudioInventoryComplete, false);

  const missing = await aggregateOrganizationUsage(makeDb({}) as any, "org_missing");
  assert.equal(missing, null);

  await assert.rejects(() => aggregateOrganizationUsage(db as any, "bad/org"));
  console.log("PASS: organization usage aggregation is tenant-scoped, excludes inactive members and deleted recordings, and fails closed for incomplete storage inventory.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
