/**
 * scripts/migrate-meeting-participant-emails.ts
 *
 * EchoNote Workstream 2, Step 2.3B.4: Legacy Meeting Sessions Participant Emails Migration Script
 *
 * Objective:
 * Populates the `participantEmails: string[]` top-level indexed array for existing
 * `meetingSessions` documents that only have the nested `participants: MeetingParticipant[]` object array.
 *
 * Safety & Design Guarantees:
 * 1. Read-only dry-run by default unless `--execute` flag is explicitly provided.
 * 2. Cursor-based traversal with bounded memory: Uses `orderBy('__name__').startAfter(lastDoc).limit(pageSize)`.
 *    Never executes an unscoped collection-wide scan.
 * 3. Idempotent: Skips documents that already have a valid `participantEmails` array.
 * 4. Concurrency-Safe Writes: Uses Firestore WriteBatch with `{ lastUpdateTime: doc.updateTime }` precondition
 *    to prevent overwriting concurrent updates.
 * 5. Atomic batched writes: Bounded to safe batch limits (<= 500 writes per batch).
 * 6. Normalization: Uses authoritative `extractNormalizedParticipantEmails` (lowercase, deduplicated, regex validated).
 * 7. Privacy: Never logs individual email addresses, credentials, or personal data.
 * 8. Explicit environment targeting confirmation: Logs verified GCP projectId and Firestore databaseId.
 *
 * Usage:
 * Dry-run inspection (default):
 *   npx tsx scripts/migrate-meeting-participant-emails.ts --dry-run
 *
 * Controlled execution:
 *   npx tsx scripts/migrate-meeting-participant-emails.ts --execute --batch-size=200
 */

import { db, getFirebaseConfig } from '../lib/firebaseAdmin.ts';
import { extractNormalizedParticipantEmails } from '../lib/zoomWebhookSecurity.ts';

export interface MigrationSummary {
  scannedCount: number;
  migratedCount: number;
  skippedCount: number;
  errorCount: number;
  dryRun: boolean;
  pagesProcessed: number;
}

export async function migrateMeetingParticipantEmails(options: {
  isDryRun?: boolean;
  pageSize?: number;
  batchSize?: number;
}): Promise<MigrationSummary> {
  const isDryRun = options.isDryRun ?? true;
  const pageSize = Math.min(Math.max(options.pageSize || 250, 50), 500);
  const batchLimit = Math.min(Math.max(options.batchSize || 250, 50), 500);

  // 1. Explicit target environment confirmation using verified Firebase Admin properties
  const config = getFirebaseConfig();
  const targetProject = (db as any).projectId || config.projectId || 'unknown';
  const targetDatabase = (db as any).databaseId || config.firestoreDatabaseId || '(default)';

  console.log('================================================================');
  console.log(`[Migration] Mode              : ${isDryRun ? 'DRY-RUN (read-only)' : 'LIVE EXECUTION'}`);
  console.log(`[Migration] Target GCP Project: ${targetProject}`);
  console.log(`[Migration] Target Database ID: ${targetDatabase}`);
  console.log(`[Migration] Page Size         : ${pageSize}`);
  console.log(`[Migration] Max Batch Writes  : ${batchLimit}`);
  console.log('================================================================');

  const summary: MigrationSummary = {
    scannedCount: 0,
    migratedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    dryRun: isDryRun,
    pagesProcessed: 0
  };

  let lastDocSnapshot: any = null;
  let hasMorePages = true;

  let currentBatch = db.batch();
  let pendingInBatch = 0;

  try {
    while (hasMorePages) {
      // 2. Bounded cursor pagination ordered deterministically by primary key (__name__)
      let query = db.collection('meetingSessions')
        .orderBy('__name__')
        .limit(pageSize);

      if (lastDocSnapshot) {
        query = query.startAfter(lastDocSnapshot);
      }

      const pageSnap = await query.get();
      if (pageSnap.empty) {
        hasMorePages = false;
        break;
      }

      summary.pagesProcessed++;
      lastDocSnapshot = pageSnap.docs[pageSnap.docs.length - 1];

      for (const doc of pageSnap.docs) {
        summary.scannedCount++;
        const data = doc.data() || {};

        // 3. Idempotency: Skip documents that already have a non-empty participantEmails array
        if (Array.isArray(data.participantEmails) && data.participantEmails.length > 0) {
          summary.skippedCount++;
          continue;
        }

        // 4. Safely handle missing or empty participants array
        if (!Array.isArray(data.participants) || data.participants.length === 0) {
          summary.skippedCount++;
          continue;
        }

        const normalizedEmails = extractNormalizedParticipantEmails(data.participants);
        if (normalizedEmails.length === 0) {
          summary.skippedCount++;
          continue;
        }

        summary.migratedCount++;

        if (!isDryRun) {
          // 5. Concurrency-safe write: enforce lastUpdateTime precondition to prevent clobbering concurrent writes
          const updatePayload = {
            participantEmails: normalizedEmails,
            updatedAt: new Date().toISOString()
          };

          if (doc.updateTime) {
            currentBatch.update(doc.ref, updatePayload, { lastUpdateTime: doc.updateTime });
          } else {
            currentBatch.update(doc.ref, updatePayload);
          }
          pendingInBatch++;

          if (pendingInBatch >= batchLimit) {
            await currentBatch.commit();
            console.log(`[Migration] Committed batch of ${pendingInBatch} updates. (Progress: ${summary.migratedCount} migrated)`);
            currentBatch = db.batch();
            pendingInBatch = 0;
          }
        }
      }

      console.log(`[Migration] Processed page ${summary.pagesProcessed} (Total scanned: ${summary.scannedCount})...`);

      // If the page returned fewer documents than pageSize, we have reached the end of the collection
      if (pageSnap.docs.length < pageSize) {
        hasMorePages = false;
        break;
      }
    }

    // Commit any remaining writes in the final batch
    if (!isDryRun && pendingInBatch > 0) {
      await currentBatch.commit();
      console.log(`[Migration] Committed final batch of ${pendingInBatch} updates.`);
    }

    console.log('================================================================');
    console.log(`[Migration] Completed successfully.`);
    console.log(`[Migration] Summary:`, JSON.stringify(summary, null, 2));
    console.log('================================================================');
    return summary;
  } catch (err: any) {
    summary.errorCount++;
    console.error(`[Migration] Fatal migration error:`, err?.message || err);
    throw err;
  }
}

// Direct execution entrypoint
if (process.argv[1] && process.argv[1].endsWith('migrate-meeting-participant-emails.ts')) {
  const isExecute = process.argv.includes('--execute');
  const isDryRun = !isExecute || process.argv.includes('--dry-run');
  const batchArg = process.argv.find(arg => arg.startsWith('--batch-size='));
  const batchSize = batchArg ? parseInt(batchArg.split('=')[1], 10) : 250;
  const pageArg = process.argv.find(arg => arg.startsWith('--page-size='));
  const pageSize = pageArg ? parseInt(pageArg.split('=')[1], 10) : 250;

  migrateMeetingParticipantEmails({ isDryRun, batchSize, pageSize })
    .then(() => {
      process.exit(0);
    })
    .catch(() => {
      process.exit(1);
    });
}
