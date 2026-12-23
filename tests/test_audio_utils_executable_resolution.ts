/**
 * tests/test_audio_utils_executable_resolution.ts
 *
 * EchoNote Workstream 2, Step 2.4D.3 & Step 2.4D.5:
 * Dedicated Test Suite for Hardened FFmpeg & FFprobe Executable Path Resolution.
 *
 * Verifies:
 * 1. Explicit FFMPEG_PATH precedence when configured and valid.
 * 2. System FFmpeg (/usr/bin/ffmpeg) fallback when FFMPEG_PATH is unset.
 * 3. ffmpeg-static binary fallback for local development when system binary is absent.
 * 4. Invalid explicit FFMPEG_PATH fails clearly with configuration error (does not fall through).
 * 5. Explicit FFPROBE_PATH precedence when configured and valid.
 * 6. System FFprobe (/usr/bin/ffprobe) fallback when FFPROBE_PATH is unset.
 * 7. Missing FFprobe remains optional (reports hasProbe: false, available: true if FFmpeg exists).
 * 8. Invalid explicit FFPROBE_PATH fails clearly with configuration error (does not fall through).
 * 9. Absence of all FFmpeg executables produces available: false with descriptive error.
 * 10. configureFfmpegRuntime applies resolution and returns matching FfmpegAvailability.
 * 11. Existing directory supplied as FFMPEG_PATH or FFPROBE_PATH rejected (not regular file).
 * 12. Non-executable regular file on POSIX rejected (lacks X_OK).
 * 13. Whitespace-only FFMPEG_PATH / FFPROBE_PATH treated as unset.
 * 14. Filesystem stat/permission exceptions handled safely without crashing.
 * 15. Windows development behavior does not depend on POSIX executable bits.
 */

import assert from "assert";
import {
  resolveMediaExecutables,
  configureFfmpegRuntime,
  isFfmpegAvailable,
  validateExecutablePath,
  MediaExecutablesResolution,
  FfmpegAvailability
} from "../lib/audioUtils.ts";

console.log("================================================================================");
console.log("🔍 RUNNING AUDIO UTILS EXECUTABLE RESOLUTION TEST SUITE (STEP 2.4D.5)");
console.log("================================================================================\n");

let passed = 0;
let failed = 0;

function check(testId: string, description: string, condition: boolean, extra?: string) {
  if (condition) {
    console.log(`  ✅ PASS [${testId}]: ${description}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL [${testId}]: ${description}${extra ? ` -> ${extra}` : ""}`);
    failed++;
  }
}

// Helper mock filesystem generator
function createMockFs(existingPaths: string[]) {
  const set = new Set(existingPaths);
  return (p: string) => set.has(p);
}

// ------------------------------------------------------------------------------
// Test Group 1: FFmpeg Executable Resolution
// ------------------------------------------------------------------------------
console.log("--- Group 1: FFmpeg Resolution Precedence ---");

// 1.1 Explicit FFMPEG_PATH precedence
{
  const mockFs = createMockFs(["/custom/bin/ffmpeg", "/usr/bin/ffmpeg", "/local/node_modules/ffmpeg-static/ffmpeg"]);
  const res = resolveMediaExecutables({
    env: { FFMPEG_PATH: "/custom/bin/ffmpeg" },
    fsExists: mockFs,
    ffmpegStaticPath: "/local/node_modules/ffmpeg-static/ffmpeg"
  });
  check(
    "1.1",
    "Explicit valid FFMPEG_PATH takes highest precedence",
    res.ffmpegPath === "/custom/bin/ffmpeg" && res.ffmpegError === null
  );
}

// 1.2 System /usr/bin/ffmpeg fallback
{
  const mockFs = createMockFs(["/usr/bin/ffmpeg", "/local/node_modules/ffmpeg-static/ffmpeg"]);
  const res = resolveMediaExecutables({
    env: {},
    fsExists: mockFs,
    ffmpegStaticPath: "/local/node_modules/ffmpeg-static/ffmpeg"
  });
  check(
    "1.2",
    "System /usr/bin/ffmpeg takes precedence when FFMPEG_PATH is unset",
    res.ffmpegPath === "/usr/bin/ffmpeg" && res.ffmpegError === null
  );
}

// 1.3 ffmpeg-static fallback for local development
{
  const mockFs = createMockFs(["/local/node_modules/ffmpeg-static/ffmpeg.exe"]);
  const res = resolveMediaExecutables({
    env: {},
    fsExists: mockFs,
    ffmpegStaticPath: "/local/node_modules/ffmpeg-static/ffmpeg.exe"
  });
  check(
    "1.3",
    "ffmpeg-static is selected when FFMPEG_PATH and /usr/bin/ffmpeg are absent (local dev)",
    res.ffmpegPath === "/local/node_modules/ffmpeg-static/ffmpeg.exe" && res.ffmpegError === null
  );
}

// 1.4 Invalid explicit FFMPEG_PATH fails closed without falling through
{
  const mockFs = createMockFs(["/usr/bin/ffmpeg", "/local/node_modules/ffmpeg-static/ffmpeg"]);
  const res = resolveMediaExecutables({
    env: { FFMPEG_PATH: "/nonexistent/path/ffmpeg" },
    fsExists: mockFs,
    ffmpegStaticPath: "/local/node_modules/ffmpeg-static/ffmpeg"
  });
  check(
    "1.4",
    "Invalid explicit FFMPEG_PATH does not silently fall through to /usr/bin/ffmpeg or ffmpeg-static",
    res.ffmpegPath === null &&
      res.ffmpegError !== null &&
      res.ffmpegError.includes("Configured FFMPEG_PATH is invalid") &&
      res.ffmpegError.includes("/nonexistent/path/ffmpeg")
  );
}

// 1.5 No FFmpeg executable anywhere
{
  const mockFs = createMockFs([]);
  const res = resolveMediaExecutables({
    env: {},
    fsExists: mockFs,
    ffmpegStaticPath: null
  });
  check(
    "1.5",
    "Complete absence of FFmpeg produces clear unavailable error",
    res.ffmpegPath === null &&
      res.ffmpegError !== null &&
      res.ffmpegError.includes("not available in the current environment")
  );
}

// ------------------------------------------------------------------------------
// Test Group 2: FFprobe Executable Resolution
// ------------------------------------------------------------------------------
console.log("\n--- Group 2: FFprobe Resolution Precedence & Optionality ---");

// 2.1 Explicit FFPROBE_PATH precedence
{
  const mockFs = createMockFs(["/custom/bin/ffprobe", "/usr/bin/ffprobe"]);
  const res = resolveMediaExecutables({
    env: { FFPROBE_PATH: "/custom/bin/ffprobe" },
    fsExists: mockFs
  });
  check(
    "2.1",
    "Explicit valid FFPROBE_PATH takes highest precedence",
    res.ffprobePath === "/custom/bin/ffprobe" && res.ffprobeError === null
  );
}

// 2.2 System /usr/bin/ffprobe fallback
{
  const mockFs = createMockFs(["/usr/bin/ffprobe"]);
  const res = resolveMediaExecutables({
    env: {},
    fsExists: mockFs
  });
  check(
    "2.2",
    "System /usr/bin/ffprobe is selected when FFPROBE_PATH is unset",
    res.ffprobePath === "/usr/bin/ffprobe" && res.ffprobeError === null
  );
}

// 2.3 Invalid explicit FFPROBE_PATH fails closed without falling through
{
  const mockFs = createMockFs(["/usr/bin/ffprobe"]);
  const res = resolveMediaExecutables({
    env: { FFPROBE_PATH: "/bad/ffprobe" },
    fsExists: mockFs
  });
  check(
    "2.3",
    "Invalid explicit FFPROBE_PATH reports configuration error and does not fall through",
    res.ffprobePath === null &&
      res.ffprobeError !== null &&
      res.ffprobeError.includes("Configured FFPROBE_PATH is invalid") &&
      res.ffprobeError.includes("/bad/ffprobe")
  );
}

// 2.4 Missing FFprobe remains optional and distinguishes from FFmpeg
{
  const mockFs = createMockFs(["/usr/bin/ffmpeg"]);
  const res = resolveMediaExecutables({
    env: {},
    fsExists: mockFs
  });
  check(
    "2.4",
    "Missing FFprobe reports probe unavailable without affecting FFmpeg availability",
    res.ffmpegPath === "/usr/bin/ffmpeg" &&
      res.ffprobePath === null &&
      res.ffprobeError !== null &&
      res.ffprobeError.includes("FFprobe executable is not available")
  );
}

// ------------------------------------------------------------------------------
// Test Group 3: Runtime Availability & API Compatibility
// ------------------------------------------------------------------------------
console.log("\n--- Group 3: Runtime Configuration & API Compatibility ---");

// 3.1 configureFfmpegRuntime with both FFmpeg and FFprobe
{
  const availability = configureFfmpegRuntime({
    ffmpegPath: "/test/bin/ffmpeg",
    ffmpegError: null,
    ffprobePath: "/test/bin/ffprobe",
    ffprobeError: null
  });

  check(
    "3.1",
    "Runtime configuration exposes available: true and hasProbe: true",
    availability.available === true &&
      availability.path === "/test/bin/ffmpeg" &&
      availability.hasProbe === true &&
      availability.probePath === "/test/bin/ffprobe"
  );
}

// 3.2 configureFfmpegRuntime with FFmpeg but without FFprobe
{
  const availability = configureFfmpegRuntime({
    ffmpegPath: "/test/bin/ffmpeg",
    ffmpegError: null,
    ffprobePath: null,
    ffprobeError: "FFprobe not installed"
  });

  check(
    "3.2",
    "Missing probe still allows available: true for audio conversion/trimming",
    availability.available === true &&
      availability.path === "/test/bin/ffmpeg" &&
      availability.hasProbe === false &&
      availability.probeError === "FFprobe not installed"
  );
}

// 3.3 isFfmpegAvailable returns active resolution
{
  const status = isFfmpegAvailable();
  check(
    "3.3",
    "isFfmpegAvailable() preserves backward-compatible shape while adding probe telemetry",
    typeof status.available === "boolean" &&
      typeof status.hasProbe === "boolean" &&
      (status.path === undefined || typeof status.path === "string")
  );
}

// ------------------------------------------------------------------------------
// Test Group 4: Hardened Executable Path & Permission Validation (Step 2.4D.5)
// ------------------------------------------------------------------------------
console.log("\n--- Group 4: Hardened Path & Permission Validation ---");

// 4.1 Existing directory supplied as FFMPEG_PATH fails closed
{
  const res = resolveMediaExecutables({
    env: { FFMPEG_PATH: "/var/log" },
    fsStat: (p) => ({ isFile: () => p !== "/var/log" })
  });
  check(
    "4.1",
    "Existing directory supplied as FFMPEG_PATH fails closed (not a regular file)",
    res.ffmpegPath === null &&
      res.ffmpegError !== null &&
      res.ffmpegError.includes("not a regular file")
  );
}

// 4.2 Existing non-executable regular file on POSIX fails closed
{
  const res = resolveMediaExecutables({
    env: { FFMPEG_PATH: "/app/data/script.txt" },
    platform: "linux",
    fsStat: () => ({ isFile: () => true }),
    fsAccess: (p, mode) => {
      throw new Error("EACCES: permission denied");
    }
  });
  check(
    "4.2",
    "Existing regular file lacking POSIX X_OK permission fails closed",
    res.ffmpegPath === null &&
      res.ffmpegError !== null &&
      res.ffmpegError.includes("lacks executable permissions (X_OK)")
  );
}

// 4.3 Existing directory supplied as FFPROBE_PATH fails closed
{
  const res = resolveMediaExecutables({
    env: { FFPROBE_PATH: "/etc" },
    fsStat: (p) => ({ isFile: () => p !== "/etc" })
  });
  check(
    "4.3",
    "Existing directory supplied as FFPROBE_PATH fails closed (not a regular file)",
    res.ffprobePath === null &&
      res.ffprobeError !== null &&
      res.ffprobeError.includes("not a regular file")
  );
}

// 4.4 Whitespace-only FFMPEG_PATH is treated as unset and falls back to system /usr/bin/ffmpeg
{
  const res = resolveMediaExecutables({
    env: { FFMPEG_PATH: "   \t  \n  " },
    fsStat: (p) => ({ isFile: () => p === "/usr/bin/ffmpeg" }),
    fsAccess: () => {}
  });
  check(
    "4.4",
    "Whitespace-only FFMPEG_PATH is treated as unset and cleanly falls through to system binary",
    res.ffmpegPath === "/usr/bin/ffmpeg" && res.ffmpegError === null
  );
}

// 4.5 Whitespace-only FFPROBE_PATH is treated as unset and falls back to system /usr/bin/ffprobe
{
  const res = resolveMediaExecutables({
    env: { FFPROBE_PATH: "   " },
    fsStat: (p) => ({ isFile: () => p === "/usr/bin/ffprobe" }),
    fsAccess: () => {}
  });
  check(
    "4.5",
    "Whitespace-only FFPROBE_PATH is treated as unset and cleanly falls through to system binary",
    res.ffprobePath === "/usr/bin/ffprobe" && res.ffprobeError === null
  );
}

// 4.6 Filesystem stat/permission exceptions handled gracefully without crashing
{
  let threwException = false;
  let res: MediaExecutablesResolution | null = null;
  try {
    res = resolveMediaExecutables({
      env: { FFMPEG_PATH: "/restricted/ffmpeg" },
      fsStat: () => {
        throw new Error("EPERM: operation not permitted");
      }
    });
  } catch {
    threwException = true;
  }
  check(
    "4.6",
    "Filesystem stat/permission exception handled safely without throwing",
    !threwException &&
      res !== null &&
      res.ffmpegPath === null &&
      res.ffmpegError !== null &&
      res.ffmpegError.includes("EPERM")
  );
}

// 4.7 Windows behavior does not depend on POSIX executable bits
{
  let accessCalled = false;
  const res = resolveMediaExecutables({
    env: { FFMPEG_PATH: "C:\\tools\\ffmpeg.exe" },
    platform: "win32",
    fsStat: (p) => ({ isFile: () => p === "C:\\tools\\ffmpeg.exe" }),
    fsAccess: () => {
      accessCalled = true;
    }
  });
  check(
    "4.7",
    "Windows platform skips POSIX X_OK check and accepts valid regular file",
    res.ffmpegPath === "C:\\tools\\ffmpeg.exe" &&
      res.ffmpegError === null &&
      accessCalled === false
  );
}

// 4.8 validateExecutablePath direct verification
{
  const vDir = validateExecutablePath("/some/dir", {
    fsStat: () => ({ isFile: () => false })
  });
  const vMissing = validateExecutablePath("/missing", {
    fsStat: () => {
      throw new Error("ENOENT: no such file or directory");
    }
  });
  const vPosixOk = validateExecutablePath("/usr/bin/ffmpeg", {
    platform: "linux",
    fsStat: () => ({ isFile: () => true }),
    fsAccess: () => {}
  });
  check(
    "4.8",
    "validateExecutablePath accurately rejects directories/missing paths and accepts valid POSIX files",
    vDir.valid === false &&
      vMissing.valid === false &&
      vPosixOk.valid === true
  );
}

// Re-configure back to natural host resolution for subsequent test runners
configureFfmpegRuntime(resolveMediaExecutables());

console.log("\n================================================================================");
console.log(`Test Execution Summary: ${passed} Passed, ${failed} Failed`);
console.log("================================================================================\n");

if (failed > 0) {
  process.exit(1);
}
