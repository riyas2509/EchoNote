/**
 * Tests for EchoNote Production-Capable GCS Audio Loader Adapter
 *
 * Phase 2, Step 2.2.4B.2: Verification of server-side GCS audio loader adapter.
 *
 * Test Scenarios:
 * 1. Valid object loads successfully.
 * 2. Correct generation is requested.
 * 3. Generation mismatch is rejected.
 * 4. Missing object is rejected.
 * 5. Size mismatch is rejected.
 * 6. Zero-length object is rejected.
 * 7. Object exceeding 100 MB is rejected before downloading.
 * 8. MIME mismatch is rejected.
 * 9. SHA-256 mismatch is rejected.
 * 10. Missing or malformed canonical storage metadata fails closed.
 * 11. Transient GCS failure is classified as retryable.
 * 12. Permanent authorization/configuration failure is classified correctly.
 * 13. No fallback to a different generation or guessed storage path occurs.
 * 14. Audio bytes are returned unchanged when verification succeeds.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AudioToTextRecord } from '../types.js';
import {
  createGcsAudioLoader,
  GcsAudioLoaderError,
  GcsBucketLike,
  GcsFileLike,
  GcsFileMetadataLike,
} from '../lib/gcsAudioLoader.js';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(err);
    failed++;
  }
}

// ============================================================================
// Hermetic Mock GCS Implementation
// ============================================================================

interface MockObjectSpec {
  metadata: GcsFileMetadataLike;
  buffer: Buffer;
  errorOnGetMetadata?: any;
  errorOnDownload?: any;
}

class MockGcsBucket implements GcsBucketLike {
  public name = 'test-echonote-recordings-bucket';
  public objects = new Map<string, MockObjectSpec>();
  public fileCreationCalls: Array<{ path: string; generation?: string | number }> = [];
  public metadataCalls: Array<{ path: string }> = [];
  public downloadCalls: Array<{ path: string; generation?: string | number }> = [];

  setObject(path: string, buffer: Buffer, metadata?: Partial<GcsFileMetadataLike>) {
    const defaultMeta: GcsFileMetadataLike = {
      name: path,
      bucket: this.name,
      size: buffer.length,
      contentType: 'audio/mpeg',
      generation: '1234567890123456',
      timeCreated: new Date().toISOString(),
      updated: new Date().toISOString(),
      ...metadata,
    };
    this.objects.set(path, {
      buffer,
      metadata: defaultMeta,
    });
  }

  file(path: string, options?: { generation?: string | number; [key: string]: unknown }): GcsFileLike {
    this.fileCreationCalls.push({ path, generation: options?.generation });
    const bucket = this;

    return {
      name: path,
      async getMetadata(): Promise<[GcsFileMetadataLike]> {
        bucket.metadataCalls.push({ path });
        const obj = bucket.objects.get(path);
        if (!obj) {
          const err: any = new Error(`No such object: ${path}`);
          err.code = 404;
          err.status = 404;
          throw err;
        }
        if (obj.errorOnGetMetadata) {
          throw obj.errorOnGetMetadata;
        }
        return [structuredClone(obj.metadata)];
      },

      async download(dlOptions?: { generation?: string | number; [key: string]: unknown }): Promise<[Buffer]> {
        bucket.downloadCalls.push({ path, generation: dlOptions?.generation ?? options?.generation });
        const obj = bucket.objects.get(path);
        if (!obj) {
          const err: any = new Error(`No such object: ${path}`);
          err.code = 404;
          err.status = 404;
          throw err;
        }
        if (obj.errorOnDownload) {
          throw obj.errorOnDownload;
        }
        return [Buffer.from(obj.buffer)];
      },
    };
  }
}

// ============================================================================
// Fixtures
// ============================================================================

function createSampleAudioBuffer(size = 1024): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    buf[i] = (i * 31 + 17) % 256;
  }
  return buf;
}

function createCanonicalRecording(overrides?: Partial<AudioToTextRecord>): AudioToTextRecord {
  const buf = createSampleAudioBuffer(1024);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');

  return {
    id: 'rec_canonical_001',
    userId: 'user_123',
    projectId: 'proj_456',
    fileName: 'meeting_notes.mp3',
    date: new Date().toISOString(),
    sourceType: 'recorded',
    status: 'processing',
    readStatus: 'not-read',
    bookmarks: [],
    ownerEmail: 'user@example.com',
    transcript: [],
    storagePath: 'orgs/org_1/recordings/rec_canonical_001/audio.mp3',
    storageGeneration: '1234567890123456',
    fileSize: 1024,
    mimeType: 'audio/mpeg',
    contentHash: sha,
    speakerMap: {},
    collaborators: [],
    group: 'default',
    ...overrides,
  };
}

// ============================================================================
// Test Suite Execution
// ============================================================================

async function runTestSuite() {
  console.log('======================================================================');
  console.log('🧪 GCS AUDIO LOADER ADAPTER TESTS (Step 2.2.4B.2)');
  console.log('======================================================================\n');

  // --------------------------------------------------------------------------
  // Test 1: Valid object loads successfully
  // --------------------------------------------------------------------------
  await test('1. Valid object loads successfully', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording();
    const audioBuf = createSampleAudioBuffer(1024);

    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: recording.storageGeneration,
      size: 1024,
      contentType: 'audio/mpeg',
    });

    const loaded = await loader.loadAudioForRecording(recording);

    assert.ok(loaded);
    assert.equal(loaded.size, 1024);
    assert.equal(loaded.storagePath, recording.storagePath);
    assert.equal(String(loaded.generation), String(recording.storageGeneration));
    assert.equal(loaded.normalizedMimeType, 'audio/mpeg');
    assert.equal(loaded.sha256, recording.contentHash);
    assert.equal(Buffer.compare(loaded.buffer, audioBuf), 0);
  });

  // --------------------------------------------------------------------------
  // Test 2: Correct generation is requested
  // --------------------------------------------------------------------------
  await test('2. Correct generation is requested', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const audioBuf = createSampleAudioBuffer(512);
    const recording = createCanonicalRecording({
      storageGeneration: '9988776655443322',
      fileSize: 512,
      contentHash: crypto.createHash('sha256').update(audioBuf).digest('hex'),
    });

    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: '9988776655443322',
      size: 512,
    });

    await loader.loadAudioForRecording(recording);

    // Verify file creation and download calls were pinned to expected generation
    assert.equal(bucket.fileCreationCalls.length, 1);
    assert.equal(bucket.fileCreationCalls[0].generation, '9988776655443322');
    assert.equal(bucket.downloadCalls.length, 1);
    assert.equal(bucket.downloadCalls[0].generation, '9988776655443322');
  });

  // --------------------------------------------------------------------------
  // Test 3: Generation mismatch is rejected
  // --------------------------------------------------------------------------
  await test('3. Generation mismatch is rejected without downloading', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ storageGeneration: '1111111111111111' });
    const audioBuf = createSampleAudioBuffer(1024);

    // GCS has newer generation '2222222222222222'
    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: '2222222222222222',
      size: 1024,
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'GENERATION_MISMATCH');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    // Assert download was never called!
    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 4: Missing object is rejected
  // --------------------------------------------------------------------------
  await test('4. Missing object is rejected', async () => {
    const bucket = new MockGcsBucket();
    const recording = createCanonicalRecording({ storagePath: 'orgs/org_1/missing.mp3' });
    const loader = createGcsAudioLoader({
      bucket,
      recordingResolver: async (p) => (p === recording.storagePath ? recording : null),
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'MISSING_OBJECT');
        assert.equal(err.status, 404);
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    // loadAudio via path returns null on 404
    const result = await loader.loadAudio('orgs/org_1/missing.mp3');
    assert.equal(result, null);
  });

  // --------------------------------------------------------------------------
  // Test 5: Size mismatch is rejected
  // --------------------------------------------------------------------------
  await test('5. Size mismatch is rejected', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ fileSize: 2048 });
    const audioBuf = createSampleAudioBuffer(1024);

    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: recording.storageGeneration,
      size: 1024, // Mismatch: canonical recording expects 2048
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'SIZE_MISMATCH');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    // Verified before download
    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 6: Zero-length object is rejected
  // --------------------------------------------------------------------------
  await test('6. Zero-length object is rejected', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ fileSize: 0 });
    const emptyBuf = Buffer.alloc(0);

    bucket.setObject(recording.storagePath!, emptyBuf, {
      generation: recording.storageGeneration,
      size: 0,
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'OBJECT_EMPTY');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 7: Object exceeding 100 MB is rejected before downloading
  // --------------------------------------------------------------------------
  await test('7. Object exceeding 100 MB is rejected before downloading', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ fileSize: 104857601 });

    // Object metadata reports 100MB + 1 byte
    const fakeOversizedSize = 100 * 1024 * 1024 + 1;
    bucket.setObject(recording.storagePath!, Buffer.alloc(10), {
      generation: recording.storageGeneration,
      size: fakeOversizedSize,
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'OBJECT_TOO_LARGE');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    // CRITICAL: download() must NEVER be invoked for oversized objects!
    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 8: MIME mismatch is rejected
  // --------------------------------------------------------------------------
  await test('8. MIME mismatch is rejected', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ mimeType: 'audio/mpeg' });
    const audioBuf = createSampleAudioBuffer(1024);

    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: recording.storageGeneration,
      size: 1024,
      contentType: 'video/mp4', // Mismatch!
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'MIME_MISMATCH');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 9: SHA-256 mismatch is rejected
  // --------------------------------------------------------------------------
  await test('9. SHA-256 mismatch is rejected', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ contentHash: 'e'.repeat(64) }); // Mismatch
    const audioBuf = createSampleAudioBuffer(1024);

    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: recording.storageGeneration,
      size: 1024,
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'CHECKSUM_MISMATCH');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 10: Missing or malformed canonical storage metadata fails closed
  // --------------------------------------------------------------------------
  await test('10. Missing or malformed canonical storage metadata fails closed', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });

    // Missing storagePath
    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording({ ...createCanonicalRecording(), storagePath: '' });
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'INVALID_STORAGE_METADATA');
        return true;
      }
    );

    // Path traversal attempt
    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording({
          ...createCanonicalRecording(),
          storagePath: 'orgs/org_1/../../etc/passwd',
        });
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'INVALID_STORAGE_METADATA');
        return true;
      }
    );

    // Malformed recording reference
    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(null as any);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'INVALID_STORAGE_METADATA');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 11: Transient GCS failure is classified as retryable
  // --------------------------------------------------------------------------
  await test('11. Transient GCS failure is classified as retryable', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording();
    const audioBuf = createSampleAudioBuffer(1024);

    const transientErr: any = new Error('503 Service Unavailable: Backoff');
    transientErr.code = 503;

    bucket.setObject(recording.storagePath!, audioBuf);
    bucket.objects.get(recording.storagePath!)!.errorOnGetMetadata = transientErr;

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'TRANSIENT_STORAGE_ERROR');
        assert.equal(err.isRetryable, true);
        assert.equal(err.status, 503);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 12: Permanent authorization/configuration failure is classified correctly
  // --------------------------------------------------------------------------
  await test('12. Permanent authorization/configuration failure is classified correctly', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording();
    const audioBuf = createSampleAudioBuffer(1024);

    const authErr: any = new Error('403 Forbidden: Caller lacks storage.objects.get');
    authErr.code = 403;

    bucket.setObject(recording.storagePath!, audioBuf);
    bucket.objects.get(recording.storagePath!)!.errorOnGetMetadata = authErr;

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'STORAGE_PERMISSION_DENIED');
        assert.equal(err.isRetryable, false);
        assert.equal(err.status, 403);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 13: No fallback to a different generation or guessed storage path occurs
  // --------------------------------------------------------------------------
  await test('13. No fallback to a different generation or guessed storage path occurs', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ storageGeneration: '1000000000000001' });
    const audioBuf = createSampleAudioBuffer(1024);

    // GCS has different generation
    bucket.setObject(recording.storagePath!, audioBuf, { generation: '2000000000000002' });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'GENERATION_MISMATCH');
        return true;
      }
    );

    // Assert strictly only 1 file access was attempted (no secondary calls with guessed paths)
    assert.equal(bucket.fileCreationCalls.length, 1);
    assert.equal(bucket.fileCreationCalls[0].path, recording.storagePath);
  });

  // --------------------------------------------------------------------------
  // Test 14: Audio bytes are returned unchanged when verification succeeds
  // --------------------------------------------------------------------------
  await test('14. Audio bytes are returned unchanged when verification succeeds', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });

    // Use random byte sequence
    const randomBytes = crypto.randomBytes(4096);
    const recording = createCanonicalRecording({
      fileSize: 4096,
      contentHash: crypto.createHash('sha256').update(randomBytes).digest('hex'),
    });

    bucket.setObject(recording.storagePath!, randomBytes, {
      generation: recording.storageGeneration,
      size: 4096,
      contentType: 'audio/mpeg',
    });

    const result = await loader.loadAudioForRecording(recording);

    assert.equal(result.buffer.length, 4096);
    assert.equal(Buffer.compare(result.buffer, randomBytes), 0);
    assert.equal(result.sha256, recording.contentHash);
  });

  // --------------------------------------------------------------------------
  // Test 15: Missing canonical generation fails before any GCS file access
  // --------------------------------------------------------------------------
  await test('15. Step 2.2.4B.2A: Missing canonical generation fails before any GCS file access', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ storageGeneration: undefined as any });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'INVALID_STORAGE_METADATA');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    // Assert zero GCS calls were made
    assert.equal(bucket.fileCreationCalls.length, 0);
    assert.equal(bucket.metadataCalls.length, 0);
    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 16: Malformed canonical generation fails before any GCS file access
  // --------------------------------------------------------------------------
  await test('16. Step 2.2.4B.2A: Malformed canonical generation fails before any GCS file access', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });

    const badGenerations = [0, -1, '0', '', '   ', 'abc', '123.45', null];
    for (const badGen of badGenerations) {
      const recording = createCanonicalRecording({ storageGeneration: badGen as any });
      await assert.rejects(
        async () => {
          await loader.loadAudioForRecording(recording);
        },
        (err: any) => {
          assert.ok(err instanceof GcsAudioLoaderError);
          assert.equal(err.code, 'INVALID_STORAGE_METADATA');
          assert.equal(err.isRetryable, false);
          return true;
        }
      );
    }

    assert.equal(bucket.fileCreationCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 17: Missing canonical SHA-256 fails before download
  // --------------------------------------------------------------------------
  await test('17. Step 2.2.4B.2A: Missing canonical SHA-256 fails before download', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ contentHash: undefined as any });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'INVALID_STORAGE_METADATA');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );

    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 18: Malformed canonical SHA-256 fails before download
  // --------------------------------------------------------------------------
  await test('18. Step 2.2.4B.2A: Malformed canonical SHA-256 fails before download', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });

    const badHashes = ['', '   ', 'short', 'z'.repeat(64), '12345'];
    for (const badHash of badHashes) {
      const recording = createCanonicalRecording({ contentHash: badHash });
      await assert.rejects(
        async () => {
          await loader.loadAudioForRecording(recording);
        },
        (err: any) => {
          assert.ok(err instanceof GcsAudioLoaderError);
          assert.equal(err.code, 'INVALID_STORAGE_METADATA');
          assert.equal(err.isRetryable, false);
          return true;
        }
      );
    }

    assert.equal(bucket.downloadCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // Test 19: Valid generation is always passed to the GCS file reference and read operations
  // --------------------------------------------------------------------------
  await test('19. Step 2.2.4B.2A: Valid generation is always passed to GCS file reference and download', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const recording = createCanonicalRecording({ storageGeneration: '8877665544332211' });
    const audioBuf = createSampleAudioBuffer(1024);

    bucket.setObject(recording.storagePath!, audioBuf, {
      generation: '8877665544332211',
      size: 1024,
    });

    await loader.loadAudioForRecording(recording);

    assert.equal(bucket.fileCreationCalls.length, 1);
    assert.equal(bucket.fileCreationCalls[0].generation, '8877665544332211');
    assert.equal(bucket.downloadCalls.length, 1);
    assert.equal(bucket.downloadCalls[0].generation, '8877665544332211');
  });

  // --------------------------------------------------------------------------
  // Test 20: Valid SHA-256 is always compared with the actual downloaded bytes
  // --------------------------------------------------------------------------
  await test('20. Step 2.2.4B.2A: Valid SHA-256 is always compared with actual downloaded bytes', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });
    const audioBuf = createSampleAudioBuffer(1024);
    const expectedSha = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const recording = createCanonicalRecording({
      contentHash: expectedSha,
      fileSize: 1024,
    });

    // Simulate GCS custom metadata having the correct expectedSha, but the underlying bytes are tampered
    const tamperedBuf = Buffer.from(audioBuf);
    tamperedBuf[0] = (tamperedBuf[0] + 1) % 256; // alter 1 byte

    bucket.setObject(recording.storagePath!, tamperedBuf, {
      generation: recording.storageGeneration,
      size: 1024,
      metadata: { sha256: expectedSha }, // metadata matches expected, but bytes do not!
    });

    await assert.rejects(
      async () => {
        await loader.loadAudioForRecording(recording);
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'CHECKSUM_MISMATCH');
        assert.equal(err.isRetryable, false);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 21: No unpinned fallback is possible
  // --------------------------------------------------------------------------
  await test('21. Step 2.2.4B.2A: No unpinned fallback is possible', async () => {
    const bucket = new MockGcsBucket();
    const loader = createGcsAudioLoader({ bucket });

    // Call loadAudio with string path where recording is not resolved
    await assert.rejects(
      async () => {
        await loader.loadAudio('orgs/org_1/recordings/rec_1/audio.mp3');
      },
      (err: any) => {
        assert.ok(err instanceof GcsAudioLoaderError);
        assert.equal(err.code, 'INVALID_STORAGE_METADATA');
        assert.equal(err.isRetryable, false);
        assert.ok(err.message.includes('Unpinned fallback is prohibited'));
        return true;
      }
    );

    // No GCS access was attempted
    assert.equal(bucket.fileCreationCalls.length, 0);
  });

  console.log('\n======================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
