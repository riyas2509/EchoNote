import { applicationDefault, deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const app = initializeApp({
  credential: applicationDefault(),
  projectId: "echonote-staging",
});

const db = getFirestore(app, "(default)");

async function countCollection(path: string): Promise<number> {
  const result = await db.collection(path).count().get();
  return result.data().count;
}

async function verify() {
  const [
    canonical,
    legacy,
    subcollectionTasks,
    checkpoints,
    locks,
  ] = await Promise.all([
    countCollection("tasks"),
    countCollection("projectTasks"),
    db.collectionGroup("tasks").count().get(),
    countCollection("taskMigrationCheckpoints"),
    countCollection("taskMigrationLocks"),
  ]);

  console.log("\nREAD-ONLY MIGRATION VERIFICATION\n");

  console.log({
    project: "echonote-staging",
    database: "(default)",
    canonicalTasks: canonical,
    legacyProjectTasks: legacy,
    projectSubcollectionTasks: subcollectionTasks.data().count,
    migrationCheckpoints: checkpoints,
    migrationLocks: locks,
  });
}

verify()
  .catch((error) => {
    console.error("Verification failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await deleteApp(app);
  });
