import assert from 'node:assert/strict';
import { withFirestoreDocumentId } from '../lib/firestoreDocument';

function snapshot(id: string, data: Record<string, unknown>) {
  return { id, data: () => data };
}

{
  const result = withFirestoreDocumentId(snapshot('org_actual_123', { name: 'Acme' }));
  assert.equal(result.id, 'org_actual_123', 'Missing stored ID must be filled from the snapshot');
  assert.equal(result.name, 'Acme');
}

{
  const result = withFirestoreDocumentId(snapshot('org_actual_456', {
    id: 'org_stale_999',
    name: 'Acme',
  }));
  assert.equal(result.id, 'org_actual_456', 'Snapshot ID must override a stale stored ID');
}

{
  const result = withFirestoreDocumentId(snapshot('org_actual_789', {
    id: null,
    name: 'Acme',
  }));
  assert.equal(result.id, 'org_actual_789', 'Snapshot ID must override a null stored ID');
}

console.log('✅ Firestore document ID normalization: 3 regression cases passed');
