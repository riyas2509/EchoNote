/**
 * SEC-04: Authoritative Shared Project Hydration Service
 *
 * Implements the approved Step 2A architecture:
 * 1. Document-driven hydration via getDoc (no synthetic stubs)
 * 2. Immutable context tokens & multi-dimensional authorization validation
 * 3. In-flight promise coalescing with per-request identity
 * 4. Refresh epoch isolation preventing cache poisoning
 * 5. OwnerLease lifecycle with single-use generation ordering
 * 6. Synchronous Firestore onSnapshot attachment with atomic teardown ordering
 */

import { DocumentSnapshot, Firestore, doc, getDoc, onSnapshot, Timestamp } from 'firebase/firestore';
import { Project, ProjectMember } from '../types';

// ============================================================================
// 1. DATA STRUCTURES & INTERFACES
// ============================================================================

export interface ImmutableContextToken {
  readonly sessionEpoch: number;
  readonly userId: string;
  readonly orgId: string | null;
  readonly membershipVersion: number;
  readonly createdAt: number;
}

export type MembershipLoadingState = 'INITIAL_UNLOADED' | 'LOADING' | 'READY' | 'ERROR';

export interface ProjectMembershipRecord {
  readonly projectId: string;
  readonly role: 'viewer' | 'editor' | 'admin' | 'owner';
  readonly joinedAt: string;
}

export interface LiveContextSnapshot {
  readonly sessionEpoch: number;
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly userOrgRole: string | null;
  readonly membershipVersion: number;
  readonly membershipLoadingState: MembershipLoadingState;
  readonly authorizedMemberships: ReadonlyMap<string, ProjectMembershipRecord>;
  readonly isPlatformAdmin: boolean;
}

export type TerminalFailureCode = 'permission-denied' | 'not-found' | 'malformed';

export interface TerminalFailureEntry {
  readonly code: TerminalFailureCode;
  readonly recordedAt: number;
  readonly reason: string;
  readonly token: ImmutableContextToken;
}

export interface TransientFailureEntry {
  readonly attempts: number;
  readonly nextRetryAt: number;
  readonly lastError: string;
}

export interface HydratedProjectCacheEntry {
  readonly project: Project;
  readonly source: 'getDoc' | 'snapshot';
  readonly fetchedAt: number;
  readonly token: ImmutableContextToken;
}

export interface HydrationRequestIdentity {
  readonly kind: 'pointInTime';
  readonly requestId: number;
  readonly projectId: string;
  readonly refreshEpoch: number;
  readonly token: ImmutableContextToken;
}

export type HydrationResult =
  | { status: 'SUCCESS'; project: Project; source: 'cache' | 'network' }
  | { status: 'PENDING' }
  | { status: 'FAILED_TERMINAL'; code: TerminalFailureCode; reason: string }
  | { status: 'FAILED_TRANSIENT'; reason: string; retryAfterMs: number }
  | { status: 'DISCARDED_STALE'; reason: string };

// ============================================================================
// 2. LIVE CONTEXT MANAGER
// ============================================================================

export class LiveContextManager {
  private static current: LiveContextSnapshot = {
    sessionEpoch: 1,
    userId: null,
    orgId: null,
    userOrgRole: null,
    membershipVersion: 1,
    membershipLoadingState: 'INITIAL_UNLOADED',
    authorizedMemberships: new Map(),
    isPlatformAdmin: false,
  };

  public static getSnapshot(): LiveContextSnapshot {
    return this.current;
  }

  public static issueToken(): ImmutableContextToken | null {
    if (!this.current.userId) return null;
    return {
      sessionEpoch: this.current.sessionEpoch,
      userId: this.current.userId,
      orgId: this.current.orgId,
      membershipVersion: this.current.membershipVersion,
      createdAt: Date.now(),
    };
  }

  public static transitionAuth(
    user: { uid: string } | null,
    isPlatformAdmin: boolean = false
  ): void {
    const nextSessionEpoch = this.current.sessionEpoch + 1;
    this.current = {
      sessionEpoch: nextSessionEpoch,
      userId: user ? user.uid : null,
      orgId: null,
      userOrgRole: null,
      membershipVersion: 1,
      membershipLoadingState: user ? 'LOADING' : 'READY',
      authorizedMemberships: new Map(),
      isPlatformAdmin: user ? isPlatformAdmin : false,
    };
  }

  public static transitionOrganization(
    orgId: string | null,
    userOrgRole: string | null = null
  ): void {
    const nextSessionEpoch = this.current.sessionEpoch + 1;
    this.current = {
      ...this.current,
      sessionEpoch: nextSessionEpoch,
      orgId,
      userOrgRole,
      membershipVersion: this.current.membershipVersion + 1,
      membershipLoadingState: 'LOADING',
      authorizedMemberships: new Map(),
    };
  }

  public static transitionMemberships(
    memberships: ProjectMembershipRecord[],
    state: 'READY' | 'ERROR' = 'READY'
  ): void {
    const map = new Map<string, ProjectMembershipRecord>();
    for (const m of memberships) {
      map.set(m.projectId, m);
    }
    this.current = {
      ...this.current,
      membershipVersion: this.current.membershipVersion + 1,
      membershipLoadingState: state,
      authorizedMemberships: map,
    };
  }
}

// ============================================================================
// 3. AUTHORIZATION VALIDATOR
// ============================================================================

export type AuthValidationResult =
  | { status: 'AUTHORIZED'; role: string }
  | { status: 'UNAUTHORIZED'; reason: string }
  | { status: 'MEMBERSHIPS_PENDING' }
  | { status: 'CONTEXT_STALE'; reason: string };

export class AuthorizationValidator {
  public static validate(
    token: ImmutableContextToken,
    targetProjectId: string,
    minRole?: 'viewer' | 'editor' | 'admin' | 'owner'
  ): AuthValidationResult {
    const snap = LiveContextManager.getSnapshot();

    if (snap.sessionEpoch !== token.sessionEpoch) {
      return { status: 'CONTEXT_STALE', reason: 'Session expired or user logged out' };
    }
    if (snap.userId !== token.userId) {
      return { status: 'CONTEXT_STALE', reason: 'User mismatch' };
    }
    if (snap.orgId !== token.orgId) {
      return { status: 'CONTEXT_STALE', reason: 'Organization mismatch' };
    }

    if (snap.isPlatformAdmin) {
      return { status: 'AUTHORIZED', role: 'owner' };
    }

    if (snap.membershipLoadingState === 'LOADING' || snap.membershipLoadingState === 'INITIAL_UNLOADED') {
      return { status: 'MEMBERSHIPS_PENDING' };
    }

    if (snap.membershipVersion !== token.membershipVersion) {
      return { status: 'CONTEXT_STALE', reason: 'Membership version superseded' };
    }

    const membership = snap.authorizedMemberships.get(targetProjectId);
    if (!membership) {
      return { status: 'UNAUTHORIZED', reason: 'User not an authorized member' };
    }

    if (minRole) {
      const roleRanks: Record<string, number> = { viewer: 1, editor: 2, admin: 3, owner: 4 };
      const currentRank = roleRanks[membership.role] || 0;
      const requiredRank = roleRanks[minRole] || 1;
      if (currentRank < requiredRank) {
        return { status: 'UNAUTHORIZED', reason: `Insufficient role: requires ${minRole}` };
      }
    }

    return { status: 'AUTHORIZED', role: membership.role };
  }
}

// ============================================================================
// 4. REFRESH EPOCH MANAGER
// ============================================================================

export class RefreshEpochManager {
  private static epochs = new Map<string, number>();

  public static getCurrentEpoch(projectId: string): number {
    return this.epochs.get(projectId) || 1;
  }

  public static bumpEpoch(projectId: string): number {
    const next = this.getCurrentEpoch(projectId) + 1;
    this.epochs.set(projectId, next);
    return next;
  }

  public static isEpochCurrent(projectId: string, epoch: number): boolean {
    return this.getCurrentEpoch(projectId) === epoch;
  }
}

// ============================================================================
// 5. FIRESTORE DOCUMENT MAPPER
// ============================================================================

export function parseCreatedAt(val: any): string | null {
  if (!val) return null;

  if (val instanceof Timestamp || (typeof val === 'object' && typeof val.toDate === 'function')) {
    try {
      const d = val.toDate();
      return !isNaN(d.getTime()) ? d.toISOString() : null;
    } catch {
      return null;
    }
  }

  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    const d = new Date(val);
    return !isNaN(d.getTime()) ? d.toISOString() : null;
  }

  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    if (!isNaN(parsed) && parsed > 0) {
      return new Date(parsed).toISOString();
    }
  }

  return null;
}

export function mapFirestoreDocToProject(snap: DocumentSnapshot): Project | null {
  if (!snap || typeof snap.exists !== 'function' || !snap.exists()) return null;

  const raw = snap.data();
  if (!raw || typeof raw !== 'object') return null;

  // Authoritative document ID MUST come from snap.id
  const id = snap.id;
  if (!id || typeof id !== 'string' || !id.trim()) return null;

  // Validate required field: name
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return null;

  // Validate required field: userId (creator/owner UID, never 'shared')
  const userId = typeof raw.userId === 'string' ? raw.userId.trim() : '';
  if (!userId || userId === 'shared') return null;

  // Validate and normalize createdAt
  const createdAt = parseCreatedAt(raw.createdAt);
  if (!createdAt) return null;

  // Canonical organization ID alignment (SEC-03)
  const organizationId = typeof raw.organizationId === 'string' && raw.organizationId.trim() !== ''
    ? raw.organizationId.trim()
    : typeof raw.orgId === 'string' && raw.orgId.trim() !== ''
      ? raw.orgId.trim()
      : undefined;

  const description = typeof raw.description === 'string' ? raw.description : undefined;
  const ownerEmail = typeof raw.ownerEmail === 'string' && raw.ownerEmail.includes('@')
    ? raw.ownerEmail.trim()
    : undefined;

  const members: ProjectMember[] = Array.isArray(raw.members)
    ? raw.members
        .filter((m: any) => m && (typeof m.userId === 'string' || typeof m.uid === 'string') && typeof m.role === 'string')
        .map((m: any) => ({
          projectId: id,
          uid: (m.uid || m.userId || '').trim(),
          userId: (m.userId || m.uid || '').trim(),
          email: typeof m.email === 'string' ? m.email.trim() : '',
          role: m.role,
          joinedAt: parseCreatedAt(m.joinedAt || m.addedAt) || createdAt
        }))
    : [];

  return {
    id,
    name,
    userId,
    createdAt,
    organizationId,
    ownerEmail,
    isDefault: raw.isDefault === true,
    members
  };
}

// ============================================================================
// 6. HYDRATION STORE
// ============================================================================

export class HydrationStore {
  private static cache = new Map<string, HydratedProjectCacheEntry>();
  private static terminalFailures = new Map<string, TerminalFailureEntry>();
  private static transientFailures = new Map<string, TransientFailureEntry>();
  private static inFlightRequests = new Map<string, { requestId: number; promise: Promise<HydrationResult> }>();
  private static globalRequestId = 0;

  public static buildCompoundKey(
    token: ImmutableContextToken,
    projectId: string,
    refreshEpoch: number
  ): string {
    return `${token.sessionEpoch}:${token.userId}:${token.orgId || 'personal'}:${token.membershipVersion}:${refreshEpoch}:${projectId}`;
  }

  public static getCache(key: string): Project | null {
    return this.cache.get(key)?.project || null;
  }

  public static getTerminalFailure(key: string): TerminalFailureEntry | null {
    return this.terminalFailures.get(key) || null;
  }

  public static getTransientFailure(key: string): TransientFailureEntry | null {
    return this.transientFailures.get(key) || null;
  }

  public static setCache(
    token: ImmutableContextToken,
    projectId: string,
    refreshEpoch: number,
    project: Project,
    source: 'getDoc' | 'snapshot'
  ): boolean {
    const authCheck = AuthorizationValidator.validate(token, projectId);
    if (authCheck.status !== 'AUTHORIZED') return false;

    if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) return false;

    const key = this.buildCompoundKey(token, projectId, refreshEpoch);
    const existing = this.cache.get(key);

    // Snapshot Precedence: point-in-time getDoc CANNOT overwrite a snapshot entry
    if (existing && existing.source === 'snapshot' && source === 'getDoc') {
      return false;
    }

    this.cache.set(key, {
      project,
      source,
      fetchedAt: Date.now(),
      token,
    });
    this.transientFailures.delete(key);
    return true;
  }

  public static setTerminalFailure(
    token: ImmutableContextToken,
    projectId: string,
    refreshEpoch: number,
    code: TerminalFailureCode,
    reason: string
  ): boolean {
    const snap = LiveContextManager.getSnapshot();
    if (snap.sessionEpoch !== token.sessionEpoch || snap.userId !== token.userId) {
      return false;
    }
    if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) {
      return false;
    }

    const key = this.buildCompoundKey(token, projectId, refreshEpoch);
    this.terminalFailures.set(key, {
      code,
      recordedAt: Date.now(),
      reason,
      token,
    });
    return true;
  }

  public static setTransientFailure(
    token: ImmutableContextToken,
    projectId: string,
    refreshEpoch: number,
    errorMsg: string
  ): boolean {
    const snap = LiveContextManager.getSnapshot();
    if (snap.sessionEpoch !== token.sessionEpoch || snap.userId !== token.userId) {
      return false;
    }
    if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) {
      return false;
    }

    const key = this.buildCompoundKey(token, projectId, refreshEpoch);
    const prev = this.transientFailures.get(key) || { attempts: 0, nextRetryAt: 0, lastError: '' };
    const attempts = prev.attempts + 1;
    const delay = Math.min(1000 * Math.pow(2, attempts), 30000);

    this.transientFailures.set(key, {
      attempts,
      nextRetryAt: Date.now() + delay,
      lastError: errorMsg,
    });
    return true;
  }

  public static purgeEpoch(token: ImmutableContextToken, projectId: string, epoch: number): void {
    const key = this.buildCompoundKey(token, projectId, epoch);
    this.cache.delete(key);
    this.terminalFailures.delete(key);
    this.transientFailures.delete(key);
  }

  public static async executeWithCoalescing(
    token: ImmutableContextToken,
    projectId: string,
    fetcher: (identity: HydrationRequestIdentity) => Promise<{ exists: boolean; snap?: DocumentSnapshot; error?: any }>
  ): Promise<HydrationResult> {
    const refreshEpoch = RefreshEpochManager.getCurrentEpoch(projectId);
    const requestId = ++this.globalRequestId;
    const identity: HydrationRequestIdentity = {
      kind: 'pointInTime',
      requestId,
      projectId,
      refreshEpoch,
      token,
    };

    // 1. Pre-fetch Context & Authorization Validation
    const preCheck = AuthorizationValidator.validate(token, projectId);
    if (preCheck.status !== 'AUTHORIZED') {
      return { status: 'DISCARDED_STALE', reason: `Pre-check failed: ${preCheck.status}` };
    }

    const compoundKey = this.buildCompoundKey(token, projectId, refreshEpoch);

    // 2. Terminal Failure Check
    const terminal = this.getTerminalFailure(compoundKey);
    if (terminal) {
      return { status: 'FAILED_TERMINAL', code: terminal.code, reason: terminal.reason };
    }

    // 3. Cache Check
    const cached = this.getCache(compoundKey);
    if (cached) {
      const cacheCheck = AuthorizationValidator.validate(token, projectId);
      if (cacheCheck.status !== 'AUTHORIZED') {
        return { status: 'DISCARDED_STALE', reason: `Cache context invalidated: ${cacheCheck.status}` };
      }
      return { status: 'SUCCESS', project: cached, source: 'cache' };
    }

    // 4. In-Flight Coalescing Check
    const existing = this.inFlightRequests.get(compoundKey);
    if (existing) {
      const coalescedResult = await existing.promise;
      const coalescedCheck = AuthorizationValidator.validate(token, projectId);
      if (coalescedCheck.status !== 'AUTHORIZED') {
        return { status: 'DISCARDED_STALE', reason: `Coalesced context invalidated: ${coalescedCheck.status}` };
      }
      return coalescedResult;
    }

    // 5. In-Flight Request Execution
    const promise = (async (): Promise<HydrationResult> => {
      try {
        const fetchOutcome = await fetcher(identity);

        // POST-FETCH VALIDATION: Live context & epoch check before returning data or writing store
        const postFetchCheck = AuthorizationValidator.validate(token, projectId);
        if (postFetchCheck.status !== 'AUTHORIZED') {
          return { status: 'DISCARDED_STALE', reason: `Post-fetch context invalidated: ${postFetchCheck.status}` };
        }
        if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) {
          return { status: 'DISCARDED_STALE', reason: 'Refresh epoch superseded during fetch' };
        }

        if (fetchOutcome.error) {
          const err = fetchOutcome.error;
          if (err.code === 'permission-denied') {
            HydrationStore.setTerminalFailure(token, projectId, refreshEpoch, 'permission-denied', err.message || 'Permission denied');
            return { status: 'FAILED_TERMINAL', code: 'permission-denied', reason: 'Permission denied' };
          }
          HydrationStore.setTransientFailure(token, projectId, refreshEpoch, err.message || 'Network error');
          return { status: 'FAILED_TRANSIENT', reason: err.message || 'Network error', retryAfterMs: 2000 };
        }

        if (!fetchOutcome.exists || !fetchOutcome.snap) {
          HydrationStore.setTerminalFailure(token, projectId, refreshEpoch, 'not-found', 'Project document not found');
          return { status: 'FAILED_TERMINAL', code: 'not-found', reason: 'Not found' };
        }

        const project = mapFirestoreDocToProject(fetchOutcome.snap);
        if (!project) {
          HydrationStore.setTerminalFailure(token, projectId, refreshEpoch, 'malformed', 'Schema validation failed');
          return { status: 'FAILED_TERMINAL', code: 'malformed', reason: 'Malformed document' };
        }

        HydrationStore.setCache(token, projectId, refreshEpoch, project, 'getDoc');
        return { status: 'SUCCESS', project, source: 'network' };

      } finally {
        const cur = this.inFlightRequests.get(compoundKey);
        if (cur && cur.requestId === requestId) {
          this.inFlightRequests.delete(compoundKey);
        }
      }
    })();

    this.inFlightRequests.set(compoundKey, { requestId, promise });
    return promise;
  }
}

// ============================================================================
// 7. OWNER LEASE & GENERATION LIFECYCLE
// ============================================================================

export interface GenerationRecord {
  lastIssued: number;
  lastConsumed: number;
  activeGeneration: number | null;
}

export interface ActiveSubscriptionRecord {
  readonly generation: number;
  readonly refreshEpoch: number;
  readonly token: ImmutableContextToken;
  readonly registeredAt: number;
  readonly unsubscribeFn: () => void;
}

let globalLeaseSequence = 0;

export class OwnerLease {
  public readonly leaseId: number = ++globalLeaseSequence;
  private _isDestroyed: boolean = false;
  private generations = new Map<string, GenerationRecord>();
  private subscriptions = new Map<string, ActiveSubscriptionRecord>();

  public get isDestroyed(): boolean {
    return this._isDestroyed;
  }

  public getOrCreateGenRecord(projectId: string): GenerationRecord {
    let rec = this.generations.get(projectId);
    if (!rec) {
      rec = { lastIssued: 0, lastConsumed: 0, activeGeneration: null };
      this.generations.set(projectId, rec);
    }
    return rec;
  }

  /**
   * Issues the next strictly ordered generation.
   * Enforces Eager Supersession: immediately tears down and unregisters any prior subscription.
   */
  public issueNextGeneration(projectId: string): number | null {
    if (this._isDestroyed) return null;

    const rec = this.getOrCreateGenRecord(projectId);
    rec.lastIssued += 1;
    const newGen = rec.lastIssued;

    // Critical Teardown Ordering Safeguard:
    // 1. Remove internal subscription entry
    // 2. Set active generation to null
    // 3. Only then invoke unsubscribe function
    const priorActive = this.subscriptions.get(projectId);
    if (priorActive) {
      this.subscriptions.delete(projectId);
      rec.activeGeneration = null;
      try { priorActive.unsubscribeFn(); } catch (e) { /* ignore */ }
    }

    return newGen;
  }

  /**
   * Consumes an issued generation on error/cancellation without leaving zombie state.
   */
  public abortGeneration(projectId: string, generation: number): void {
    if (this._isDestroyed) return;
    const rec = this.getOrCreateGenRecord(projectId);

    if (generation > rec.lastConsumed && generation <= rec.lastIssued) {
      rec.lastConsumed = generation;
    }

    if (rec.activeGeneration === generation) {
      const active = this.subscriptions.get(projectId);
      if (active) {
        this.subscriptions.delete(projectId);
        rec.activeGeneration = null;
        try { active.unsubscribeFn(); } catch (e) { /* ignore */ }
      }
    }
  }

  /**
   * Complete validation enforcing the Latest-Issued Invariant (G === lastIssued)
   * plus 7-point context and authorization validation.
   */
  public registerActive(
    projectId: string,
    generation: number,
    refreshEpoch: number,
    token: ImmutableContextToken,
    unsubscribeFn: () => void
  ): { success: true } | { success: false; reason: string } {
    // 1. Lease Liveness
    if (this._isDestroyed) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      return { success: false, reason: 'Owner lease has been destroyed' };
    }

    // 2. Strict Latest-Issued Generation Invariant
    const rec = this.getOrCreateGenRecord(projectId);
    if (generation !== rec.lastIssued) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      return { success: false, reason: `Generation ${generation} superseded by latest issued ${rec.lastIssued}` };
    }
    if (generation <= rec.lastConsumed) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      return { success: false, reason: `Generation ${generation} already consumed` };
    }

    // 3. Live Context & Authorization Validation
    const snap = LiveContextManager.getSnapshot();
    if (snap.sessionEpoch !== token.sessionEpoch) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'Session expired or user logged out' };
    }
    if (snap.userId !== token.userId) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'Active user mismatch' };
    }
    if (snap.orgId !== token.orgId) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'Active organization mismatch' };
    }
    if (snap.membershipVersion !== token.membershipVersion) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'Membership version superseded' };
    }
    if (!snap.isPlatformAdmin && snap.membershipLoadingState !== 'READY') {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'Memberships not ready' };
    }
    if (!snap.isPlatformAdmin && !snap.authorizedMemberships.has(projectId)) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'User not authorized for project' };
    }

    // 4. Refresh Epoch Freshness
    if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) {
      try { unsubscribeFn(); } catch (e) { /* ignore */ }
      this.abortGeneration(projectId, generation);
      return { success: false, reason: 'Refresh epoch superseded' };
    }

    // 5. Teardown any prior active subscription on this lease for this project
    const existing = this.subscriptions.get(projectId);
    if (existing) {
      this.subscriptions.delete(projectId);
      rec.activeGeneration = null;
      try { existing.unsubscribeFn(); } catch (e) { /* ignore */ }
    }

    // 6. Commit registration
    rec.lastConsumed = generation;
    rec.activeGeneration = generation;

    this.subscriptions.set(projectId, {
      generation,
      refreshEpoch,
      token,
      registeredAt: Date.now(),
      unsubscribeFn,
    });

    return { success: true };
  }

  public unregisterActive(projectId: string, generation: number): void {
    if (this._isDestroyed) return;
    const existing = this.subscriptions.get(projectId);
    if (existing && existing.generation === generation) {
      // Critical teardown ordering: delete, clear active gen, then invoke unsubscribe
      this.subscriptions.delete(projectId);
      const rec = this.getOrCreateGenRecord(projectId);
      if (rec.activeGeneration === generation) {
        rec.activeGeneration = null;
      }
      try { existing.unsubscribeFn(); } catch (e) { /* ignore */ }
    }
  }

  public isSubscriptionActive(projectId: string, generation: number): boolean {
    if (this._isDestroyed) return false;
    const existing = this.subscriptions.get(projectId);
    return existing !== undefined && existing.generation === generation;
  }

  public getActiveSubscriptions(): ReadonlyMap<string, ActiveSubscriptionRecord> {
    return this.subscriptions;
  }

  public destroy(): void {
    if (this._isDestroyed) return;
    this._isDestroyed = true;

    // Critical teardown ordering: snapshot entries, clear maps, then invoke unsubscribe
    const entries = Array.from(this.subscriptions.values());
    this.subscriptions.clear();
    this.generations.clear();

    for (const entry of entries) {
      try { entry.unsubscribeFn(); } catch (e) { /* ignore */ }
    }

    LeaseRegistry.unregisterLease(this);
  }
}

// ============================================================================
// 8. LEASE REGISTRY
// ============================================================================

export class LeaseRegistry {
  private static activeLeases = new Map<number, OwnerLease>();

  public static registerLease(lease: OwnerLease): void {
    this.activeLeases.set(lease.leaseId, lease);
  }

  public static unregisterLease(lease: OwnerLease): void {
    this.activeLeases.delete(lease.leaseId);
  }

  public static getActiveLeases(): OwnerLease[] {
    return Array.from(this.activeLeases.values());
  }

  public static handleEpochBump(projectId: string, newEpoch: number, db: Firestore): void {
    const liveToken = LiveContextManager.issueToken();

    for (const lease of Array.from(this.activeLeases.values())) {
      if (lease.isDestroyed) {
        this.activeLeases.delete(lease.leaseId);
        continue;
      }

      const activeRecord = lease.getActiveSubscriptions().get(projectId);
      if (!activeRecord) continue;

      // 1. Teardown existing listener
      lease.unregisterActive(projectId, activeRecord.generation);

      // 2. Authorization check before resubscribing
      if (!liveToken) continue;
      const auth = AuthorizationValidator.validate(liveToken, projectId);
      if (auth.status !== 'AUTHORIZED') {
        continue;
      }

      // 3. Issue new generation and resubscribe
      const nextGen = lease.issueNextGeneration(projectId);
      if (nextGen !== null) {
        attachProjectListenerWithLease(
          lease,
          projectId,
          nextGen,
          newEpoch,
          liveToken,
          db,
          {
            onProjectUpdated: () => {},
            onRevoked: () => {},
            onCorrupted: () => {},
          }
        );
      }
    }
  }
}

// ============================================================================
// 9. REFRESH CONTROLLER
// ============================================================================

export class RefreshController {
  public static executeManualRefresh(
    projectId: string,
    token: ImmutableContextToken,
    capturedEpoch: number,
    db: Firestore
  ): { refreshed: true; newEpoch: number } | { refreshed: false; reason: string } {
    const snap = LiveContextManager.getSnapshot();

    if (snap.sessionEpoch !== token.sessionEpoch) return { refreshed: false, reason: 'Session expired' };
    if (snap.userId !== token.userId) return { refreshed: false, reason: 'Active user mismatch' };
    if (snap.orgId !== token.orgId) return { refreshed: false, reason: 'Active organization mismatch' };
    if (snap.membershipVersion !== token.membershipVersion) return { refreshed: false, reason: 'Membership version superseded' };
    if (!snap.isPlatformAdmin && snap.membershipLoadingState !== 'READY') return { refreshed: false, reason: 'Memberships not ready' };
    if (!snap.isPlatformAdmin && !snap.authorizedMemberships.has(projectId)) return { refreshed: false, reason: 'Caller not authorized' };

    const currentEpoch = RefreshEpochManager.getCurrentEpoch(projectId);
    if (capturedEpoch !== currentEpoch) {
      return { refreshed: false, reason: 'Captured epoch stale' };
    }

    const key = HydrationStore.buildCompoundKey(token, projectId, currentEpoch);
    const failure = HydrationStore.getTerminalFailure(key);
    if (failure && failure.code === 'permission-denied') {
      return { refreshed: false, reason: 'Permission-denied cannot be cleared by manual refresh' };
    }

    const newEpoch = RefreshEpochManager.bumpEpoch(projectId);
    HydrationStore.purgeEpoch(token, projectId, currentEpoch);
    LeaseRegistry.handleEpochBump(projectId, newEpoch, db);

    return { refreshed: true, newEpoch };
  }
}

// ============================================================================
// 10. ATTACH PROJECT LISTENER WITH LEASE
// ============================================================================

export function attachProjectListenerWithLease(
  lease: OwnerLease,
  projectId: string,
  generation: number,
  refreshEpoch: number,
  token: ImmutableContextToken,
  db: Firestore,
  callbacks: {
    onProjectUpdated: (p: Project) => void;
    onRevoked: (reason: string) => void;
    onCorrupted: (reason: string) => void;
  }
): boolean {
  if (lease.isDestroyed) {
    lease.abortGeneration(projectId, generation);
    return false;
  }

  const rec = lease.getOrCreateGenRecord(projectId);
  if (generation !== rec.lastIssued || generation <= rec.lastConsumed) {
    lease.abortGeneration(projectId, generation);
    return false;
  }

  const preAuth = AuthorizationValidator.validate(token, projectId);
  if (preAuth.status !== 'AUTHORIZED') {
    lease.abortGeneration(projectId, generation);
    callbacks.onRevoked(preAuth.status === 'MEMBERSHIPS_PENDING' ? 'Loading' : preAuth.reason);
    return false;
  }

  if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) {
    lease.abortGeneration(projectId, generation);
    return false;
  }

  const docRef = doc(db, 'projects', projectId);
  let unsubscribeFn: (() => void) | null = null;

  try {
    unsubscribeFn = onSnapshot(
      docRef,
      (snap) => {
        handleSnapshotCallback(lease, projectId, generation, refreshEpoch, token, snap, callbacks);
      },
      (err) => {
        handleSnapshotError(lease, projectId, generation, refreshEpoch, token, err, callbacks);
      }
    );
  } catch (syncError: any) {
    lease.abortGeneration(projectId, generation);
    callbacks.onRevoked(syncError?.message || 'Listener attachment failed');
    return false;
  }

  const registration = lease.registerActive(projectId, generation, refreshEpoch, token, unsubscribeFn);
  if (!registration.success) {
    try {
      unsubscribeFn?.();
    } catch {
      // Ignore cleanup error
    }
    return false;
  }

  return true;
}

function handleSnapshotCallback(
  lease: OwnerLease,
  projectId: string,
  generation: number,
  refreshEpoch: number,
  token: ImmutableContextToken,
  snap: DocumentSnapshot,
  callbacks: {
    onProjectUpdated: (p: Project) => void;
    onRevoked: (reason: string) => void;
    onCorrupted: (reason: string) => void;
  }
): void {
  if (lease.isDestroyed) return;
  if (!lease.isSubscriptionActive(projectId, generation)) return;
  if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) return;

  const auth = AuthorizationValidator.validate(token, projectId);
  if (auth.status !== 'AUTHORIZED') {
    lease.unregisterActive(projectId, generation);
    callbacks.onRevoked(auth.status === 'MEMBERSHIPS_PENDING' ? 'Loading' : auth.reason);
    return;
  }

  if (!snap.exists()) {
    HydrationStore.setTerminalFailure(token, projectId, refreshEpoch, 'not-found', 'Project deleted in Firestore');
    lease.unregisterActive(projectId, generation);
    callbacks.onRevoked('Project document does not exist');
    return;
  }

  const project = mapFirestoreDocToProject(snap);
  if (!project) {
    HydrationStore.setTerminalFailure(token, projectId, refreshEpoch, 'malformed', 'Document schema invalid');
    callbacks.onCorrupted('Document corrupted');
    return;
  }

  HydrationStore.setCache(token, projectId, refreshEpoch, project, 'snapshot');
  callbacks.onProjectUpdated(project);
}

function handleSnapshotError(
  lease: OwnerLease,
  projectId: string,
  generation: number,
  refreshEpoch: number,
  token: ImmutableContextToken,
  err: any,
  callbacks: { onRevoked: (reason: string) => void }
): void {
  if (lease.isDestroyed) return;
  if (!lease.isSubscriptionActive(projectId, generation)) return;
  if (!RefreshEpochManager.isEpochCurrent(projectId, refreshEpoch)) return;

  const auth = AuthorizationValidator.validate(token, projectId);
  if (auth.status !== 'AUTHORIZED') {
    lease.unregisterActive(projectId, generation);
    callbacks.onRevoked(auth.status === 'MEMBERSHIPS_PENDING' ? 'Loading' : auth.reason);
    return;
  }

  if (err?.code === 'permission-denied') {
    HydrationStore.setTerminalFailure(token, projectId, refreshEpoch, 'permission-denied', err.message);
    lease.unregisterActive(projectId, generation);
    callbacks.onRevoked('Permission denied');
  } else {
    HydrationStore.setTransientFailure(token, projectId, refreshEpoch, err?.message || 'Network error');
  }
}

// ============================================================================
// 11. PROJECT SELECTION AND GENERAL BOUNDARY RESOLUTION
// ============================================================================

export type ProjectSelection =
  | { kind: 'general' }
  | { kind: 'id'; projectId: string }
  | { kind: 'legacyName'; name: string }
  | { kind: 'ambiguousLegacyName'; name: string; candidates: Project[] };

export type GeneralResolutionResult =
  | { kind: 'GUEST_SENTINEL'; project: Project }
  | { kind: 'LOADING' }
  | { kind: 'UNRESOLVED_SCHEMA_DEPENDENCY'; message: string };

export function resolveGeneralProjectBoundary(
  user: { uid: string } | null,
  isInitialLoadComplete: boolean
): GeneralResolutionResult {
  if (!user) {
    return {
      kind: 'GUEST_SENTINEL',
      project: {
        id: 'general',
        name: 'General',
        userId: 'system',
        createdAt: new Date(0).toISOString(),
        isDefault: true,
        members: []
      }
    };
  }

  if (!isInitialLoadComplete) {
    return { kind: 'LOADING' };
  }

  // Authenticated General identity remains an explicitly unresolved schema dependency
  return {
    kind: 'UNRESOLVED_SCHEMA_DEPENDENCY',
    message: 'Canonical General project identity is an unresolved schema dependency. Select a project by ID.'
  };
}

// ============================================================================
// 12. HISTORICAL RECORDING RESOLUTION
// ============================================================================

export interface HistoricalRecordingResolution {
  status: 'ASSIGNED_BY_ID' | 'AMBIGUOUS' | 'UNASSIGNED';
  projectId: string | null;
  candidates?: Project[];
}

export function resolveRecordingProjectAssociation(
  recording: { id: string; projectId?: string | null; group?: string | null },
  accessibleProjects: Project[]
): HistoricalRecordingResolution {
  // If record has an authoritative projectId, verify presence
  if (recording.projectId && typeof recording.projectId === 'string' && recording.projectId.trim()) {
    const pId = recording.projectId.trim();
    return { status: 'ASSIGNED_BY_ID', projectId: pId };
  }

  // Without projectId: never silently associate by group name alone
  const legacyGroup = typeof recording.group === 'string' ? recording.group.trim().toLowerCase() : '';
  if (!legacyGroup) {
    return { status: 'UNASSIGNED', projectId: null };
  }

  const matching = accessibleProjects.filter(p => p.name.trim().toLowerCase() === legacyGroup);
  if (matching.length > 1) {
    return { status: 'AMBIGUOUS', projectId: null, candidates: matching };
  }

  // Unassigned until user explicitly confirms association
  return { status: 'UNASSIGNED', projectId: null, candidates: matching };
}

// ============================================================================
// 13. CLIENT HYDRATION COORDINATOR (getDoc for missing shared projects)
// ============================================================================

export async function hydrateMissingSharedProjects(
  missingProjectIds: string[],
  token: ImmutableContextToken,
  db: Firestore
): Promise<Map<string, Project>> {
  const resultMap = new Map<string, Project>();

  const promises = missingProjectIds.map(async (projectId) => {
    const result = await HydrationStore.executeWithCoalescing(
      token,
      projectId,
      async (identity) => {
        try {
          const docRef = doc(db, 'projects', identity.projectId);
          const snap = await getDoc(docRef);
          return { exists: snap.exists(), snap };
        } catch (error: any) {
          return { exists: false, error };
        }
      }
    );

    if (result.status === 'SUCCESS') {
      resultMap.set(projectId, result.project);
    }
  });

  await Promise.all(promises);
  return resultMap;
}
