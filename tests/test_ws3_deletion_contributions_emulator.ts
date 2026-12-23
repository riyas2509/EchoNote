import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import { resetFirebaseAdminInstancesForTesting } from '../lib/firebaseAdmin.ts';
import { purgeRecordingStorageAndDocs } from '../lib/recordingDeletionRoutes.ts';
import { loadMonitoredSourceContributions } from '../lib/folderIntelligenceService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

async function clearCollections(db: any, names: string[]) {
  for (const name of names) {
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) {
      const subs = await doc.ref.listCollections();
      for (const sub of subs) {
        const subSnap = await sub.get();
        for (const sDoc of subSnap.docs) {
          await sDoc.ref.delete();
        }
      }
      await doc.ref.delete();
    }
  }
}

function createMockBucket() {
  return {
    file: () => ({
      exists: async () => [false],
      delete: async () => {},
    }),
    getFiles: async () => [[]],
  };
}

function wrapFirestoreWithQueryFailure(
  realDb: any,
  failTarget: 'root_index' | 'discoveries' | 'collection_group'
) {
  return new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'collection') {
        return (name: string) => {
          const realColl = target.collection(name);
          if (
            (failTarget === 'root_index' && name === 'sourceIntelligenceContributions') ||
            (failTarget === 'discoveries' && name === 'monitoredSourceDiscoveries')
          ) {
            return new Proxy(realColl, {
              get(cTarget, cProp) {
                if (cProp === 'where') {
                  return () => ({
                    get: async () => {
                      throw new Error(`Simulated Firestore ${failTarget} query failure`);
                    },
                  });
                }
                const val = Reflect.get(cTarget, cProp);
                return typeof val === 'function' ? val.bind(cTarget) : val;
              },
            });
          }
          return realColl;
        };
      }
      if (prop === 'collectionGroup' && failTarget === 'collection_group') {
        return () => ({
          where: () => ({
            get: async () => {
              throw new Error('Simulated Firestore collection_group query failure');
            },
          }),
        });
      }
      const val = Reflect.get(target, prop);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

async function runTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    console.error(`Firestore emulator JAR not found at ${DEFAULT_JAR_PATH}`);
    process.exit(1);
  }

  let emulatorHandle: Awaited<ReturnType<typeof startLocalEmulator>> | null = null;
  try {
    emulatorHandle = await startLocalEmulator();
    process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
    process.env.GCLOUD_PROJECT = DEMO_PROJECT_ID;

    resetFirebaseAdminInstancesForTesting();
    if (admin.apps.length === 0) {
      admin.initializeApp({ projectId: DEMO_PROJECT_ID });
    }
    const db = admin.firestore();

    await clearCollections(db, [
      'recordings',
      'transcriptions',
      'monitoredSources',
      'sourceIntelligenceContributions',
      'monitoredSourceDiscoveries',
    ]);

    const sourceId = 'src_del_1';
    const recTarget = 'rec_del_target';
    const recOther = 'rec_del_other';
    const recNoSourceField = 'rec_del_no_source_field';

    // Seed target recording (past retention / eligible for deletion)
    await db.collection('recordings').doc(recTarget).set({
      id: recTarget,
      userId: 'usr_del_1',
      monitoredSourceId: sourceId,
      createdAt: '2010-01-01T00:00:00.000Z',
      retentionExpiresAt: '2015-01-01T00:00:00.000Z',
      legalHold: false,
      status: 'completed',
    });
    await db.collection('monitoredSources').doc(sourceId).set({
      id: sourceId,
      userId: 'usr_del_1',
      folderName: 'Deletion Test Folder',
    });
    await db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('contributions')
      .doc(recTarget)
      .set({
        recordingId: recTarget,
        sourceId,
        monitoredSourceId: sourceId,
        status: 'completed',
        keywords: [],
      });
    await db
      .collection('sourceIntelligenceContributions')
      .doc(`${sourceId}_${recTarget}`)
      .set({
        recordingId: recTarget,
        sourceId,
        monitoredSourceId: sourceId,
        status: 'completed',
        keywords: [],
      });

    // Seed an unrelated recording's contributions that must survive
    await db.collection('recordings').doc(recOther).set({
      id: recOther,
      userId: 'usr_del_1',
      monitoredSourceId: sourceId,
      status: 'completed',
    });
    await db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('contributions')
      .doc(recOther)
      .set({
        recordingId: recOther,
        sourceId,
        monitoredSourceId: sourceId,
        status: 'completed',
        keywords: [],
      });
    await db
      .collection('sourceIntelligenceContributions')
      .doc(`${sourceId}_${recOther}`)
      .set({
        recordingId: recOther,
        sourceId,
        monitoredSourceId: sourceId,
        status: 'completed',
        keywords: [],
      });

    // Seed a second target recording WITHOUT monitoredSourceId on the recording doc,
    // linked only via canonical subcollection + paired root index
    await db.collection('recordings').doc(recNoSourceField).set({
      id: recNoSourceField,
      userId: 'usr_del_1',
      createdAt: '2010-01-01T00:00:00.000Z',
      retentionExpiresAt: '2015-01-01T00:00:00.000Z',
      legalHold: false,
      status: 'completed',
    });
    await db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('contributions')
      .doc(recNoSourceField)
      .set({
        recordingId: recNoSourceField,
        sourceId,
        status: 'completed',
        keywords: [],
      });
    await db
      .collection('sourceIntelligenceContributions')
      .doc(`${sourceId}_${recNoSourceField}`)
      .set({
        recordingId: recNoSourceField,
        sourceId,
        status: 'completed',
        keywords: [],
      });

    // Execute deletion for recTarget
    const res1 = await purgeRecordingStorageAndDocs(db, createMockBucket(), {
      id: recTarget,
      userId: 'usr_del_1',
      monitoredSourceId: sourceId,
      createdAt: '2010-01-01T00:00:00.000Z',
      retentionExpiresAt: '2015-01-01T00:00:00.000Z',
      legalHold: false,
    });
    assert.equal(res1.firestoreDeleted, true);

    assert.equal(
      (await db.collection('monitoredSources').doc(sourceId).collection('contributions').doc(recTarget).get()).exists,
      false,
      'Canonical subcollection contribution deleted for recTarget'
    );
    assert.equal(
      (await db.collection('sourceIntelligenceContributions').doc(`${sourceId}_${recTarget}`).get()).exists,
      false,
      'Paired root index doc deleted for recTarget'
    );

    // Execute deletion for recNoSourceField
    const res2 = await purgeRecordingStorageAndDocs(db, createMockBucket(), {
      id: recNoSourceField,
      userId: 'usr_del_1',
      createdAt: '2010-01-01T00:00:00.000Z',
      retentionExpiresAt: '2015-01-01T00:00:00.000Z',
      legalHold: false,
    });
    assert.equal(res2.firestoreDeleted, true);

    assert.equal(
      (await db.collection('monitoredSources').doc(sourceId).collection('contributions').doc(recNoSourceField).get()).exists,
      false,
      'Canonical subcollection contribution deleted even without recording.monitoredSourceId'
    );
    assert.equal(
      (await db.collection('sourceIntelligenceContributions').doc(`${sourceId}_${recNoSourceField}`).get()).exists,
      false,
      'Paired root index doc deleted even without recording.monitoredSourceId'
    );

    // Unrelated recording contributions remain intact
    assert.equal(
      (await db.collection('monitoredSources').doc(sourceId).collection('contributions').doc(recOther).get()).exists,
      true,
      'Other recording canonical contribution preserved'
    );
    assert.equal(
      (await db.collection('sourceIntelligenceContributions').doc(`${sourceId}_${recOther}`).get()).exists,
      true,
      'Other recording paired root index preserved'
    );

    // Loader only sees recOther (no resurrection of deleted recordings)
    const loaded = await loadMonitoredSourceContributions(sourceId, db);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].recordingId, recOther);

    // =========================================================================
    // Failure-path tests: root-index, discovery, and collection-group failures
    // must abort Firestore deletion and preserve recording + contributions.
    // =========================================================================
    for (const failMode of ['root_index', 'discoveries', 'collection_group'] as const) {
      const failRecId = `rec_fail_${failMode}`;
      const failRecPayload = {
        id: failRecId,
        userId: 'usr_del_1',
        monitoredSourceId: sourceId,
        createdAt: '2010-01-01T00:00:00.000Z',
        retentionExpiresAt: '2015-01-01T00:00:00.000Z',
        legalHold: false,
        status: 'completed',
      };
      await db.collection('recordings').doc(failRecId).set(failRecPayload);
      await db
        .collection('monitoredSources')
        .doc(sourceId)
        .collection('contributions')
        .doc(failRecId)
        .set({
          recordingId: failRecId,
          sourceId,
          monitoredSourceId: sourceId,
          status: 'completed',
          keywords: [],
        });
      await db
        .collection('sourceIntelligenceContributions')
        .doc(`${sourceId}_${failRecId}`)
        .set({
          recordingId: failRecId,
          sourceId,
          monitoredSourceId: sourceId,
          status: 'completed',
          keywords: [],
        });

      const failingDb = wrapFirestoreWithQueryFailure(db, failMode);
      await assert.rejects(
        () => purgeRecordingStorageAndDocs(failingDb, createMockBucket(), failRecPayload),
        new RegExp(`Simulated Firestore ${failMode} query failure`),
        `purgeRecordingStorageAndDocs must reject on ${failMode} query failure`
      );

      assert.equal(
        (await db.collection('recordings').doc(failRecId).get()).exists,
        true,
        `Recording doc must NOT be deleted when ${failMode} discovery fails`
      );
      assert.equal(
        (await db.collection('monitoredSources').doc(sourceId).collection('contributions').doc(failRecId).get()).exists,
        true,
        `Canonical contribution doc must remain intact when ${failMode} discovery fails`
      );
      assert.equal(
        (await db.collection('sourceIntelligenceContributions').doc(`${sourceId}_${failRecId}`).get()).exists,
        true,
        `Paired root index doc must remain intact when ${failMode} discovery fails`
      );
    }

    console.log('ALL WS3 CANONICAL CONTRIBUTION DELETION EMULATOR TESTS PASSED!');
  } finally {
    try {
      await admin.app().delete();
    } catch {
      // ignore
    }
    if (emulatorHandle) {
      emulatorHandle.process.kill();
    }
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('WS3 deletion emulator test failed:', err);
  process.exit(1);
});
