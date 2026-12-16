import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { TagStoreState } from './types.ts'

/** Invalidate cached deleted IDs (all workspaces, or a single workspace/collection scope). */
export function invalidateDeletedCache(state: TagStoreState, workspaceId?: string, collection?: string) {
  const ws = workspaceId?.trim() ?? ''
  if (!ws) {
    state.deletedRev += 1
    state.deletedIdsCache.clear()
    return
  }
  const prefix = collection ? `${ws}\0${collection}` : `${ws}\0`
  for (const key of state.deletedIdsCache.keys()) {
    if (collection ? key === prefix : key.startsWith(prefix)) {
      state.deletedIdsCache.delete(key)
    }
  }
}

export async function deletedIdsAsync(state: TagStoreState, collection: string): Promise<Set<string>> {
  const wsScope = currentRequestWorkspaceId().trim()
  const cacheKey = `${wsScope}\0${collection}`
  const hit = state.deletedIdsCache.get(cacheKey)
  if (hit && hit.rev === state.deletedRev) return hit.ids

  const curDriver = state.ensureDriver()
  let ids: Set<string>
  if (!curDriver.isDistributed && wsScope) {
    // Desktop sharded SQLite: workspace shard overrides legacy base SQLite.
    // Any record explicitly live in the shard (`deleted_at IS NULL`) overrides a stale
    // soft-delete marker in the base file so restored records never stay hidden.
    const { deleted, explicitlyLive } = await state.metaStore.deletedStateAsync(collection, curDriver)
    ids = deleted
    const baseDriver = state.driverFor('')
    if (baseDriver && baseDriver !== curDriver) {
      try {
        const baseDeleted = await state.metaStore.deletedIdsAsync(collection, baseDriver)
        for (const id of baseDeleted) {
          if (!explicitlyLive.has(id)) ids.add(id)
        }
      } catch {
        /* ignore unreadable legacy base SQLite file */
      }
    }
  } else {
    // Cloud PostgreSQL 16 (and unsharded desktop SQLite): strictly query the active
    // workspace driver only — never touch `public` schema in PostgreSQL multi-tenant mode.
    ids = await state.metaStore.deletedIdsAsync(collection, curDriver)
  }

  state.deletedIdsCache.set(cacheKey, { rev: state.deletedRev, ids })
  return ids
}

export async function isDeletedAsync(state: TagStoreState, collection: string, recordId: string): Promise<boolean> {
  const key = `${collection}\0${recordId}`
  const asyncFrame = state.asyncPrefetchAls.getStore()
  if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
    const meta = asyncFrame.meta.get(key)
    return Boolean(meta?.deletedAt && meta.deletedAt > 0)
  }
  const deleted = await deletedIdsAsync(state, collection)
  return deleted.has(recordId)
}

export async function markDeletedAsync(
  state: TagStoreState,
  collection: string,
  recordId: string,
  at = Date.now(),
): Promise<void> {
  await state.metaStore.markDeletedAsync(collection, recordId, at)
  state.deletedRev += 1
  state.deletedIdsCache.clear()
  state.invalidateStatsCache()
  state.invalidatePrefetchKey(collection, recordId, 'meta')
  state.onDeletedChange?.({ workspaceId: currentRequestWorkspaceId().trim(), collection })
}

export async function restoreDeletedAsync(
  state: TagStoreState,
  collection: string,
  recordId: string,
): Promise<void> {
  const curDriver = state.ensureDriver()
  await state.metaStore.restoreDeletedAsync(collection, recordId, curDriver)
  const wsScope = currentRequestWorkspaceId().trim()
  if (!curDriver.isDistributed && wsScope) {
    const baseDriver = state.driverFor('')
    if (baseDriver && baseDriver !== curDriver) {
      try {
        await state.metaStore.restoreDeletedAsync(collection, recordId, baseDriver)
      } catch {
        /* ignore unreadable/absent legacy base SQLite file */
      }
    }
  }
  state.deletedRev += 1
  state.deletedIdsCache.clear()
  state.invalidateStatsCache()
  state.invalidatePrefetchKey(collection, recordId, 'meta')
  state.onDeletedChange?.({ workspaceId: wsScope, collection })
}
