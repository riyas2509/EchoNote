/**
 * scripts/verify-workstream-2.ts
 *
 * EchoNote Workstream 2 Master Verification Suite
 *
 * Deterministic, hermetic aggregate runner executing all Workstream 2 test suites
 * sequentially without shell interpolation or external dependencies.
 *
 * Enforces fail-closed reporting: continues through all suites and returns exit code 1
 * if any suite fails.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

export interface Ws2SuiteDefinition {
  id: string;
  name: string;
  requirement: string;
  filePath: string;
  env?: Record<string, string>;
}

export const WORKSTREAM_2_SUITES: Ws2SuiteDefinition[] = [
  // 1. Quota Service & Reconciliation Lock Lifecycle
  {
    id: 'WS2-QUOTA-01',
    name: 'Transcription Quota Service, Leases, Holds, Scavenger & Reconciliation Locks',
    requirement: 'Req 4 (Quota & Fencing)',
    filePath: 'tests/test_transcription_quota_service.ts'
  },
  // 2. Recording Stream Lifecycle & SPA Navigation Guard
  {
    id: 'WS2-LIFECYCLE-01',
    name: 'Recording Stream Lifecycle, Deferred Teardown & SPA Navigation Guard',
    requirement: 'Req 21 (Live Microphone Capture)',
    filePath: 'tests/test_recording_stream_lifecycle.ts'
  },
  // 3. Multi-Project Association & Hydration
  {
    id: 'WS2-01',
    name: 'Multi-Project Association Transaction Safety',
    requirement: 'Req 6 (Multi-Project Association)',
    filePath: 'tests/test_ws2_01_missing_transcription_association.ts'
  },
  {
    id: 'WS2-SEC04',
    name: 'Shared Project Hydration & OwnerLease Lifecycle',
    requirement: 'Req 6 (Multi-Project Association)',
    filePath: 'tests/test_sec04_shared_project_hydration.ts'
  },
  // 4. Live Microphone & Duplicate Audio Detection
  {
    id: 'WS2-02',
    name: 'Live Microphone Duplicate Detection',
    requirement: 'Req 4K/4L & Req 21',
    filePath: 'tests/test_ws2_02_live_mic_duplicate_detection.ts'
  },
  {
    id: 'WS2-DUP-01',
    name: 'Duplicate Audio Detection & Modal Resolution',
    requirement: 'Req 4K/4L (Duplicate Detection)',
    filePath: 'tests/test_duplicate_audio_detection.ts'
  },
  {
    id: 'WS2-STEP4KR',
    name: 'Step 4K Safety Remediations & Reservation Checks',
    requirement: 'Req 4K/4L (Admission Control)',
    filePath: 'tests/test_step4kr_safety_remediations.ts'
  },
  {
    id: 'WS2-STEP4KS',
    name: 'Step 4K Reservation Lifecycle & Admission Enforcement',
    requirement: 'Req 4K/4L (Admission Control)',
    filePath: 'tests/test_step4ks_reservation_lifecycle.ts'
  },
  {
    id: 'WS2-STEP4LS',
    name: 'Step 4L Admission Ordering Pipeline',
    requirement: 'Req 4K/4L (Admission Control)',
    filePath: 'tests/test_step4ls_admission_ordering.ts'
  },
  // 5. Reservation Leases, Heartbeat & Route Protection
  {
    id: 'WS2-04A',
    name: 'Renewable Reservation Leases',
    requirement: 'Req 4 (Leases & Scavenging)',
    filePath: 'tests/test_ws2_04_renewable_reservation_lease.ts'
  },
  {
    id: 'WS2-04B',
    name: 'Transcription Route Heartbeat & Disconnect Detection',
    requirement: 'Req 4 (Route Protection)',
    filePath: 'tests/test_ws2_04_transcription_route_heartbeat.ts'
  },
  // 6. Legacy Endpoint Retirement
  {
    id: 'WS2-06',
    name: 'Legacy Transcription Endpoint Permanent Retirement (HTTP 410)',
    requirement: 'Req 4 & Req 21 (API Hygiene)',
    filePath: 'tests/test_ws2_06_legacy_endpoint_retirement.ts'
  },
  // 7. Unassociated Meetings Pool
  {
    id: 'WS2-07',
    name: 'Bounded Unassociated Meeting Pool & Query Optimization',
    requirement: 'Req 6 (Recording Management)',
    filePath: 'tests/test_ws2_07_unassociated_meetings_query_optimization.ts'
  },
  // 8. Project Search & History
  {
    id: 'WS2-SEARCH-01',
    name: 'Project Search History Persistence & Filtering',
    requirement: 'Req 7 (Project Search)',
    filePath: 'tests/test_ah185_project_search_history.ts'
  },
  {
    id: 'WS2-SEARCH-02',
    name: 'Project Search Server Route & Tenant Boundary',
    requirement: 'Req 7 (Project Search)',
    filePath: 'tests/test_phase1b_step2_2_project_search.ts'
  },
  {
    id: 'WS2-SEARCH-03',
    name: 'Project Search & Meeting API Client Conformance',
    requirement: 'Req 6 & Req 7',
    filePath: 'tests/test_project_search_and_meetings.ts'
  },
  // 9. Audio Utilities
  {
    id: 'WS2-AUDIO-01',
    name: 'Audio Utility Executable Resolution Regression',
    requirement: 'Shared Audio Utilities (supporting infrastructure; separate from deferred Req 8)',
    filePath: 'tests/test_audio_utils_executable_resolution.ts'
  },
  // 10. Zoom Webhook & Import Integration (Phase 1)
  {
    id: 'WS2-ZOOM-01',
    name: 'Zoom Webhook CRC Challenge & Signature Ingestion',
    requirement: 'Req 5 & Req 27 (Zoom Phase 1)',
    filePath: 'tests/test_phase1b_step1_3a_zoom_webhook_ingestion.ts'
  },
  {
    id: 'WS2-ZOOM-02',
    name: 'Zoom Recording Import Queue & Transcription Trigger',
    requirement: 'Req 5 & Req 27 (Zoom Phase 1)',
    filePath: 'tests/test_phase1b_step1_3b_zoom_recording_import.ts'
  },
  {
    id: 'WS2-ZOOM-03',
    name: 'Durable Zoom Processing & Replay Safety',
    requirement: 'Req 5 & Req 27 (Zoom Phase 1)',
    filePath: 'tests/test_phase1b_step1_3c_durable_zoom_processing.ts'
  },
  {
    id: 'WS2-05',
    name: 'Zoom Import Safeguards & Deduplication',
    requirement: 'Req 5 & Req 27 (Zoom Phase 1)',
    filePath: 'tests/test_ws2_05_zoom_import_safeguards.ts'
  },
  {
    id: 'WS2-08',
    name: 'Integration UI Security Polish & Zoom URL Resolution',
    requirement: 'Req 5 & Req 22 (UI Security)',
    filePath: 'tests/test_ws2_08_integrations_ui_security_polish.ts'
  },
  // 11. Microsoft Teams Webhook Redaction & Merge
  {
    id: 'WS2-09',
    name: 'Teams Webhook Backend Redaction & Safe Credential Merge',
    requirement: 'Req 5 & Req 22 (Integration Security)',
    filePath: 'tests/test_ws2_09_teams_webhook_backend_redaction.ts'
  },
  // 12. Container Tag & Dockerfile Invariants
  {
    id: 'WS2-CONTAINER-01',
    name: 'Dockerfile & Container Tag Safety Invariants',
    requirement: 'Container Infrastructure Safety',
    filePath: 'tests/test_dockerfile_and_tag_safety.ts'
  }
];

interface ExecutionResult {
  id: string;
  name: string;
  requirement: string;
  filePath: string;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  outputSnippet?: string;
  detectedCount?: string;
}

function extractReliableCount(stdout: string): string | undefined {
  // Pattern 1: "Test Execution Complete: X passed, Y failed"
  const m1 = stdout.match(/Test Execution Complete:\s*(\d+)\s+passed,\s*(\d+)\s+failed/i);
  if (m1) return `${m1[1]} passed, ${m1[2]} failed`;

  // Pattern 2: "SUMMARY: X PASSED, Y FAILED"
  const m2 = stdout.match(/SUMMARY:\s*(\d+)\s+PASSED,\s*(\d+)\s+FAILED/i);
  if (m2) return `${m2[1]} passed, ${m2[2]} failed`;

  // Pattern 3: "X passed, Y failed (Total: Z)"
  const m3 = stdout.match(/(\d+)\s+passed,\s*(\d+)\s+failed\s*\(Total:\s*(\d+)\)/i);
  if (m3) return `${m3[1]} passed, ${m3[2]} failed (total: ${m3[3]})`;

  // Pattern 4: "X/Y tests passed"
  const m4 = stdout.match(/(\d+)\/(\d+)\s+tests?\s+passed/i);
  if (m4) return `${m4[1]}/${m4[2]} passed`;

  return undefined;
}

async function main() {
  console.log('================================================================================');
  console.log('🚀 ECHONOTE WORKSTREAM 2: MASTER VERIFICATION RUNNER');
  console.log(`📋 Total Selected Hermetic Suites: ${WORKSTREAM_2_SUITES.length}`);
  console.log('================================================================================\n');

  const tsxCliPath = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const useDirectTsx = fs.existsSync(tsxCliPath);

  const results: ExecutionResult[] = [];
  let anyFailed = false;

  for (let i = 0; i < WORKSTREAM_2_SUITES.length; i++) {
    const suite = WORKSTREAM_2_SUITES[i];
    const prefix = `[${String(i + 1).padStart(2, ' ')}/${WORKSTREAM_2_SUITES.length}] ${suite.id}`;
    console.log(`--- ${prefix}: ${suite.name} ---`);
    console.log(`    File: ${suite.filePath} | Scope: ${suite.requirement}`);

    // Verify file exists
    const fullPath = path.resolve(process.cwd(), suite.filePath);
    if (!fs.existsSync(fullPath)) {
      console.error(`    ❌ FAILED: Test file not found: ${suite.filePath}`);
      results.push({
        id: suite.id,
        name: suite.name,
        requirement: suite.requirement,
        filePath: suite.filePath,
        command: 'N/A',
        exitCode: 1,
        passed: false,
        durationMs: 0,
        outputSnippet: `File not found: ${suite.filePath}`
      });
      anyFailed = true;
      continue;
    }

    const startTime = Date.now();
    const spawnEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(suite.env || {})
    };

    // Provide deterministic loopback-only frontend Firebase emulator defaults for hermetic child tests
    // without loading .env.local secrets or mutating the parent shell environment.
    const isNonEmulatorTarget =
      spawnEnv.NODE_ENV === 'production' ||
      spawnEnv.NODE_ENV === 'staging' ||
      spawnEnv.STAGING_ISOLATION_REQUIRED === 'true';
    if (!isNonEmulatorTarget) {
      const frontendEmulatorDefaults: Record<string, string> = {
        VITE_USE_FIREBASE_EMULATOR: 'true',
        VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        VITE_FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
        VITE_USE_FIREBASE_AUTH_EMULATOR: 'true',
        VITE_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      };
      for (const [key, value] of Object.entries(frontendEmulatorDefaults)) {
        if (!spawnEnv[key]) {
          spawnEnv[key] = value;
        }
      }
    }

    const cmd = useDirectTsx ? process.execPath : (process.platform === 'win32' ? 'npx.cmd' : 'npx');
    const args = useDirectTsx ? [tsxCliPath, suite.filePath] : ['tsx', suite.filePath];

    const cmdDisplay = useDirectTsx
      ? `node ${path.relative(process.cwd(), tsxCliPath)} ${suite.filePath}`
      : `npx tsx ${suite.filePath}`;

    const child = spawnSync(cmd, args, {
      cwd: process.cwd(),
      env: spawnEnv,
      encoding: 'utf8',
      shell: !useDirectTsx,
      timeout: 180000, // 3-minute safeguard per suite
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const durationMs = Date.now() - startTime;
    const passed = child.status === 0 && !child.error;
    const combinedOutput = (child.stdout || '') + (child.stderr || '');
    const reliableCount = extractReliableCount(combinedOutput);

    if (passed) {
      const countNote = reliableCount ? ` | Assertions: ${reliableCount}` : '';
      console.log(`    ✅ PASSED (exit: 0, time: ${durationMs}ms${countNote})\n`);
      results.push({
        id: suite.id,
        name: suite.name,
        requirement: suite.requirement,
        filePath: suite.filePath,
        command: cmdDisplay,
        exitCode: 0,
        passed: true,
        durationMs,
        detectedCount: reliableCount
      });
    } else {
      const exitCode = child.status ?? (child.error ? 1 : 1);
      const errMsg = child.error ? ` | Error: ${child.error.message}` : '';
      console.error(`    ❌ FAILED (exit: ${exitCode}${errMsg}, time: ${durationMs}ms)\n`);
      anyFailed = true;
      results.push({
        id: suite.id,
        name: suite.name,
        requirement: suite.requirement,
        filePath: suite.filePath,
        command: cmdDisplay,
        exitCode,
        passed: false,
        durationMs,
        outputSnippet: combinedOutput.slice(-1000)
      });
    }
  }

  console.log('================================================================================');
  console.log('📊 WORKSTREAM 2: MASTER VERIFICATION SUMMARY');
  console.log('================================================================================\n');

  let passedCount = 0;
  let failedCount = 0;

  for (const r of results) {
    const statusIcon = r.passed ? '✅ PASS' : '❌ FAIL';
    const countInfo = r.detectedCount ? ` (${r.detectedCount})` : '';
    console.log(`  ${statusIcon} [${r.id}] ${r.name.padEnd(65)} [${r.durationMs}ms]${countInfo}`);
    if (!r.passed && r.outputSnippet) {
      console.log(`     Failure output snippet:`);
      console.log(`     ${r.outputSnippet.trim().replace(/\n/g, '\n     ')}\n`);
    }
    if (r.passed) passedCount++;
    else failedCount++;
  }

  console.log('\n--------------------------------------------------------------------------------');
  console.log(`TOTAL SUITES: ${results.length} | PASSED: ${passedCount} | FAILED: ${failedCount} | SKIPPED: 0`);
  console.log('--------------------------------------------------------------------------------\n');

  if (anyFailed) {
    const failingIds = results.filter(r => !r.passed).map(r => `${r.id} (${r.filePath})`).join(', ');
    console.error(`💥 Workstream 2 verification FAILED. Failing suites: ${failingIds}`);
    process.exit(1);
  } else {
    console.log('🎉 ALL WORKSTREAM 2 SUITES PASSED! Closure criteria satisfied.');
    process.exit(0);
  }
}

main().catch(err => {
  console.error('Fatal master verification error:', err);
  process.exit(1);
});
