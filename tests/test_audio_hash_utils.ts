/**
 * EchoNote Step 4K Regression Test Suite: Audio Content Hashing Utilities
 *
 * Verifies cryptographic SHA-256 hashing behavior:
 * - Known SHA-256 test vectors
 * - Output format (64-character lowercase hex)
 * - Determinism & consistency
 * - Collision resistance across different payloads
 * - Edge case handling (empty/invalid inputs)
 */

import { computeAudioContentHash, computeBufferHash, isValidSha256Hex } from '../lib/audioHashUtils.ts';

async function runHashUtilsTests() {
  console.log('🧪 Starting test_audio_hash_utils.ts...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${message}`);
      failed++;
    }
  }

  try {
    // 1. Format validation test
    assert(isValidSha256Hex('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'), 'Valid 64-char lowercase hex is recognized');
    assert(!isValidSha256Hex('BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD'), 'Uppercase hex fails strict validation');
    assert(!isValidSha256Hex('short_hash'), 'Short string fails validation');
    assert(!isValidSha256Hex(null as any), 'Null input fails validation');
    assert(!isValidSha256Hex(''), 'Empty string fails validation');

    // 2. Known SHA-256 vector: 'abc'
    // SHA-256 of 'abc' in UTF-8 bytes is ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
    const encoder = new TextEncoder();
    const abcBuffer = encoder.encode('abc').buffer;
    const abcHash = await computeBufferHash(abcBuffer);
    assert(
      abcHash === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      `Known SHA-256 vector 'abc' matches standard (${abcHash})`
    );

    // 3. Known SHA-256 vector: empty string ''
    // SHA-256 of empty bytes is e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
    const emptyBuffer = new ArrayBuffer(0);
    const emptyHash = await computeBufferHash(emptyBuffer);
    assert(
      emptyHash === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      `Empty input yields expected empty SHA-256 hash (${emptyHash})`
    );

    // 4. Determinism: identical buffers produce identical hashes
    const bufA = encoder.encode('Audio Test Recording Payload 12345').buffer;
    const bufB = encoder.encode('Audio Test Recording Payload 12345').buffer;
    const hashA = await computeBufferHash(bufA);
    const hashB = await computeBufferHash(bufB);
    assert(hashA === hashB, 'Identical byte arrays produce identical hashes');

    // 5. Distinctness: different buffers produce different hashes
    const bufC = encoder.encode('Audio Test Recording Payload 12346').buffer;
    const hashC = await computeBufferHash(bufC);
    assert(hashA !== hashC, 'Distinct byte arrays produce distinct hashes');

    // 6. Blob / File handling via computeAudioContentHash
    // Node.js 18+ supports Blob
    const sampleBlob = new Blob([encoder.encode('Simulated webm audio chunk data')]);
    const blobHash = await computeAudioContentHash(sampleBlob);
    assert(isValidSha256Hex(blobHash), `Blob hashing produces valid 64-char hex (${blobHash})`);

    // 7. Error handling on invalid input
    let threw = false;
    try {
      await computeAudioContentHash(null as any);
    } catch {
      threw = true;
    }
    assert(threw, 'computeAudioContentHash rejects null/undefined input');

  } catch (err: any) {
    console.error('Unexpected test runner error:', err);
    failed++;
  }

  console.log(`\n========================================`);
  console.log(`Total tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runHashUtilsTests();

