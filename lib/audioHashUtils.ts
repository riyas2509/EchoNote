/**
 * EchoNote Audio Cryptographic Fingerprint Utility
 *
 * Provides asynchronous SHA-256 content hashing for audio blobs and files
 * using the native Web Crypto API (supported across all modern browsers and Node 18+).
 */

/**
 * Validates whether a given string is a valid 64-character lowercase hexadecimal SHA-256 digest.
 */
export function isValidSha256Hex(hash?: string | null): boolean {
  if (!hash || typeof hash !== 'string') return false;
  return /^[0-9a-f]{64}$/.test(hash);
}

/**
 * Computes an immutable lowercase hexadecimal SHA-256 digest from an ArrayBuffer.
 */
export async function computeBufferHash(arrayBuffer: ArrayBuffer): Promise<string> {
  if (!arrayBuffer || !(arrayBuffer instanceof ArrayBuffer)) {
    throw new Error('Invalid input: ArrayBuffer is required for content hashing.');
  }

  const subtleCrypto = typeof window !== 'undefined' && window.crypto?.subtle
    ? window.crypto.subtle
    : globalThis.crypto?.subtle;

  if (!subtleCrypto) {
    throw new Error('Web Crypto API (crypto.subtle) is not available in the current runtime environment.');
  }

  const digestBuffer = await subtleCrypto.digest('SHA-256', arrayBuffer);
  const hashArray = Array.from(new Uint8Array(digestBuffer));
  return hashArray.map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Computes an immutable lowercase hexadecimal SHA-256 digest from a Blob or File.
 *
 * @param blobOrFile - Original audio Blob or File object
 * @returns Promise resolving to a 64-character lowercase hex SHA-256 string
 * @throws Error if input is null/undefined or if cryptographic hashing fails
 */
export async function computeAudioContentHash(blobOrFile: Blob | File): Promise<string> {
  if (!blobOrFile) {
    throw new Error('Invalid input: Blob or File is required for audio content hashing.');
  }

  try {
    const arrayBuffer = await blobOrFile.arrayBuffer();
    const hash = await computeBufferHash(arrayBuffer);
    if (!isValidSha256Hex(hash)) {
      throw new Error('Computed hash failed strict 64-character hex format validation.');
    }
    return hash;
  } catch (error: any) {
    console.error('Audio content hashing failed:', error);
    throw new Error(`Failed to compute audio content hash: ${error?.message || error}`);
  }
}

/**
 * Known standard SHA-256 test vector for zero-length byte sequence.
 */
export const SHA256_EMPTY_STRING_HEX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
