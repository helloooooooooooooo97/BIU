import type { CollectionInfo, DbRecord } from '@biu/type-file-system'
import type { TableRef } from '../../catalog-views.ts'
import type { ViewShareScope } from '../../shared/saved-view.ts'
import {
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../../paths.ts'
import { canAccountSeeView } from './policy.ts'
import { asRecord } from './projection.ts'
import {
  bucketKey,
  parseViewRowId,
  viewRecordId,
  type PolicyViewGuard,
  type StoredView,
} from './types.ts'

export type SavedViewsQueryContext = {
  byPath: Map<string, StoredView[]>
  getPolicyGuard(): PolicyViewGuard | undefined
  workspacePaths(workspaceId: string): string[]
  ensureSeedViews(collectionPath: string, table?: TableRef, workspaceId?: string): StoredView[]
}

export function getMemberViewOp(
  ctx: SavedViewsQueryContext,
  workspaceId: string,
  viewId: string,
): StoredView | null {
  const id = viewId.trim()
  if (!id) return null
  const list = ctx.byPath.get(bucketKey(workspaceId, WORKSPACE_MEMBERS_COLLECTION_PATH)) ?? []
  const hit = list.find((v) => String(v.id) === id)
  if (hit) return hit
  if (workspaceId) {
    const globalList = ctx.byPath.get(bucketKey('', WORKSPACE_MEMBERS_COLLECTION_PATH)) ?? []
    return globalList.find((v) => String(v.id) === id) ?? null
  }
  return null
}

export function listMemberViewsOp(
  ctx: SavedViewsQueryContext,
  workspaceId: string,
  accountId: string,
): StoredView[] {
  ctx.ensureSeedViews(
    WORKSPACE_MEMBERS_COLLECTION_PATH,
    { path: WORKSPACE_MEMBERS_COLLECTION_PATH, label: '空间成员' },
    workspaceId,
  )
  const list = ctx.byPath.get(bucketKey(workspaceId, WORKSPACE_MEMBERS_COLLECTION_PATH)) ?? []
  const policyGuard = ctx.getPolicyGuard()
  return list.filter((v) => canAccountSeeView(policyGuard, workspaceId, WORKSPACE_MEMBERS_COLLECTION_PATH, v, accountId))
}

export function viewsForOp(
  ctx: SavedViewsQueryContext,
  collectionPath: string,
  accountId: string,
  workspaceId: string,
): StoredView[] {
  const path = normalizeCollectionPath(collectionPath)
  const views = ctx.byPath.get(bucketKey(workspaceId, path)) ?? []
  const policyGuard = ctx.getPolicyGuard()
  return views.filter((view) => canAccountSeeView(policyGuard, workspaceId, path, view, accountId))
}

export function clientViewsForOp(
  ctx: SavedViewsQueryContext,
  collectionPath: string,
  accountId: string,
  workspaceId: string,
): StoredView[] {
  const path = normalizeCollectionPath(collectionPath)
  const visible = viewsForOp(ctx, path, accountId, workspaceId)
  const policyGuard = ctx.getPolicyGuard()
  const scopes = workspaceId ? policyGuard?.shareScopesFor?.(workspaceId) : undefined
  const externals = workspaceId ? policyGuard?.externalSharedIdsFor?.(workspaceId) : undefined
  return visible.map((view) => {
    const recId = viewRecordId(path, view.id)
    const viewRole = accountId && policyGuard?.viewRoleFor
      ? policyGuard.viewRoleFor(workspaceId, path, view, accountId) ?? undefined
      : undefined
    const shareScope: ViewShareScope | undefined = scopes?.get(recId)
    const hasExternal = externals?.has(recId) || undefined
    return {
      ...view,
      locked: Boolean(view.locked),
      revision: Math.max(1, Number(view.revision) || 1),
      ...(viewRole ? { viewRole } : {}),
      ...(shareScope ? { shareScope } : {}),
      ...(hasExternal ? { hasExternal: true } : {}),
    }
  })
}

export function exportAllViewsOp(
  ctx: SavedViewsQueryContext,
  accountId: string,
  workspaceId: string,
): Record<string, StoredView[]> {
  const out: Record<string, StoredView[]> = {}
  for (const path of ctx.workspacePaths(workspaceId)) {
    const views = viewsForOp(ctx, path, accountId, workspaceId)
    if (views.length) out[path] = views
  }
  return out
}

export function listViewRowsOp(
  ctx: SavedViewsQueryContext,
  tables: CollectionInfo[],
  accountId: string,
  workspaceId: string,
): DbRecord[] {
  const labels = new Map(tables.map((item) => [normalizeCollectionPath(item.path), item.view?.title ?? item.label]))
  const icons = new Map(tables.map((item) => [normalizeCollectionPath(item.path), item.view?.icon]))
  const policyGuard = ctx.getPolicyGuard()
  const scopes = workspaceId ? policyGuard?.shareScopesFor?.(workspaceId) : undefined
  const out: DbRecord[] = []
  const seen = new Set<string>()
  const emit = (path: string, tableName: string, view: StoredView) => {
    const viewRole = accountId && policyGuard?.viewRoleFor
      ? policyGuard.viewRoleFor(workspaceId, path, view, accountId) ?? undefined
      : undefined
    const shareScope = scopes?.get(viewRecordId(path, view.id))
    const rec = asRecord(path, tableName, view, icons.get(path), viewRole, shareScope)
    if (seen.has(rec.id)) return
    seen.add(rec.id)
    out.push(rec)
  }
  for (const table of tables) {
    const path = normalizeCollectionPath(table.path)
    if (!path || path === '/' || path === VIEWS_COLLECTION_PATH) continue
    const label = String(labels.get(path) ?? table.label ?? path)
    for (const view of ctx.ensureSeedViews(path, table, workspaceId)) {
      if (canAccountSeeView(policyGuard, workspaceId, path, view, accountId)) emit(path, label, view)
    }
  }
  for (const path of ctx.workspacePaths(workspaceId)) {
    if (path === VIEWS_COLLECTION_PATH) continue
    if (tables.some((table) => normalizeCollectionPath(table.path) === path)) continue
    for (const view of ctx.byPath.get(bucketKey(workspaceId, path)) ?? []) {
      if (canAccountSeeView(policyGuard, workspaceId, path, view, accountId)) emit(path, labels.get(path) ?? path, view)
    }
  }
  return out.sort((a, b) => String(a.table).localeCompare(String(b.table)) || String(a.title).localeCompare(String(b.title)))
}

export function getViewRowByIdOp(
  ctx: SavedViewsQueryContext,
  id: string,
  tables: CollectionInfo[],
  accountId: string,
  workspaceId: string,
): DbRecord | null {
  const rawId = String(id ?? '')
  if (!rawId) return null
  const { tablePath, viewId } = parseViewRowId(rawId)
  if (!tablePath || tablePath === '/' || tablePath === VIEWS_COLLECTION_PATH || !viewId) return null
  if (viewRecordId(tablePath, viewId) !== rawId) return null
  const table = tables.find((item) => normalizeCollectionPath(item.path) === tablePath)
  const stored = table ? ctx.ensureSeedViews(tablePath, table, workspaceId) : (ctx.byPath.get(bucketKey(workspaceId, tablePath)) ?? [])
  const view = stored.find((item) => viewRecordId(tablePath, item.id) === rawId)
  const policyGuard = ctx.getPolicyGuard()
  if (!view || !canAccountSeeView(policyGuard, workspaceId, tablePath, view, accountId)) return null
  const viewRole = accountId && policyGuard?.viewRoleFor ? policyGuard.viewRoleFor(workspaceId, tablePath, view, accountId) ?? undefined : undefined
  const shareScope = workspaceId ? policyGuard?.shareScopesFor?.(workspaceId)?.get(rawId) : undefined
  return asRecord(tablePath, table ? String(table.view?.title ?? table.label ?? tablePath) : tablePath, view, table?.view?.icon, viewRole, shareScope)
}
