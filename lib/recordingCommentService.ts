import {
  assertPurgeGuardAllowsWrite,
  assertValidLifecycleId,
  isRecordingPurgeFrozenState,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from './recordingLifecycleService.js';

export interface CreateRecordingCommentTransactionalParams {
  db: any;
  recordingId: string;
  commentId?: string;
  commentData: Record<string, any>;
  expectedLifecycleId?: string;
  onAfterReadsBeforeWrite?: (attempt: number, guardExists: boolean) => Promise<void>;
}

/**
 * Atomically validates recording existence, valid UUIDv4 lifecycleId, and absence of
 * a deletion freeze inside a Firestore transaction before persisting a recording comment
 * with `recordingLifecycleId`.
 */
export async function createRecordingCommentTransactionally(
  params: CreateRecordingCommentTransactionalParams
): Promise<{
  commentId: string;
  comment: Record<string, any>;
  recordingLifecycleId: string;
}> {
  const { db, recordingId, commentData, expectedLifecycleId, onAfterReadsBeforeWrite } = params;

  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new RecordingLifecycleError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required to create a comment.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new RecordingLifecycleError(
      'RECORDING_NOT_FOUND',
      'Valid recordingId is required to create a comment.'
    );
  }

  const recRef = db.collection('recordings').doc(cleanRecordingId);
  const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId);
  const commentDocRef = params.commentId
    ? db.collection('comments').doc(params.commentId)
    : db.collection('comments').doc();

  let attempt = 0;

  return db.runTransaction(async (tx: any) => {
    attempt++;
    const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
    const guardData = guardSnap?.exists
      ? typeof guardSnap.data === 'function'
        ? guardSnap.data()
        : guardSnap.data
      : null;
    const recData = recSnap?.exists
      ? typeof recSnap.data === 'function'
        ? recSnap.data()
        : recSnap.data
      : null;

    if (onAfterReadsBeforeWrite) {
      await onAfterReadsBeforeWrite(attempt, Boolean(guardData));
    }

    assertPurgeGuardAllowsWrite(guardData, cleanRecordingId, expectedLifecycleId ?? recData?.lifecycleId);

    if (!recSnap?.exists || !recData) {
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        `Recording "${cleanRecordingId}" does not exist.`
      );
    }

    if (recData.lifecycleId === undefined || recData.lifecycleId === null || recData.lifecycleId === '') {
      throw new RecordingLifecycleError(
        'MISSING_LIFECYCLE_ID',
        `Recording "${cleanRecordingId}" is missing authoritative lifecycleId; cannot create comment.`
      );
    }

    const authoritativeLifecycleId = assertValidLifecycleId(
      recData.lifecycleId,
      `recording "${cleanRecordingId}"`
    );

    if (expectedLifecycleId !== undefined) {
      const cleanExpected = assertValidLifecycleId(
        expectedLifecycleId,
        `expectedLifecycleId for "${cleanRecordingId}"`
      );
      if (authoritativeLifecycleId !== cleanExpected) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Recording "${cleanRecordingId}" lifecycleId "${authoritativeLifecycleId}" does not match expected "${cleanExpected}".`
        );
      }
    }

    if (isRecordingPurgeFrozenState(recData.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Recording "${cleanRecordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
      );
    }

    const finalComment: Record<string, any> = {
      ...commentData,
      id: commentDocRef.id,
      recordingId: cleanRecordingId,
      recordingLifecycleId: authoritativeLifecycleId,
    };

    tx.set(commentDocRef, finalComment);

    return {
      commentId: commentDocRef.id,
      comment: finalComment,
      recordingLifecycleId: authoritativeLifecycleId,
    };
  });
}
