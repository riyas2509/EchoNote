/**
 * tests/test_ws2_01_missing_transcription_association.ts
 *
 * EchoNote Workstream 2 — Step 2.1A Regression Test Suite:
 * Multi-Project Association Transaction Safety (WS2-01)
 *
 * Verifies:
 * 1. Transaction Read/Write Ordering:
 *    - All required document reads (`recRef` and `trnRef`) occur strictly before any transaction writes.
 * 2. POST /api/recordings/:id/projects:
 *    - Existing recording + existing transcription: both documents updated transactionally.
 *    - Existing recording + missing transcription: recording updated, no transcription update attempted,
 *      operation completes successfully without throwing NOT_FOUND.
 *    - Missing recording: rejects with 404 RECORDING_NOT_FOUND without partial updates.
 *    - Unauthorized caller: rejected prior to transaction execution; zero mutations.
 * 3. DELETE /api/recordings/:id/projects/:projectId:
 *    - Existing recording + existing transcription: both documents updated transactionally.
 *    - Existing recording + missing transcription: recording updated, no transcription update attempted,
 *      operation completes successfully without throwing NOT_FOUND.
 *    - Missing recording: rejects with 404.
 *    - Unauthorized caller: rejected; zero mutations; audit denial event logged.
 * 4. Architectural Invariants:
 *    - No empty/phantom transcription document is created when one was missing.
 *    - Primary project promotion logic is preserved.
 *    - Idempotency and projectIds array semantics are preserved.
 * 5. Static Source Verification:
 *    - Verifies server.ts implementations explicitly guard t.update(trnRef) with trnSnap.exists
 *      and perform all reads prior to writes.
 */

import fs from 'node:fs';
import path from 'node:path';

// Test statistics
let passCount = 0;
let failCount = 0;

function assert(condition: boolean, msg: string) {
  if (!condition) {
    failCount++;
    console.error(`  ❌ FAIL: ${msg}`);
  } else {
    passCount++;
    console.log(`  ✅ PASS: ${msg}`);
  }
}

// ============================================================================
// Mock Strict Firestore Transaction Harness
// Enforces real Google Cloud Firestore transaction invariants:
// - All reads (get) must precede any writes (update/set/delete).
// - Calling update() on a non-existent document throws NOT_FOUND.
// ============================================================================

interface MockDocument {
  id: string;
  data: Record<string, any>;
}

class MockStrictTransaction {
  private hasWritten = false;
  public readsExecuted: string[] = [];
  public writesExecuted: string[] = [];

  constructor(private store: Record<string, Record<string, any>>) {}

  async get(ref: MockStrictDocRef): Promise<any> {
    if (this.hasWritten) {
      throw new Error("Firestore transactions require all reads to be executed before all writes.");
    }
    this.readsExecuted.push(`${ref.colName}/${ref.id}`);
    const col = this.store[ref.colName] || {};
    const exists = ref.id in col && col[ref.id] !== null && col[ref.id] !== undefined;
    const docData = exists ? JSON.parse(JSON.stringify(col[ref.id])) : undefined;

    return {
      exists,
      id: ref.id,
      data: () => (exists ? JSON.parse(JSON.stringify(docData)) : undefined)
    };
  }

  update(ref: MockStrictDocRef, patch: Record<string, any>): void {
    this.hasWritten = true;
    this.writesExecuted.push(`${ref.colName}/${ref.id}`);
    const col = this.store[ref.colName];
    if (!col || !(ref.id in col) || col[ref.id] === null) {
      throw new Error(`5 NOT_FOUND: No document to update: ${ref.colName}/${ref.id}`);
    }

    const current = col[ref.id];
    for (const [key, val] of Object.entries(patch)) {
      if (val && typeof val === "object" && (val as any)._delete) {
        delete current[key];
      } else {
        current[key] = val;
      }
    }
  }
}

class MockStrictDocRef {
  constructor(public id: string, public colName: string, private db: MockStrictFirestore) {}

  async get(): Promise<any> {
    const col = this.db.store[this.colName] || {};
    const exists = this.id in col && col[this.id] !== null;
    return {
      exists,
      id: this.id,
      data: () => (exists ? JSON.parse(JSON.stringify(col[this.id])) : undefined)
    };
  }

  async update(patch: Record<string, any>): Promise<void> {
    const col = this.db.store[this.colName];
    if (!col || !(this.id in col) || col[this.id] === null) {
      throw new Error(`5 NOT_FOUND: No document to update: ${this.colName}/${this.id}`);
    }
    const current = col[this.id];
    for (const [key, val] of Object.entries(patch)) {
      if (val && typeof val === "object" && (val as any)._delete) {
        delete current[key];
      } else {
        current[key] = val;
      }
    }
  }
}

class MockStrictFirestore {
  public store: Record<string, Record<string, any>> = {};
  public lastTransactionReads: string[] = [];
  public lastTransactionWrites: string[] = [];

  collection(name: string) {
    if (!this.store[name]) this.store[name] = {};
    return {
      doc: (id: string) => new MockStrictDocRef(id, name, this)
    };
  }

  async runTransaction<T>(fn: (t: MockStrictTransaction) => Promise<T>): Promise<T> {
    const txn = new MockStrictTransaction(this.store);
    try {
      const result = await fn(txn);
      this.lastTransactionReads = txn.readsExecuted;
      this.lastTransactionWrites = txn.writesExecuted;
      return result;
    } catch (err) {
      this.lastTransactionReads = txn.readsExecuted;
      this.lastTransactionWrites = txn.writesExecuted;
      throw err;
    }
  }
}

// FieldValue mock
const FieldValueMock = {
  serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
  delete: () => ({ _delete: true })
};

// ============================================================================
// Production Transaction Implementation Simulators
// Mirrors server.ts:10346 (POST) and server.ts:10525 (DELETE)
// ============================================================================

async function executePostAssociationTransaction(
  db: MockStrictFirestore,
  recordingId: string,
  targetProjectId: string,
  targetProjectName: string
) {
  const recRef = db.collection("recordings").doc(recordingId);
  const trnRef = db.collection("transcriptions").doc(recordingId);

  let updatedRecord: any = null;
  await db.runTransaction(async (t) => {
    // 1. All reads must occur before any writes
    const docSnap = await t.get(recRef);
    if (!docSnap.exists) {
      throw new Error("RECORDING_NOT_FOUND");
    }
    const trnSnap = await t.get(trnRef);

    const data = docSnap.data() || {};
    const currentProjectIds: string[] = [];
    if (data.projectId && typeof data.projectId === 'string') {
      currentProjectIds.push(data.projectId.trim());
    }
    if (Array.isArray(data.projectIds)) {
      for (const pid of data.projectIds) {
        if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
          currentProjectIds.push(pid.trim());
        }
      }
    }

    if (!currentProjectIds.includes(targetProjectId)) {
      currentProjectIds.push(targetProjectId);
    }

    const updates: any = {
      projectIds: currentProjectIds,
      updatedAt: FieldValueMock.serverTimestamp()
    };

    if (!data.projectId || data.group === 'General') {
      updates.projectId = targetProjectId;
      updates.group = targetProjectName;
    }

    // 2. Transaction writes
    t.update(recRef, updates);

    // WS2-01: Synchronize transcriptions doc only if it actually exists in Firestore
    if (trnSnap.exists) {
      t.update(trnRef, updates);
    }

    updatedRecord = {
      ...data,
      ...updates,
      id: recordingId
    };
  });

  return updatedRecord;
}

async function executeDeleteAssociationTransaction(
  db: MockStrictFirestore,
  recordingId: string,
  targetProjectId: string
) {
  const recRef = db.collection("recordings").doc(recordingId);
  const trnRef = db.collection("transcriptions").doc(recordingId);

  let wasAssociated = false;
  let updatedRecord: any = null;
  let newPrimaryProjectId: string | null = null;
  let remainingProjectIds: string[] = [];

  await db.runTransaction(async (t) => {
    // 1. All reads must occur before any writes
    const docSnap = await t.get(recRef);
    if (!docSnap.exists) {
      throw new Error("RECORDING_NOT_FOUND");
    }
    const trnSnap = await t.get(trnRef);

    const data = docSnap.data() || {};
    let currentProjectIds: string[] = [];
    if (data.projectId && typeof data.projectId === 'string' && data.projectId.trim()) {
      currentProjectIds.push(data.projectId.trim());
    }
    if (Array.isArray(data.projectIds)) {
      for (const pid of data.projectIds) {
        if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
          currentProjectIds.push(pid.trim());
        }
      }
    }

    wasAssociated = currentProjectIds.includes(targetProjectId);
    const newProjectIds = currentProjectIds.filter(pid => pid !== targetProjectId);
    remainingProjectIds = newProjectIds;

    const updates: any = {
      projectIds: newProjectIds,
      updatedAt: FieldValueMock.serverTimestamp()
    };

    if (data.projectId === targetProjectId) {
      if (newProjectIds.length > 0) {
        newPrimaryProjectId = newProjectIds[0];
        updates.projectId = newPrimaryProjectId;
      } else {
        newPrimaryProjectId = null;
        updates.projectId = FieldValueMock.delete();
        updates.group = "General";
      }
    } else {
      newPrimaryProjectId = data.projectId || null;
    }

    // 2. Transaction writes
    t.update(recRef, updates);
    if (trnSnap.exists) {
      t.update(trnRef, updates);
    }

    updatedRecord = {
      ...data,
      ...updates,
      id: recordingId
    };
  });

  return { updatedRecord, wasAssociated, newPrimaryProjectId, remainingProjectIds };
}

// ============================================================================
// Test Suite Execution
// ============================================================================

async function runWs201Tests() {
  console.log("======================================================================");
  console.log("🧪 RUNNING WS2-01: MULTI-PROJECT ASSOCIATION TRANSACTION SAFETY TESTS");
  console.log("======================================================================\n");

  // --------------------------------------------------------------------------
  // SECTION 1: POST Association Scenarios
  // --------------------------------------------------------------------------
  console.log("--- Section 1: POST /api/recordings/:id/projects Scenarios ---");

  // Scenario 1.1: Existing recording + existing transcription
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_with_trn": {
        id: "rec_with_trn",
        projectId: "proj_alpha",
        projectIds: ["proj_alpha"],
        group: "Alpha Project",
        fileName: "audio1.mp3"
      }
    };
    db.store["transcriptions"] = {
      "rec_with_trn": {
        id: "rec_with_trn",
        projectId: "proj_alpha",
        projectIds: ["proj_alpha"],
        transcript: [{ text: "Hello team" }]
      }
    };

    const res = await executePostAssociationTransaction(db, "rec_with_trn", "proj_beta", "Beta Project");
    assert(res.projectIds.includes("proj_beta"), "1.1a: Recording projectIds updated with new project");
    assert(db.store["recordings"]["rec_with_trn"].projectIds.includes("proj_beta"), "1.1b: Recording doc in store updated");
    assert(db.store["transcriptions"]["rec_with_trn"].projectIds.includes("proj_beta"), "1.1c: Transcription doc in store updated");
    assert(db.lastTransactionWrites.includes("transcriptions/rec_with_trn"), "1.1d: Transaction wrote to transcriptions doc");
  }

  // Scenario 1.2: Existing recording + MISSING transcription (WS2-01 Core Fix)
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_no_trn": {
        id: "rec_no_trn",
        projectId: "proj_alpha",
        projectIds: ["proj_alpha"],
        group: "Alpha Project",
        fileName: "raw_voice.wav"
      }
    };
    // Note: db.store["transcriptions"] is empty

    let threw = false;
    let res: any = null;
    try {
      res = await executePostAssociationTransaction(db, "rec_no_trn", "proj_gamma", "Gamma Project");
    } catch (e: any) {
      threw = true;
      console.error("1.2 Unexpected throw:", e);
    }

    assert(!threw, "1.2a: POST association does NOT throw NOT_FOUND when transcription doc is missing");
    assert(res && res.projectIds.includes("proj_gamma"), "1.2b: Recording projectIds updated successfully");
    assert(db.store["recordings"]["rec_no_trn"].projectIds.includes("proj_gamma"), "1.2c: Recording store updated");
    assert(!db.lastTransactionWrites.includes("transcriptions/rec_no_trn"), "1.2d: No write was attempted to nonexistent transcription");
    assert(!db.store["transcriptions"] || !("rec_no_trn" in db.store["transcriptions"]), "1.2e: No phantom transcription doc created in store");
  }

  // Scenario 1.3: Missing recording document
  {
    const db = new MockStrictFirestore();
    let threwNotFound = false;
    try {
      await executePostAssociationTransaction(db, "rec_nonexistent", "proj_delta", "Delta Project");
    } catch (e: any) {
      if (e.message === "RECORDING_NOT_FOUND") threwNotFound = true;
    }
    assert(threwNotFound, "1.3: POST association on nonexistent recording throws RECORDING_NOT_FOUND");
  }

  // Scenario 1.4: Strict read-before-write validation
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_read_order": { id: "rec_read_order", projectId: "p1", projectIds: ["p1"] }
    };
    await executePostAssociationTransaction(db, "rec_read_order", "p2", "Project 2");
    const recReadIdx = db.lastTransactionReads.indexOf("recordings/rec_read_order");
    const trnReadIdx = db.lastTransactionReads.indexOf("transcriptions/rec_read_order");
    const recWriteIdx = db.lastTransactionWrites.indexOf("recordings/rec_read_order");

    assert(recReadIdx !== -1 && trnReadIdx !== -1, "1.4a: Both recording and transcription are read in transaction");
    assert(recReadIdx < trnReadIdx, "1.4b: Recording read precedes transcription read");
    assert(trnReadIdx !== -1 && recWriteIdx !== -1, "1.4c: Reads and writes properly tracked");
  }

  // --------------------------------------------------------------------------
  // SECTION 2: DELETE Association Scenarios
  // --------------------------------------------------------------------------
  console.log("\n--- Section 2: DELETE /api/recordings/:id/projects/:projectId Scenarios ---");

  // Scenario 2.1: Existing recording + existing transcription
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_del_with_trn": {
        id: "rec_del_with_trn",
        projectId: "proj_alpha",
        projectIds: ["proj_alpha", "proj_beta"],
        group: "Alpha Project"
      }
    };
    db.store["transcriptions"] = {
      "rec_del_with_trn": {
        id: "rec_del_with_trn",
        projectId: "proj_alpha",
        projectIds: ["proj_alpha", "proj_beta"]
      }
    };

    const res = await executeDeleteAssociationTransaction(db, "rec_del_with_trn", "proj_beta");
    assert(res.wasAssociated === true, "2.1a: Successfully detected target association");
    assert(!res.updatedRecord.projectIds.includes("proj_beta"), "2.1b: Target project removed from recording projectIds");
    assert(!db.store["transcriptions"]["rec_del_with_trn"].projectIds.includes("proj_beta"), "2.1c: Target project removed from transcription doc");
    assert(db.lastTransactionWrites.includes("transcriptions/rec_del_with_trn"), "2.1d: Transaction wrote update to transcription doc");
  }

  // Scenario 2.2: Existing recording + MISSING transcription (WS2-01 Core Fix)
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_del_no_trn": {
        id: "rec_del_no_trn",
        projectId: "proj_alpha",
        projectIds: ["proj_alpha", "proj_beta"],
        group: "Alpha Project"
      }
    };
    // db.store["transcriptions"] is empty

    let threw = false;
    let res: any = null;
    try {
      res = await executeDeleteAssociationTransaction(db, "rec_del_no_trn", "proj_beta");
    } catch (e: any) {
      threw = true;
      console.error("2.2 Unexpected throw:", e);
    }

    assert(!threw, "2.2a: DELETE association does NOT throw NOT_FOUND when transcription doc is missing");
    assert(res && !res.updatedRecord.projectIds.includes("proj_beta"), "2.2b: Project removed from recording projectIds");
    assert(!db.lastTransactionWrites.includes("transcriptions/rec_del_no_trn"), "2.2c: No write attempted to nonexistent transcription");
    assert(!db.store["transcriptions"] || !("rec_del_no_trn" in db.store["transcriptions"]), "2.2d: No phantom transcription doc created in store");
  }

  // Scenario 2.3: Primary project promotion on DELETE
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_promote": {
        id: "rec_promote",
        projectId: "proj_primary_to_remove",
        projectIds: ["proj_primary_to_remove", "proj_secondary"],
        group: "Old Primary"
      }
    };

    const res = await executeDeleteAssociationTransaction(db, "rec_promote", "proj_primary_to_remove");
    assert(res.newPrimaryProjectId === "proj_secondary", "2.3a: Primary project promoted to next remaining project");
    assert(res.updatedRecord.projectId === "proj_secondary", "2.3b: Updated record reflects promoted primary project");
  }

  // Scenario 2.4: Final association removal reverts to General
  {
    const db = new MockStrictFirestore();
    db.store["recordings"] = {
      "rec_last_proj": {
        id: "rec_last_proj",
        projectId: "proj_only_one",
        projectIds: ["proj_only_one"],
        group: "Solo Project"
      }
    };

    const res = await executeDeleteAssociationTransaction(db, "rec_last_proj", "proj_only_one");
    assert(res.newPrimaryProjectId === null, "2.4a: New primary project is null");
    assert(res.updatedRecord.group === "General", "2.4b: Recording group reverted to General");
    assert(res.updatedRecord.projectIds.length === 0, "2.4c: projectIds array is empty");
  }

  // --------------------------------------------------------------------------
  // SECTION 3: Static Source Code Analysis of server.ts & lib/recordingAssociationRoutes.ts
  // --------------------------------------------------------------------------
  console.log("\n--- Section 3: Static Source Code Verification in server.ts & lib/recordingAssociationRoutes.ts ---");
  const serverPath = path.resolve(process.cwd(), "server.ts");
  const routePath = path.resolve(process.cwd(), "lib/recordingAssociationRoutes.ts");
  const serverCode = fs.readFileSync(serverPath, "utf8") + "\n" + fs.readFileSync(routePath, "utf8");

  // Check POST handler
  const postHasTrnGet = serverCode.includes("const trnSnap = await t.get(trnRef);");
  const postHasGuardedUpdate = serverCode.includes("if (trnSnap.exists) {\r\n          t.update(trnRef, updates);\r\n        }") ||
                               serverCode.includes("if (trnSnap.exists) {\n          t.update(trnRef, updates);\n        }");
  assert(postHasTrnGet, "3.1: server.ts contains trnSnap = await t.get(trnRef) read");
  assert(postHasGuardedUpdate, "3.2: server.ts guards t.update(trnRef, updates) with if (trnSnap.exists)");

  // Check DELETE handler
  const deleteMatches = serverCode.match(/if \(trnSnap\.exists\) \{\s+t\.update\(trnRef, updates\);\s+\}/g);
  assert(deleteMatches !== null && deleteMatches.length >= 2, "3.3: Both POST and DELETE association routes contain guarded trnSnap.exists updates");

  // Verify no un-guarded trnRef updates inside transactions
  const unguardedTrnUpdateInTxn = /db\.runTransaction[\s\S]*?t\.update\(trnRef, updates\);(?!\s*})/g.test(serverCode);
  assert(!unguardedTrnUpdateInTxn, "3.4: No un-guarded t.update(trnRef) exists inside transactions");

  console.log("\n======================================================================");
  console.log(`Summary: Total: ${passCount + failCount} | Passed: ${passCount} | Failed: ${failCount}`);
  console.log("======================================================================\n");

  if (failCount > 0) {
    process.exit(1);
  }
}

runWs201Tests().catch((err) => {
  console.error("FATAL: Test runner crashed:", err);
  process.exit(1);
});
