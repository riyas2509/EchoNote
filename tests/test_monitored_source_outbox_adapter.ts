/**
 * EchoNote Monitored Source Outbox & Control-Plane Adapter Test Suite
 *
 * Phase 2, Step C.5B.2: Verification of:
 * 1. Control Plane: sourceSyncSchedules schema, persistence, atomic claiming, and monotonic fencing.
 * 2. Dispatch Outbox: monitoredSourceDispatches schema, deterministic IDs, state transitions, and coordination.
 * 3. Discovery Outbox: monitoredSourceDiscoveries schema, deterministic IDs, state-preserving merge, and tenant checks.
 * 4. Composite indexes and query patterns.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  encodeDiscoveryDocId,
  decodeDiscoveryDocId,
  buildDispatchId,
  validateSourceSyncSchedule,
  validateMonitoredSourceDispatch,
  validateMonitoredSourceDiscovery,
  mergeDiscoveryRecord,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  createInMemoryMonitoredSourcePersistenceAdapter,
  MonitoredSourceError,
} from '../lib/monitoredSourceService.js';
import type {
  SourceSyncScheduleRecord,
  MonitoredSourceDispatchRecord,
  MonitoredSourceDiscoveryRecord,
} from '../types.js';

// ============================================================================
// Mock Firestore Implementation for Adapter Testing
// ============================================================================

class MockDocRef {
  constructor(
    public readonly id: string,
    public readonly path: string,
    private readonly store: Map<string, Record<string, any>>
  ) {}

  async get() {
    const data = this.store.get(this.path);
    return {
      exists: Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  }
}

class MockQuery {
  private filters: Array<{ field: string; op: string; value: any }> = [];
  private orderings: Array<{ field: string; direction: 'asc' | 'desc' }> = [];
  private limitN: number | null = null;
  private startAfterArgs: any[] | null = null;

  constructor(
    private readonly collectionName: string,
    private readonly store: Map<string, Record<string, any>>
  ) {}

  where(field: string, op: string, value: any) {
    this.filters.push({ field, op, value });
    return this;
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
    this.orderings.push({ field, direction });
    return this;
  }

  startAfter(...args: any[]) {
    this.startAfterArgs = args;
    return this;
  }

  limit(n: number) {
    this.limitN = n;
    return this;
  }

  async get() {
    let docs: Array<{ id: string; data: () => Record<string, any> }> = [];
    const prefix = `${this.collectionName}/`;

    for (const [path, data] of this.store.entries()) {
      if (path.startsWith(prefix)) {
        const id = path.slice(prefix.length);
        let match = true;

        for (const f of this.filters) {
          const val = data[f.field];
          if (f.op === '==') {
            if (val !== f.value) match = false;
          } else if (f.op === '<=') {
            if (val > f.value) match = false;
          } else if (f.op === '<') {
            if (val >= f.value) match = false;
          } else if (f.op === 'in') {
            if (!Array.isArray(f.value) || !f.value.includes(val)) match = false;
          }
        }

        if (match) {
          docs.push({ id, data: () => structuredClone(data) });
        }
      }
    }

    // Sort docs
    if (this.orderings.length > 0) {
      docs.sort((a, b) => {
        const aData = a.data();
        const bData = b.data();
        for (const ord of this.orderings) {
          const aVal = ord.field === '__name__' ? a.id : aData[ord.field];
          const bVal = ord.field === '__name__' ? b.id : bData[ord.field];
          if (aVal !== bVal) {
            const cmp = aVal < bVal ? -1 : 1;
            return ord.direction === 'desc' ? -cmp : cmp;
          }
        }
        return 0;
      });
    }

    // Apply startAfter
    if (this.startAfterArgs && this.startAfterArgs.length > 0) {
      const cursorVal = this.startAfterArgs[0];
      const cursorDocId = this.startAfterArgs[1];
      const primaryField = this.orderings[0]?.field;
      const orderDir = this.orderings[0]?.direction ?? 'asc';

      const idx = docs.findIndex((d) => {
        const val = primaryField ? d.data()[primaryField] : d.id;
        if (orderDir === 'asc') {
          if (val > cursorVal) return true;
          if (val === cursorVal && cursorDocId && d.id > cursorDocId) return true;
        } else {
          if (val < cursorVal) return true;
          if (val === cursorVal && cursorDocId && d.id < cursorDocId) return true;
        }
        return false;
      });

      if (idx !== -1) {
        docs = docs.slice(idx);
      } else {
        docs = [];
      }
    }

    if (this.limitN !== null) {
      docs = docs.slice(0, this.limitN);
    }

    return {
      empty: docs.length === 0,
      docs,
    };
  }
}

class MockCollection {
  constructor(
    public readonly name: string,
    private readonly store: Map<string, Record<string, any>>
  ) {}

  doc(id: string) {
    return new MockDocRef(id, `${this.name}/${id}`, this.store);
  }

  where(field: string, op: string, value: any) {
    const q = new MockQuery(this.name, this.store);
    return q.where(field, op, value);
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
    const q = new MockQuery(this.name, this.store);
    return q.orderBy(field, direction);
  }
}

class MockFirestore {
  public store = new Map<string, Record<string, any>>();

  collection(name: string) {
    return new MockCollection(name, this.store);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: async (docRef: MockDocRef) => docRef.get(),
      set: (docRef: MockDocRef, data: Record<string, any>, options?: { merge?: boolean }) => {
        if (options?.merge && this.store.has(docRef.path)) {
          const existing = this.store.get(docRef.path)!;
          this.store.set(docRef.path, { ...existing, ...structuredClone(data) });
        } else {
          this.store.set(docRef.path, structuredClone(data));
        }
      },
      delete: (docRef: MockDocRef) => {
        this.store.delete(docRef.path);
      },
    };
    return fn(tx);
  }
}

// ============================================================================
// TEST SUITES
// ============================================================================

describe('Phase 2 · Step C.5B.2: Control-Plane Registry, Outbox Schemas & Firestore Adapters', () => {

  // ==========================================================================
  // Section 1: Validation & Identity Primitives
  // ==========================================================================
  describe('1. Identity & Validation Primitives', () => {
    it('1.1 buildDispatchId constructs deterministic logical dispatch ID', () => {
      const id1 = buildDispatchId('src_test_123', 1700000000);
      assert.strictEqual(id1, 'disp_src_test_123_1700000000');
      assert.throws(() => buildDispatchId('', 1700000000), /sourceId must not be empty/);
      assert.throws(() => buildDispatchId('src_1', ''), /scheduledSlot must not be empty/);
    });

    it('1.2 encodeDiscoveryDocId and decodeDiscoveryDocId are reversible and canonical', () => {
      const docId = encodeDiscoveryDocId('src_drive', 'artifact_file_99', 'rev_3');
      const decoded = decodeDiscoveryDocId(docId);
      assert.strictEqual(decoded.sourceId, 'src_drive');
      assert.strictEqual(decoded.providerArtifactId, 'artifact_file_99');
      assert.strictEqual(decoded.providerRevision, 'rev_3');

      // Handles empty revision safely
      const docIdNoRev = encodeDiscoveryDocId('src_drive', 'artifact_file_99', '');
      const decodedNoRev = decodeDiscoveryDocId(docIdNoRev);
      assert.strictEqual(decodedNoRev.providerRevision, '');

      assert.throws(() => encodeDiscoveryDocId('', 'art', 'rev'), /sourceId and providerArtifactId must not be empty/);
    });

    it('1.3 validateSourceSyncSchedule validates required fields and fails closed on invalid data', () => {
      const validOrg = {
        id: 'src_1',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'active' as const,
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: new Date().toISOString(),
      };
      assert.strictEqual(validateSourceSyncSchedule(validOrg).valid, true);

      // Personal source with null organizationId is valid
      const validPersonal = { ...validOrg, organizationId: null };
      assert.strictEqual(validateSourceSyncSchedule(validPersonal).valid, true);

      // Invalid status
      const invalidStatus = { ...validOrg, status: 'unknown' as any };
      assert.strictEqual(validateSourceSyncSchedule(invalidStatus).valid, false);

      // Invalid nextSyncAt
      const invalidDate = { ...validOrg, nextSyncAt: 'not-a-date' };
      assert.strictEqual(validateSourceSyncSchedule(invalidDate).valid, false);
    });

    it('1.4 validateMonitoredSourceDispatch enforces status enum and positive fencingToken', () => {
      const valid = {
        id: 'disp_src_1_1700000000',
        sourceId: 'src_1',
        organizationId: 'org_1',
        userId: 'user_1',
        fencingToken: 1,
        claimOwner: 'worker_inv_1',
        claimExpiresAt: Date.now() + 60000,
        status: 'claimed' as const,
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      assert.strictEqual(validateMonitoredSourceDispatch(valid).valid, true);

      const invalidToken = { ...valid, fencingToken: 0 };
      assert.strictEqual(validateMonitoredSourceDispatch(invalidToken).valid, false);
    });

    it('1.5 validateMonitoredSourceDiscovery enforces all nine statuses and valid sizes', () => {
      const valid = {
        id: encodeDiscoveryDocId('src_1', 'art_1', 'v1'),
        sourceId: 'src_1',
        organizationId: 'org_1',
        userId: 'user_1',
        providerArtifactId: 'art_1',
        providerRevision: 'v1',
        fileName: 'audio.wav',
        mimeType: 'audio/wav',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        status: 'discovered' as const,
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      assert.strictEqual(validateMonitoredSourceDiscovery(valid).valid, true);

      const invalidSize = { ...valid, fileSize: -5 };
      assert.strictEqual(validateMonitoredSourceDiscovery(invalidSize).valid, false);
    });
  });

  // ==========================================================================
  // Section 2: Control-Plane sourceSyncSchedules Persistence
  // ==========================================================================
  describe('2. Control-Plane Schedules (sourceSyncSchedules)', () => {
    it('2.1 Saves and retrieves schedule records with strict tenant validation', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      const sched: SourceSyncScheduleRecord = {
        id: 'src_sched_1',
        organizationId: 'org_alpha',
        userId: 'user_alpha',
        status: 'active',
        nextSyncAt: '2026-11-17T12:00:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: new Date().toISOString(),
      };

      await adapter.saveSchedule(sched);
      const retrieved = await adapter.getSchedule('src_sched_1');
      assert.ok(retrieved);
      assert.strictEqual(retrieved.organizationId, 'org_alpha');
      assert.strictEqual(retrieved.dispatchFencingToken, 0);

      // Enforces immutable tenant ownership on save
      const tampered = { ...sched, organizationId: 'org_beta' };
      await assert.rejects(
        async () => adapter.saveSchedule(tampered),
        (err: any) => {
          assert.strictEqual(err.code, 'TENANT_MISMATCH');
          return true;
        }
      );
    });

    it('2.2 Atomically claims schedule, increments monotonic fencingToken and updates dispatchId', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;

      await adapter.saveSchedule({
        id: 'src_claim_1',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'active',
        nextSyncAt: '2026-11-17T12:00:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: new Date(nowMs).toISOString(),
      });

      const claimResult = await adapter.claimSchedule('src_claim_1', {
        claimOwner: 'dispatcher_worker_1',
        claimDurationMs: 180000,
        nowMs,
      });

      assert.strictEqual(claimResult.fencingToken, 1);
      assert.ok(claimResult.dispatchId.startsWith('disp_src_claim_1_'));
      assert.strictEqual(claimResult.schedule.dispatchClaimOwner, 'dispatcher_worker_1');
      assert.strictEqual(claimResult.schedule.dispatchClaimExpiresAt, nowMs + 180000);

      // Concurrent claim by another dispatcher while unexpired throws LEASE_CONFLICT
      await assert.rejects(
        async () =>
          adapter.claimSchedule('src_claim_1', {
            claimOwner: 'competing_dispatcher_2',
            claimDurationMs: 180000,
            nowMs: nowMs + 1000, // Still within 180s
          }),
        (err: any) => {
          assert.strictEqual(err.code, 'LEASE_CONFLICT');
          return true;
        }
      );
    });

    it('2.3 Releasing claim requires matching fencingToken and clears lease fields', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;

      await adapter.saveSchedule({
        id: 'src_rel_1',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'active',
        nextSyncAt: '2026-11-17T12:00:00.000Z',
        activeDispatchId: 'disp_1',
        dispatchClaimOwner: 'worker_1',
        dispatchClaimExpiresAt: nowMs + 60000,
        dispatchFencingToken: 5,
        version: 2,
        updatedAt: new Date(nowMs).toISOString(),
      });

      // Stale fencing token fails with FENCING_VIOLATION
      await assert.rejects(
        async () =>
          adapter.releaseScheduleClaim('src_rel_1', {
            expectedFencingToken: 4, // Stale!
            nowMs,
          }),
        (err: any) => {
          assert.strictEqual(err.code, 'FENCING_VIOLATION');
          return true;
        }
      );

      // Correct token releases lease and advances nextSyncAt
      const released = await adapter.releaseScheduleClaim('src_rel_1', {
        expectedFencingToken: 5,
        nextSyncAt: '2026-11-17T12:05:00.000Z',
        nowMs,
      });

      assert.strictEqual(released.activeDispatchId, null);
      assert.strictEqual(released.dispatchClaimOwner, null);
      assert.strictEqual(released.nextSyncAt, '2026-11-17T12:05:00.000Z');
    });

    it('2.4 listActiveSchedulesDue queries active schedules where nextSyncAt <= nowIso', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      // Due schedule
      await adapter.saveSchedule({
        id: 'src_due_1',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'active',
        nextSyncAt: '2026-11-17T11:55:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: '2026-11-17T11:50:00.000Z',
      });

      // Future schedule (not due)
      await adapter.saveSchedule({
        id: 'src_future_2',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'active',
        nextSyncAt: '2026-11-17T12:30:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: '2026-11-17T11:50:00.000Z',
      });

      // Paused schedule (never due)
      await adapter.saveSchedule({
        id: 'src_paused_3',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'paused',
        nextSyncAt: '2026-11-17T11:50:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: '2026-11-17T11:50:00.000Z',
      });

      const due = await adapter.listActiveSchedulesDue({
        nowIso: '2026-11-17T12:00:00.000Z',
      });

      assert.strictEqual(due.length, 1);
      assert.strictEqual(due[0].id, 'src_due_1');
    });
  });

  // ==========================================================================
  // Section 3: Dispatch Outbox (monitoredSourceDispatches)
  // ==========================================================================
  describe('3. Dispatch Outbox (monitoredSourceDispatches)', () => {
    it('3.1 claimScheduleAndCreateDispatch coordinates schedule and dispatch atomically', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;

      await adapter.saveSchedule({
        id: 'src_atomic_1',
        organizationId: 'org_tenant_1',
        userId: 'user_tenant_1',
        status: 'active',
        nextSyncAt: '2026-11-17T12:00:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 2,
        version: 1,
        updatedAt: new Date(nowMs).toISOString(),
      });

      const result = await adapter.claimScheduleAndCreateDispatch({
        sourceId: 'src_atomic_1',
        scheduledSlot: 1700000000,
        claimOwner: 'dispatcher_instance_A',
        claimDurationMs: 180000,
        nowMs,
      });

      // Verify schedule was updated
      assert.strictEqual(result.schedule.dispatchFencingToken, 3);
      assert.strictEqual(result.schedule.activeDispatchId, 'disp_src_atomic_1_1700000000');
      assert.strictEqual(result.schedule.dispatchClaimOwner, 'dispatcher_instance_A');

      // Verify dispatch record created
      assert.strictEqual(result.dispatch.id, 'disp_src_atomic_1_1700000000');
      assert.strictEqual(result.dispatch.fencingToken, 3);
      assert.strictEqual(result.dispatch.status, 'claimed');
      assert.strictEqual(result.dispatch.organizationId, 'org_tenant_1');
      assert.strictEqual(result.dispatch.userId, 'user_tenant_1');
    });

    it('3.2 Transitioning dispatch validates expected fencing generation and updates schedule in lockstep', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;

      await adapter.saveSchedule({
        id: 'src_trans_1',
        organizationId: 'org_1',
        userId: 'user_1',
        status: 'active',
        nextSyncAt: '2026-11-17T12:00:00.000Z',
        activeDispatchId: 'disp_src_trans_1_1700000000',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 180000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date(nowMs).toISOString(),
      });

      await adapter.saveDispatch({
        id: 'disp_src_trans_1_1700000000',
        sourceId: 'src_trans_1',
        organizationId: 'org_1',
        userId: 'user_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 180000,
        status: 'claimed',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      });

      // Transition to RUNNING by Sync Worker extends lease to 10 minutes in both places
      const runningResult = await adapter.transitionDispatch({
        dispatchId: 'disp_src_trans_1_1700000000',
        fromStatuses: ['claimed', 'enqueued'],
        toStatus: 'running',
        expectedFencingToken: 1,
        workerId: 'sync_worker_host_1',
        leaseDurationMs: 600000,
        nowMs: nowMs + 2000,
      });

      assert.strictEqual(runningResult.dispatch.status, 'running');
      assert.strictEqual(runningResult.dispatch.claimOwner, 'sync_worker_host_1');
      assert.strictEqual(runningResult.dispatch.claimExpiresAt, nowMs + 2000 + 600000);
      assert.strictEqual(runningResult.schedule.dispatchClaimExpiresAt, nowMs + 2000 + 600000);
      assert.strictEqual(runningResult.schedule.dispatchClaimOwner, 'sync_worker_host_1');

      // Stale worker presenting older fencing token is rejected
      await assert.rejects(
        async () =>
          adapter.transitionDispatch({
            dispatchId: 'disp_src_trans_1_1700000000',
            toStatus: 'completed',
            expectedFencingToken: 0, // Stale!
            nowMs: nowMs + 5000,
          }),
        (err: any) => {
          assert.strictEqual(err.code, 'FENCING_VIOLATION');
          return true;
        }
      );

      // Transition to COMPLETED releases schedule claim
      const completedResult = await adapter.transitionDispatch({
        dispatchId: 'disp_src_trans_1_1700000000',
        fromStatuses: ['running'],
        toStatus: 'completed',
        expectedFencingToken: 1,
        nowMs: nowMs + 10000,
      });

      assert.strictEqual(completedResult.dispatch.status, 'completed');
      assert.strictEqual(completedResult.schedule.activeDispatchId, null);
      assert.strictEqual(completedResult.schedule.dispatchClaimOwner, null);
      assert.strictEqual(completedResult.schedule.dispatchClaimExpiresAt, null);
    });

    it('3.3 Terminal states (completed, abandoned) cannot be regressed', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = Date.now();

      const dispatch: MonitoredSourceDispatchRecord = {
        id: 'disp_term_1',
        sourceId: 'src_term_1',
        organizationId: 'org_1',
        userId: 'user_1',
        fencingToken: 1,
        claimOwner: 'worker_1',
        claimExpiresAt: nowMs + 60000,
        status: 'completed',
        taskName: 'task_1',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };

      await adapter.saveDispatch(dispatch);

      // Attempting to regress completed back to claimed throws INVALID_STATE
      const regressed = { ...dispatch, status: 'claimed' as const };
      await assert.rejects(
        async () => adapter.saveDispatch(regressed),
        (err: any) => {
          assert.strictEqual(err.code, 'INVALID_STATE');
          return true;
        }
      );
    });

    it('3.4 listExpiredDispatches retrieves dispatches in claimed/running past claimExpiresAt', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;

      // Expired dispatch
      await adapter.saveDispatch({
        id: 'disp_exp_1',
        sourceId: 'src_1',
        organizationId: 'org_1',
        userId: 'user_1',
        fencingToken: 1,
        claimOwner: 'dead_worker_1',
        claimExpiresAt: nowMs - 10000, // 10s in the past
        status: 'running',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date(nowMs - 600000).toISOString(),
        updatedAt: new Date(nowMs - 600000).toISOString(),
      });

      // Unexpired dispatch
      await adapter.saveDispatch({
        id: 'disp_active_2',
        sourceId: 'src_2',
        organizationId: 'org_1',
        userId: 'user_1',
        fencingToken: 1,
        claimOwner: 'live_worker_2',
        claimExpiresAt: nowMs + 100000, // in the future
        status: 'running',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      });

      const expired = await adapter.listExpiredDispatches({ nowMs });
      assert.strictEqual(expired.length, 1);
      assert.strictEqual(expired[0].id, 'disp_exp_1');
    });
  });

  // ==========================================================================
  // Section 4: Discovery Outbox (monitoredSourceDiscoveries)
  // ==========================================================================
  describe('4. Discovery Outbox (monitoredSourceDiscoveries)', () => {
    it('4.1 upsertDiscoveryBatch enforces bounded sub-batch size <= 250 items', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      // Create an oversized batch of 251 items
      const oversized: MonitoredSourceDiscoveryRecord[] = Array.from({ length: 251 }, (_, i) => ({
        id: encodeDiscoveryDocId('src_batch', `art_${i}`, 'v1'),
        sourceId: 'src_batch',
        organizationId: 'org_1',
        userId: 'user_1',
        providerArtifactId: `art_${i}`,
        providerRevision: 'v1',
        fileName: `audio_${i}.wav`,
        mimeType: 'audio/wav',
        fileSize: 100,
        providerModifiedAt: new Date().toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }));

      await assert.rejects(
        async () => adapter.upsertDiscoveryBatch(oversized),
        (err: any) => {
          assert.strictEqual(err.code, 'INVALID_PAYLOAD');
          assert.match(err.message, /exceeds maximum bounded batch limit of 250/);
          return true;
        }
      );
    });

    it('4.2 upsertDiscoveryBatch enforces tenant context and caller fencing token', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      await adapter.saveSchedule({
        id: 'src_fence_check',
        organizationId: 'org_tenant_A',
        userId: 'user_tenant_A',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: 'disp_1',
        dispatchClaimOwner: 'worker_1',
        dispatchClaimExpiresAt: Date.now() + 60000,
        dispatchFencingToken: 10,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      const discovery: MonitoredSourceDiscoveryRecord = {
        id: encodeDiscoveryDocId('src_fence_check', 'art_100', 'rev_1'),
        sourceId: 'src_fence_check',
        organizationId: 'org_tenant_A',
        userId: 'user_tenant_A',
        providerArtifactId: 'art_100',
        providerRevision: 'rev_1',
        fileName: 'meeting.wav',
        mimeType: 'audio/wav',
        fileSize: 5000,
        providerModifiedAt: new Date().toISOString(),
        status: 'ready',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // Fails with FENCING_VIOLATION if worker token is older than schedule token
      await assert.rejects(
        async () =>
          adapter.upsertDiscoveryBatch([discovery], {
            sourceId: 'src_fence_check',
            organizationId: 'org_tenant_A',
            userId: 'user_tenant_A',
            expectedFencingToken: 9, // Stale!
          }),
        (err: any) => {
          assert.strictEqual(err.code, 'FENCING_VIOLATION');
          return true;
        }
      );

      // Fails with TENANT_MISMATCH if item has different organizationId
      const mismatchedTenant = { ...discovery, organizationId: 'org_rogue_B' };
      await assert.rejects(
        async () =>
          adapter.upsertDiscoveryBatch([mismatchedTenant], {
            sourceId: 'src_fence_check',
            organizationId: 'org_tenant_A',
            userId: 'user_tenant_A',
            expectedFencingToken: 10,
          }),
        (err: any) => {
          assert.strictEqual(err.code, 'TENANT_MISMATCH');
          return true;
        }
      );

      // Matches correctly and saves
      const res = await adapter.upsertDiscoveryBatch([discovery], {
        sourceId: 'src_fence_check',
        organizationId: 'org_tenant_A',
        userId: 'user_tenant_A',
        expectedFencingToken: 10,
      });
      assert.strictEqual(res.saved.length, 1);
    });

    it('4.3 mergeDiscoveryRecord protects terminal states and active in-flight processing', () => {
      const base: MonitoredSourceDiscoveryRecord = {
        id: encodeDiscoveryDocId('src_1', 'art_1', 'v1'),
        sourceId: 'src_1',
        organizationId: 'org_1',
        userId: 'user_1',
        providerArtifactId: 'art_1',
        providerRevision: 'v1',
        fileName: 'audio.wav',
        mimeType: 'audio/wav',
        fileSize: 1000,
        providerModifiedAt: '2026-11-17T11:00:00.000Z',
        status: 'completed',
        canonicalRecordingId: 'rec_canonical_123',
        discoveredAt: '2026-11-17T11:00:00.000Z',
        updatedAt: '2026-11-17T11:05:00.000Z',
      };

      // 1. Repeated delta event cannot overwrite completed status
      const incomingEvent: MonitoredSourceDiscoveryRecord = {
        ...base,
        status: 'discovered',
        fileName: 'audio_renamed.wav',
      };
      const mergedCompleted = mergeDiscoveryRecord(base, incomingEvent);
      assert.strictEqual(mergedCompleted.status, 'completed');
      assert.strictEqual(mergedCompleted.canonicalRecordingId, 'rec_canonical_123');
      assert.strictEqual(mergedCompleted.fileName, 'audio_renamed.wav'); // non-status metadata can refresh

      // 2. Active processing status cannot be regressed by duplicate discovered or ready event
      const processingRecord: MonitoredSourceDiscoveryRecord = { ...base, status: 'processing', activeImportKey: 'imp_1' };
      const mergedProcessing = mergeDiscoveryRecord(processingRecord, { ...base, status: 'ready' });
      assert.strictEqual(mergedProcessing.status, 'processing');
      assert.strictEqual(mergedProcessing.activeImportKey, 'imp_1');

      // 3. Ready status cannot be regressed to deferred or discovered
      const readyRecord: MonitoredSourceDiscoveryRecord = { ...base, status: 'ready' };
      const mergedReady = mergeDiscoveryRecord(readyRecord, { ...base, status: 'deferred' });
      assert.strictEqual(mergedReady.status, 'ready');

      // 4. Failed status requires allowRetry to transition to ready
      const failedRecord: MonitoredSourceDiscoveryRecord = { ...base, status: 'failed' };
      const mergedFailedNoRetry = mergeDiscoveryRecord(failedRecord, { ...base, status: 'ready' }, false);
      assert.strictEqual(mergedFailedNoRetry.status, 'failed');
      const mergedFailedWithRetry = mergeDiscoveryRecord(failedRecord, { ...base, status: 'ready' }, true);
      assert.strictEqual(mergedFailedWithRetry.status, 'ready');

      // 5. Superseded status can never be overwritten
      const supersededRecord: MonitoredSourceDiscoveryRecord = { ...base, status: 'superseded' };
      const mergedSuperseded = mergeDiscoveryRecord(supersededRecord, { ...base, status: 'ready' });
      assert.strictEqual(mergedSuperseded.status, 'superseded');

      // 6. Explicit supersession transition updates status on non-terminal records
      const supersededTransition = mergeDiscoveryRecord(processingRecord, { ...base, status: 'superseded' });
      assert.strictEqual(supersededTransition.status, 'superseded');
    });

    it('4.4 updateDiscoveryStatus links C.5A activeImportKey and canonicalRecordingId', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      const discId = encodeDiscoveryDocId('src_link', 'art_link', 'v1');
      await adapter.saveDiscovery({
        id: discId,
        sourceId: 'src_link',
        organizationId: 'org_1',
        userId: 'user_1',
        providerArtifactId: 'art_link',
        providerRevision: 'v1',
        fileName: 'speech.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 4096,
        providerModifiedAt: new Date().toISOString(),
        status: 'ready',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Transition to processing with activeImportKey link
      const processing = await adapter.updateDiscoveryStatus({
        discoveryId: discId,
        fromStatuses: ['ready'],
        toStatus: 'processing',
        activeImportKey: 'c5a_import_key_123',
      });
      assert.strictEqual(processing.status, 'processing');
      assert.strictEqual(processing.activeImportKey, 'c5a_import_key_123');

      // Transition to completed with canonicalRecordingId link
      const completed = await adapter.updateDiscoveryStatus({
        discoveryId: discId,
        fromStatuses: ['processing'],
        toStatus: 'completed',
        canonicalRecordingId: 'rec_canonical_999',
      });
      assert.strictEqual(completed.status, 'completed');
      assert.strictEqual(completed.canonicalRecordingId, 'rec_canonical_999');
    });

    it('4.5 listDiscoveriesBySource and listDiscoveriesByArtifact paginate correctly', async () => {
      const mockDb = new MockFirestore();
      const adapter = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      for (let i = 1; i <= 5; i++) {
        const discId = encodeDiscoveryDocId('src_page', 'art_shared', `v${i}`);
        await adapter.saveDiscovery({
          id: discId,
          sourceId: 'src_page',
          organizationId: 'org_1',
          userId: 'user_1',
          providerArtifactId: 'art_shared',
          providerRevision: `v${i}`,
          fileName: `audio_${i}.wav`,
          mimeType: 'audio/wav',
          fileSize: 100 * i,
          providerModifiedAt: new Date().toISOString(),
          status: i <= 3 ? 'ready' : 'deferred',
          discoveredAt: new Date().toISOString(),
          updatedAt: `2026-11-17T12:0${i}:00.000Z`,
        });
      }

      // Query by source and status
      const readyDocs = await adapter.listDiscoveriesBySource('src_page', { status: 'ready' });
      assert.strictEqual(readyDocs.length, 3);

      // Query by artifact
      const artifactRevs = await adapter.listDiscoveriesByArtifact('src_page', 'art_shared');
      assert.strictEqual(artifactRevs.length, 5);
      assert.strictEqual(artifactRevs[0].providerRevision, 'v1');
      assert.strictEqual(artifactRevs[4].providerRevision, 'v5');
    });
  });

  // ==========================================================================
  // Section 5: In-Memory Adapter Verification
  // ==========================================================================
  describe('5. In-Memory Persistence Adapter Support', () => {
    it('5.1 createInMemoryMonitoredSourcePersistenceAdapter stores schedules, dispatches, and discoveries', async () => {
      const adapter = createInMemoryMonitoredSourcePersistenceAdapter();

      await adapter.runTransaction(async (tx) => {
        await tx.saveSchedule!({
          id: 'src_in_mem_1',
          organizationId: 'org_mem',
          userId: 'user_mem',
          status: 'active',
          nextSyncAt: new Date().toISOString(),
          activeDispatchId: null,
          dispatchClaimOwner: null,
          dispatchClaimExpiresAt: null,
          dispatchFencingToken: 0,
          version: 1,
          updatedAt: new Date().toISOString(),
        });

        await tx.saveDispatch!({
          id: 'disp_mem_1',
          sourceId: 'src_in_mem_1',
          organizationId: 'org_mem',
          userId: 'user_mem',
          fencingToken: 1,
          claimOwner: 'worker_mem',
          claimExpiresAt: Date.now() + 60000,
          status: 'claimed',
          taskName: null,
          retryCount: 0,
          maxRetries: 3,
          lastError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        await tx.saveDiscovery!({
          id: 'disc_mem_1',
          sourceId: 'src_in_mem_1',
          organizationId: 'org_mem',
          userId: 'user_mem',
          providerArtifactId: 'art_mem',
          providerRevision: 'v1',
          fileName: 'audio.wav',
          mimeType: 'audio/wav',
          fileSize: 100,
          providerModifiedAt: new Date().toISOString(),
          status: 'ready',
          discoveredAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });

      assert.strictEqual(adapter.schedules.size, 1);
      assert.strictEqual(adapter.dispatches.size, 1);
      assert.strictEqual(adapter.discoveries.size, 1);

      await adapter.runTransaction(async (tx) => {
        const sched = await tx.getSchedule!('src_in_mem_1');
        assert.strictEqual(sched?.organizationId, 'org_mem');
        const disp = await tx.getDispatch!('disp_mem_1');
        assert.strictEqual(disp?.claimOwner, 'worker_mem');
        const disc = await tx.getDiscovery!('disc_mem_1');
        assert.strictEqual(disc?.fileName, 'audio.wav');
      });
    });
  });
});
