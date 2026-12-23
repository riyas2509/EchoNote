import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

interface FirestoreIndexDef {
  collectionGroup: string;
  queryScope: string;
  fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }>;
}

describe('Batch 3C · Firestore Composite Index Readiness', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const indexesPath = path.join(repoRoot, 'firestore.indexes.json');
  const firebaseJsonPath = path.join(repoRoot, 'firebase.json');

  it('firestore.indexes.json parses cleanly and is referenced by firebase.json', () => {
    const firebaseCfg = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf8'));
    assert.equal(firebaseCfg.firestore?.indexes, 'firestore.indexes.json');

    const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8')) as {
      indexes: FirestoreIndexDef[];
      fieldOverrides: unknown[];
    };
    assert.ok(Array.isArray(parsed.indexes));
    assert.ok(Array.isArray(parsed.fieldOverrides));
    assert.ok(parsed.indexes.length > 0);
  });

  it('contains the ingestionJobs (status ASC, jobId ASC) composite index required by queryJobsForReconciliation()', () => {
    const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8')) as {
      indexes: FirestoreIndexDef[];
    };

    const matches = parsed.indexes.filter(
      (idx) =>
        idx.collectionGroup === 'ingestionJobs' &&
        idx.queryScope === 'COLLECTION' &&
        idx.fields.length === 2 &&
        idx.fields[0].fieldPath === 'status' &&
        idx.fields[0].order === 'ASCENDING' &&
        idx.fields[1].fieldPath === 'jobId' &&
        idx.fields[1].order === 'ASCENDING'
    );
    assert.equal(matches.length, 1, 'Expected exactly one ingestionJobs (status ASC, jobId ASC) index');
  });

  it('preserves existing indexes and has no duplicate index definitions', () => {
    const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8')) as {
      indexes: FirestoreIndexDef[];
    };

    const groups = new Set(parsed.indexes.map((i) => i.collectionGroup));
    for (const expectedGroup of [
      'tasks',
      'recordings',
      'transcription_quota_reservations',
      'monitoredSourceDiscoveries',
      'followUpMeetings',
      'ingestionJobs',
    ]) {
      assert.ok(groups.has(expectedGroup), `Expected existing collectionGroup "${expectedGroup}" to remain present`);
    }

    const signatures = parsed.indexes.map((idx) =>
      JSON.stringify({
        collectionGroup: idx.collectionGroup,
        queryScope: idx.queryScope,
        fields: idx.fields,
      })
    );
    const uniqueSignatures = new Set(signatures);
    assert.equal(uniqueSignatures.size, signatures.length, 'Duplicate Firestore composite index definition detected');
  });
});
