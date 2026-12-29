import type { Express, Request, Response } from "express";
import { GoogleAuth } from "google-auth-library";
import { createHash } from "node:crypto";

const PROJECT_ID = "echonote-2509";
const SITE_KEY = "6LdCKlEuAAAAAAF0dkxY6wu30zk-hHXrX7u24y3n";
const EXPECTED_HOSTNAME = "echonote-25.vercel.app";
const ASSESSMENT_ENDPOINT = `https://recaptchaenterprise.googleapis.com/v1/projects/${PROJECT_ID}/assessments`;

type AssessmentResponse = {
  tokenProperties?: {
    valid?: boolean;
    invalidReason?: string;
    hostname?: string;
  };
  riskAnalysis?: { score?: number; reasons?: string[] };
};

const googleAuth = new GoogleAuth({
  scopes: ["https://www.googleapis.com/auth/cloud-platform"]
});
const consumedTokens = new Map<string, number>();
const ipWindows = new Map<string, { startedAt: number; count: number }>();

function admitRequest(ip: string, now = Date.now()): boolean {
  const current = ipWindows.get(ip);
  if (!current || now - current.startedAt >= 60_000) {
    ipWindows.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= 12) return false;
  current.count += 1;
  return true;
}

export function registerRecaptchaRoutes(app: Express): void {
  app.post("/api/security/recaptcha/verify", async (req: Request, res: Response) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    if (!admitRequest(ip)) {
      return res.status(429).json({
        success: false,
        code: "RECAPTCHA_RATE_LIMITED",
        message: "Too many verification attempts. Please wait and try again."
      });
    }

    const token = req.body?.token;
    if (typeof token !== "string" || token.length < 20 || token.length > 10_000) {
      return res.status(400).json({
        success: false,
        code: "RECAPTCHA_TOKEN_REQUIRED",
        message: "Complete the CAPTCHA challenge before continuing."
      });
    }

    const tokenHash = createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    for (const [hash, expiresAt] of consumedTokens) {
      if (expiresAt <= now) consumedTokens.delete(hash);
    }
    if (consumedTokens.has(tokenHash)) {
      return res.status(403).json({
        success: false,
        code: "RECAPTCHA_TOKEN_REPLAYED",
        message: "This CAPTCHA response has already been used. Please verify again."
      });
    }

    const controller = new AbortController();
    const assessmentTimeout = setTimeout(() => controller.abort(), 10_000);

    try {
      const client = await googleAuth.getClient();
      const response = await client.request<AssessmentResponse>({
        url: ASSESSMENT_ENDPOINT,
        method: "POST",
        signal: controller.signal,
        data: {
          event: {
            token,
            siteKey: SITE_KEY,
            userAgent: req.get("user-agent") || ""
          }
        }
      });
      const assessment = response.data;
      const properties = assessment.tokenProperties;
      if (!properties?.valid) {
        return res.status(403).json({
          success: false,
          code: "RECAPTCHA_INVALID",
          message: "CAPTCHA verification failed or expired. Please try again."
        });
      }
      if (properties.hostname !== EXPECTED_HOSTNAME) {
        return res.status(403).json({
          success: false,
          code: "RECAPTCHA_HOST_MISMATCH",
          message: "CAPTCHA verification came from an unapproved website."
        });
      }

      consumedTokens.set(tokenHash, now + 2 * 60_000);
      return res.json({
        success: true,
        verified: true,
        hostname: properties.hostname,
        score: typeof assessment.riskAnalysis?.score === "number"
          ? assessment.riskAnalysis.score
          : null
      });
    } catch (error: any) {
      // Log only provider metadata. Never log the submitted token, request body,
      // authorization headers, or raw provider response.
      const providerCode =
        typeof error?.response?.data?.error?.status === "string"
          ? error.response.data.error.status
          : typeof error?.code === "string"
            ? error.code
            : "UNKNOWN";
      const providerHttpStatus =
        typeof error?.response?.status === "number"
          ? error.response.status
          : null;
      const timedOut = controller.signal.aborted;
      console.error("[reCAPTCHA] Enterprise assessment failed:", {
        providerCode,
        providerHttpStatus,
        timedOut
      });
      return res.status(503).json({
        success: false,
        code: "RECAPTCHA_SERVICE_UNAVAILABLE",
        message: "Security verification is temporarily unavailable. Please try again shortly."
      });
    } finally {
      clearTimeout(assessmentTimeout);
    }
  });
}
