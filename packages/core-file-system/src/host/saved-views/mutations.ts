import { randomUUID } from 'node:crypto'
import { findReservedAgentBuiltinTemplateIds, type CollectionInfo, type DbRecord } from '@biu/type-file-system'
import { defaultSeedViewsForCollection, type TableRef } from '../../catalog-views.ts'
import { normalizePageSize, type SavedViewFieldPatch } from '../../shared/saved-view.ts'
import {
  AGENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../../paths.ts'
import { applyViewPatch, diffChangedFieldKeys, mergeFieldPatch } from './patch.ts'
import {
  assertCanModifyView,
  assertCanRemoveView,
  assertWorkspaceViewRemains,
  canAccountSeeView,
  resolveInitialPolicy,
} from './policy.ts'
import { asRecord } from './projection.ts'
import {
  PATCH_META_KEYS,
  bucketKey,
  parseViewRowId,
  tableLabelOf,
  tablePathOf,
  uniqueViewName,
  type InitialViewPolicy,
  type PolicyViewGuard,
  type StoredView,
} from './types.ts'

export type SavedViewsMutationContext = {
  byPath: Map<string, StoredView[]>
  getPolicyGuard(): PolicyViewGuard | undefined
  persistDelta(collectionPath: string, upserted: StoredView[], removedKeys: string[], workspaceId: string): void
  workspacePaths(workspaceId: string): string[]
  ensureSeedViews(collectionPath: string, table?: TableRef, workspaceId?: string): StoredView[]
  clientViewsFor(collectionPath: string, accountId?: string, workspaceId?: string): StoredView[]
}

/**
 * 集合首次初始化时幂等写入默认种子视图（写库即普通视图，后续可自由改名、修改权限、锁定或删除）。
 * 只要该集合在当前工作区下已有至少 1 条持久化视图，即不再重复 seed。
 */
export function ensureSeedViewsOp(
  ctx: SavedViewsMutationContext,
  collectionPath: string,
  table: TableRef | undefined,
  workspaceId: string,
): StoredView[] {
  const path = normalizeCollectionPath(collectionPath)
  if (!path || path === '/' || path === VIEWS_COLLECTION_PATH) return []
  const key = bucketKey(workspaceId, path)
  const existing = ctx.byPath.get(key)
  if (existing && existing.length > 0) return existing
  const seeds = defaultSeedViewsForCollection(
    table ?? { path, label: path.replace(/^\//, '') },
  )
  if (!seeds.length) return existing ?? []
  const now = Date.now()
  const policyGuard = ctx.getPolicyGuard()
  const ownerId = policyGuard?.workspaceOwner?.(workspaceId)?.trim() || ''
  const created: StoredView[] = seeds.map((spec) => ({
    ...spec.view,
    locked: Boolean(spec.view.locked),
    revision: 1,
    createdAt: now,
    updatedAt: now,
    ...(ownerId ? { createdBy: ownerId } : {}),
  }))
  ctx.persistDelta(path, created, [], workspaceId)
  ctx.byPath.set(key, created)
  for (let i = 0; i < created.length; i++) {
    const view = created[i]!
    const spec = seeds[i]!
    policyGuard?.onCreated?.(workspaceId, path, view, ownerId, {
      accessMode: spec.accessMode,
      memberDefaultRole: spec.memberDefaultRole,
    })
    if (path === WORKSPACE_MEMBERS_COLLECTION_PATH) {
      policyGuard?.onMemberViewChanged?.(workspaceId, view.id)
    }
  }
  return created
}

function assertNoReservedBuiltinTemplates(collectionPath: string, rawPatch: Record<string, unknown>) {
  if (normalizeCollectionPath(collectionPath) !== AGENTS_COLLECTION_PATH) return
  if (!('recordTemplates' in rawPatch) || rawPatch.recordTemplates == null) return
  const reserved = findReservedAgentBuiltinTemplateIds(rawPatch.recordTemplates)
  if (reserved.length > 0) {
    throw new Error(`permission denied: BUILTIN_TEMPLATE_READONLY (${reserved.join(', ')})`)
  }
}

export function replaceViewsOp(
  ctx: SavedViewsMutationContext,
  collectionPath: string,
  views: StoredView[],
  accountId: string,
  workspaceId: string,
) {
  const path = normalizeCollectionPath(collectionPath)
  const key = bucketKey(workspaceId, path)
  const prev = ctx.byPath.get(key) ?? []
  const policyGuard = ctx.getPolicyGuard()
  const isHiddenFromActor = (view: StoredView) => !canAccountSeeView(policyGuard, workspaceId, path, view, accountId)
  const keptForeign = prev.filter(isHiddenFromActor)
  const foreignIds = new Set(keptForeign.map((view) => String(view.id)))
  const prevVisible = prev.filter((view) => !isHiddenFromActor(view))
  const prevById = new Map(prevVisible.map((view) => [String(view.id), view]))

  const now = Date.now()
  const incomingList: StoredView[] = []
  const createdList: Array<{ view: StoredView; policy: InitialViewPolicy }> = []
  for (const raw of views) {
    const id = String(raw.id ?? '').trim()
    if (!id || foreignIds.has(id)) continue
    assertNoReservedBuiltinTemplates(path, raw as unknown as Record<string, unknown>)
    const oldView = prevById.get(id)
    const merged = mergeFieldPatch(oldView, raw as SavedViewFieldPatch & Record<string, unknown>, id, accountId, now)
    const changedFields = oldView ? diffChangedFieldKeys(oldView, merged) : Object.keys(raw)
    assertCanModifyView(policyGuard, workspaceId, path, oldView, merged, changedFields, accountId)
    incomingList.push(merged)
    if (!oldView) {
      createdList.push({
        view: merged,
        policy: resolveInitialPolicy(policyGuard, workspaceId, path, raw as SavedViewFieldPatch & Record<string, unknown>, accountId),
      })
    }
  }

  const incomingIds = new Set(incomingList.map((view) => String(view.id)))
  const removedIds: string[] = []
  for (const oldView of prevVisible) {
    const oldId = String(oldView.id)
    if (!incomingIds.has(oldId)) {
      assertCanRemoveView(policyGuard, workspaceId, path, oldId, accountId, oldView)
      removedIds.push(oldId)
    }
  }

  const mergedAll = [...keptForeign, ...incomingList]
  if (removedIds.length > 0) {
    assertWorkspaceViewRemains(policyGuard, workspaceId, path, prev, mergedAll)
  }
  ctx.persistDelta(path, incomingList, removedIds, workspaceId)
  ctx.byPath.set(key, mergedAll)
  for (const item of createdList) {
    policyGuard?.onCreated?.(workspaceId, path, item.view, item.view.createdBy || accountId, item.policy)
  }
  for (const id of removedIds) policyGuard?.onRemoved?.(workspaceId, path, id)
  if (path === WORKSPACE_MEMBERS_COLLECTION_PATH) {
    for (const view of incomingList) policyGuard?.onMemberViewChanged?.(workspaceId, String(view.id))
    for (const id of removedIds) policyGuard?.onMemberViewChanged?.(workspaceId, id)
  }
}

export function applyViewPatchOp(
  ctx: SavedViewsMutationContext,
  collectionPath: string,
  patch: { upsert?: Array<SavedViewFieldPatch | StoredView>; remove?: string[] },
  accountId: string,
  workspaceId: string,
) {
  const path = normalizeCollectionPath(collectionPath)
  const key = bucketKey(workspaceId, path)
  const prev = ctx.byPath.get(key) ?? []
  const policyGuard = ctx.getPolicyGuard()
  const removed = new Set((patch.remove ?? []).map(String).filter(Boolean))
  const removedIds: string[] = []
  for (const viewId of removed) {
    const prevView = prev.find((view) => String(view.id) === viewId)
    if (!prevView) continue
    assertCanRemoveView(policyGuard, workspaceId, path, viewId, accountId, prevView)
    removedIds.push(viewId)
  }

  const next = prev.filter((view) => !removed.has(String(view.id)))
  const upsertedViews: StoredView[] = []
  const createdEntries: Array<{ view: StoredView; policy: InitialViewPolicy }> = []
  const now = Date.now()

  for (const rawItem of patch.upsert ?? []) {
    const raw = rawItem as SavedViewFieldPatch & Record<string, unknown>
    const id = String(raw?.id ?? '').trim()
    if (!id) continue
    assertNoReservedBuiltinTemplates(path, raw)
    const prevIdx = next.findIndex((view) => String(view.id) === id)
    const prevView = prevIdx >= 0 ? next[prevIdx] : undefined
    const changedFields = Object.keys(raw).filter((k) => !PATCH_META_KEYS.has(k) && raw[k] !== undefined)
    const merged = mergeFieldPatch(prevView, raw, id, accountId, now)
    assertCanModifyView(policyGuard, workspaceId, path, prevView, merged, changedFields, accountId)
    if (prevIdx >= 0) next[prevIdx] = merged
    else next.push(merged)
    upsertedViews.push(merged)
    if (!prevView) {
      createdEntries.push({
        view: merged,
        policy: resolveInitialPolicy(policyGuard, workspaceId, path, raw, accountId),
      })
    }
  }

  if (removedIds.length > 0) {
    assertWorkspaceViewRemains(policyGuard, workspaceId, path, prev, next)
  }

  ctx.persistDelta(path, upsertedViews, removedIds, workspaceId)
  ctx.byPath.set(key, next)
  for (const entry of createdEntries) {
    policyGuard?.onCreated?.(
      workspaceId,
      path,
      entry.view,
      entry.view.createdBy || accountId,
      entry.policy,
    )
  }
  for (const id of removedIds) policyGuard?.onRemoved?.(workspaceId, path, id)
  if (path === WORKSPACE_MEMBERS_COLLECTION_PATH) {
    for (const view of upsertedViews) policyGuard?.onMemberViewChanged?.(workspaceId, String(view.id))
    for (const id of removedIds) policyGuard?.onMemberViewChanged?.(workspaceId, id)
  }
  return {
    upserted: upsertedViews,
    removed: removedIds,
    views: ctx.clientViewsFor(path, accountId, workspaceId),
  }
}

export function createViewRowOp(
  ctx: SavedViewsMutationContext,
  fields: Record<string, unknown>,
  tables: CollectionInfo[],
  accountId: string,
  workspaceId: string,
): DbRecord {
  const tablePath = tablePathOf(fields)
  if (!tablePath || tablePath === '/' || tablePath === VIEWS_COLLECTION_PATH) throw new Error('tablePath required')
  if (
    tablePath !== DATA_COLLECTION_PATH &&
    !tables.some((item) => normalizeCollectionPath(item.path) === tablePath)
  ) {
    throw new Error(`unknown collection: ${tablePath}`)
  }
  const table = tables.find((item) => normalizeCollectionPath(item.path) === tablePath)
  const label = table?.view?.title ?? table?.label ?? tablePath
  const id = String(fields.viewId ?? '').trim() || randomUUID()
  const key = bucketKey(workspaceId, tablePath)
  const views = ctx.byPath.get(key) ?? []
  if (views.some((view) => view.id === id)) throw new Error(`view exists: ${id}`)
  const name = uniqueViewName(String(fields.title ?? fields.name ?? '新视图').trim() || '新视图', views)
  const now = Date.now()
  const base: StoredView = {
    id,
    name,
    mode: 'table',
    locked: Boolean(fields.locked),
    revision: 1,
    query: '',
    groupBy: '',
    columns: [],
    filters: {},
    sortField: 'id',
    sortDir: 'asc',
    sorts: [{ id: 's:id', field: 'id', dir: 'asc' }],
    tree: false,
    wrap: false,
    truncate: true,
    rowNumbers: false,
    freezeTitle: false,
    pageSize: normalizePageSize(fields.pageSize),
    columnWidths: {},
    rank: views.length,
    createdAt: now,
    updatedAt: now,
    ...(accountId ? { createdBy: accountId } : {}),
  }
  const view = applyViewPatch(base, {
    ...fields,
    title: name,
    filters: fields.filters ?? {},
    sorts: fields.sorts,
    sortField: typeof fields.sortField === 'string' && fields.sortField.trim() ? fields.sortField : 'id',
  })
  assertNoReservedBuiltinTemplates(tablePath, fields)
  view.revision = 1
  const policyGuard = ctx.getPolicyGuard()
  assertCanModifyView(policyGuard, workspaceId, tablePath, undefined, view, Object.keys(fields), accountId)
  const policy = resolveInitialPolicy(policyGuard, workspaceId, tablePath, fields as SavedViewFieldPatch & Record<string, unknown>, accountId)
  ctx.persistDelta(tablePath, [view], [], workspaceId)
  ctx.byPath.set(key, [...views, view])
  policyGuard?.onCreated?.(workspaceId, tablePath, view, accountId, policy)
  if (tablePath === WORKSPACE_MEMBERS_COLLECTION_PATH) {
    policyGuard?.onMemberViewChanged?.(workspaceId, view.id)
  }
  return asRecord(tablePath, label, view, table?.view?.icon)
}

export function removeViewRowOp(
  ctx: SavedViewsMutationContext,
  id: string,
  accountId: string,
  tables: CollectionInfo[],
  workspaceId: string,
): boolean {
  const { tablePath, viewId } = parseViewRowId(id)
  const candidates = tablePath
    ? [tablePath]
    : [...ctx.workspacePaths(workspaceId), ...tables.map((table) => normalizeCollectionPath(table.path))]
  const policyGuard = ctx.getPolicyGuard()
  for (const path of candidates) {
    if (!path) continue
    const key = bucketKey(workspaceId, path)
    const views = ctx.byPath.get(key) ?? []
    const hit = views.find((item) => String(item.id) === viewId)
    if (!hit) continue
    assertCanRemoveView(policyGuard, workspaceId, path, viewId, accountId, hit)
    const remaining = views.filter((view) => view !== hit)
    assertWorkspaceViewRemains(policyGuard, workspaceId, path, views, remaining)
    ctx.persistDelta(path, [], [viewId], workspaceId)
    ctx.byPath.set(key, remaining)
    policyGuard?.onRemoved?.(workspaceId, path, viewId)
    if (path === WORKSPACE_MEMBERS_COLLECTION_PATH) {
      policyGuard?.onMemberViewChanged?.(workspaceId, viewId)
    }
    return true
  }
  throw new Error(`unknown view: ${id}`)
}

export function writeViewRowOp(
  ctx: SavedViewsMutationContext,
  id: string,
  patch: Record<string, unknown>,
  accountId: string,
  tables: CollectionInfo[],
  workspaceId: string,
): DbRecord {
  const { tablePath, viewId } = parseViewRowId(id)
  const wsPaths = ctx.workspacePaths(workspaceId)
  const tablePaths = tables.map((table) => normalizeCollectionPath(table.path))
  const candidates = [...new Set(tablePath ? [tablePath, ...wsPaths, ...tablePaths] : [...wsPaths, ...tablePaths])].filter(Boolean)
  const policyGuard = ctx.getPolicyGuard()
  for (const path of candidates) {
    const key = bucketKey(workspaceId, path)
    const table = tables.find((item) => normalizeCollectionPath(item.path) === path)
    const views = ctx.byPath.get(key) ?? (table ? ctx.ensureSeedViews(path, table, workspaceId) : [])
    const idx = views.findIndex((item) => String(item.id) === viewId)
    if (idx < 0) continue
    const cur = views[idx]!
    assertNoReservedBuiltinTemplates(path, patch)
    const next = applyViewPatch(cur, patch)
    const changedFields = Object.keys(patch).filter((k) => !PATCH_META_KEYS.has(k) && patch[k] !== undefined)
    assertCanModifyView(policyGuard, workspaceId, path, cur, next, changedFields, accountId)
    const nextViews = views.slice()
    nextViews[idx] = next
    ctx.persistDelta(path, [next], [], workspaceId)
    ctx.byPath.set(key, nextViews)
    if (path === WORKSPACE_MEMBERS_COLLECTION_PATH) {
      policyGuard?.onMemberViewChanged?.(workspaceId, next.id)
    }
    return asRecord(path, tableLabelOf(table, path), next, table?.view?.icon)
  }
  throw new Error(`unknown view: ${id}`)
}
