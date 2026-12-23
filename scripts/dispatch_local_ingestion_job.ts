/**
 * EchoNote — Operator Local Ingestion Job Dispatch Tool
 *
 * Phase 2, Step 11.3: Operator-triggered local dispatcher for queued ingestion jobs.
 * Dispatches an existing job through the authenticated local worker route.
 *
 * Constraints & Guarantees:
 * - Strictly local-only: verifies isLocalWorkerAuthEligible() before making requests.
 * - Authenticates using INTERNAL_WORKER_SECRET through the local worker authentication bridge.
 * - Dispatches strictly one job per invocation; never performs automatic multi-job batching.
 * - Does NOT create recordings, trigger Google Drive sync, or bypass route validation.
 * - Redacts all secrets and does not log meeting contents or transcripts.
 */

import fs from 'node:fs';
import dotenv from 'dotenv';

// 1. Unconditionally parse and inject .env.local into process.env BEFORE any application imports
if (fs.existsSync('.env.local')) {
  const envConfig = dotenv.parse(fs.readFileSync('.env.local'));
  for (const k in envConfig) {
    process.env[k] = envConfig[k];
  }
}

function parseArgs(): { jobId: string; port: number } {
  const args = process.argv.slice(2);
  let jobId = '';
  let port = Number(process.env.PORT) || 3000;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--job-id' && i + 1 < args.length) {
      jobId = args[i + 1].trim();
      i++;
    } else if (args[i] === '--port' && i + 1 < args.length) {
      port = Number(args[i + 1]) || 3000;
      i++;
    } else if (!args[i].startsWith('--') && !jobId) {
      jobId = args[i].trim();
    }
  }

  if (!jobId) {
    console.error('Usage: npx tsx scripts/dispatch_local_ingestion_job.ts --job-id <jobId> [--port <port>]');
    process.exit(1);
  }

  return { jobId, port };
}

async function main() {
  const { isLocalWorkerAuthEligible } = await import('../lib/ingestionWorkerRoutes.js');
  const { db } = await import('../lib/firebaseAdmin.js');
  const { jobId, port } = parseArgs();

  // 1. Enforce strict local emulator eligibility
  if (!isLocalWorkerAuthEligible()) {
    console.error(
      '[Local Dispatch Error]: Local dispatch is only permitted in local emulator mode with verified loopback emulators.'
    );
    console.error(
      'Requirements: LOCAL_EMULATOR_MODE=true, NODE_ENV!=production, FIRESTORE_EMULATOR_HOST=127.0.0.1:*, FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:*'
    );
    process.exit(1);
  }

  // 2. Resolve secret safely
  const secret = process.env.INTERNAL_WORKER_SECRET?.trim();
  if (!secret) {
    console.error('[Local Dispatch Error]: INTERNAL_WORKER_SECRET is not configured in environment or .env.local.');
    process.exit(1);
  }

  console.log(`\n======================================================================`);
  console.log(`🚀 ECHONOTE LOCAL WORKER DISPATCH`);
  console.log(`======================================================================`);
  console.log(`Target Job ID : ${jobId}`);
  console.log(`Target Server : http://127.0.0.1:${port}/api/internal/workers/ingestion`);
  console.log(`Auth Scheme   : Bearer <INTERNAL_WORKER_SECRET> [length=${secret.length}]`);

  // 3. Inspect job pre-dispatch state in Firestore emulator
  const jobDoc = await db.collection('ingestionJobs').doc(jobId).get();
  if (!jobDoc.exists) {
    console.error(`[Local Dispatch Error]: Ingestion job "${jobId}" does not exist in local Firestore emulator.`);
    process.exit(1);
  }
  const preJob = jobDoc.data()!;
  console.log(`Initial Status: ${preJob.status} (attempts: ${preJob.attemptCount}, leaseGen: ${preJob.leaseGeneration})`);
  console.log(`Recording ID  : ${preJob.recordingId}`);

  // 4. Dispatch through the authenticated local worker endpoint
  const targetUrl = `http://127.0.0.1:${port}/api/internal/workers/ingestion`;
  const startTime = Date.now();

  console.log(`\nDispatching request to worker endpoint...`);
  let res: Response;
  try {
    res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jobId }),
    });
  } catch (err: any) {
    console.error(`[Local Dispatch Error]: Failed to connect to server at ${targetUrl}:`, err.message);
    process.exit(1);
  }

  const durationMs = Date.now() - startTime;
  const status = res.status;
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = await res.text();
  }

  console.log(`\n--- Worker HTTP Response ---`);
  console.log(`HTTP Status   : ${status} (${res.statusText})`);
  console.log(`Duration      : ${durationMs} ms`);
  console.log(`Response Body :`, JSON.stringify(body, null, 2));

  // 5. Inspect post-dispatch state in Firestore emulator
  const postJobDoc = await db.collection('ingestionJobs').doc(jobId).get();
  const postJob = postJobDoc.data()!;
  console.log(`\n--- Firestore Verification ---`);
  console.log(`Post-Status   : ${postJob.status}`);
  console.log(`Attempt Count : ${postJob.attemptCount}`);
  console.log(`Lease Gen     : ${postJob.leaseGeneration}`);

  // Check canonical recording
  const recDoc = await db.collection('recordings').doc(preJob.recordingId).get();
  if (recDoc.exists) {
    const rec = recDoc.data()!;
    console.log(`Recording Stat: ${rec.status}`);
    console.log(`Active Version: ${rec.activeTranscriptVersion ?? 'none'}`);
    console.log(`Storage Mode  : ${rec.transcriptStorageMode ?? 'none'}`);

    if (rec.activeTranscriptVersion) {
      const verDoc = await db
        .collection(`recordings/${preJob.recordingId}/transcriptVersions`)
        .doc(String(rec.activeTranscriptVersion))
        .get();
      if (verDoc.exists) {
        const ver = verDoc.data()!;
        console.log(`Version Doc   : EXISTS (published=${ver.published}, chunkCount=${ver.chunkCount}, segments=${ver.segmentCount})`);
      } else {
        console.log(`Version Doc   : NOT FOUND for version ${rec.activeTranscriptVersion}`);
      }
    }
  }

  console.log(`======================================================================\n`);

  if (status !== 200 || postJob.status !== 'completed') {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[Unhandled Dispatch Error]:', err);
  process.exit(1);
});
