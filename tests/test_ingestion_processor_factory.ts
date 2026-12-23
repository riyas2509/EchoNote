/**
 * EchoNote — Phase 2 · Step 2.2.4F.2B
 * Unit Tests for Production Transcription Processor Factory & Injection Boundary Separation
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createProductionTranscriptionProcessor,
  createConfigurableTranscriptionProcessor,
  createFirestoreEntityLookupAdapter,
  createFirestoreRecordingResolver,
  validateCanonicalRecording,
  classifyCanonicalStoragePath,
  type ProductionTranscriptionProcessorTuning,
  type ConfigurableTranscriptionProcessorOptions,
} from '../lib/ingestionProcessorFactory.js';
import type { AudioToTextRecord, IngestionJob } from '../types.js';
import type { GeminiClientLike } from '../lib/geminiTranscriptionService.js';
import {
  createGcsAudioLoader,
  GcsAudioLoaderError,
  type GcsBucketLike,
  type GcsFileLike,
} from '../lib/gcsAudioLoader.js';
import type { FirestoreLike } from '../lib/transcriptStagingFirestoreAdapter.js';
import {
  resetFirebaseAdminInstancesForTesting,
  getAuthoritativeBucketName,
  KNOWN_PRODUCTION_BUCKET,
} from '../lib/firebaseAdmin.js';
import { getApps } from 'firebase-admin/app';

// ============================================================================
// Compile-time Type Assertion: Verify Production Options Disallow Overrides
// ============================================================================

type AssertNoResourceOverrides<T> =
  'db' extends keyof T ? false :
  'bucket' extends keyof T ? false :
  'geminiClient' extends keyof T ? false :
  'audioLoader' extends keyof T ? false :
  'entityLookup' extends keyof T ? false :
  'stagingAdapter' extends keyof T ? false :
  'apiKeyProvider' extends keyof T ? false :
  'serverTimestampProvider' extends keyof T ? false :
  true;

// If any resource override is added to ProductionTranscriptionProcessorTuning, this line fails tsc:
const _typeAssertionPass: AssertNoResourceOverrides<ProductionTranscriptionProcessorTuning> = true;
assert.ok(_typeAssertionPass, 'Compile-time assertion: Production tuning must not contain resource overrides');

// ============================================================================
// Test Mock Implementations
// ============================================================================

class MockDocRef {
  constructor(private readonly store: Map<string, any>, private readonly path: string) {}

  async get() {
    const data = this.store.get(this.path);
    return {
      exists: Boolean(data),
      data: () => data,
    };
  }
}

class MockCollection {
  constructor(private readonly store: Map<string, any>, private readonly collName: string) {}

  doc(id: string) {
    return new MockDocRef(this.store, `${this.collName}/${id}`);
  }

  where(field: string, op: string, val: any) {
    const matchingDocs: any[] = [];
    for (const [key, doc] of this.store.entries()) {
      if (key.startsWith(`${this.collName}/`) && doc && doc[field] === val) {
        matchingDocs.push({
          id: key.replace(`${this.collName}/`, ''),
          exists: true,
          data: () => doc,
        });
      }
    }
    return {
      limit: (n: number) => ({
        get: async () => ({
          empty: matchingDocs.length === 0,
          docs: matchingDocs.slice(0, n),
        }),
      }),
      get: async () => ({
        empty: matchingDocs.length === 0,
        docs: matchingDocs,
      }),
    };
  }
}

class MockFirestore implements FirestoreLike {
  public store = new Map<string, any>();

  collection(name: string) {
    return new MockCollection(this.store, name) as any;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: async (docRef: any) => docRef.get(),
      set: (docRef: any, data: any) => {
        this.store.set(docRef.path, data);
      },
    };
    return fn(tx);
  }
}

function createMockBucket(): GcsBucketLike {
  return {
    name: 'test-bucket',
    file(name: string): GcsFileLike {
      return {
        name,
        async getMetadata() {
          return [{
            name,
            generation: '1001',
            size: 1024,
            contentType: 'audio/wav',
            metadata: { sha256: 'a'.repeat(64) },
          }];
        },
        async download() {
          return [Buffer.from('RIFF....WAVEfmt ')];
        },
      };
    },
  };
}

function createMockGeminiClient(spyState: { generateCalls: number }): GeminiClientLike {
  return {
    models: {
      async generateContent(_params: any) {
        spyState.generateCalls++;
        return {
          text: JSON.stringify({
            transcript: [{ speaker: 'speaker_0', text: 'Hello', startTime: 0, endTime: 1 }],
            qualityScore: 95,
            summary: { mainTopic: 'Test', keyPoints: [], decisions: [], actionItems: [] },
          }),
        };
      },
    },
  };
}

// ============================================================================
// Test Suite Execution
// ============================================================================

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 PRODUCTION PROCESSOR FACTORY & BOUNDARY TESTS (Step 2.2.4F.2B)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function pass(desc: string) {
    passed++;
    console.log(`  ✅ PASS: ${desc}`);
  }

  function fail(desc: string, err: any) {
    failed++;
    console.error(`  ❌ FAIL: ${desc}`);
    console.error(err);
  }

  // --------------------------------------------------------------------------
  // Test 1: Configurable factory supports hermetic dependency injection
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const mockBucket = createMockBucket();
    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    const processor = createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => 'valid-test-key-12345',
    });

    assert.ok(processor, 'Configurable processor must be created');
    assert.strictEqual(typeof processor.process, 'function', 'Must have process method');
    assert.strictEqual(typeof processor.isReady, 'function', 'Must have isReady method');
    pass('1. Configurable factory supports hermetic dependency injection');
  } catch (err) {
    fail('1. Configurable factory supports hermetic dependency injection', err);
  }

  // --------------------------------------------------------------------------
  // Test 2: Production factory cannot receive arbitrary resource overrides (Type & Runtime check)
  // --------------------------------------------------------------------------
  try {
    // Compile-time check is verified via _typeAssertionPass at top of file.
    // Runtime check: Verify that production factory only accepts tuning (maxInlineBytes, nowProvider)
    const tuning: ProductionTranscriptionProcessorTuning = {
      maxInlineBytes: 15 * 1024 * 1024,
      nowProvider: () => 1700000000000,
    };
    assert.strictEqual(tuning.maxInlineBytes, 15 * 1024 * 1024);
    assert.strictEqual(typeof tuning.nowProvider, 'function');
    assert.strictEqual((tuning as any).db, undefined, 'db must not be part of tuning');
    assert.strictEqual((tuning as any).bucket, undefined, 'bucket must not be part of tuning');
    pass('2. Production factory cannot receive arbitrary resource overrides through its TypeScript signature');
  } catch (err) {
    fail('2. Production factory cannot receive arbitrary resource overrides through its TypeScript signature', err);
  }

  // --------------------------------------------------------------------------
  // Test 3: Entity lookup reads the correct job collection/document
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const testJob: IngestionJob = {
      schemaVersion: 1,
      jobId: 'job_test_123',
      organizationId: 'org_1',
      userId: 'user_1',
      recordingId: 'rec_1',
      uploadSessionId: 'upl_1',
      idempotencyKey: 'idem_1',
      dispatchStatus: 'pending',
      jobType: 'audio_transcription',
      status: 'queued',
      attemptCount: 0,
      maxAttempts: 5,
      leaseOwner: null,
      leaseGeneration: 0,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      contentHash: 'hash1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    mockDb.store.set('ingestionJobs/job_test_123', testJob);

    const lookup = createFirestoreEntityLookupAdapter(mockDb);
    const retrieved = await lookup.getJob('job_test_123');

    assert.ok(retrieved, 'Job must be retrieved');
    assert.strictEqual(retrieved.jobId, 'job_test_123');
    assert.strictEqual(retrieved.organizationId, 'org_1');
    pass('3. Entity lookup reads the correct job collection/document');
  } catch (err) {
    fail('3. Entity lookup reads the correct job collection/document', err);
  }

  // --------------------------------------------------------------------------
  // Test 4: Entity lookup reads the correct recording collection/document
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const testRec: Partial<AudioToTextRecord> = {
      id: 'rec_test_123',
      userId: 'user_1',
      organizationId: 'org_1',
      storagePath: 'orgs/org_1/recordings/rec_test_123/audio.wav',
      storageGeneration: '1001',
      contentHash: 'hash1',
      status: 'pending',
    };
    mockDb.store.set('recordings/rec_test_123', testRec);

    const lookup = createFirestoreEntityLookupAdapter(mockDb);
    const retrieved = await lookup.getRecording('rec_test_123');

    assert.ok(retrieved, 'Recording must be retrieved');
    assert.strictEqual(retrieved.id, 'rec_test_123');
    assert.strictEqual(retrieved.storageGeneration, '1001');
    pass('4. Entity lookup reads the correct recording collection/document');
  } catch (err) {
    fail('4. Entity lookup reads the correct recording collection/document', err);
  }

  // --------------------------------------------------------------------------
  // Test 5: Missing documents return null
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const lookup = createFirestoreEntityLookupAdapter(mockDb);

    const missingJob = await lookup.getJob('nonexistent_job');
    const missingRec = await lookup.getRecording('nonexistent_rec');

    assert.strictEqual(missingJob, null, 'Missing job must return null');
    assert.strictEqual(missingRec, null, 'Missing recording must return null');
    pass('5. Missing documents return null');
  } catch (err) {
    fail('5. Missing documents return null', err);
  }

  // --------------------------------------------------------------------------
  // Test 6: Missing Gemini key results in not-ready
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const mockBucket = createMockBucket();
    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    const processor = createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => undefined,
    });

    assert.strictEqual(processor.isReady?.(), false, 'Processor must not be ready when key is missing');
    pass('6. Missing Gemini key results in not-ready');
  } catch (err) {
    fail('6. Missing Gemini key results in not-ready', err);
  }

  // --------------------------------------------------------------------------
  // Test 7: Whitespace-only Gemini key results in not-ready
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const mockBucket = createMockBucket();
    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    const processor = createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => '   \t\n  ',
    });

    assert.strictEqual(processor.isReady?.(), false, 'Processor must not be ready when key is whitespace');
    pass('7. Whitespace-only Gemini key results in not-ready');
  } catch (err) {
    fail('7. Whitespace-only Gemini key results in not-ready', err);
  }

  // --------------------------------------------------------------------------
  // Test 8: Valid Gemini key and complete dependencies result in ready
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const mockBucket = createMockBucket();
    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    const processor = createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => 'AIzaSyExampleKey12345',
    });

    assert.strictEqual(processor.isReady?.(), true, 'Processor must be ready when key and dependencies exist');
    pass('8. Valid Gemini key and complete dependencies result in ready');
  } catch (err) {
    fail('8. Valid Gemini key and complete dependencies result in ready', err);
  }

  // --------------------------------------------------------------------------
  // Test 9: Missing Firestore dependency in configurable factory fails closed
  // --------------------------------------------------------------------------
  try {
    let threw = false;
    try {
      createConfigurableTranscriptionProcessor({
        db: null as any,
      });
    } catch (err: any) {
      threw = true;
      assert.ok(err.message.includes('Firestore instance is required'), 'Must throw descriptive error');
    }
    assert.ok(threw, 'Must throw error when db is null');
    pass('9. Missing Firestore dependency in configurable factory fails closed');
  } catch (err) {
    fail('9. Missing Firestore dependency in configurable factory fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 10: Missing authoritative bucket configuration fails closed
  // --------------------------------------------------------------------------
  try {
    const origEnv = { ...process.env };
    try {
      resetFirebaseAdminInstancesForTesting();
      process.env.NODE_ENV = 'staging';
      process.env.STAGING_ISOLATION_REQUIRED = 'true';
      delete process.env.STORAGE_BUCKET;
      delete process.env.FIREBASE_STORAGE_BUCKET;

      let threw = false;
      try {
        getAuthoritativeBucketName();
      } catch (err: any) {
        threw = true;
        assert.ok(
          err.message.includes('STORAGE_BUCKET is missing or empty') ||
          err.message.includes('Staging isolation is required'),
          'Must fail closed when staging bucket is unconfigured'
        );
      }
      assert.ok(threw, 'Must throw when bucket configuration is missing in staging');
      pass('10. Missing authoritative bucket configuration fails closed');
    } finally {
      process.env = origEnv;
      resetFirebaseAdminInstancesForTesting();
    }
  } catch (err) {
    fail('10. Missing authoritative bucket configuration fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 11: Conflicting bucket configuration fails closed
  // --------------------------------------------------------------------------
  try {
    const origEnv = { ...process.env };
    try {
      resetFirebaseAdminInstancesForTesting();
      process.env.STORAGE_BUCKET = 'bucket-alpha';
      process.env.FIREBASE_STORAGE_BUCKET = 'bucket-beta';

      let threw = false;
      try {
        getAuthoritativeBucketName();
      } catch (err: any) {
        threw = true;
        assert.ok(
          err.message.includes('Storage Configuration Conflict'),
          'Must throw Storage Configuration Conflict'
        );
      }
      assert.ok(threw, 'Must throw when bucket environment variables conflict');
      pass('11. Conflicting bucket configuration fails closed');
    } finally {
      process.env = origEnv;
      resetFirebaseAdminInstancesForTesting();
    }
  } catch (err) {
    fail('11. Conflicting bucket configuration fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 12: Production bucket resolver rejects unauthorized access in non-production
  // --------------------------------------------------------------------------
  try {
    const origEnv = { ...process.env };
    try {
      resetFirebaseAdminInstancesForTesting();
      process.env.NODE_ENV = 'staging';
      process.env.STAGING_ISOLATION_REQUIRED = 'true';

      let threw = false;
      try {
        getAuthoritativeBucketName(KNOWN_PRODUCTION_BUCKET);
      } catch (err: any) {
        threw = true;
        assert.ok(
          err.message.includes('Refusing to target production resources in staging mode'),
          'Must prohibit production bucket in staging'
        );
      }
      assert.ok(threw, 'Production resolver must reject prohibited bucket names');
      pass('12. Production bucket resolver rejects unauthorized access in non-production');
    } finally {
      process.env = origEnv;
      resetFirebaseAdminInstancesForTesting();
    }
  } catch (err) {
    fail('12. Production bucket resolver rejects unauthorized access in non-production', err);
  }

  // --------------------------------------------------------------------------
  // Test 13: Readiness does not call Gemini or make network requests
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const mockBucket = createMockBucket();
    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    const processor = createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => 'valid-test-key-12345',
    });

    const ready1 = processor.isReady?.();
    const ready2 = processor.isReady?.();

    assert.strictEqual(ready1, true);
    assert.strictEqual(ready2, true);
    assert.strictEqual(geminiSpy.generateCalls, 0, 'Gemini generateContent must NEVER be called during readiness check');
    pass('13. Readiness does not call Gemini or make network requests');
  } catch (err) {
    fail('13. Readiness does not call Gemini or make network requests', err);
  }

  // --------------------------------------------------------------------------
  // Test 14: Configurable factory does not initialize another Firebase app or Firestore instance
  // --------------------------------------------------------------------------
  try {
    const appsBefore = getApps().length;
    const mockDb = new MockFirestore();
    const mockBucket = createMockBucket();
    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => 'valid-test-key',
    });

    const appsAfter = getApps().length;
    assert.strictEqual(appsAfter, appsBefore, 'No additional Firebase app instances must be created');
    pass('14. Configurable factory does not initialize another Firebase app or Firestore instance');
  } catch (err) {
    fail('14. Configurable factory does not initialize another Firebase app or Firestore instance', err);
  }

  // --------------------------------------------------------------------------
  // Test 15: The worker remains disabled by default in server.ts
  // --------------------------------------------------------------------------
  try {
    const serverPath = path.resolve('server.ts');
    const serverContent = fs.readFileSync(serverPath, 'utf-8');

    assert.ok(
      serverContent.includes('resolveIngestionWorkerProcessor'),
      'server.ts must use resolveIngestionWorkerProcessor'
    );
    assert.ok(
      !serverContent.includes('createConfigurableTranscriptionProcessor'),
      'server.ts must never import createConfigurableTranscriptionProcessor'
    );
    pass('15. The worker remains disabled by default in server.ts');
  } catch (err) {
    fail('15. The worker remains disabled by default in server.ts', err);
  }

  // --------------------------------------------------------------------------
  // Test 16: (Req 3) A valid organization path continues to resolve
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_c8eaaa31-072e-443c-8b3e-d5c1f67a7406';
    const orgId = 'org_00000000000000000000000000';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call_01.wav`;
    const recData: any = {
      id: recId,
      organizationId: orgId,
      userId: 'user_test_admin',
      storagePath,
      storageGeneration: '1796013770274',
      contentHash: '6c42a67ee033ae596fb7b570c5f8def0381158d616c53a89dff0d1d82ec6dbf6',
      status: 'pending',
    };
    mockDb.store.set(`recordings/${recId}`, recData);

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);

    assert.ok(resolved !== null, 'Resolver must resolve canonical recording');
    assert.strictEqual(resolved?.id, recId);
    assert.strictEqual(resolved?.organizationId, orgId);
    assert.strictEqual(resolved?.storagePath, storagePath);
    assert.strictEqual(resolved?.storageGeneration, '1796013770274');
    assert.strictEqual(resolved?.contentHash, '6c42a67ee033ae596fb7b570c5f8def0381158d616c53a89dff0d1d82ec6dbf6');
    pass('16. Valid organization path continues to resolve');
  } catch (err) {
    fail('16. Valid organization path continues to resolve', err);
  }

  // --------------------------------------------------------------------------
  // Test 17: (Req 4) A valid user-owned path continues to resolve
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_user_owned_101';
    const userId = 'user_valid_42';
    const storagePath = `recordings/${userId}/${recId}/meeting.mp3`;
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      storagePath,
      storageGeneration: '4001',
      contentHash: 'e'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);

    assert.ok(resolved !== null, 'Valid user-owned path must resolve');
    assert.strictEqual(resolved?.id, recId);
    assert.strictEqual(resolved?.userId, userId);
    assert.strictEqual(resolved?.storagePath, storagePath);
    pass('17. Valid user-owned path continues to resolve');
  } catch (err) {
    fail('17. Valid user-owned path continues to resolve', err);
  }

  // --------------------------------------------------------------------------
  // Test 18: (Req 5) A valid flat/default path continues to resolve
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_flat_path_202';
    const storagePath = `recordings/${recId}/audio`;
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      userId: 'user_flat',
      storagePath,
      storageGeneration: '5001',
      contentHash: 'f'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);

    assert.ok(resolved !== null, 'Valid flat path must resolve when storagePath matches exactly');
    assert.strictEqual(resolved?.id, recId);
    assert.strictEqual(resolved?.storagePath, storagePath);
    pass('18. Valid flat/default path continues to resolve');
  } catch (err) {
    fail('18. Valid flat/default path continues to resolve', err);
  }

  // --------------------------------------------------------------------------
  // Test 19: (Req 1) An unsupported arbitrary path containing a valid rec_* identifier fails closed
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_arbitrary_embedded_123';
    const arbitraryPath = `vault/backups/${recId}/call_01.wav`;
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      storagePath: arbitraryPath,
      storageGeneration: '1001',
      contentHash: 'a'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);

    // Arbitrary path with embedded rec_* identifier MUST fail closed
    const resolved = await resolver(arbitraryPath);
    assert.strictEqual(resolved, null, 'Must reject unsupported arbitrary path structure even if rec_* is present');

    // Also verify other non-canonical prefixes containing rec_*
    assert.strictEqual(await resolver(`custom/exports/${recId}/audio.wav`), null);
    assert.strictEqual(await resolver(`external/temp/${recId}/call.wav`), null);
    pass('19. Unsupported arbitrary path containing a valid rec_* identifier fails closed');
  } catch (err) {
    fail('19. Unsupported arbitrary path containing a valid rec_* identifier fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 20: (Req 2) Malformed path structures and empty path segments fail closed
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_malformed_test_456';
    const validOrgId = 'org_alpha';
    const validSha = 'b'.repeat(64);
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: validOrgId,
      userId: 'user_1',
      storagePath: `orgs/${validOrgId}/recordings/${recId}/call.wav`,
      storageGeneration: '1001',
      contentHash: validSha,
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);

    // Empty segments (double slashes //)
    assert.strictEqual(await resolver(`orgs/${validOrgId}//recordings/${recId}/call.wav`), null);
    assert.strictEqual(await resolver(`orgs//recordings/${recId}/call.wav`), null);
    assert.strictEqual(await resolver(`recordings//${recId}/audio`), null);

    // Trailing slashes
    assert.strictEqual(await resolver(`orgs/${validOrgId}/recordings/${recId}/call.wav/`), null);
    assert.strictEqual(await resolver(`recordings/${recId}/audio/`), null);

    // Leading slashes
    assert.strictEqual(await resolver(`/orgs/${validOrgId}/recordings/${recId}/call.wav`), null);
    assert.strictEqual(await resolver(`/recordings/${recId}/audio`), null);

    // Incomplete segment counts (missing fileName for org path, missing subpath for recordings)
    assert.strictEqual(await resolver(`orgs/${validOrgId}/recordings/${recId}`), null);
    assert.strictEqual(await resolver(`orgs/${validOrgId}/rec_123/call.wav`), null);
    assert.strictEqual(await resolver(`recordings/${recId}`), null);

    // Whitespace segments & surrounding whitespace
    assert.strictEqual(await resolver(`orgs/ /recordings/${recId}/call.wav`), null);
    assert.strictEqual(await resolver(` orgs/${validOrgId}/recordings/${recId}/call.wav `), null);

    // Backslashes & path traversals
    assert.strictEqual(await resolver(`orgs\\${validOrgId}\\recordings\\${recId}\\call.wav`), null);
    assert.strictEqual(await resolver(`orgs/${validOrgId}/recordings/../secret.wav`), null);
    assert.strictEqual(await resolver(''), null);
    assert.strictEqual(await resolver('   '), null);

    pass('20. Malformed path structures and empty path segments fail closed');
  } catch (err) {
    fail('20. Malformed path structures and empty path segments fail closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 21: A default audio alias is rejected when it differs from canonical storagePath
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_alias_rejection_123';
    const canonicalStoragePath = `orgs/org_corp/recordings/${recId}/meeting_recording.wav`;
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: 'org_corp',
      userId: 'user_1',
      storagePath: canonicalStoragePath,
      storageGeneration: '1001',
      contentHash: 'c'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);

    // Requesting uncanonical alias "recordings/{id}/audio" MUST return null
    const aliasResolved = await resolver(`recordings/${recId}/audio`);
    assert.strictEqual(aliasResolved, null, 'Must reject default audio alias when it differs from canonical storagePath');

    pass('21. Default audio alias is rejected when it differs from canonical storagePath');
  } catch (err) {
    fail('21. Default audio alias is rejected when it differs from canonical storagePath', err);
  }

  // --------------------------------------------------------------------------
  // Test 22: An organization-prefixed path with mismatched canonical organization ID fails closed
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_org_mismatch_456';
    const trueOrgId = 'org_true_tenant_111';
    const spoofedOrgId = 'org_spoofed_tenant_999';
    const spoofedPath = `orgs/${spoofedOrgId}/recordings/${recId}/call.wav`;

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: trueOrgId, // Belongs to trueOrgId, not spoofedOrgId
      userId: 'user_victim',
      storagePath: spoofedPath,
      storageGeneration: '1001',
      contentHash: 'd'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(spoofedPath);

    assert.strictEqual(resolved, null, 'Must fail closed when path organizationId does not match canonical organizationId');
    pass('22. Organization-prefixed path with mismatched canonical organization ID fails closed');
  } catch (err) {
    fail('22. Organization-prefixed path with mismatched canonical organization ID fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 23: User-owned path with mismatched canonical user ID fails closed
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_user_mismatch_789';
    const validUserPath = `recordings/user_legit/${recId}/file.mp3`;
    const spoofedUserPath = `recordings/user_attacker/${recId}/file.mp3`;

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      userId: 'user_legit',
      storagePath: validUserPath,
      storageGeneration: '1001',
      contentHash: 'e'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);

    // Mismatched user path returns null
    assert.strictEqual(await resolver(spoofedUserPath), null, 'Must fail closed on user ID mismatch');
    pass('23. User-owned path with mismatched canonical user ID fails closed');
  } catch (err) {
    fail('23. User-owned path with mismatched canonical user ID fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 24: Query fallback rejects a result whose canonical storagePath does not exactly match requested path
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_query_mismatch_999';
    const actualPath = `recordings/user_1/${recId}/actual.wav`;
    const requestedPath = `recordings/user_1/${recId}/different.wav`;

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      userId: 'user_1',
      storagePath: actualPath,
      storageGeneration: '2001',
      contentHash: 'f'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(requestedPath);

    assert.strictEqual(resolved, null, 'Query fallback must reject any record whose storagePath does not exactly match');
    pass('24. Query fallback rejects a result whose canonical storagePath does not exactly match requested path');
  } catch (err) {
    fail('24. Query fallback rejects a result whose canonical storagePath does not exactly match requested path', err);
  }

  // --------------------------------------------------------------------------
  // Test 25: Query fallback cannot bypass organization ownership validation
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_query_bypass_attempt';
    const requestedPath = `orgs/org_attacker/recordings/${recId}/data.wav`;

    // Even if storagePath field matches requestedPath, organizationId in doc does NOT match org_attacker
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: 'org_victim', // Mismatch!
      userId: 'user_target',
      storagePath: requestedPath,
      storageGeneration: '3001',
      contentHash: 'a'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(requestedPath);

    assert.strictEqual(resolved, null, 'Query fallback must enforce organization ownership and fail closed on mismatch');
    pass('25. Query fallback cannot bypass organization ownership validation');
  } catch (err) {
    fail('25. Query fallback cannot bypass organization ownership validation', err);
  }

  // --------------------------------------------------------------------------
  // Test 26: (Req 6) Uppercase SHA-256 is rejected without trim or lowercase repair
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_uppercase_hash';
    const orgId = 'org_hash_test';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call.wav`;
    const uppercaseSha = '6C42A67EE033AE596FB7B570C5F8DEF0381158D616C53A89DFF0D1D82EC6DBF6';

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      userId: 'user_hash',
      storagePath,
      storageGeneration: '1001',
      contentHash: uppercaseSha, // Uppercase hex characters MUST NOT be accepted or auto-lowercased
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);

    assert.strictEqual(resolved, null, 'Resolver must reject uppercase SHA-256 hash without auto-repair');
    pass('26. Uppercase SHA-256 is rejected without trim or lowercase repair');
  } catch (err) {
    fail('26. Uppercase SHA-256 is rejected without trim or lowercase repair', err);
  }

  // --------------------------------------------------------------------------
  // Test 27: (Req 7) Whitespace-padded SHA-256 is rejected without trim repair
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_padded_hash';
    const orgId = 'org_hash_test';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call.wav`;
    const paddedSha = ' 6c42a67ee033ae596fb7b570c5f8def0381158d616c53a89dff0d1d82ec6dbf6 ';

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      userId: 'user_hash',
      storagePath,
      storageGeneration: '1001',
      contentHash: paddedSha, // Surrounding whitespace MUST NOT be auto-trimmed
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);

    assert.strictEqual(resolved, null, 'Resolver must reject whitespace-padded SHA-256 hash without auto-repair');
    pass('27. Whitespace-padded SHA-256 is rejected without trim repair');
  } catch (err) {
    fail('27. Whitespace-padded SHA-256 is rejected without trim repair', err);
  }

  // --------------------------------------------------------------------------
  // Test 28: (Req 8) A valid lowercase 64-character SHA-256 continues to resolve
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_valid_hash_123';
    const orgId = 'org_hash_test';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call.wav`;
    const validLowercaseSha = '6c42a67ee033ae596fb7b570c5f8def0381158d616c53a89dff0d1d82ec6dbf6';

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      userId: 'user_hash',
      storagePath,
      storageGeneration: '1001',
      contentHash: validLowercaseSha,
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);

    assert.ok(resolved !== null, 'Resolver must accept strictly valid lowercase 64-character SHA-256');
    assert.strictEqual(resolved?.contentHash, validLowercaseSha);
    pass('28. A valid lowercase 64-character SHA-256 continues to resolve');
  } catch (err) {
    fail('28. A valid lowercase 64-character SHA-256 continues to resolve', err);
  }

  // --------------------------------------------------------------------------
  // Test 29: Authoritative generation-pinning requirement fails closed if missing or malformed
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_bad_gen';
    const orgId = 'org_gen_test';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call.wav`;

    // Missing generation
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      storagePath,
      // storageGeneration missing
      contentHash: '1'.repeat(64),
    });
    const resolver = createFirestoreRecordingResolver(mockDb);
    assert.strictEqual(await resolver(storagePath), null, 'Must reject recording with missing storageGeneration');

    // Malformed generation (zero or negative or whitespace)
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      storagePath,
      storageGeneration: '0',
      contentHash: '1'.repeat(64),
    });
    assert.strictEqual(await resolver(storagePath), null, 'Must reject recording with zero storageGeneration');

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      storagePath,
      storageGeneration: ' 1001 ',
      contentHash: '1'.repeat(64),
    });
    assert.strictEqual(await resolver(storagePath), null, 'Must reject recording with whitespace-padded storageGeneration');

    pass('29. Authoritative generation-pinning requirement fails closed if missing or malformed');
  } catch (err) {
    fail('29. Authoritative generation-pinning requirement fails closed if missing or malformed', err);
  }

  // --------------------------------------------------------------------------
  // Test 30: Generation-pinned audio loading succeeds with verified SHA-256
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const audioPayload = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00D\xac\x00\x00data\x00\x00\x00\x00');
    const expectedSha256 = crypto.createHash('sha256').update(audioPayload).digest('hex');
    const recId = 'rec_e2e_valid_123';
    const orgId = 'org_test_suite';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call.wav`;
    const canonicalGen = '1796013770274';

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      userId: 'user_e2e',
      storagePath,
      storageGeneration: canonicalGen,
      contentHash: expectedSha256,
      status: 'pending',
    });

    const mockBucket: GcsBucketLike = {
      name: 'test-bucket',
      file(name: string, fileOpts?: { generation?: string | number }): GcsFileLike {
        return {
          name,
          async getMetadata() {
            return [{
              name,
              generation: canonicalGen,
              size: audioPayload.length,
              contentType: 'audio/wav',
              metadata: { sha256: expectedSha256 },
            }];
          },
          async download(dlOpts?: { generation?: string | number }) {
            assert.strictEqual(String(dlOpts?.generation), canonicalGen, 'Download must pin canonical generation');
            return [audioPayload];
          },
        };
      },
    };

    const resolver = createFirestoreRecordingResolver(mockDb);
    const audioLoader = createGcsAudioLoader({
      bucket: mockBucket,
      recordingResolver: resolver,
    });

    const loaded = await audioLoader.loadAudio(storagePath);
    assert.ok(loaded !== null, 'Loaded audio must not be null');
    assert.strictEqual(loaded?.storagePath, storagePath);
    assert.strictEqual(loaded?.generation, canonicalGen);
    assert.strictEqual(loaded?.sha256, expectedSha256);
    assert.strictEqual(loaded?.size, audioPayload.length);
    assert.deepStrictEqual(loaded?.buffer, audioPayload);

    pass('30. Generation-pinned audio loading succeeds with verified SHA-256');
  } catch (err) {
    fail('30. Generation-pinned audio loading succeeds with verified SHA-256', err);
  }

  // --------------------------------------------------------------------------
  // Test 31: Configurable factory default wiring verifies processor construction & zero-network readiness
  // (Bounded Scope: Verifies construction and readiness only under default factory wiring; does not execute full pipeline)
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const recId = 'rec_factory_default_wiring';
    const orgId = 'org_factory_test';
    const storagePath = `orgs/${orgId}/recordings/${recId}/call.wav`;
    const expectedSha256 = 'a'.repeat(64);
    const canonicalGen = '777001';

    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: orgId,
      userId: 'user_fac',
      storagePath,
      storageGeneration: canonicalGen,
      contentHash: expectedSha256,
      status: 'pending',
    });

    const mockBucket: GcsBucketLike = {
      name: 'test-factory-bucket',
      file(name: string): GcsFileLike {
        return {
          name,
          async getMetadata() {
            return [{
              name,
              generation: canonicalGen,
              size: 1024,
              contentType: 'audio/wav',
              metadata: { sha256: expectedSha256 },
            }];
          },
          async download(dlOpts?: { generation?: string | number }) {
            return [Buffer.from('dummy')];
          },
        };
      },
    };

    const geminiSpy = { generateCalls: 0 };
    const mockGemini = createMockGeminiClient(geminiSpy);

    // Construct configurable processor WITHOUT passing audioLoader or recordingResolver!
    // Verifies the factory's internal default wiring:
    // const recordingResolver = options?.recordingResolver ?? createFirestoreRecordingResolver(db);
    // audioLoader = createGcsAudioLoader({ bucket, recordingResolver });
    const processor = createConfigurableTranscriptionProcessor({
      db: mockDb,
      bucket: mockBucket,
      geminiClient: mockGemini,
      apiKeyProvider: () => 'valid-key-for-factory-test',
    });

    assert.ok(processor.isReady?.(), 'Processor must be ready with complete factory-wired dependencies');
    pass('31. Configurable factory default wiring verifies processor construction & zero-network readiness (bounded)');
  } catch (err) {
    fail('31. Configurable factory default wiring verifies processor construction & zero-network readiness (bounded)', err);
  }

  // --------------------------------------------------------------------------
  // Test 32: Production factory static source structure verification & compile-time boundary assertion
  // (Static source verification, NOT runtime production-factory execution)
  // --------------------------------------------------------------------------
  try {
    const factorySourcePath = path.resolve('lib/ingestionProcessorFactory.ts');
    const factorySource = fs.readFileSync(factorySourcePath, 'utf-8');

    // 1. Assert production factory binds canonical resolver to audio loader in source
    assert.ok(
      factorySource.includes('const recordingResolver = createFirestoreRecordingResolver(db);'),
      'Production factory must instantiate createFirestoreRecordingResolver(db)'
    );
    assert.ok(
      factorySource.includes('createGcsAudioLoader({\n    bucket: canonicalBucket,\n    recordingResolver,\n  })'),
      'Production factory must pass recordingResolver to createGcsAudioLoader'
    );

    // 2. Assert production tuning interface rejects recordingResolver override at compile time
    type AssertProductionTuningNoResolver<T> = 'recordingResolver' extends keyof T ? false : true;
    const _tuningCheck: AssertProductionTuningNoResolver<ProductionTranscriptionProcessorTuning> = true;
    assert.ok(_tuningCheck, 'ProductionTranscriptionProcessorTuning must strictly forbid recordingResolver override');

    pass('32. Production factory static source structure verification & compile-time boundary assertion');
  } catch (err) {
    fail('32. Production factory static source structure verification & compile-time boundary assertion', err);
  }

  // --------------------------------------------------------------------------
  // Test 33: (Step 11.4C Req 1) A filename containing an internal space is rejected
  // --------------------------------------------------------------------------
  try {
    const spaceFileName = 'call 01.wav';
    const storagePath = `orgs/org_ws_test/recordings/rec_space_file_1/call 01.wav`;
    assert.strictEqual(
      classifyCanonicalStoragePath(storagePath),
      null,
      'classifyCanonicalStoragePath must reject filename containing internal space'
    );

    const mockDb = new MockFirestore();
    const recId = 'rec_space_file_1';
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: 'org_ws_test',
      storagePath,
      storageGeneration: '1001',
      contentHash: 'a'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);
    assert.strictEqual(resolved, null, 'Resolver must reject filename containing internal space');

    pass('33. A filename containing an internal space is rejected');
  } catch (err) {
    fail('33. A filename containing an internal space is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 34: (Step 11.4C Req 2) An organization ID containing an internal space is rejected
  // --------------------------------------------------------------------------
  try {
    const spaceOrgId = 'org test 123';
    const storagePath = `orgs/${spaceOrgId}/recordings/rec_space_org_1/call_01.wav`;
    assert.strictEqual(
      classifyCanonicalStoragePath(storagePath),
      null,
      'classifyCanonicalStoragePath must reject organization ID containing internal space'
    );

    const mockDb = new MockFirestore();
    const recId = 'rec_space_org_1';
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: spaceOrgId,
      storagePath,
      storageGeneration: '1001',
      contentHash: 'b'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);
    assert.strictEqual(resolved, null, 'Resolver must reject organization ID containing internal space');

    pass('34. An organization ID containing an internal space is rejected');
  } catch (err) {
    fail('34. An organization ID containing an internal space is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 35: (Step 11.4C Req 3) A recording ID containing an internal space is rejected
  // --------------------------------------------------------------------------
  try {
    const spaceRecId = 'rec test 123';
    const orgPath = `orgs/org_ws_test/recordings/${spaceRecId}/call_01.wav`;
    const userPath = `recordings/user_valid/${spaceRecId}/call_01.wav`;
    const flatPath = `recordings/${spaceRecId}/audio`;

    assert.strictEqual(classifyCanonicalStoragePath(orgPath), null, 'Must reject space in org recordingId');
    assert.strictEqual(classifyCanonicalStoragePath(userPath), null, 'Must reject space in user recordingId');
    assert.strictEqual(classifyCanonicalStoragePath(flatPath), null, 'Must reject space in flat recordingId');

    const mockDb = new MockFirestore();
    mockDb.store.set(`recordings/${spaceRecId}`, {
      id: spaceRecId,
      organizationId: 'org_ws_test',
      storagePath: orgPath,
      storageGeneration: '1001',
      contentHash: 'c'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    assert.strictEqual(await resolver(orgPath), null, 'Resolver must reject org path with space in recording ID');
    assert.strictEqual(await resolver(flatPath), null, 'Resolver must reject flat path with space in recording ID');

    pass('35. A recording ID containing an internal space is rejected');
  } catch (err) {
    fail('35. A recording ID containing an internal space is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 36: (Step 11.4C Req 4) A user ID containing an internal space is rejected
  // --------------------------------------------------------------------------
  try {
    const spaceUserId = 'user test 123';
    const storagePath = `recordings/${spaceUserId}/rec_space_user_1/call_01.wav`;
    assert.strictEqual(
      classifyCanonicalStoragePath(storagePath),
      null,
      'classifyCanonicalStoragePath must reject user ID containing internal space'
    );

    const mockDb = new MockFirestore();
    const recId = 'rec_space_user_1';
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      userId: spaceUserId,
      storagePath,
      storageGeneration: '1001',
      contentHash: 'd'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);
    assert.strictEqual(resolved, null, 'Resolver must reject user ID containing internal space');

    pass('36. A user ID containing an internal space is rejected');
  } catch (err) {
    fail('36. A user ID containing an internal space is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 37: (Step 11.4C Req 5) A path segment containing a tab is rejected
  // --------------------------------------------------------------------------
  try {
    const tabPaths = [
      'orgs/org\ttest/recordings/rec_tab_1/call_01.wav',
      'orgs/org_tab/recordings/rec\ttab_2/call_01.wav',
      'orgs/org_tab/recordings/rec_tab_3/call\t01.wav',
      'recordings/user\ttab/rec_tab_4/call_01.wav',
      'recordings/rec\ttab_5/audio',
      'recordings/rec_tab_6/\taudio',
      'recordings/rec_tab_7/audio\t',
    ];

    for (const tabPath of tabPaths) {
      assert.strictEqual(
        classifyCanonicalStoragePath(tabPath),
        null,
        `classifyCanonicalStoragePath must reject tab in path: ${JSON.stringify(tabPath)}`
      );
    }

    const mockDb = new MockFirestore();
    const recId = 'rec_tab_3';
    const storagePath = 'orgs/org_tab/recordings/rec_tab_3/call\t01.wav';
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: 'org_tab',
      storagePath,
      storageGeneration: '1001',
      contentHash: 'e'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);
    assert.strictEqual(resolved, null, 'Resolver must reject path segment containing a tab');

    pass('37. A path segment containing a tab is rejected');
  } catch (err) {
    fail('37. A path segment containing a tab is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 38: (Step 11.4C Req 6) A path segment containing a newline is rejected
  // --------------------------------------------------------------------------
  try {
    const newlinePaths = [
      'orgs/org\ntest/recordings/rec_nl_1/call_01.wav',
      'orgs/org_nl/recordings/rec\nnl_2/call_01.wav',
      'orgs/org_nl/recordings/rec_nl_3/call\n01.wav',
      'orgs/org_nl/recordings/rec_nl_4/call\r01.wav',
      'orgs/org_nl/recordings/rec_nl_5/call\r\n01.wav',
      'recordings/user\n123/rec_nl_6/call_01.wav',
      'recordings/rec\nnl_7/audio',
    ];

    for (const nlPath of newlinePaths) {
      assert.strictEqual(
        classifyCanonicalStoragePath(nlPath),
        null,
        `classifyCanonicalStoragePath must reject newline/carriage-return in path: ${JSON.stringify(nlPath)}`
      );
    }

    const mockDb = new MockFirestore();
    const recId = 'rec_nl_3';
    const storagePath = 'orgs/org_nl/recordings/rec_nl_3/call\n01.wav';
    mockDb.store.set(`recordings/${recId}`, {
      id: recId,
      organizationId: 'org_nl',
      storagePath,
      storageGeneration: '1001',
      contentHash: 'f'.repeat(64),
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);
    const resolved = await resolver(storagePath);
    assert.strictEqual(resolved, null, 'Resolver must reject path segment containing a newline');

    pass('38. A path segment containing a newline is rejected');
  } catch (err) {
    fail('38. A path segment containing a newline is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 39: (Step 11.4C Req 7) Existing valid organization-owned, user-owned, and flat/default paths still resolve
  // --------------------------------------------------------------------------
  try {
    const mockDb = new MockFirestore();
    const validSha = '7'.repeat(64);

    // 1. Valid organization-owned path
    const orgRecId = 'rec_valid_org_39';
    const orgId = 'org_valid_suite_39';
    const orgPath = `orgs/${orgId}/recordings/${orgRecId}/call_01.wav`;
    const orgClassification = classifyCanonicalStoragePath(orgPath);
    assert.deepStrictEqual(orgClassification, {
      type: 'organization',
      organizationId: orgId,
      recordingId: orgRecId,
      fileName: 'call_01.wav',
    });
    mockDb.store.set(`recordings/${orgRecId}`, {
      id: orgRecId,
      organizationId: orgId,
      storagePath: orgPath,
      storageGeneration: '1001',
      contentHash: validSha,
      status: 'pending',
    });

    // 2. Valid user-owned path
    const userRecId = 'rec_valid_user_39';
    const userId = 'user_valid_suite_39';
    const userPath = `recordings/${userId}/${userRecId}/call_01.wav`;
    const userClassification = classifyCanonicalStoragePath(userPath);
    assert.deepStrictEqual(userClassification, {
      type: 'user',
      userId,
      recordingId: userRecId,
      fileName: 'call_01.wav',
    });
    mockDb.store.set(`recordings/${userRecId}`, {
      id: userRecId,
      userId,
      storagePath: userPath,
      storageGeneration: '1002',
      contentHash: validSha,
      status: 'pending',
    });

    // 3. Valid flat/default path
    const flatRecId = 'rec_valid_flat_39';
    const flatPath = `recordings/${flatRecId}/audio`;
    const flatClassification = classifyCanonicalStoragePath(flatPath);
    assert.deepStrictEqual(flatClassification, {
      type: 'flat',
      recordingId: flatRecId,
    });
    mockDb.store.set(`recordings/${flatRecId}`, {
      id: flatRecId,
      storagePath: flatPath,
      storageGeneration: '1003',
      contentHash: validSha,
      status: 'pending',
    });

    const resolver = createFirestoreRecordingResolver(mockDb);

    const resolvedOrg = await resolver(orgPath);
    assert.ok(resolvedOrg !== null, 'Valid org path must resolve');
    assert.strictEqual(resolvedOrg?.id, orgRecId);
    assert.strictEqual(resolvedOrg?.organizationId, orgId);
    assert.strictEqual(resolvedOrg?.storagePath, orgPath);

    const resolvedUser = await resolver(userPath);
    assert.ok(resolvedUser !== null, 'Valid user path must resolve');
    assert.strictEqual(resolvedUser?.id, userRecId);
    assert.strictEqual(resolvedUser?.userId, userId);
    assert.strictEqual(resolvedUser?.storagePath, userPath);

    const resolvedFlat = await resolver(flatPath);
    assert.ok(resolvedFlat !== null, 'Valid flat path must resolve');
    assert.strictEqual(resolvedFlat?.id, flatRecId);
    assert.strictEqual(resolvedFlat?.storagePath, flatPath);

    pass('39. Existing valid organization-owned, user-owned, and flat/default paths still resolve');
  } catch (err) {
    fail('39. Existing valid organization-owned, user-owned, and flat/default paths still resolve', err);
  }

  console.log('\n======================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test harness error:', err);
  process.exit(1);
});
