/**
 * @deprecated Retired in Workstream 3 (WS3-STEP-03 Batch 3.4).
 * Direct browser-to-Firebase-Storage uploads bypass server-mediated durable upload
 * sessions, purge guards, and lifecycle fencing, and are permanently disabled.
 * Use `uploadAndEnqueueDurableIngestion` or `uploadDurableAudioOnly` from
 * `services/durableUploadClient.ts` instead.
 */
export const uploadAudioToStorage = async (
  _file: File | Blob,
  _userId: string,
  _recordId: string,
  _fileName?: string
): Promise<string> => {
  throw new Error(
    'LEGACY_DIRECT_UPLOAD_RETIRED: Direct Firebase Storage recording uploads are disabled; use server-mediated durable upload.'
  );
};
