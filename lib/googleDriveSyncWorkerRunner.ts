/**
 * EchoNote Google Drive Sync Worker Runner
 *
 * Phase 2, Step C.5B.4: Concrete worker runner executing Google Drive delta polling,
 * stability window evaluation, discovery outbox batching, and cursor persistence.
 */

import type {
  InventoryBlockedFolder,
  InventoryCheckpoint,
  InventoryPendingFolder,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDiscoveryStatus,
  MonitoredSourceRecord,
  MonitoredSourceShortcutRecord,
} from '../types.js';
import {
  encodeDiscoveryDocId,
  encodeDiscoveryDocIdForAppearance,
  encodeShortcutDocId,
  type MonitoredSourceOutboxPersistenceAdapter,
} from './monitoredSourceFirestoreAdapter.js';

const NON_TERMINAL_DISCOVERY_STATUSES: MonitoredSourceDiscoveryStatus[] = [
  'discovered',
  'deferred',
  'ready',
  'enqueued',
  'processing',
  'failed',
];
import {
  MonitoredSourceError,
  type MonitoredSourceIngestionBridge,
} from './monitoredSourceService.js';
import {
  consumeSourceDiscoveries,
  MonitoredSourceRegistry,
} from './monitoredSourceConsumer.js';
import type {
  MonitoredSourceSyncContext,
  MonitoredSourceSyncWorkerResult,
  MonitoredSourceSyncWorkerRunner,
} from './monitoredSourceDispatchService.js';
import {
  DEFAULT_STABILITY_WINDOW_MS,
  GoogleDriveProviderAdapter,
} from './googleDriveProviderAdapter.js';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceProviderClient,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
  type ProviderFileMetadata,
  type ProviderFilesPage,
} from './monitoredSourceProviderClient.js';
import { normalizeAudioMimeType } from './uploadSessionService.js';

export const MAX_DISCOVERY_BATCH_UPSERT_CHUNK = 250;

export interface GoogleDriveSyncWorkerRunnerDeps {
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  clientFactory: (source: MonitoredSourceRecord) => Promise<MonitoredSourceProviderClient>;
  nowProvider?: () => number;
  stabilityWindowMs?: number;
  pageSize?: number;
  bridge?: MonitoredSourceIngestionBridge | null;
  maxInventoryFolders?: number;
}

/**
 * Computes the set of reachable folder IDs from rootFolderId given the folderHierarchy.
 * folderHierarchy maps childFolderId -> parentFolderIds[].
 * A folder is reachable if it is the root folder, or if at least one of its parents is reachable.
 */
export function computeReachableFolders(
  rootFolderId: string,
  folderHierarchy: Record<string, string[]>
): Set<string> {
  const reachable = new Set<string>();
  if (!rootFolderId) return reachable;
  reachable.add(rootFolderId);

  // Invert hierarchy: parent -> children[]
  const parentToChildren = new Map<string, Set<string>>();
  for (const [childId, parents] of Object.entries(folderHierarchy)) {
    if (!Array.isArray(parents)) continue;
    for (const parentId of parents) {
      if (!parentToChildren.has(parentId)) {
        parentToChildren.set(parentId, new Set());
      }
      parentToChildren.get(parentId)!.add(childId);
    }
  }

  // BFS from rootFolderId
  const queue: string[] = [rootFolderId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = parentToChildren.get(current);
    if (children) {
      for (const childId of children) {
        if (!reachable.has(childId)) {
          reachable.add(childId);
          queue.push(childId);
        }
      }
    }
  }

  return reachable;
}

/**
 * Concrete worker runner orchestrating Google Drive folder delta synchronization.
 */
export class GoogleDriveSyncWorkerRunner implements MonitoredSourceSyncWorkerRunner {
  private readonly persistence: MonitoredSourceOutboxPersistenceAdapter;
  private readonly clientFactory: (source: MonitoredSourceRecord) => Promise<MonitoredSourceProviderClient>;
  private readonly nowProvider: () => number;
  private readonly stabilityWindowMs: number;
  private readonly pageSize: number;
  private readonly bridge: MonitoredSourceIngestionBridge | null;
  private readonly maxInventoryFolders: number;

  constructor(deps: GoogleDriveSyncWorkerRunnerDeps) {
    if (!deps?.persistence) {
      throw new Error('GoogleDriveSyncWorkerRunner requires persistence adapter.');
    }
    if (!deps?.clientFactory || typeof deps.clientFactory !== 'function') {
      throw new Error('GoogleDriveSyncWorkerRunner requires clientFactory function.');
    }
    this.persistence = deps.persistence;
    this.clientFactory = deps.clientFactory;
    this.nowProvider = deps.nowProvider ?? (() => Date.now());
    this.stabilityWindowMs = deps.stabilityWindowMs ?? DEFAULT_STABILITY_WINDOW_MS;
    this.pageSize = deps.pageSize ?? 100;
    this.bridge =
      deps.bridge ??
      (MonitoredSourceRegistry.getInstance().isActive()
        ? MonitoredSourceRegistry.getInstance().getBridge()
        : null);
    this.maxInventoryFolders = deps.maxInventoryFolders ?? 1000;
  }

  async run(context: MonitoredSourceSyncContext): Promise<MonitoredSourceSyncWorkerResult> {
    const { source, dispatch } = context;
    const nowMs = this.nowProvider();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Verify source type
    if (source.sourceType !== 'google_drive') {
      return {
        outcome: 'permanent_failure',
        error: `GoogleDriveSyncWorkerRunner cannot process source type "${source.sourceType}".`,
      };
    }

    // 2. Fencing check: context fencingToken must match dispatch fencingToken
    if (context.fencingToken !== dispatch.fencingToken) {
      return {
        outcome: 'permanent_failure',
        error: `Fencing violation: context token (${context.fencingToken}) does not match dispatch token (${dispatch.fencingToken}).`,
      };
    }

    // 3. Resolve authorized provider client
    let client: MonitoredSourceProviderClient;
    try {
      client = await this.clientFactory(source);
    } catch (clientErr: any) {
      return {
        outcome: 'permanent_failure',
        error: `Failed to resolve authorized Google Drive client: ${clientErr?.message || clientErr}`,
      };
    }

    const authContext: ProviderAuthContext = {
      sourceId: source.id,
      folderId: source.folderId,
      credentialRef: source.credentialRef,
      organizationId: source.organizationId,
      userId: source.userId,
    };

    try {
      // 4. Track monitored hierarchy (root folder + descendant folders + shortcuts)
      const folderHierarchy: Record<string, string[]> = { ...(source.folderHierarchy || {}) };
      const monitoredFolderSet = new Set<string>();
      if (source.folderId) {
        monitoredFolderSet.add(source.folderId);
      }
      if (source.folderId && Object.keys(folderHierarchy).length > 0) {
        const reachable = computeReachableFolders(source.folderId, folderHierarchy);
        for (const fid of reachable) {
          monitoredFolderSet.add(fid);
        }
      } else if (Array.isArray(source.descendantFolderIds)) {
        for (const fid of source.descendantFolderIds) {
          if (fid && typeof fid === 'string') {
            monitoredFolderSet.add(fid);
            if (source.folderId) {
              folderHierarchy[fid] = Array.from(new Set([...(folderHierarchy[fid] || []), source.folderId]));
            }
          }
        }
      }

      const monitoredShortcutTargetSet = new Set<string>();
      if (Array.isArray(source.shortcutTargetIds)) {
        for (const tid of source.shortcutTargetIds) {
          if (tid && typeof tid === 'string') monitoredShortcutTargetSet.add(tid);
        }
      }

      const appearanceCache = new Map<string, string>();
      const supersedeDiscoveryRecord = async (
        disc: MonitoredSourceDiscoveryRecord,
        reason: string
      ) => {
        if (!NON_TERMINAL_DISCOVERY_STATUSES.includes(disc.status)) {
          return;
        }
        try {
          await this.persistence.updateDiscoveryStatus({
            discoveryId: disc.id,
            toStatus: 'superseded',
            fromStatuses: NON_TERMINAL_DISCOVERY_STATUSES,
            expectedFencingToken: dispatch.fencingToken,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            lastError: reason,
            nowIso,
          });
        } catch (err: any) {
          if (err instanceof MonitoredSourceError && err.code === 'INVALID_STATE') {
            return;
          }
          console.error('[GoogleDriveSyncWorker] Discovery supersession failed; aborting run to preserve sync cursor.', {
            sourceId: source.id,
            organizationId: source.organizationId,
            artifactId: disc.providerArtifactId,
            discoveryId: disc.id,
            errorCode: err?.code || 'UNKNOWN',
            errorMessage: err?.message || String(err),
          });
          throw err;
        }
      };

      const filterMonitoredParents = (parents?: string[], fallback?: string[]): string[] => {
        const result = new Set<string>();
        if (Array.isArray(parents)) {
          for (const p of parents) {
            if (typeof p === 'string' && monitoredFolderSet.has(p)) {
              result.add(p);
            }
          }
        }
        if (result.size === 0 && Array.isArray(fallback)) {
          for (const p of fallback) {
            if (typeof p === 'string' && monitoredFolderSet.has(p)) {
              result.add(p);
            }
          }
        }
        return Array.from(result);
      };

      const folderContainsArtifactOrShortcut = async (
        folderId: string,
        artifactId: string
      ): Promise<boolean> => {
        let pToken: string | undefined;
        let pages = 0;
        while (pages < 10) {
          pages += 1;
          const page = await client.listFiles(authContext, {
            folderId,
            pageToken: pToken,
            pageSize: this.pageSize,
          });
          for (const item of page.files) {
            if (item.trashed) continue;
            if (item.id === artifactId) return true;
            if (
              item.mimeType === 'application/vnd.google-apps.shortcut' &&
              item.shortcutDetails?.targetId === artifactId
            ) {
              return true;
            }
          }
          if (!page.nextPageToken || page.nextPageToken === pToken) break;
          pToken = page.nextPageToken;
        }
        return false;
      };

      const removeShortcutPathsForArtifact = async (
        artifactId: string,
        removedParents: string[] | undefined,
        reason: string,
        exactParentMatchOnly = false
      ) => {
        const removedSet = new Set(
          Array.isArray(removedParents) ? removedParents.filter((p) => typeof p === 'string') : []
        );
        const pageSize = 50;
        let cursor: { providerRevision: string; id: string } | undefined;
        let anySurvivingShortcut = false;

        while (true) {
          const existingList = await this.persistence.listDiscoveriesByArtifact(
            source.id,
            artifactId,
            { limit: pageSize, cursor }
          );
          for (const disc of existingList) {
            if (!NON_TERMINAL_DISCOVERY_STATUSES.includes(disc.status)) {
              continue;
            }
            const knownMonitored = filterMonitoredParents(disc.parentFolderIds);
            const matchedRemoved = knownMonitored.some((p) => removedSet.has(p));

            let surviving: string[];
            if (matchedRemoved) {
              surviving = knownMonitored.filter((p) => !removedSet.has(p));
            } else if (exactParentMatchOnly) {
              // Duplicate removal or already-cleaned path: keep remaining monitored paths intact
              surviving = knownMonitored;
            } else if (knownMonitored.length <= 1) {
              surviving = [];
            } else {
              surviving = [];
              for (const candidateParent of knownMonitored) {
                if (await folderContainsArtifactOrShortcut(candidateParent, artifactId)) {
                  surviving.push(candidateParent);
                }
              }
            }

            if (surviving.length > 0) {
              anySurvivingShortcut = true;
              if (typeof this.persistence.reconcileDiscoveryParentFolderIds === 'function') {
                await this.persistence.reconcileDiscoveryParentFolderIds({
                  discoveryId: disc.id,
                  parentFolderIds: surviving,
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  nowIso,
                });
              } else {
                await this.persistence.runTransaction(async (tx) => {
                  const fresh = await tx.getDiscovery(disc.id);
                  if (!fresh || !NON_TERMINAL_DISCOVERY_STATUSES.includes(fresh.status)) {
                    return;
                  }
                  await tx.saveDiscovery({
                    ...fresh,
                    parentFolderIds: surviving,
                    updatedAt: nowIso,
                  });
                });
              }
            } else {
              await supersedeDiscoveryRecord(disc, reason);
            }
          }
          if (existingList.length < pageSize) break;
          const last = existingList[existingList.length - 1];
          if (!last || !last.id) break;
          cursor = { providerRevision: last.providerRevision, id: last.id };
        }

        if (!anySurvivingShortcut) {
          monitoredShortcutTargetSet.delete(artifactId);
        }
      };

      const reconcileDirectArtifactParents = async (
        artifactId: string,
        authoritativeMonitoredParents: string[]
      ) => {
        if (monitoredShortcutTargetSet.has(artifactId)) {
          return;
        }
        const pageSize = 50;
        let cursor: { providerRevision: string; id: string } | undefined;
        while (true) {
          const existingList = await this.persistence.listDiscoveriesByArtifact(
            source.id,
            artifactId,
            { limit: pageSize, cursor }
          );
          for (const disc of existingList) {
            if (!NON_TERMINAL_DISCOVERY_STATUSES.includes(disc.status)) continue;
            const current = Array.isArray(disc.parentFolderIds) ? disc.parentFolderIds : [];
            const needsReconcile =
              current.length !== authoritativeMonitoredParents.length ||
              current.some((p) => !authoritativeMonitoredParents.includes(p)) ||
              authoritativeMonitoredParents.some((p) => !current.includes(p));
            if (needsReconcile) {
              if (typeof this.persistence.reconcileDiscoveryParentFolderIds === 'function') {
                await this.persistence.reconcileDiscoveryParentFolderIds({
                  discoveryId: disc.id,
                  parentFolderIds: authoritativeMonitoredParents,
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  nowIso,
                });
              } else {
                await this.persistence.runTransaction(async (tx) => {
                  const fresh = await tx.getDiscovery(disc.id);
                  if (!fresh || !NON_TERMINAL_DISCOVERY_STATUSES.includes(fresh.status)) return;
                  await tx.saveDiscovery({
                    ...fresh,
                    parentFolderIds: authoritativeMonitoredParents,
                    updatedAt: nowIso,
                  });
                });
              }
            }
          }
          if (existingList.length < pageSize) break;
          const last = existingList[existingList.length - 1];
          if (!last || !last.id) break;
          cursor = { providerRevision: last.providerRevision, id: last.id };
        }
      };

      const supersedeDiscoveriesForArtifact = async (
        artifactId: string,
        reason: string
      ) => {
        const pageSize = 50;
        let cursor: { providerRevision: string; id: string } | undefined;
        while (true) {
          const existingList = await this.persistence.listDiscoveriesByArtifact(
            source.id,
            artifactId,
            { limit: pageSize, cursor }
          );
          for (const disc of existingList) {
            await supersedeDiscoveryRecord(disc, reason);
          }
          if (existingList.length < pageSize) break;
          const last = existingList[existingList.length - 1];
          if (!last || !last.id) break;
          cursor = { providerRevision: last.providerRevision, id: last.id };
        }
      };

      const pruneFolderSubtree = async (
        folderId: string,
        reason?: string,
        scopedParents?: string[],
        exactScopedMatchOnly = false
      ) => {
        if (folderId === source.folderId) return;

        // 1. Update folderHierarchy edges cleanly:
        //    - When removing a folder shortcut, remove only the shortcut's own parent edges
        //      so an independent path to the same target folder stays reachable.
        if (Array.isArray(scopedParents) && scopedParents.length > 0) {
          const scopedSet = new Set(scopedParents);
          if (Array.isArray(folderHierarchy[folderId])) {
            const matchedScoped = folderHierarchy[folderId].some((p) => scopedSet.has(p));
            if (matchedScoped) {
              folderHierarchy[folderId] = folderHierarchy[folderId].filter((p) => !scopedSet.has(p));
              if (folderHierarchy[folderId].length === 0) {
                delete folderHierarchy[folderId];
              }
            } else if (!exactScopedMatchOnly && folderHierarchy[folderId].length <= 1) {
              // Shortcut was moved out so file.parents now reflects its external destination
              delete folderHierarchy[folderId];
            }
          }
        } else {
          delete folderHierarchy[folderId];
          for (const [cId, parents] of Object.entries(folderHierarchy)) {
            if (Array.isArray(parents) && parents.includes(folderId)) {
              folderHierarchy[cId] = parents.filter((p) => p !== folderId);
              if (folderHierarchy[cId].length === 0) {
                delete folderHierarchy[cId];
              }
            }
          }
        }

        // 2. Recompute reachable folders from root
        const reachable = computeReachableFolders(source.folderId || 'root', folderHierarchy);

        // 3. Identify every folder in the pruned subtree that is no longer reachable
        const prunedFolders: string[] = [];
        for (const fid of monitoredFolderSet) {
          if (fid !== source.folderId && !reachable.has(fid)) {
            prunedFolders.push(fid);
          }
        }

        if (prunedFolders.length === 0) {
          return;
        }

        const prunedFolderSet = new Set(prunedFolders);
        const effReason = reason || 'Folder or ancestor was deleted or removed from Google Drive.';

        for (const fid of prunedFolders) {
          monitoredFolderSet.delete(fid);
          await supersedeDiscoveriesForArtifact(fid, effReason);
        }

        // 4. Supersede all non-terminal audio & shortcut discoveries whose parents were in the pruned subtree
        for (const statusFilter of NON_TERMINAL_DISCOVERY_STATUSES) {
          const pageSize = 100;
          let cursor: { updatedAt: string; id: string } | undefined;
          while (true) {
            const page = await this.persistence.listDiscoveriesBySource(source.id, {
              status: statusFilter,
              limit: pageSize,
              cursor,
            });
            for (const disc of page) {
              if (!Array.isArray(disc.parentFolderIds) || disc.parentFolderIds.length === 0) {
                continue;
              }
              const wasInPrunedSubtree = disc.parentFolderIds.some((p) => prunedFolderSet.has(p));
              const hasSurvivingParent = disc.parentFolderIds.some((p) => monitoredFolderSet.has(p));
              if (wasInPrunedSubtree && !hasSurvivingParent) {
                monitoredShortcutTargetSet.delete(disc.providerArtifactId);
                await supersedeDiscoveryRecord(disc, effReason);
              }
            }
            if (page.length < pageSize) break;
            const last = page[page.length - 1];
            if (!last || !last.id) break;
            cursor = { updatedAt: last.updatedAt, id: last.id };
          }
        }
      };

      const scanMovedSubtree = async (
        rootMovedFolderId?: string
      ): Promise<{ completed: boolean; nextSyncAt?: string }> => {
        const existingCp = source.movedSubtreeCheckpoint;
        const resuming = existingCp && existingCp.status === 'in_progress';
        const movedRootId = resuming ? existingCp.rootFolderId : rootMovedFolderId || '';
        if (!movedRootId) {
          return { completed: true };
        }

        let pendingFolders: InventoryPendingFolder[] = resuming
          ? existingCp.pendingFolders.map((p) => ({ ...p }))
          : [{ folderId: movedRootId, pageToken: null, retryCount: 0 }];
        const subtreeVisited = new Set<string>(
          resuming && Array.isArray(existingCp.visitedFolderIds)
            ? existingCp.visitedFolderIds
            : [movedRootId]
        );
        let foldersScannedTotal = resuming ? existingCp.foldersScannedTotal || 0 : 0;
        let foldersScannedThisExecution = 0;
        let pagesScannedThisExecution = 0;
        const maxPagesPerExecution = Math.max(this.maxInventoryFolders * 10, 50);

        const persistSubtreeCheckpoint = async (status: 'in_progress' | 'completed') => {
          if (discoveredItems.length > 0) {
            const toFlush = discoveredItems.splice(0, discoveredItems.length);
            for (let i = 0; i < toFlush.length; i += MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
              const chunk = toFlush.slice(i, i + MAX_DISCOVERY_BATCH_UPSERT_CHUNK);
              await this.persistence.upsertDiscoveryBatch(chunk, {
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                expectedFencingToken: dispatch.fencingToken,
              });
            }
          }
          if (discoveredShortcuts.length > 0 && typeof this.persistence.upsertShortcutRelationships === 'function') {
            const shortcutsToFlush = discoveredShortcuts.splice(0, discoveredShortcuts.length);
            await this.persistence.upsertShortcutRelationships(shortcutsToFlush, {
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              expectedFencingToken: dispatch.fencingToken,
              allowReactivation: true,
              observedAt: nowIso,
            });
          }
          source.movedSubtreeCheckpoint = {
            rootFolderId: movedRootId,
            baselineStartPageToken: currentCursor || '',
            pendingFolders,
            visitedFolderIds: Array.from(subtreeVisited),
            foldersScannedTotal,
            status,
            updatedAt: nowIso,
            version: (source.movedSubtreeCheckpoint?.version || 0) + 1,
          };
          source.folderHierarchy = folderHierarchy;
          source.descendantFolderIds = Array.from(monitoredFolderSet).filter((id) => id !== source.folderId);
          source.shortcutTargetIds = Array.from(monitoredShortcutTargetSet);
          source.updatedAt = nowIso;
          source.version = (source.version || 1) + 1;
          await this.persistence.saveSource(source);
        };

        while (pendingFolders.length > 0) {
          if (
            foldersScannedThisExecution >= this.maxInventoryFolders ||
            pagesScannedThisExecution >= maxPagesPerExecution
          ) {
            await persistSubtreeCheckpoint('in_progress');
            return { completed: false, nextSyncAt: nowIso };
          }

          const currentPending = pendingFolders[0];
          const currentFolderId = currentPending.folderId;
          foldersScannedThisExecution += 1;
          foldersScannedTotal += 1;

          let folderDone = false;
          while (!folderDone) {
            if (pagesScannedThisExecution >= maxPagesPerExecution) {
              await persistSubtreeCheckpoint('in_progress');
              return { completed: false, nextSyncAt: nowIso };
            }

            let page: ProviderFilesPage;
            try {
              page = await client.listFiles(authContext, {
                folderId: currentFolderId,
                pageToken: currentPending.pageToken || undefined,
                pageSize: this.pageSize,
              });
              pagesScannedThisExecution += 1;
            } catch (listErr: any) {
              currentPending.retryCount = (currentPending.retryCount || 0) + 1;
              currentPending.lastError = listErr?.message || String(listErr);
              await persistSubtreeCheckpoint('in_progress');
              throw listErr;
            }

            for (const item of page.files) {
              if (item.trashed) {
                continue;
              }

              if (item.mimeType === 'application/vnd.google-apps.folder') {
                monitoredFolderSet.add(item.id);
                folderHierarchy[item.id] = Array.from(
                  new Set([...(folderHierarchy[item.id] || []), currentFolderId])
                );
                if (!subtreeVisited.has(item.id)) {
                  subtreeVisited.add(item.id);
                  pendingFolders.push({ folderId: item.id, pageToken: null, retryCount: 0 });
                }
                continue;
              }

              if (item.mimeType === 'application/vnd.google-apps.shortcut') {
                const targetMime = item.shortcutDetails?.targetMimeType;
                const targetId = item.shortcutDetails?.targetId;
                if (targetMime === 'application/vnd.google-apps.folder' && targetId) {
                  monitoredFolderSet.add(targetId);
                  folderHierarchy[targetId] = Array.from(
                    new Set([...(folderHierarchy[targetId] || []), currentFolderId])
                  );
                  discoveredShortcuts.push({
                    id: encodeShortcutDocId(source.id, item.id),
                    sourceId: source.id,
                    organizationId: source.organizationId,
                    userId: source.userId,
                    shortcutId: item.id,
                    targetId,
                    targetMimeType: targetMime,
                    parentFolderIds: filterMonitoredParents(item.parents, [currentFolderId]),
                    status: 'active',
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  });
                  if (!subtreeVisited.has(targetId)) {
                    subtreeVisited.add(targetId);
                    pendingFolders.push({ folderId: targetId, pageToken: null, retryCount: 0 });
                  }
                } else if (targetId) {
                  let targetFile: ProviderFileMetadata | null = null;
                  try {
                    targetFile = await client.getFileMetadata(authContext, targetId);
                  } catch {
                    targetFile = null;
                  }
                  if (targetFile && !targetFile.trashed) {
                    const targetEligibility = client.isAudioEligible(targetFile);
                    if (targetEligibility.eligible) {
                      const shortcutParents = filterMonitoredParents(item.parents, [currentFolderId]);
                      monitoredShortcutTargetSet.add(targetFile.id);
                      discoveredShortcuts.push({
                        id: encodeShortcutDocId(source.id, item.id),
                        sourceId: source.id,
                        organizationId: source.organizationId,
                        userId: source.userId,
                        shortcutId: item.id,
                        targetId: targetFile.id,
                        targetMimeType: targetFile.mimeType,
                        parentFolderIds: shortcutParents,
                        status: 'active',
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      });
                      const modifiedMs = Date.parse(targetFile.modifiedTime);
                      const isStable =
                        Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;
                      const status: MonitoredSourceDiscoveryStatus = isStable
                        ? 'discovered'
                        : 'deferred';
                      const revision =
                        targetFile.revisionId ||
                        targetFile.md5Checksum ||
                        targetFile.modifiedTime ||
                        'rev_1';
                      await this.supersedeOtherRevisionsForArtifact(
                        source,
                        targetFile.id,
                        revision,
                        `Superseded by newer provider revision "${revision}".`,
                        dispatch.fencingToken,
                        nowIso
                      );
                      const discoveryId = await this.resolveAppearanceDiscoveryId(
                        source.id,
                        targetFile.id,
                        revision,
                        appearanceCache
                      );
                      discoveredItems.push({
                        id: discoveryId,
                        sourceId: source.id,
                        organizationId: source.organizationId,
                        userId: source.userId,
                        providerArtifactId: targetFile.id,
                        providerRevision: revision,
                        parentFolderIds: shortcutParents,
                        fileName: item.name || targetFile.name,
                        mimeType: normalizeAudioMimeType(targetFile.mimeType),
                        fileSize: targetFile.size,
                        providerModifiedAt: targetFile.modifiedTime,
                        status,
                        discoveredAt: nowIso,
                        updatedAt: nowIso,
                      });
                    }
                  }
                }
                continue;
              }

              const itemParents = filterMonitoredParents(item.parents, [currentFolderId]);
              const eligibility = client.isAudioEligible(item);
              const revision = item.revisionId || item.md5Checksum || item.modifiedTime || 'rev_1';
              if (!eligibility.eligible) {
                if (!item.mimeType.startsWith('application/vnd.google-apps.')) {
                  await this.supersedeOtherRevisionsForArtifact(
                    source,
                    item.id,
                    revision,
                    `Superseded by newer provider revision "${revision}".`,
                    dispatch.fencingToken,
                    nowIso
                  );
                  const discoveryId = await this.resolveAppearanceDiscoveryId(
                    source.id,
                    item.id,
                    revision,
                    appearanceCache
                  );
                  discoveredItems.push({
                    id: discoveryId,
                    sourceId: source.id,
                    organizationId: source.organizationId,
                    userId: source.userId,
                    providerArtifactId: item.id,
                    providerRevision: revision,
                    parentFolderIds: itemParents,
                    fileName: item.name,
                    mimeType: item.mimeType || 'application/octet-stream',
                    fileSize: item.size,
                    providerModifiedAt: item.modifiedTime,
                    status: 'unsupported',
                    lastError: eligibility.reason,
                    discoveredAt: nowIso,
                    updatedAt: nowIso,
                  });
                }
                continue;
              }

              const modifiedMs = Date.parse(item.modifiedTime);
              const isStable = Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;
              const status: MonitoredSourceDiscoveryStatus = isStable ? 'discovered' : 'deferred';
              await this.supersedeOtherRevisionsForArtifact(
                source,
                item.id,
                revision,
                `Superseded by newer provider revision "${revision}".`,
                dispatch.fencingToken,
                nowIso
              );
              const discoveryId = await this.resolveAppearanceDiscoveryId(
                source.id,
                item.id,
                revision,
                appearanceCache
              );
              discoveredItems.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: item.id,
                providerRevision: revision,
                parentFolderIds: itemParents,
                fileName: item.name,
                mimeType: normalizeAudioMimeType(item.mimeType),
                fileSize: item.size,
                providerModifiedAt: item.modifiedTime,
                status,
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
            }

            if (page.nextPageToken) {
              currentPending.pageToken = page.nextPageToken;
            } else {
              folderDone = true;
            }
          }

          pendingFolders.shift();
        }

        await persistSubtreeCheckpoint('completed');
        return { completed: true };
      };

      // 5. Initial inventory if this is the first synchronization or resuming an incomplete checkpoint
      let currentCursor = source.syncCursor;
      const rootFolderId = source.folderId || 'root';
      const isMismatchedCheckpoint = Boolean(
        source.inventoryCheckpoint && source.inventoryCheckpoint.rootFolderId !== rootFolderId
      );
      const hasIncompleteCheckpoint =
        source.inventoryCheckpoint &&
        source.inventoryCheckpoint.status === 'in_progress' &&
        source.inventoryCheckpoint.rootFolderId === rootFolderId &&
        ((Array.isArray(source.inventoryCheckpoint.pendingFolders) &&
          source.inventoryCheckpoint.pendingFolders.length > 0) ||
          (Array.isArray(source.inventoryCheckpoint.blockedFolders) &&
            source.inventoryCheckpoint.blockedFolders.length > 0));

      if (!currentCursor || currentCursor.trim().length === 0 || hasIncompleteCheckpoint || isMismatchedCheckpoint) {
        // Step 5b: Recursive initial inventory of root folder and descendant subfolders
        const inventoryResult = await this.performInitialInventory(
          context,
          client,
          authContext,
          monitoredFolderSet,
          monitoredShortcutTargetSet,
          folderHierarchy,
          nowMs,
          nowIso
        );

        if (!inventoryResult.completed) {
          return {
            outcome: 'incomplete',
            nextSyncAt: inventoryResult.nextSyncAt || nowIso,
          };
        }

        // Step 5c: Coordinate delta feed starting from baseline token
        currentCursor = inventoryResult.baselineStartPageToken;
      }

      // 6. Re-evaluate existing deferred discoveries from prior cycles (DEF-C5B4-01 remediation)
      await this.recoverDeferredDiscoveries(
        context,
        client,
        authContext,
        monitoredFolderSet,
        monitoredShortcutTargetSet,
        nowMs,
        nowIso
      );

      // 7. Enumerate all pages of incremental changes starting from currentCursor
      let pageToken: string | null = currentCursor;
      let finalNewStartPageToken: string | null = null;
      const discoveredItems: MonitoredSourceDiscoveryRecord[] = [];
      const discoveredShortcuts: MonitoredSourceShortcutRecord[] = [];

      // Resume any interrupted moved-subtree enumeration before consuming further delta pages
      if (source.movedSubtreeCheckpoint?.status === 'in_progress') {
        const resumeSubtree = await scanMovedSubtree();
        if (!resumeSubtree.completed) {
          return {
            outcome: 'incomplete',
            nextSyncAt: resumeSubtree.nextSyncAt || nowIso,
          };
        }
      }

      while (pageToken) {
        const page = await client.listChanges(authContext, pageToken, this.pageSize);

        for (const change of page.changes) {
          // 1. Explicitly removed or missing file metadata (hard deletion in Drive)
          if (change.removed || !change.file) {
            const removedId = change.fileId;
            if (removedId) {
              if (monitoredFolderSet.has(removedId) && removedId !== source.folderId) {
                await pruneFolderSubtree(removedId, 'Folder was deleted from Google Drive.');
              }

              const shortcutRel =
                typeof this.persistence.markShortcutRelationshipRemoved === 'function'
                  ? await this.persistence.markShortcutRelationshipRemoved({
                      sourceId: source.id,
                      shortcutId: removedId,
                      organizationId: source.organizationId,
                      userId: source.userId,
                      expectedFencingToken: dispatch.fencingToken,
                      nowIso,
                    })
                  : null;

              if (shortcutRel) {
                if (shortcutRel.targetMimeType === 'application/vnd.google-apps.folder') {
                  if (shortcutRel.targetId && shortcutRel.targetId !== source.folderId) {
                    await pruneFolderSubtree(
                      shortcutRel.targetId,
                      'Folder shortcut was permanently deleted from Google Drive.',
                      shortcutRel.parentFolderIds,
                      true
                    );
                  }
                } else if (shortcutRel.targetId) {
                  await removeShortcutPathsForArtifact(
                    shortcutRel.targetId,
                    shortcutRel.parentFolderIds,
                    'Shortcut was permanently deleted from Google Drive.',
                    true
                  );
                }
              } else {
                monitoredShortcutTargetSet.delete(removedId);
              }

              await supersedeDiscoveriesForArtifact(
                removedId,
                'File was deleted from Google Drive.'
              );
            }
            continue;
          }

          const file = change.file;

          // 2. Trashed items (soft deletion in Drive trash)
          if (file.trashed) {
            if (file.mimeType === 'application/vnd.google-apps.folder') {
              if (file.id !== source.folderId) {
                await pruneFolderSubtree(file.id, 'Folder was trashed in Google Drive.');
              }
            } else if (
              file.mimeType === 'application/vnd.google-apps.shortcut' &&
              file.shortcutDetails?.targetMimeType === 'application/vnd.google-apps.folder'
            ) {
              if (typeof this.persistence.markShortcutRelationshipRemoved === 'function') {
                await this.persistence.markShortcutRelationshipRemoved({
                  sourceId: source.id,
                  shortcutId: file.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  expectedFencingToken: dispatch.fencingToken,
                  nowIso,
                });
              }
              const targetFolderId = file.shortcutDetails.targetId;
              if (targetFolderId && targetFolderId !== source.folderId) {
                await pruneFolderSubtree(
                  targetFolderId,
                  'Shortcut target folder was trashed.',
                  Array.isArray(file.parents) ? file.parents : undefined
                );
              }
            } else {
              const artifactId =
                file.mimeType === 'application/vnd.google-apps.shortcut' && file.shortcutDetails?.targetId
                  ? file.shortcutDetails.targetId
                  : file.id;
              if (artifactId !== file.id) {
                if (typeof this.persistence.markShortcutRelationshipRemoved === 'function') {
                  await this.persistence.markShortcutRelationshipRemoved({
                    sourceId: source.id,
                    shortcutId: file.id,
                    organizationId: source.organizationId,
                    userId: source.userId,
                    expectedFencingToken: dispatch.fencingToken,
                    nowIso,
                  });
                }
                await removeShortcutPathsForArtifact(
                  artifactId,
                  Array.isArray(file.parents) ? file.parents : undefined,
                  'File is in Google Drive trash.'
                );
                await supersedeDiscoveriesForArtifact(
                  file.id,
                  'File is in Google Drive trash.'
                );
              } else {
                monitoredShortcutTargetSet.delete(artifactId);
                await supersedeDiscoveriesForArtifact(
                  artifactId,
                  'File is in Google Drive trash.'
                );
              }
            }
            continue;
          }

          // Scope check: file must be in monitored hierarchy or targeted by a shortcut
          const inMonitoredFolder =
            !authContext.folderId ||
            authContext.folderId === 'root' ||
            (Array.isArray(file.parents) && file.parents.some((p) => monitoredFolderSet.has(p))) ||
            monitoredShortcutTargetSet.has(file.id);

          // Handle folder items in change stream
          if (file.mimeType === 'application/vnd.google-apps.folder') {
            if (inMonitoredFolder) {
              const wasKnownFolder = monitoredFolderSet.has(file.id);
              monitoredFolderSet.add(file.id);
              if (Array.isArray(file.parents) && file.parents.length > 0) {
                folderHierarchy[file.id] = Array.from(
                  new Set([...(folderHierarchy[file.id] || []), ...file.parents])
                );
              }
              if (!wasKnownFolder) {
                const subtreeRes = await scanMovedSubtree(file.id);
                if (!subtreeRes.completed) {
                  return {
                    outcome: 'incomplete',
                    nextSyncAt: subtreeRes.nextSyncAt || nowIso,
                  };
                }
              }
            } else {
              if (file.id !== source.folderId) {
                await pruneFolderSubtree(file.id, 'Folder was moved out of monitored hierarchy.');
              }
            }
            continue;
          }

          // Handle shortcut items in change stream
          if (file.mimeType === 'application/vnd.google-apps.shortcut') {
            const targetMime = file.shortcutDetails?.targetMimeType;
            const targetId = file.shortcutDetails?.targetId;

            // Shortcut to a folder
            if (targetMime === 'application/vnd.google-apps.folder') {
              if (targetId) {
                if (inMonitoredFolder) {
                  const wasKnownFolder = monitoredFolderSet.has(targetId);
                  monitoredFolderSet.add(targetId);
                  if (Array.isArray(file.parents) && file.parents.length > 0) {
                    folderHierarchy[targetId] = Array.from(
                      new Set([...(folderHierarchy[targetId] || []), ...file.parents])
                    );
                  }
                  discoveredShortcuts.push({
                    id: encodeShortcutDocId(source.id, file.id),
                    sourceId: source.id,
                    organizationId: source.organizationId,
                    userId: source.userId,
                    shortcutId: file.id,
                    targetId,
                    targetMimeType: targetMime,
                    parentFolderIds: filterMonitoredParents(file.parents),
                    status: 'active',
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  });
                  if (!wasKnownFolder) {
                    const subtreeRes = await scanMovedSubtree(targetId);
                    if (!subtreeRes.completed) {
                      return {
                        outcome: 'incomplete',
                        nextSyncAt: subtreeRes.nextSyncAt || nowIso,
                      };
                    }
                  }
                } else {
                  if (targetId !== source.folderId) {
                    await pruneFolderSubtree(
                      targetId,
                      'Folder shortcut was moved out of monitored hierarchy.',
                      Array.isArray(file.parents) ? file.parents : undefined
                    );
                  }
                }
              }
              continue;
            }

            if (!inMonitoredFolder) {
              if (typeof this.persistence.markShortcutRelationshipRemoved === 'function') {
                await this.persistence.markShortcutRelationshipRemoved({
                  sourceId: source.id,
                  shortcutId: file.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  expectedFencingToken: dispatch.fencingToken,
                  nowIso,
                });
              }
              if (targetId) {
                await removeShortcutPathsForArtifact(
                  targetId,
                  Array.isArray(file.parents) ? file.parents : undefined,
                  'File was moved out of monitored folder hierarchy.'
                );
              }
              await supersedeDiscoveriesForArtifact(
                file.id,
                'File was moved out of monitored folder hierarchy.'
              );
              continue;
            }

            // Shortcut to audio inside monitored folder
            if (!targetId) {
              const revision = file.revisionId || file.modifiedTime || 'rev_1';
              const discoveryId = encodeDiscoveryDocId(source.id, file.id, revision);
              discoveredItems.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: file.id,
                providerRevision: revision,
                parentFolderIds: Array.isArray(file.parents) ? file.parents : [],
                fileName: file.name,
                mimeType: file.mimeType,
                fileSize: 0,
                providerModifiedAt: file.modifiedTime,
                status: 'unsupported',
                lastError: 'Shortcut target is missing or invalid.',
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
              continue;
            }

            // Resolve target metadata for audio shortcut
            let targetFile: ProviderFileMetadata | null = null;
            try {
              targetFile = await client.getFileMetadata(authContext, targetId);
            } catch (fetchErr: any) {
              if (
                fetchErr instanceof MonitoredSourceProviderError &&
                (fetchErr.code === 'NOT_FOUND' || fetchErr.code === 'AUTHORIZATION_FAILED')
              ) {
                targetFile = null;
              } else {
                throw fetchErr;
              }
            }

            if (!targetFile || targetFile.trashed) {
              const revision = file.revisionId || file.modifiedTime || 'rev_1';
              const discoveryId = encodeDiscoveryDocId(source.id, targetId, revision);
              discoveredItems.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: targetId,
                providerRevision: revision,
                fileName: file.name,
                mimeType: targetMime || 'application/octet-stream',
                fileSize: 0,
                providerModifiedAt: file.modifiedTime,
                status: 'unsupported',
                lastError: !targetFile
                  ? 'Shortcut target resource not found or inaccessible.'
                  : 'Shortcut target resource is in trash.',
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
              continue;
            }

            const eligibility = client.isAudioEligible(targetFile);
            if (!eligibility.eligible) {
              if (!targetFile.mimeType.startsWith('application/vnd.google-apps.')) {
                const revision = targetFile.revisionId || targetFile.md5Checksum || targetFile.modifiedTime || 'rev_1';
                const discoveryId = encodeDiscoveryDocId(source.id, targetFile.id, revision);
                discoveredItems.push({
                  id: discoveryId,
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  providerArtifactId: targetFile.id,
                  providerRevision: revision,
                  fileName: file.name || targetFile.name,
                  mimeType: targetFile.mimeType || 'application/octet-stream',
                  fileSize: targetFile.size,
                  providerModifiedAt: targetFile.modifiedTime,
                  status: 'unsupported',
                  lastError: eligibility.reason,
                  discoveredAt: nowIso,
                  updatedAt: nowIso,
                });
              }
              continue;
            }

            monitoredShortcutTargetSet.add(targetFile.id);
            discoveredShortcuts.push({
              id: encodeShortcutDocId(source.id, file.id),
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              shortcutId: file.id,
              targetId: targetFile.id,
              targetMimeType: targetFile.mimeType,
              parentFolderIds: filterMonitoredParents(file.parents),
              status: 'active',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            const modifiedMs = Date.parse(targetFile.modifiedTime);
            const isStable = Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;
            const status: MonitoredSourceDiscoveryStatus = isStable ? 'discovered' : 'deferred';

            const revision = targetFile.revisionId || targetFile.md5Checksum || targetFile.modifiedTime || 'rev_1';
            await this.supersedeOtherRevisionsForArtifact(
              source,
              targetFile.id,
              revision,
              `Superseded by newer provider revision "${revision}".`,
              dispatch.fencingToken,
              nowIso
            );
            const discoveryId = await this.resolveAppearanceDiscoveryId(
              source.id,
              targetFile.id,
              revision,
              appearanceCache
            );

            discoveredItems.push({
              id: discoveryId,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              providerArtifactId: targetFile.id,
              providerRevision: revision,
              parentFolderIds: filterMonitoredParents(file.parents),
              fileName: file.name || targetFile.name,
              mimeType: normalizeAudioMimeType(targetFile.mimeType),
              fileSize: targetFile.size,
              providerModifiedAt: targetFile.modifiedTime,
              status,
              discoveredAt: nowIso,
              updatedAt: nowIso,
            });
            continue;
          }

          // Direct file: scope check
          if (!inMonitoredFolder) {
            await supersedeDiscoveriesForArtifact(
              file.id,
              'File was moved out of monitored folder hierarchy.'
            );
            continue;
          }

          // Evaluate audio eligibility
          const eligibility = client.isAudioEligible(file);
          if (!eligibility.eligible) {
            // Google Docs and trashed files are completely ignored.
            // If it is an unsupported media format or oversized, record as 'unsupported'
            if (
              !file.mimeType.startsWith('application/vnd.google-apps.') &&
              !file.trashed
            ) {
              const revision = file.revisionId || file.md5Checksum || file.modifiedTime || 'rev_1';
              await this.supersedeOtherRevisionsForArtifact(
                source,
                file.id,
                revision,
                `Superseded by newer provider revision "${revision}".`,
                dispatch.fencingToken,
                nowIso
              );
              const discoveryId = await this.resolveAppearanceDiscoveryId(
                source.id,
                file.id,
                revision,
                appearanceCache
              );
              discoveredItems.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: file.id,
                providerRevision: revision,
                parentFolderIds: filterMonitoredParents(file.parents),
                fileName: file.name,
                mimeType: file.mimeType || 'application/octet-stream',
                fileSize: file.size,
                providerModifiedAt: file.modifiedTime,
                status: 'unsupported',
                lastError: eligibility.reason,
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
            }
            continue;
          }

          // Evaluate 60-second stability window
          const modifiedMs = Date.parse(file.modifiedTime);
          const isStable = Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;
          const status: MonitoredSourceDiscoveryStatus = isStable ? 'discovered' : 'deferred';

          const revision = file.revisionId || file.md5Checksum || file.modifiedTime || 'rev_1';
          await this.supersedeOtherRevisionsForArtifact(
            source,
            file.id,
            revision,
            `Superseded by newer provider revision "${revision}".`,
            dispatch.fencingToken,
            nowIso
          );
          const discoveryId = await this.resolveAppearanceDiscoveryId(
            source.id,
            file.id,
            revision,
            appearanceCache
          );

          const monitoredDirectParents = filterMonitoredParents(file.parents);
          await reconcileDirectArtifactParents(file.id, monitoredDirectParents);
          discoveredItems.push({
            id: discoveryId,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            providerArtifactId: file.id,
            providerRevision: revision,
            parentFolderIds: monitoredDirectParents,
            fileName: file.name,
            mimeType: normalizeAudioMimeType(file.mimeType),
            fileSize: file.size,
            providerModifiedAt: file.modifiedTime,
            status,
            discoveredAt: nowIso,
            updatedAt: nowIso,
          });
        }

        if (page.nextPageToken && page.nextPageToken !== pageToken) {
          pageToken = page.nextPageToken;
        } else {
          finalNewStartPageToken = page.newStartPageToken || null;
          break;
        }
      }

      // 8. Persist discovery records & shortcut relationships in bounded chunks (<= 250 items)
      if (discoveredItems.length > 0) {
        for (let i = 0; i < discoveredItems.length; i += MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
          const chunk = discoveredItems.slice(i, i + MAX_DISCOVERY_BATCH_UPSERT_CHUNK);
          await this.persistence.upsertDiscoveryBatch(chunk, {
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            expectedFencingToken: dispatch.fencingToken,
          });
        }
      }
      if (discoveredShortcuts.length > 0 && typeof this.persistence.upsertShortcutRelationships === 'function') {
        await this.persistence.upsertShortcutRelationships(discoveredShortcuts, {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: dispatch.fencingToken,
          allowReactivation: true,
          observedAt: nowIso,
        });
      }

      // 9. Advance sync cursor and update descendant folder IDs only AFTER all pages and discoveries have been successfully persisted
      if (finalNewStartPageToken) {
        source.syncCursor = finalNewStartPageToken;
        source.descendantFolderIds = Array.from(monitoredFolderSet).filter((id) => id !== source.folderId);
        source.shortcutTargetIds = Array.from(monitoredShortcutTargetSet);
        source.folderHierarchy = folderHierarchy;
        source.lastSyncAt = nowIso;
        source.updatedAt = nowIso;
        source.version = (source.version || 1) + 1;
        await this.persistence.saveSource(source);
      }

      // 10. Durable discovery outbox consumption (DEF-C5B5-01 remediation)
      if (this.bridge) {
        await consumeSourceDiscoveries(
          {
            bridge: this.bridge,
            persistence: this.persistence,
            nowProvider: this.nowProvider,
          },
          source,
          client,
          {
            workerId: context.workerId,
            actor: { uid: source.userId, orgId: source.organizationId },
            expectedFencingToken: dispatch.fencingToken,
          }
        );
      }

      return { outcome: 'completed' };
    } catch (err: any) {
      if (err instanceof MonitoredSourceError) {
        if (err.code === 'MAX_FOLDERS_EXCEEDED') {
          source.status = 'error';
          source.errorMessage = err.message;
          source.updatedAt = nowIso;
          source.version = (source.version || 1) + 1;
          await this.persistence.saveSource(source);
          return {
            outcome: 'permanent_failure',
            error: err.message,
          };
        }
        if (err.code === 'FENCING_VIOLATION' || err.code === 'TENANT_MISMATCH') {
          return {
            outcome: 'permanent_failure',
            error: err.message,
          };
        }
      }

      if (err instanceof MonitoredSourceProviderError) {
        // Handle invalid / expired page token via bounded reconciliation (at most once per run)
        if (err.code === 'PAGE_TOKEN_EXPIRED') {
          console.warn(
            '[GoogleDriveSyncWorker] Drive page token expired; resetting sync cursor for bounded reconciliation.',
            {
              sourceId: source.id,
              organizationId: source.organizationId,
              folderId: source.folderId,
              errorCode: err.code,
            }
          );

          source.syncCursor = '';
          source.inventoryCheckpoint = undefined;
          source.errorMessage = null;
          source.updatedAt = nowIso;
          source.version = (source.version || 1) + 1;
          await this.persistence.saveSource(source);

          const recoveryFolderSet = new Set<string>(source.folderId ? [source.folderId] : []);
          const recoveryShortcutTargetSet = new Set<string>();
          const recoveryHierarchy: Record<string, string[]> = {};

          const recoveryResult = await this.performInitialInventory(
            context,
            client,
            authContext,
            recoveryFolderSet,
            recoveryShortcutTargetSet,
            recoveryHierarchy,
            nowMs,
            nowIso
          );

          if (!recoveryResult.completed) {
            return {
              outcome: 'incomplete',
              nextSyncAt: recoveryResult.nextSyncAt || nowIso,
            };
          }

          if (this.bridge) {
            await consumeSourceDiscoveries(
              {
                bridge: this.bridge,
                persistence: this.persistence,
                nowProvider: this.nowProvider,
              },
              source,
              client,
              {
                workerId: context.workerId,
                actor: { uid: source.userId, orgId: source.organizationId },
                expectedFencingToken: dispatch.fencingToken,
              }
            );
          }

          return {
            outcome: 'completed',
          };
        }

        // Handle authentication or authorization failures
        if (err.code === 'AUTHENTICATION_FAILED' || err.code === 'AUTHORIZATION_FAILED') {
          source.status = 'reauth_required';
          source.errorMessage = err.message;
          source.updatedAt = nowIso;
          source.version = (source.version || 1) + 1;
          await this.persistence.saveSource(source);
          return {
            outcome: 'permanent_failure',
            error: err.message,
          };
        }

        // Handle rate-limiting, 5xx server errors, network failures as retryable
        if (err.retryable) {
          return {
            outcome: 'retryable_failure',
            error: err.message,
          };
        }

        return {
          outcome: 'permanent_failure',
          error: err.message,
        };
      }

      return {
        outcome: 'retryable_failure',
        error: err?.message || String(err),
      };
    }
  }

  /**
   * Re-evaluates existing deferred discovery records for the current source.
   * Promotes stable files to 'discovered', updates changed revisions, or marks
   * deleted/unsupported files accordingly, with full tenant and fencing validation.
   */
  private async recoverDeferredDiscoveries(
    context: MonitoredSourceSyncContext,
    client: MonitoredSourceProviderClient,
    authContext: ProviderAuthContext,
    monitoredFolderSet: Set<string>,
    monitoredShortcutTargetSet: Set<string>,
    nowMs: number,
    nowIso: string
  ): Promise<{ promoted: number; deferred: number; superseded: number; unsupported: number }> {
    const { source, dispatch } = context;
    let cursor: { updatedAt: string; id: string } | undefined = undefined;
    const pageSize = 50;
    const maxItemsToScan = 1000;
    let scanned = 0;

    let promotedCount = 0;
    let deferredCount = 0;
    let supersededCount = 0;
    let unsupportedCount = 0;

    while (scanned < maxItemsToScan) {
      const page = await this.persistence.listDiscoveriesBySource(source.id, {
        status: 'deferred',
        organizationId: source.organizationId,
        userId: source.userId,
        limit: pageSize,
        cursor,
      });

      if (!page || page.length === 0) {
        break;
      }

      for (const record of page) {
        scanned += 1;

        // 1. Evaluate stability threshold against current timestamp
        const modifiedMs = Date.parse(record.providerModifiedAt);
        const isStable = Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;

        if (!isStable) {
          // File has not yet remained stable for the full window; keep deferred
          deferredCount += 1;
          continue;
        }

        // 2. File is stable: revalidate current metadata against authoritative provider
        let file: ProviderFileMetadata | null = null;
        try {
          file = await client.getFileMetadata(authContext, record.providerArtifactId);
        } catch (metaErr: any) {
          if (metaErr instanceof MonitoredSourceProviderError) {
            if (metaErr.code === 'NOT_FOUND') {
              file = null;
            } else if (metaErr.retryable) {
              // Retryable provider error (e.g. rate limit, 5xx): preserve recoverability by leaving deferred
              deferredCount += 1;
              continue;
            } else {
              // Permanent error (e.g. 403 Forbidden): transition to failed
              try {
                await this.persistence.updateDiscoveryStatus({
                  discoveryId: record.id,
                  toStatus: 'failed',
                  fromStatuses: ['deferred'],
                  expectedFencingToken: dispatch.fencingToken,
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  lastError: metaErr.message,
                  nowIso,
                });
                supersededCount += 1;
              } catch (updateErr: any) {
                if (updateErr instanceof MonitoredSourceError) {
                  if (updateErr.code === 'INVALID_STATE') continue;
                  if (updateErr.code === 'FENCING_VIOLATION' || updateErr.code === 'TENANT_MISMATCH') {
                    throw updateErr;
                  }
                }
                throw updateErr;
              }
              continue;
            }
          } else {
            // Unexpected error: leave deferred for future cycle
            deferredCount += 1;
            continue;
          }
        }

        // 3. Handle removed/deleted files
        if (!file || file.trashed) {
          try {
            await this.persistence.updateDiscoveryStatus({
              discoveryId: record.id,
              toStatus: 'superseded',
              fromStatuses: ['deferred'],
              expectedFencingToken: dispatch.fencingToken,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              lastError: !file ? 'File was deleted from Google Drive.' : 'File is in Google Drive trash.',
              nowIso,
            });
            supersededCount += 1;
          } catch (updateErr: any) {
            if (updateErr instanceof MonitoredSourceError) {
              if (updateErr.code === 'INVALID_STATE') continue;
              if (updateErr.code === 'FENCING_VIOLATION' || updateErr.code === 'TENANT_MISMATCH') {
                throw updateErr;
              }
            }
            throw updateErr;
          }
          continue;
        }

        // 4. Handle moved files (no longer in monitored hierarchy)
        if (authContext.folderId && authContext.folderId !== 'root') {
          const inMonitored =
            (Array.isArray(file.parents) && file.parents.some((p) => monitoredFolderSet.has(p))) ||
            monitoredShortcutTargetSet.has(file.id);
          if (!inMonitored) {
            try {
              await this.persistence.updateDiscoveryStatus({
                discoveryId: record.id,
                toStatus: 'superseded',
                fromStatuses: ['deferred'],
                expectedFencingToken: dispatch.fencingToken,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                lastError: 'File was moved out of monitored folder hierarchy.',
                nowIso,
              });
              supersededCount += 1;
            } catch (updateErr: any) {
              if (updateErr instanceof MonitoredSourceError) {
                if (updateErr.code === 'INVALID_STATE') continue;
                if (updateErr.code === 'FENCING_VIOLATION' || updateErr.code === 'TENANT_MISMATCH') {
                  throw updateErr;
                }
              }
              throw updateErr;
            }
            continue;
          }
        }

        // 5. Handle revision changes that occurred while deferred
        const currentRevision = file.revisionId || file.md5Checksum || file.modifiedTime || 'rev_1';
        const fileModMs = Date.parse(file.modifiedTime);
        const fileIsStable = Number.isFinite(fileModMs) && nowMs - fileModMs >= this.stabilityWindowMs;

        if (currentRevision !== record.providerRevision) {
          // File was modified with a newer revision in Drive while deferred.
          // Mark the old revision record superseded so stale metadata is never imported.
          try {
            await this.persistence.updateDiscoveryStatus({
              discoveryId: record.id,
              toStatus: 'superseded',
              fromStatuses: ['deferred'],
              expectedFencingToken: dispatch.fencingToken,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              lastError: `Superseded by newer provider revision "${currentRevision}".`,
              nowIso,
            });
            supersededCount += 1;
          } catch (updateErr: any) {
            if (updateErr instanceof MonitoredSourceError) {
              if (updateErr.code === 'INVALID_STATE') continue;
              if (updateErr.code === 'FENCING_VIOLATION' || updateErr.code === 'TENANT_MISMATCH') {
                throw updateErr;
              }
            }
            throw updateErr;
          }

          // Create/upsert a discovery record for the NEW revision with preserved parent provenance
          const authoritativeMonitoredParents = (Array.isArray(file.parents) ? file.parents : []).filter(
            (p) => monitoredFolderSet.has(p)
          );
          const existingMonitoredParents = (
            Array.isArray(record.parentFolderIds) ? record.parentFolderIds : []
          ).filter((p) => monitoredFolderSet.has(p));
          const resolvedParents = Array.from(
            new Set([...authoritativeMonitoredParents, ...existingMonitoredParents])
          );
          if (
            resolvedParents.length === 0 &&
            (!authContext.folderId || authContext.folderId === 'root') &&
            source.folderId
          ) {
            resolvedParents.push(source.folderId);
          }

          const newEligibility = client.isAudioEligible(file);
          const newStatus: MonitoredSourceDiscoveryStatus = !newEligibility.eligible
            ? 'unsupported'
            : fileIsStable
              ? 'discovered'
              : 'deferred';

          if (resolvedParents.length === 0 && newStatus !== 'unsupported') {
            supersededCount += 1;
            continue;
          }

          const newDocId = await this.resolveAppearanceDiscoveryId(source.id, file.id, currentRevision);

          try {
            await this.persistence.upsertDiscoveryBatch(
              [
                {
                  id: newDocId,
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  providerArtifactId: file.id,
                  providerRevision: currentRevision,
                  parentFolderIds: resolvedParents,
                  fileName: file.name,
                  mimeType: normalizeAudioMimeType(file.mimeType),
                  fileSize: file.size,
                  providerModifiedAt: file.modifiedTime,
                  status: newStatus,
                  lastError: !newEligibility.eligible ? newEligibility.reason : null,
                  discoveredAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
              {
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                expectedFencingToken: dispatch.fencingToken,
              }
            );
            if (newStatus === 'discovered') promotedCount += 1;
            if (newStatus === 'deferred') deferredCount += 1;
          } catch (upsertErr: any) {
            if (upsertErr instanceof MonitoredSourceError) {
              if (upsertErr.code === 'FENCING_VIOLATION' || upsertErr.code === 'TENANT_MISMATCH') {
                throw upsertErr;
              }
            }
            throw upsertErr;
          }
          continue;
        }

        if (!fileIsStable) {
          // File modification is not yet stable under the 60-second window
          deferredCount += 1;
          continue;
        }

        // 6. Verify audio eligibility
        const eligibility = client.isAudioEligible(file);
        if (!eligibility.eligible) {
          try {
            await this.persistence.updateDiscoveryStatus({
              discoveryId: record.id,
              toStatus: 'unsupported',
              fromStatuses: ['deferred'],
              expectedFencingToken: dispatch.fencingToken,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              lastError: eligibility.reason,
              nowIso,
            });
            unsupportedCount += 1;
          } catch (updateErr: any) {
            if (updateErr instanceof MonitoredSourceError) {
              if (updateErr.code === 'INVALID_STATE') continue;
              if (updateErr.code === 'FENCING_VIOLATION' || updateErr.code === 'TENANT_MISMATCH') {
                throw updateErr;
              }
            }
            throw updateErr;
          }
          continue;
        }

        // 7. Promote to 'discovered'
        try {
          await this.persistence.updateDiscoveryStatus({
            discoveryId: record.id,
            toStatus: 'discovered',
            fromStatuses: ['deferred'],
            expectedFencingToken: dispatch.fencingToken,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            metadataUpdates: {
              fileName: file.name,
              fileSize: file.size,
              mimeType: normalizeAudioMimeType(file.mimeType),
              providerRevision: currentRevision,
              providerModifiedAt: file.modifiedTime,
            },
            nowIso,
          });
          promotedCount += 1;
        } catch (updateErr: any) {
          if (updateErr instanceof MonitoredSourceError) {
            if (updateErr.code === 'INVALID_STATE') {
              // Concurrency: already transitioned by a concurrent worker, skip safely
              continue;
            }
            if (updateErr.code === 'FENCING_VIOLATION' || updateErr.code === 'TENANT_MISMATCH') {
              // Fencing violation: stale worker or unauthorized tenant, fail closed
              throw updateErr;
            }
          }
          throw updateErr;
        }
      }

      if (page.length < pageSize) {
        break;
      }
      const last = page[page.length - 1];
      cursor = { updatedAt: last.updatedAt, id: last.id };
    }

    return {
      promoted: promotedCount,
      deferred: deferredCount,
      superseded: supersededCount,
      unsupported: unsupportedCount,
    };
  }

  /**
   * Resolves a discovery document ID for (sourceId, artifactId, revision) that preserves
   * immutable historical 'superseded' records while keeping active/completed discoveries idempotent.
   */
  private async resolveAppearanceDiscoveryId(
    sourceId: string,
    artifactId: string,
    revision: string,
    cache?: Map<string, string>
  ): Promise<string> {
    const cacheKey = `${artifactId}\u0000${revision}`;
    const cached = cache?.get(cacheKey);
    if (cached) {
      return cached;
    }

    if (typeof this.persistence.allocateAppearanceDiscoveryId === 'function') {
      const allocated = await this.persistence.allocateAppearanceDiscoveryId({
        sourceId,
        providerArtifactId: artifactId,
        providerRevision: revision,
      });
      cache?.set(cacheKey, allocated);
      return allocated;
    }

    // Fallback for custom mocks without transactional allocator: bounded pagination
    const sameRevision: MonitoredSourceDiscoveryRecord[] = [];
    const pageSize = 50;
    let cursor: { providerRevision: string; id: string } | undefined;
    while (true) {
      const page = await this.persistence.listDiscoveriesByArtifact(sourceId, artifactId, {
        limit: pageSize,
        cursor,
      });
      for (const d of page) {
        if (d.providerRevision === revision) {
          sameRevision.push(d);
        }
      }
      if (page.length < pageSize) break;
      const last = page[page.length - 1];
      if (!last || !last.id) break;
      cursor = { providerRevision: last.providerRevision, id: last.id };
    }

    const activeOrCompleted =
      sameRevision.find((d) => d.status === 'completed') ||
      sameRevision.find((d) =>
        ['discovered', 'deferred', 'ready', 'enqueued', 'processing', 'unsupported'].includes(d.status)
      ) ||
      sameRevision.find((d) => d.status === 'failed');

    if (activeOrCompleted) {
      cache?.set(cacheKey, activeOrCompleted.id);
      return activeOrCompleted.id;
    }

    const supersededCount = sameRevision.filter((d) => d.status === 'superseded').length;
    const resolved = encodeDiscoveryDocIdForAppearance(sourceId, artifactId, revision, supersededCount);
    cache?.set(cacheKey, resolved);
    return resolved;
  }

  /**
   * Supersedes any non-terminal discovery records belonging to prior revisions of an artifact.
   * Fails closed on unexpected or transient persistence errors so sync cursor never advances.
   */
  private async supersedeOtherRevisionsForArtifact(
    source: MonitoredSourceRecord,
    artifactId: string,
    keepRevision: string,
    reason: string,
    expectedFencingToken: number,
    nowIso: string
  ): Promise<void> {
    const pageSize = 50;
    let cursor: { providerRevision: string; id: string } | undefined;
    while (true) {
      const existingList = await this.persistence.listDiscoveriesByArtifact(source.id, artifactId, {
        limit: pageSize,
        cursor,
      });
      for (const disc of existingList) {
        if (
          disc.providerRevision !== keepRevision &&
          NON_TERMINAL_DISCOVERY_STATUSES.includes(disc.status)
        ) {
          try {
            await this.persistence.updateDiscoveryStatus({
              discoveryId: disc.id,
              toStatus: 'superseded',
              fromStatuses: NON_TERMINAL_DISCOVERY_STATUSES,
              expectedFencingToken,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              lastError: reason,
              nowIso,
            });
          } catch (err: any) {
            if (err instanceof MonitoredSourceError && err.code === 'INVALID_STATE') {
              continue;
            }
            console.error(
              '[GoogleDriveSyncWorker] Revision supersession failed; aborting run to preserve sync cursor.',
              {
                sourceId: source.id,
                organizationId: source.organizationId,
                artifactId,
                discoveryId: disc.id,
                errorCode: err?.code || 'UNKNOWN',
                errorMessage: err?.message || String(err),
              }
            );
            throw err;
          }
        }
      }
      if (existingList.length < pageSize) break;
      const last = existingList[existingList.length - 1];
      if (!last || !last.id) break;
      cursor = { providerRevision: last.providerRevision, id: last.id };
    }
  }

  /**
   * Recursively traverses source.folderId and all descendant folders,
   * discovering existing eligible audio files and building the hierarchy set.
   * Supports bounded executions, durable checkpoints, and resuming without restarting from root.
   */
  private async performInitialInventory(
    context: MonitoredSourceSyncContext,
    client: MonitoredSourceProviderClient,
    authContext: ProviderAuthContext,
    monitoredFolderSet: Set<string>,
    monitoredShortcutTargetSet: Set<string>,
    folderHierarchy: Record<string, string[]>,
    nowMs: number,
    nowIso: string
  ): Promise<{
    completed: boolean;
    baselineStartPageToken: string;
    discovered: number;
    deferred: number;
    folders: number;
    nextSyncAt?: string;
  }> {
    const { source, dispatch } = context;
    const rootFolderId = source.folderId || 'root';

    const checkpoint = source.inventoryCheckpoint;
    let baselineStartPageToken: string;
    let pendingFolders: InventoryPendingFolder[];
    let visitedFolders: Set<string>;
    let foldersScannedTotal = 0;
    let blockedFolders: InventoryBlockedFolder[] = [];

    // DEF-C5B5-10: Validate that existing checkpoint strictly matches the current root folder
    const isCheckpointValid =
      checkpoint &&
      checkpoint.status === 'in_progress' &&
      checkpoint.rootFolderId === rootFolderId &&
      Array.isArray(checkpoint.pendingFolders);

    if (isCheckpointValid) {
      baselineStartPageToken = checkpoint.baselineStartPageToken;
      pendingFolders = checkpoint.pendingFolders.map((p) => ({ ...p }));
      visitedFolders = new Set<string>(checkpoint.visitedFolderIds || [rootFolderId]);
      foldersScannedTotal = checkpoint.foldersScannedTotal || 0;
      blockedFolders = Array.isArray(checkpoint.blockedFolders)
        ? checkpoint.blockedFolders.map((b) => ({ ...b }))
        : [];
    } else {
      // DEF-C5B5-10: Missing or stale checkpoint (e.g. root changed).
      // Acquire a fresh baseline start page token for the new root folder and start fresh.
      baselineStartPageToken = await client.getStartPageToken(authContext);
      pendingFolders = [{ folderId: rootFolderId, pageToken: null, retryCount: 0 }];
      visitedFolders = new Set<string>([rootFolderId]);
      foldersScannedTotal = 0;
      blockedFolders = [];

      // Clear in-memory folder sets/hierarchy to only the new root
      for (const k of Object.keys(folderHierarchy)) {
        delete folderHierarchy[k];
      }
      monitoredFolderSet.clear();
      monitoredFolderSet.add(rootFolderId);
    }

    // DEF-C5B5-09: Re-enqueue blocked folders whose backoff has elapsed
    const remainingBlocked: InventoryBlockedFolder[] = [];
    for (const blocked of blockedFolders) {
      const retryDue = !blocked.nextRetryAt || Date.parse(blocked.nextRetryAt) <= nowMs;
      if (retryDue) {
        pendingFolders.push({
          folderId: blocked.folderId,
          pageToken: null,
          retryCount: blocked.retryCount,
          lastError: blocked.errorMessage,
        });
      } else {
        remainingBlocked.push(blocked);
      }
    }
    blockedFolders = remainingBlocked;

    let foldersScannedThisExecution = 0;
    let discoveredCount = 0;
    let deferredCount = 0;

    let pendingDiscoveries: MonitoredSourceDiscoveryRecord[] = [];
    let pendingShortcuts: MonitoredSourceShortcutRecord[] = [];

    const flushBatch = async () => {
      if (pendingDiscoveries.length > 0) {
        await this.persistence.upsertDiscoveryBatch(pendingDiscoveries, {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: dispatch.fencingToken,
        });
        pendingDiscoveries = [];
      }
      if (pendingShortcuts.length > 0 && typeof this.persistence.upsertShortcutRelationships === 'function') {
        await this.persistence.upsertShortcutRelationships(pendingShortcuts, {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: dispatch.fencingToken,
          allowReactivation: true,
          observedAt: nowIso,
        });
        pendingShortcuts = [];
      }
    };

    while (pendingFolders.length > 0) {
      if (foldersScannedThisExecution >= this.maxInventoryFolders) {
        await flushBatch();
        source.inventoryCheckpoint = {
          rootFolderId,
          baselineStartPageToken,
          pendingFolders,
          blockedFolders,
          visitedFolderIds: Array.from(visitedFolders),
          foldersScannedTotal,
          status: 'in_progress',
          updatedAt: nowIso,
          version: (checkpoint?.version || 0) + 1,
        };
        source.folderHierarchy = folderHierarchy;
        source.descendantFolderIds = Array.from(monitoredFolderSet).filter((id) => id !== source.folderId);
        source.shortcutTargetIds = Array.from(monitoredShortcutTargetSet);
        source.updatedAt = nowIso;
        source.version = (source.version || 1) + 1;
        await this.persistence.saveSource(source);

        return {
          completed: false,
          baselineStartPageToken,
          discovered: discoveredCount,
          deferred: deferredCount,
          folders: foldersScannedThisExecution,
          nextSyncAt: nowIso,
        };
      }

      const currentPending = pendingFolders[0];
      const currentFolderId = currentPending.folderId;
      let pageToken: string | undefined = currentPending.pageToken || undefined;

      let folderDone = false;
      while (!folderDone) {
        let page: ProviderFilesPage;
        try {
          page = await client.listFiles(authContext, {
            folderId: currentFolderId,
            pageToken,
            pageSize: this.pageSize,
          });
          // Successful listing: ensure folder is in monitoredFolderSet and unblocked
          monitoredFolderSet.add(currentFolderId);
          blockedFolders = blockedFolders.filter((b) => b.folderId !== currentFolderId);
        } catch (listErr: any) {
          const retries = (currentPending.retryCount || 0) + 1;
          currentPending.retryCount = retries;
          currentPending.lastError = listErr?.message || String(listErr);

          const errCode = (listErr instanceof MonitoredSourceProviderError ? listErr.code : listErr?.code) as string | undefined;
          const isNotFound = errCode === 'NOT_FOUND';
          const isUnauthorized = errCode === 'AUTHORIZATION_FAILED';
          const isTerminal = isNotFound || isUnauthorized || retries >= 3;

          if (isTerminal) {
            // DEF-C5B5-09: Do NOT silently drop the folder!
            // Retain it in blockedFolders with exponential backoff so cursor is not prematurely advanced.
            const backoffMs = Math.min(300_000 * Math.pow(2, Math.max(0, retries - 1)), 3_600_000);
            const nextRetryAt = new Date(nowMs + backoffMs).toISOString();
            const reason = isNotFound ? 'NOT_FOUND' : isUnauthorized ? 'AUTHORIZATION_FAILED' : 'RETRY_LIMIT_EXCEEDED';
            const errorMsg = listErr?.message || String(listErr);

            const existingIdx = blockedFolders.findIndex((b) => b.folderId === currentFolderId);
            if (existingIdx >= 0) {
              blockedFolders[existingIdx] = {
                ...blockedFolders[existingIdx],
                reason,
                errorMessage: errorMsg,
                retryCount: retries,
                lastFailedAt: nowIso,
                nextRetryAt,
              };
            } else {
              blockedFolders.push({
                folderId: currentFolderId,
                reason,
                errorMessage: errorMsg,
                retryCount: retries,
                firstFailedAt: nowIso,
                lastFailedAt: nowIso,
                nextRetryAt,
              });
            }

            pendingFolders.shift();
            monitoredFolderSet.delete(currentFolderId);
            foldersScannedThisExecution += 1;
            foldersScannedTotal += 1;
            folderDone = true;
            break;
          }

          throw listErr;
        }

        for (const item of page.files) {
          if (item.trashed) continue;

          // If item is a folder, enqueue for recursive descent and record hierarchy
          if (item.mimeType === 'application/vnd.google-apps.folder') {
            folderHierarchy[item.id] = Array.from(
              new Set([...(folderHierarchy[item.id] || []), currentFolderId])
            );
            if (!visitedFolders.has(item.id)) {
              visitedFolders.add(item.id);
              monitoredFolderSet.add(item.id);
              pendingFolders.push({
                folderId: item.id,
                pageToken: null,
                retryCount: 0,
              });
            }
            continue;
          }

          // If item is a shortcut
          if (item.mimeType === 'application/vnd.google-apps.shortcut') {
            const targetMime = item.shortcutDetails?.targetMimeType;
            const targetId = item.shortcutDetails?.targetId;

            // Shortcut to a folder (with cycle prevention via visitedFolders)
            if (targetMime === 'application/vnd.google-apps.folder') {
              if (targetId) {
                folderHierarchy[targetId] = Array.from(
                  new Set([...(folderHierarchy[targetId] || []), currentFolderId])
                );
                pendingShortcuts.push({
                  id: encodeShortcutDocId(source.id, item.id),
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  shortcutId: item.id,
                  targetId,
                  targetMimeType: targetMime,
                  parentFolderIds: [currentFolderId],
                  status: 'active',
                  createdAt: nowIso,
                  updatedAt: nowIso,
                });
                if (!visitedFolders.has(targetId)) {
                  visitedFolders.add(targetId);
                  monitoredFolderSet.add(targetId);
                  pendingFolders.push({
                    folderId: targetId,
                    pageToken: null,
                    retryCount: 0,
                  });
                }
              }
              continue;
            }

            // Broken shortcut without targetId
            if (!targetId) {
              const revision = item.revisionId || item.modifiedTime || 'rev_1';
              const discoveryId = encodeDiscoveryDocId(source.id, item.id, revision);
              pendingDiscoveries.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: item.id,
                providerRevision: revision,
                parentFolderIds: [currentFolderId],
                fileName: item.name,
                mimeType: item.mimeType,
                fileSize: 0,
                providerModifiedAt: item.modifiedTime,
                status: 'unsupported',
                lastError: 'Shortcut target is missing or invalid.',
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
              if (pendingDiscoveries.length >= MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
                await flushBatch();
              }
              continue;
            }

            // Resolve target metadata for audio shortcut
            let targetFile: ProviderFileMetadata | null = null;
            try {
              targetFile = await client.getFileMetadata(authContext, targetId);
            } catch (fetchErr: any) {
              if (
                fetchErr instanceof MonitoredSourceProviderError &&
                (fetchErr.code === 'NOT_FOUND' || fetchErr.code === 'AUTHORIZATION_FAILED')
              ) {
                targetFile = null;
              } else {
                throw fetchErr;
              }
            }

            if (!targetFile || targetFile.trashed) {
              const revision = item.revisionId || item.modifiedTime || 'rev_1';
              const discoveryId = encodeDiscoveryDocId(source.id, targetId, revision);
              pendingDiscoveries.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: targetId,
                providerRevision: revision,
                fileName: item.name,
                mimeType: targetMime || 'application/octet-stream',
                fileSize: 0,
                providerModifiedAt: item.modifiedTime,
                status: 'unsupported',
                lastError: !targetFile
                  ? 'Shortcut target resource not found or inaccessible.'
                  : 'Shortcut target resource is in trash.',
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
              if (pendingDiscoveries.length >= MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
                await flushBatch();
              }
              continue;
            }

            // Check audio eligibility of target
            const eligibility = client.isAudioEligible(targetFile);
            if (!eligibility.eligible) {
              if (!targetFile.mimeType.startsWith('application/vnd.google-apps.')) {
                const revision = targetFile.revisionId || targetFile.md5Checksum || targetFile.modifiedTime || 'rev_1';
                const discoveryId = encodeDiscoveryDocId(source.id, targetFile.id, revision);
                pendingDiscoveries.push({
                  id: discoveryId,
                  sourceId: source.id,
                  organizationId: source.organizationId,
                  userId: source.userId,
                  providerArtifactId: targetFile.id,
                  providerRevision: revision,
                  fileName: item.name || targetFile.name,
                  mimeType: targetFile.mimeType || 'application/octet-stream',
                  fileSize: targetFile.size,
                  providerModifiedAt: targetFile.modifiedTime,
                  status: 'unsupported',
                  lastError: eligibility.reason,
                  discoveredAt: nowIso,
                  updatedAt: nowIso,
                });
                if (pendingDiscoveries.length >= MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
                  await flushBatch();
                }
              }
              continue;
            }

            // Eligible audio target
            monitoredShortcutTargetSet.add(targetFile.id);
            pendingShortcuts.push({
              id: encodeShortcutDocId(source.id, item.id),
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              shortcutId: item.id,
              targetId: targetFile.id,
              targetMimeType: targetFile.mimeType,
              parentFolderIds: [currentFolderId],
              status: 'active',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            const modifiedMs = Date.parse(targetFile.modifiedTime);
            const isStable = Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;
            const status: MonitoredSourceDiscoveryStatus = isStable ? 'discovered' : 'deferred';

            if (isStable) discoveredCount += 1;
            else deferredCount += 1;

            const revision = targetFile.revisionId || targetFile.md5Checksum || targetFile.modifiedTime || 'rev_1';
            const discoveryId = await this.resolveAppearanceDiscoveryId(source.id, targetFile.id, revision);

            pendingDiscoveries.push({
              id: discoveryId,
              sourceId: source.id,
              organizationId: source.organizationId,
              userId: source.userId,
              providerArtifactId: targetFile.id,
              providerRevision: revision,
              parentFolderIds: [currentFolderId],
              fileName: item.name || targetFile.name,
              mimeType: normalizeAudioMimeType(targetFile.mimeType),
              fileSize: targetFile.size,
              providerModifiedAt: targetFile.modifiedTime,
              status,
              discoveredAt: nowIso,
              updatedAt: nowIso,
            });

            if (pendingDiscoveries.length >= MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
              await flushBatch();
            }
            continue;
          }

          // Evaluate audio eligibility
          const eligibility = client.isAudioEligible(item);
          if (!eligibility.eligible) {
            if (!item.mimeType.startsWith('application/vnd.google-apps.')) {
              const revision = item.revisionId || item.md5Checksum || item.modifiedTime || 'rev_1';
              const discoveryId = await this.resolveAppearanceDiscoveryId(source.id, item.id, revision);
              pendingDiscoveries.push({
                id: discoveryId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: item.id,
                providerRevision: revision,
                parentFolderIds: [currentFolderId],
                fileName: item.name,
                mimeType: item.mimeType || 'application/octet-stream',
                fileSize: item.size,
                providerModifiedAt: item.modifiedTime,
                status: 'unsupported',
                lastError: eligibility.reason,
                discoveredAt: nowIso,
                updatedAt: nowIso,
              });
              if (pendingDiscoveries.length >= MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
                await flushBatch();
              }
            }
            continue;
          }

          // Evaluate 60s stability window
          const modifiedMs = Date.parse(item.modifiedTime);
          const isStable = Number.isFinite(modifiedMs) && nowMs - modifiedMs >= this.stabilityWindowMs;
          const status: MonitoredSourceDiscoveryStatus = isStable ? 'discovered' : 'deferred';

          if (isStable) discoveredCount += 1;
          else deferredCount += 1;

          const revision = item.revisionId || item.md5Checksum || item.modifiedTime || 'rev_1';
          const discoveryId = await this.resolveAppearanceDiscoveryId(source.id, item.id, revision);

          pendingDiscoveries.push({
            id: discoveryId,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            providerArtifactId: item.id,
            providerRevision: revision,
            parentFolderIds: [currentFolderId],
            fileName: item.name,
            mimeType: normalizeAudioMimeType(item.mimeType),
            fileSize: item.size,
            providerModifiedAt: item.modifiedTime,
            status,
            discoveredAt: nowIso,
            updatedAt: nowIso,
          });

          if (pendingDiscoveries.length >= MAX_DISCOVERY_BATCH_UPSERT_CHUNK) {
            await flushBatch();
          }
        }

        if (page.nextPageToken && page.nextPageToken !== pageToken) {
          pageToken = page.nextPageToken;
          currentPending.pageToken = pageToken;
        } else {
          pendingFolders.shift();
          foldersScannedThisExecution += 1;
          foldersScannedTotal += 1;
          folderDone = true;
        }
      }
    }

    // Flush any remaining batch
    await flushBatch();

    // DEF-C5B5-09: Check if any folders are blocked
    if (blockedFolders.length > 0) {
      // Incomplete inventory due to inaccessible folders!
      // Do NOT advance source.syncCursor!
      source.inventoryCheckpoint = {
        rootFolderId,
        baselineStartPageToken,
        pendingFolders: [],
        blockedFolders,
        visitedFolderIds: Array.from(visitedFolders),
        foldersScannedTotal,
        status: 'in_progress',
        updatedAt: nowIso,
        version: (checkpoint?.version || 0) + 1,
      };

      const firstBlocked = blockedFolders[0];
      source.errorMessage = `Inventory incomplete: ${blockedFolders.length} folder(s) inaccessible (${blockedFolders.map((b) => b.folderId).join(', ')}). ${firstBlocked.reason}: ${firstBlocked.errorMessage}`;
      source.folderHierarchy = folderHierarchy;
      source.descendantFolderIds = Array.from(monitoredFolderSet).filter((id) => id !== source.folderId);
      source.shortcutTargetIds = Array.from(monitoredShortcutTargetSet);
      source.updatedAt = nowIso;
      source.version = (source.version || 1) + 1;
      await this.persistence.saveSource(source);

      // Earliest next retry
      let earliestNextRetryAt: string | undefined = undefined;
      let earliestMs = Infinity;
      for (const b of blockedFolders) {
        if (b.nextRetryAt) {
          const t = Date.parse(b.nextRetryAt);
          if (t < earliestMs) {
            earliestMs = t;
            earliestNextRetryAt = b.nextRetryAt;
          }
        }
      }
      if (!earliestNextRetryAt) {
        earliestNextRetryAt = new Date(nowMs + 300_000).toISOString();
      }

      return {
        completed: false,
        baselineStartPageToken,
        discovered: discoveredCount,
        deferred: deferredCount,
        folders: foldersScannedThisExecution,
        nextSyncAt: earliestNextRetryAt,
      };
    }

    // Clear checkpoint and set cursor since inventory completed fully
    source.inventoryCheckpoint = null;
    source.syncCursor = baselineStartPageToken;
    source.errorMessage = null;
    source.folderHierarchy = folderHierarchy;
    source.descendantFolderIds = Array.from(monitoredFolderSet).filter((id) => id !== source.folderId);
    source.shortcutTargetIds = Array.from(monitoredShortcutTargetSet);
    source.lastSyncAt = nowIso;
    source.updatedAt = nowIso;
    source.version = (source.version || 1) + 1;
    await this.persistence.saveSource(source);

    return {
      completed: true,
      baselineStartPageToken,
      discovered: discoveredCount,
      deferred: deferredCount,
      folders: foldersScannedThisExecution,
    };
  }
}

// ============================================================================
// Production Dependency Injection Factory
// ============================================================================

export interface ResolveGoogleDriveSyncWorkerRunnerDeps {
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  tokenProvider?: MonitoredSourceTokenProvider;
  clientFactory?: (source: MonitoredSourceRecord) => Promise<MonitoredSourceProviderClient>;
  stabilityWindowMs?: number;
  bridge?: MonitoredSourceIngestionBridge | null;
  maxInventoryFolders?: number;
}

export interface ResolveGoogleDriveSyncWorkerRunnerResult {
  configured: boolean;
  runner: GoogleDriveSyncWorkerRunner | null;
  status: 'configured' | 'missing_token_provider';
  reason?: string;
}

export function resolveGoogleDriveSyncWorkerRunner(
  deps: ResolveGoogleDriveSyncWorkerRunnerDeps
): ResolveGoogleDriveSyncWorkerRunnerResult {
  if (deps.clientFactory) {
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence: deps.persistence,
      clientFactory: deps.clientFactory,
      stabilityWindowMs: deps.stabilityWindowMs,
      bridge: deps.bridge,
      maxInventoryFolders: deps.maxInventoryFolders,
    });
    return { configured: true, runner, status: 'configured' };
  }

  if (deps.tokenProvider) {
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: deps.tokenProvider,
    });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence: deps.persistence,
      clientFactory: async () => adapter,
      stabilityWindowMs: deps.stabilityWindowMs,
      bridge: deps.bridge,
      maxInventoryFolders: deps.maxInventoryFolders,
    });
    return { configured: true, runner, status: 'configured' };
  }

  return {
    configured: false,
    runner: null,
    status: 'missing_token_provider',
    reason:
      'Google Drive token provider is not configured. Production synchronization requires an authorized credential broker.',
  };
}
