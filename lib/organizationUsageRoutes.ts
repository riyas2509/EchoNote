import type express from "express";

type FirestoreLike = {
  collection(name: string): any;
};

export interface OrganizationUsageSummary {
  organizationId: string;
  activeMemberCount: number;
  monthlyMinutesUsed: number | null;
  aiRequestsProcessed: number;
  aiTokensProcessed: number;
  monthlyAiCost: number;
  recordedAudioBytes: number | null;
  recordedAudioInventoryComplete: boolean;
  memberCountComplete: boolean;
  generatedAt: string;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

/**
 * Computes an organization-scoped usage snapshot from canonical member, user,
 * userAnalytics and recording documents. It never trusts client-supplied IDs
 * or organization-level display counters as usage evidence.
 */
export async function aggregateOrganizationUsage(
  db: FirestoreLike,
  organizationId: string
): Promise<OrganizationUsageSummary | null> {
  const cleanOrgId = String(organizationId || "").trim();
  if (!cleanOrgId || cleanOrgId.includes("/")) throw new Error("Invalid organization ID.");

  const orgSnap = await db.collection("organizations").doc(cleanOrgId).get();
  if (!orgSnap.exists) return null;
  const org = orgSnap.data() || {};

  const memberSnap = await db.collection("orgMembers").where("orgId", "==", cleanOrgId).get();
  const memberIds = new Set<string>();
  for (const memberDoc of memberSnap.docs || []) {
    const member = memberDoc.data() || {};
    if (member.status === "active" && typeof member.userId === "string" && member.userId.trim()) {
      memberIds.add(member.userId.trim());
    }
  }
  if (typeof org.ownerId === "string" && org.ownerId.trim()) memberIds.add(org.ownerId.trim());

  const userIds = Array.from(memberIds);
  const [userDocs, analyticsDocs] = await Promise.all([
    Promise.all(userIds.map((uid) => db.collection("users").doc(uid).get())),
    Promise.all(userIds.map((uid) => db.collection("userAnalytics").doc(uid).get())),
  ]);

  let monthlyMinutesUsed = 0;
  let memberCountComplete = true;
  for (const userDoc of userDocs) {
    if (!userDoc.exists) {
      memberCountComplete = false;
      continue;
    }
    const user = userDoc.data() || {};
    const value = finiteNonNegative(user.monthlyMinutesUsed ?? user.minutesUsed ?? 0);
    if (value === null) memberCountComplete = false;
    else monthlyMinutesUsed += value;
  }

  let aiRequestsProcessed = 0;
  let aiTokensProcessed = 0;
  for (const analyticsDoc of analyticsDocs) {
    if (!analyticsDoc.exists) continue; // No analytics document means no tracked AI activity yet.
    const analytics = analyticsDoc.data() || {};
    const requests = finiteNonNegative(analytics.totalAIRequests ?? analytics.intelligenceRequestsUsed);
    const inputTokens = finiteNonNegative(analytics.totalInputTokens);
    const outputTokens = finiteNonNegative(analytics.totalOutputTokens);
    if (requests !== null) aiRequestsProcessed += requests;
    if (inputTokens !== null) aiTokensProcessed += inputTokens;
    if (outputTokens !== null) aiTokensProcessed += outputTokens;
  }

  // userAnalytics.monthlyAICost is incremented without a month rollover by
  // aiTracker. It is therefore not a trustworthy monthly source. Calculate
  // the current UTC calendar month from timestamped canonical usage logs.
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  let monthlyAiCost = 0;
  const monthlyUsageSnapshots = await Promise.all(
    chunks(userIds, 30).map((ids) =>
      db.collection("aiUsageLogs")
        .where("userId", "in", ids)
        .where("timestamp", ">=", monthStart)
        .where("timestamp", "<", nextMonthStart)
        .get()
    )
  );
  for (const usageSnap of monthlyUsageSnapshots) {
    for (const usageDoc of usageSnap.docs || []) {
      const usage = usageDoc.data() || {};
      const cost = finiteNonNegative(usage.estimatedCost);
      if (cost !== null) monthlyAiCost += cost;
    }
  }

  // Firestore 'in' supports up to 30 values. The storage figure is deliberately
  // limited to recording assets and is unavailable if any active asset lacks
  // authoritative size metadata; it is not mislabeled as all workspace storage.
  const recordingSnapshots = await Promise.all(
    chunks(userIds, 30).map((ids) =>
      ids.length
        ? db.collection("recordings").where("userId", "in", ids).get()
        : Promise.resolve({ docs: [] })
    )
  );
  let recordedAudioBytes = 0;
  let recordedAudioInventoryComplete = true;
  for (const snapshot of recordingSnapshots) {
    for (const recordingDoc of snapshot.docs || []) {
      const recording = recordingDoc.data() || {};
      if (!recording.storagePath || recording.deletedAt || recording.trashedAt || recording.isDeleted === true) continue;
      const size = finiteNonNegative(recording.fileSizeBytes ?? recording.fileSize);
      if (size === null) recordedAudioInventoryComplete = false;
      else recordedAudioBytes += size;
    }
  }

  // Normalize currency output to 8 decimal places to avoid exposing
  // binary floating-point accumulation artifacts in API responses.
  monthlyAiCost = Math.round((monthlyAiCost + Number.EPSILON) * 1e8) / 1e8;

  return {
    organizationId: cleanOrgId,
    activeMemberCount: userIds.length,
    monthlyMinutesUsed: memberCountComplete ? monthlyMinutesUsed : null,
    aiRequestsProcessed,
    aiTokensProcessed,
    monthlyAiCost,
    recordedAudioBytes: recordedAudioInventoryComplete ? recordedAudioBytes : null,
    recordedAudioInventoryComplete,
    memberCountComplete,
    generatedAt: new Date().toISOString(),
  };
}

export function registerOrganizationUsageRoutes(deps: {
  app: express.Express;
  db: FirestoreLike;
  requireAuth: express.RequestHandler;
  requireOrgAdmin: express.RequestHandler;
}): void {
  const { app, db, requireAuth, requireOrgAdmin } = deps;
  app.get(
    "/api/organizations/:organizationId/usage-summary",
    requireAuth,
    requireOrgAdmin,
    async (req: express.Request, res: express.Response) => {
      try {
        const result = await aggregateOrganizationUsage(db, req.params.organizationId);
        if (!result) return res.status(404).json({ error: "NOT_FOUND", message: "Organization not found." });
        return res.json({ success: true, usage: result });
      } catch (error: any) {
        console.error("[OrganizationUsage] Summary failed:", error?.message || error);
        return res.status(500).json({ error: "USAGE_SUMMARY_FAILED", message: "Unable to calculate organization usage from authoritative records." });
      }
    }
  );
}
