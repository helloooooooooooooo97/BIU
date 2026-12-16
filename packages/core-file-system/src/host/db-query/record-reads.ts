import { currentAccountId } from '@biu/host-runtime/data-paths'
import { normalizeCollectionPath } from '../../paths.ts'
import type { SharedViewDef } from '../../share-view-match.ts'
import { collectionCaps, splitPath, withoutContent } from '../db-query-helpers.ts'
import type { DatabaseQueryHost, ViewFilterResult } from './types.ts'

export async function statPathAsync(host: DatabaseQueryHost, path: string) {
  const parts = splitPath(path)
  if (parts.length === 0) {
    return {
      kind: 'root' as const,
      path: '/',
      collections: host.collectionsList().map((item) => host.publishCollection(item)),
    }
  }
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  const caps = collectionCaps(spec)
  if (parts.length === 1) {
    return {
      kind: 'collection' as const,
      path: spec.path,
      id: spec.id,
      label: spec.label ?? spec.id,
      view: spec.view ?? null,
      schema: host.schemaForCurrentAsync
        ? await host.schemaForCurrentAsync(spec)
        : host.schemaForCurrent(spec),
      caps,
    }
  }
  if (parts.length === 2) {
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    await host.tags.deletedIdsAsync(spec.path)
    if (host.shares?.hasSqlDriver()) {
      await host.shares.listRecordsAsync(spec.path)
    }
    await host.assertLiveRecordAsync(spec, record.id, 'resource:read', record)
    const value = await host.tags.withPrefetchedOverlaysAsync(
      [{ collection: spec.path, recordId: record.id }],
      { tags: true, meta: true, banners: true, warmList: true },
      async () => {
        const dec = await host.decorateRecordAsync(spec, record)
        return withoutContent(spec, host.withBanner(spec, dec))
      },
    )
    return {
      kind: 'record' as const,
      path: `${spec.path}/${record.id}`,
      id: spec.id,
      label: spec.label ?? spec.id,
      schema: host.schemaForCurrentAsync
        ? await host.schemaForCurrentAsync(spec)
        : host.schemaForCurrent(spec),
      caps,
      value,
    }
  }
  throw new Error(`path too deep: ${normalizeCollectionPath(path)}`)
}

export async function readRecordPathAsync<TStat, TList>(
  host: DatabaseQueryHost,
  path: string,
  statRoot: () => Promise<TStat>,
  listCollection: (colPath: string) => Promise<TList>,
) {
  const parts = splitPath(path)
  if (parts.length === 0) return statRoot()
  if (parts.length === 1) return listCollection(`/${parts[0]}`)
  if (parts.length !== 2) throw new Error(`cannot read: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  const record = await spec.get(parts[1]!)
  if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
  await host.tags.deletedIdsAsync(spec.path)
  if (host.shares?.hasSqlDriver()) {
    await host.shares.listRecordsAsync(spec.path)
  }
  await host.assertLiveRecordAsync(spec, record.id, 'resource:read', record)
  const decorated = await host.tags.withPrefetchedOverlaysAsync(
    [{ collection: spec.path, recordId: record.id }],
    { tags: true, meta: true, banners: true, warmList: true },
    async () => {
      const dec = await host.decorateRecordAsync(spec, record)
      return withoutContent(spec, host.withBanner(spec, dec))
    },
  )
  return {
    kind: 'record' as const,
    path: `${spec.path}/${record.id}`,
    schema: host.schemaForCurrentAsync
      ? await host.schemaForCurrentAsync(spec)
      : host.schemaForCurrent(spec),
    value: decorated,
  }
}

export async function collectTagRecordsAsync(host: DatabaseQueryHost, id: string) {
  const found = await host.tags.collectAsync(id)
  const labels = new Map(host.collectionsList().map((spec) => [spec.path, spec.label ?? spec.id]))
  if (!found.items.length) return { tag: found.tag, items: [] }
  const byCol = new Map<string, string[]>()
  for (const item of found.items) {
    const list = byCol.get(item.collection) ?? []
    list.push(item.id)
    byCol.set(item.collection, list)
  }
  const allowedKeys = new Set<string>()
  const auth = host.authorization()
  const actor = auth ? await auth.currentActorAsync() : null
  for (const [col, ids] of byCol) {
    const deleted = await host.tags.deletedIdsAsync(col)
    const liveIds = deleted.size ? ids.filter((recId) => !deleted.has(recId)) : ids
    if (!liveIds.length) continue
    if (auth && actor) {
      await auth.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
    }
    try {
      const visible = await host.visibleRecordsAsync(col, liveIds.map((recId) => ({ id: recId })))
      for (const row of visible) {
        allowedKeys.add(`${col}\0${String(row.id ?? '')}`)
      }
    } finally {
      if (auth && actor) auth.releaseCollection(actor.workspaceId, col, actor.accountId)
    }
  }
  return {
    tag: found.tag,
    items: found.items
      .filter((item) => allowedKeys.has(`${item.collection}\0${item.id}`))
      .map((item) => ({
        ...item,
        collectionLabel: labels.get(item.collection) ?? item.collection,
      })),
  }
}

export function resolveViewFilter(
  host: DatabaseQueryHost,
  collectionPath: string,
  viewId: string,
): ViewFilterResult {
  const colPath = normalizeCollectionPath(collectionPath)
  const rawId = viewId.trim()
  if (!rawId) throw new Error('view_id must be a non-empty string')
  const spec = host.collection(colPath)
  host.getSavedViews()?.ensureSeedViews(
    colPath,
    spec ? { path: colPath, label: spec.label, view: spec.view } : { path: colPath },
  )
  const saved = (host.getViewCatalog()?.viewsFor(colPath, currentAccountId()) ?? []) as Array<
    SharedViewDef & { query?: string; sortField?: string; sortDir?: 'asc' | 'desc' }
  >
  const hit = saved.find((item) => item.id === rawId || (item.name && item.name === rawId))
  if (!hit) {
    const choices = saved.map((item) => `${item.id}${item.name ? `(${item.name})` : ''}`).join(', ')
    throw new Error(`unknown view: ${rawId} in ${colPath}${choices ? ` (available: ${choices})` : ''}`)
  }
  const filter: Record<string, unknown> = {
    ...(hit.filters && typeof hit.filters === 'object' ? hit.filters : {}),
    ...(hit.filterTree ? { $tree: hit.filterTree } : {}),
  }
  return {
    viewId: hit.id,
    viewName: hit.name ?? hit.id,
    filter,
    ...(typeof hit.query === 'string' && hit.query ? { q: hit.query } : {}),
    ...(typeof hit.sortField === 'string' && hit.sortField ? { sortField: hit.sortField } : {}),
    ...(hit.sortDir === 'desc' || hit.sortDir === 'asc' ? { sortDir: hit.sortDir } : {}),
  }
}

export async function resolveViewFilterAsync(
  host: DatabaseQueryHost,
  collectionPath: string,
  viewId: string,
): Promise<ViewFilterResult> {
  const savedViews = host.getSavedViews()
  if (!savedViews || typeof savedViews.runWithWarmedPolicyAsync !== 'function') {
    return resolveViewFilter(host, collectionPath, viewId)
  }
  return savedViews.runWithWarmedPolicyAsync(currentAccountId(), async () => {
    const resolved = resolveViewFilter(host, collectionPath, viewId)
    if (typeof savedViews.flushAsync === 'function') {
      await savedViews.flushAsync()
    }
    return resolved
  })
}
