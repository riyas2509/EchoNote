import dotenv from "dotenv";
import path from "path";
import fs from "fs";

/**
 * Bootstrap environment loader for EchoNote backend.
 * Guarantees environment variables are populated before any application modules
 * (specifically Firebase Admin SDK) are imported and initialized.
 *
 * Load precedence:
 * 1. Existing process.env variables (preserved; dotenv does not overwrite)
 * 2. .env.local (local developer settings, git-ignored)
 * 3. .env (standard configuration file, git-ignored)
 */
export function bootstrapEnvironment(): void {
  const cwd = process.cwd();
  const envLocalPath = path.resolve(cwd, ".env.local");
  const envPath = path.resolve(cwd, ".env");

  // Load .env.local first (takes precedence over .env for unset keys)
  if (fs.existsSync(envLocalPath)) {
    dotenv.config({ path: envLocalPath });
  }

  // Load .env for any remaining unset keys
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }

  // Ensure loopback emulator traffic bypasses any developer shell HTTP(S)_PROXY
  if (
    process.env.LOCAL_EMULATOR_MODE === "true" ||
    process.env.FIRESTORE_EMULATOR_HOST ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST
  ) {
    const existing = (process.env.NO_PROXY || process.env.no_proxy || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      if (!existing.includes(host)) existing.push(host);
    }
    const merged = existing.join(",");
    process.env.NO_PROXY = merged;
    process.env.no_proxy = merged;
  }
}

// Execute immediately when imported as the entry module or first statement
bootstrapEnvironment();
