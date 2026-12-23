/**
 * EchoNote WS4 Step 4.5C — Dedicated Local Firestore Emulator Test Runner
 *
 * - Runs strictly locally on 127.0.0.1:8088 against projectId `demo-echonote-test`.
 * - Loads repository `firestore.rules` into the cached local Firestore Emulator JAR.
 * - Verifies clean rule compilation, runs `tests/test_firestore_rules_emulator.ts`,
 *   and tears down the emulator reliably in `finally`.
 * - Intentionally kept separate from `scripts/run-all-tests.ts` (hermetic runner).
 */

import fs from 'node:fs';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  RULES_PATH,
  httpRequest,
  runEmulatorVerificationSuite,
  startLocalEmulator,
} from '../tests/test_firestore_rules_emulator';

async function main() {
  console.log('======================================================================');
  console.log('ECHONOTE LOCAL FIRESTORE EMULATOR VERIFICATION RUNNER (STEP 4.5C)');
  console.log('======================================================================');
  console.log(`Host:       ${EMULATOR_HOST}:${EMULATOR_PORT}`);
  console.log(`Project ID: ${DEMO_PROJECT_ID}`);
  console.log(`Rules File: ${RULES_PATH}`);
  console.log(`Emulator:   ${DEFAULT_JAR_PATH}`);

  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Missing cached Firestore Emulator JAR at ${DEFAULT_JAR_PATH}`);
  }
  if (!fs.existsSync(RULES_PATH)) {
    throw new Error(`Missing firestore.rules at ${RULES_PATH}`);
  }

  let emu: Awaited<ReturnType<typeof startLocalEmulator>> | null = null;
  let exitCode = 0;

  try {
    emu = await startLocalEmulator();
    const joinedLogs = emu.logs.join('');
    const hasRuleCompileError =
      /error compiling rules|rules compilation error|Invalid rules/i.test(joinedLogs);
    if (hasRuleCompileError) {
      throw new Error(`Firestore rules compilation failed:\n${joinedLogs}`);
    }
    console.log('Rules compilation: OK (loaded firestore.rules with zero compilation errors)');

    const result = await runEmulatorVerificationSuite();
    if (result.failed > 0) {
      exitCode = 1;
    }
  } catch (err: any) {
    console.error('Emulator runner failed:', err?.message || err);
    exitCode = 1;
  } finally {
    if (emu) {
      try {
        await httpRequest({
          method: 'DELETE',
          path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
        });
      } catch {
        // Ignore teardown cleanup errors
      }
      emu.process.kill();
      console.log('Emulator process terminated cleanly.');
    }
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error('Unhandled runner error:', err);
  process.exit(1);
});

