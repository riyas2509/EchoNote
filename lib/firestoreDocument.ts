/**
 * Preserve the canonical Firestore document ID when converting snapshots to data.
 * The snapshot ID must win over any legacy/stale "id" field stored in the document.
 */
export function withFirestoreDocumentId<T extends Record<string, unknown>>(
  snapshot: { id: string; data: () => T }
): T & { id: string } {
  return { ...snapshot.data(), id: snapshot.id };
}
