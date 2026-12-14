import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  actionVisibleToUser,
  schemaSearchHaystack,
  withBuiltinFields,
  type CollectionAction,
  type CollectionActionInfo,
  type CollectionFields,
  type CollectionInfo,
  type CollectionListQuery,
  type CollectionSchema,
  type CollectionSchemaPack,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import { SHARE_ROLE_ENUM, SHARE_SCOPE_ENUM } from '../shared/authz-labels.ts'
import {
  AGENTS_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  isIndexCollection,
  isPersonalOnlyCollection,
  isSystemCollection,
  normalizeCollectionPath,
  splitResourcePath,
} from '../paths.ts'
import { matchListFilterRecord, normalizeSorts, parseTagFlatColumnKey, readTagFieldValue, sortRecordsBy } from '../query-logic.ts'
import { actionWhenKeys } from '../shared/fields.ts'
import { isBuiltinPluginRow } from './access-policy.ts'

function publicAction(action: CollectionAction): CollectionActionInfo {
  const { run: _run, ...info } = action
  if (!actionVisibleToUser(info)) return { ...info, placement: [] }
  return info
}

export const STAMP_FIELD_BLOCKLIST = new Set([
  'id',
  'title',
  'table',
  'tablePath',
  'sourceId',
  'tagId',
  'tag',
  'fieldCount',
  'stampCount',
  'content',
  'emoji',
  'createdAt',
  'updatedAt',
])

export function schemaWithTagPack(schema: CollectionSchema, pack: CollectionSchemaPack | null): CollectionSchema {
  if (!pack?.fields.length) {
    return {
      ...schema,
      columns: ['title', 'table'],
    }
  }
  const fields = { ...schema.fields }
  const extra: string[] = []
  for (const field of pack.fields) {
    if (field.deleted || STAMP_FIELD_BLOCKLIST.has(field.key)) continue
    fields[field.key] = {
      type: field.type,
      label: field.label ?? field.key,
      writable: false,
      computed: true,
      ...(field.enum ? { enum: field.enum } : {}),
    }
    extra.push(field.key)
  }
  return { ...schema, fields, columns: ['title', 'table', ...extra] }
}

function ensureColumn(columns: string[] | undefined, key: string) {
  if (!columns) return columns
  return columns.includes(key) ? columns : [...columns, key]
}

function columnAfter(columns: string[] | undefined, key: string, after: string) {
  if (!columns || columns.includes(key)) return columns
  const index = columns.indexOf(after)
  if (index < 0) return [...columns, key]
  return [...columns.slice(0, index + 1), key, ...columns.slice(index + 1)]
}

export function collectionShareCap(spec: CollectionSpec): boolean {
  if (typeof spec.records?.share === 'boolean') return spec.records.share
  return !isSystemCollection(spec.path) && !isIndexCollection(spec.path) && !isPersonalOnlyCollection(spec.path)
}

export function collectionBatchPermissionsCap(spec: CollectionSpec): boolean {
  if (typeof spec.records?.batchPermissions === 'boolean') return spec.records.batchPermissions
  if (normalizeCollectionPath(spec.path) === WORKSPACE_MEMBERS_COLLECTION_PATH) return false
  return collectionShareCap(spec)
}

export function schemaFor(spec: CollectionSpec): CollectionSchema {
  const raw = withBuiltinFields(
    spec.schema?.fields ?? {},
    spec.schema?.contentField,
    spec.schema?.labelField ?? 'title',
    spec.schema?.builtins,
  )
  const contentField = spec.schema?.contentField ?? (raw.content ? 'content' : undefined)
  const fields: CollectionFields = { ...raw }
  for (const [key, field] of Object.entries(raw)) {
    fields[key] = field.computed ? { ...field, writable: false } : field
  }
  const share = collectionShareCap(spec)
  const batchPermissions = collectionBatchPermissionsCap(spec)
  let columns = fields.tag ? ensureColumn(spec.schema.columns, 'tag') : spec.schema.columns
  if (share) {
    fields.shareScope = {
      type: 'select',
      label: '分享',
      computed: true,
      writable: false,
      sortable: true,
      enum: [...SHARE_SCOPE_ENUM],
      description: '计算属性。Notion 对齐三态内部访问范围：私人 / 共享 / 空间（公开外链与外部协作者以独立角标呈现）。',
    }
    fields.shareRole = {
      type: 'select',
      label: '权限',
      computed: true,
      writable: false,
      sortable: true,
      enum: [...SHARE_ROLE_ENUM],
      description: '计算属性。当前用户对这一条的权限：管理、编辑、评论或查看。',
    }
    columns = columnAfter(ensureColumn(columns, 'shareScope'), 'shareRole', 'shareScope')
  }
  return {
    ...spec.schema,
    labelField: 'title',
    ...(contentField ? { contentField } : {}),
    fields,
    columns,
    actions: (spec.actions ?? []).map(publicAction),
    records: {
      update: Boolean(spec.records?.update),
      create: Boolean(spec.records?.create),
      delete: Boolean(spec.records?.delete),
      share,
      batchPermissions,
    },
  }
}

export function assertRecordCaps(spec: CollectionSpec) {
  for (const action of spec.actions ?? []) {
    const builtinDelete = spec.path !== TRASH_COLLECTION_PATH && (action.id === 'delete' || action.id === 'trash')
    if (!builtinDelete && !action.run) throw new Error(`action has no handler: ${action.id}`)
  }
  if (spec.records?.update && !spec.update) throw new Error(`collection ${spec.id}: records.update 为 true 时必须提供 update`)
  if (spec.records?.create && !spec.create) throw new Error(`collection ${spec.id}: records.create 为 true 时必须提供 create`)
  if (spec.records?.delete && !spec.remove) throw new Error(`collection ${spec.id}: records.delete 为 true 时必须提供 remove`)
  if (spec.create && !spec.records?.create) throw new Error(`collection ${spec.id}: 提供了 create 但未声明 records.create`)
  if (spec.remove && !spec.records?.delete) throw new Error(`collection ${spec.id}: 提供了 remove 但未声明 records.delete`)
}

export function collectionCaps(spec: CollectionSpec) {
  const schema = schemaFor(spec)
  const bodyKey = schema.contentField
  const hasContent = Boolean(bodyKey && schema.fields[bodyKey])
  return [
    'list',
    'read',
    spec.records?.update && spec.update ? 'update' : null,
    spec.records?.create && spec.create ? 'create' : null,
    spec.records?.delete && spec.remove ? 'delete' : null,
    spec.actions?.length ? 'action' : null,
    hasContent ? 'content' : null,
  ].filter(Boolean)
}

export function isEditorContentSpec(spec: CollectionSpec) {
  return schemaFor(spec).contentBackend === 'editorContent'
}

export function contentKey(spec: CollectionSpec) {
  return schemaFor(spec).contentField ?? 'content'
}

export function withoutContent(spec: CollectionSpec, row: DbRecord): DbRecord {
  const key = contentKey(spec)
  if (!Object.prototype.hasOwnProperty.call(row, key)) return row
  const field = schemaFor(spec).fields[key]
  if (field && field.type !== 'file') return row
  const next = { ...row }
  delete next[key]
  return next
}

const LIST_FIELD_COMPANIONS: Record<string, string[]> = {
  usage: ['usageParts'],
  title: ['parentChain', 'blocked', 'emoji', 'actionIds'],
  table: ['tablePath', 'tableIcon', 'sourceId'],
  shareScope: ['hasExternal'],
}

export function listedColumnKeys(requested: unknown, labelField: string, schema?: CollectionSchema): string[] | null {
  if (!Array.isArray(requested) || !requested.length) return null
  const keys: string[] = []
  const seen = new Set<string>()
  const add = (key: string) => {
    const next = key.trim()
    if (!next || seen.has(next)) return
    seen.add(next)
    keys.push(next)
  }
  add('id')
  for (const item of requested) {
    const raw = String(item ?? '').trim()
    if (!raw) continue
    add(raw === 'label' ? labelField : raw)
  }
  for (const key of [...keys]) {
    for (const extra of LIST_FIELD_COMPANIONS[key] ?? []) add(extra)
  }
  for (const key of actionWhenKeys(schema)) add(key)
  if (schema?.fields.builtin) add('builtin')
  if (schema?.fields.avatar) add('avatar')
  if (schema?.fields.avatar && schema?.fields.status) add('status')
  return keys
}

export type ListDecorateNeed = {
  tag: boolean
  people: boolean
  meta: boolean
  banner: boolean
  shareScope: boolean
  shareRole: boolean
}

export function listDecorateNeed(wanted: string[] | null | undefined): ListDecorateNeed | null {
  if (!wanted?.length) return null
  const set = new Set(wanted)
  const shareScope = set.has('shareScope')
  return {
    tag: shareScope || set.has('tag') || wanted.some((key) => key.startsWith('tag::')),
    people: set.has('createdBy') || set.has('updatedBy'),
    meta: set.has('emoji'),
    banner: set.has('banner'),
    shareScope,
    shareRole: set.has('shareRole'),
  }
}

export function pickListedFields(row: DbRecord, keys: string[], schema?: CollectionSchema): DbRecord {
  const next: DbRecord = { id: row.id }
  for (const key of keys) {
    if (key === 'path' || (key === 'kind' && !schema?.fields.kind)) continue
    if (parseTagFlatColumnKey(key)) {
      next[key] = readTagFieldValue(row, key)
      continue
    }
    if (Object.prototype.hasOwnProperty.call(row, key)) next[key] = row[key]
  }
  return next
}

export function publicCollection(item: CollectionSpec): CollectionInfo {
  const create = Boolean(item.records?.create && item.create)
  const update = Boolean(item.records?.update && item.update)
  const del = Boolean(item.records?.delete && item.remove)
  return {
    id: item.id,
    path: item.path,
    kind: 'collection',
    label: item.label ?? item.id,
    view: item.view ?? null,
    caps: {
      create,
      update,
      delete: del,
      overviewCreate: create && item.view?.sidebar !== false,
      share: collectionShareCap(item),
      batchPermissions: collectionBatchPermissionsCap(item),
    },
  }
}

export function splitPath(path: string): string[] {
  const hit = splitResourcePath(path)
  if (!hit) return []
  const name = hit.collection.replace(/^\//, '')
  return hit.recordId ? [name, hit.recordId] : [name]
}

export function navPath(path: string) {
  return normalizeCollectionPath(path)
}

function navTitle(spec: CollectionSpec) {
  return (spec.view?.title ?? spec.label ?? spec.id).trim()
}

export function assertViewAvailable(entry: CollectionSpec, others: CollectionSpec[]) {
  const view = entry.view
  if (!view) return
  const route = navPath(view.route || '')
  if (!view.route?.trim()) throw new Error('view.route 必填：导航路由由登记方自己选定')
  if (route === '/' || route === '/s' || route === AGENTS_COLLECTION_PATH) throw new Error(`view.route 与内置路由冲突：${view.route}`)
  const title = navTitle(entry)
  if (!title) throw new Error('view.title / label 不能为空')
  for (const other of others) {
    if (!other.view || other.id === entry.id) continue
    const otherRoute = navPath(other.view.route)
    const otherTitle = navTitle(other)
    if (other.view.moduleId === view.moduleId) {
      throw new Error(`导航 id 重复：${view.moduleId}`)
    }
    if (otherRoute === route) {
      throw new Error(`路由重复：${route} 已被「${otherTitle}」占用`)
    }
    if (otherTitle === title) {
      throw new Error(`名称重复：导航栏已有「${title}」`)
    }
  }
}

export function matchQuery(record: DbRecord, q: string, packs: CollectionSchemaPack[] = []) {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  if (String(record.id).toLowerCase().includes(needle)) return true
  for (const [key, value] of Object.entries(record)) {
    if (value == null || value === '') continue
    if (key === 'tag' || (value && typeof value === 'object' && !Array.isArray(value) && 'tags' in (value as object))) {
      if (schemaSearchHaystack(value, packs).toLowerCase().includes(needle)) return true
      continue
    }
    const text = Array.isArray(value) ? value.map(String).join(' ') : typeof value === 'object' ? '' : String(value)
    if (text.toLowerCase().includes(needle)) return true
  }
  return false
}

export function matchListFilter(
  record: DbRecord,
  filter: Record<string, unknown> | undefined,
  schema: CollectionSchema,
  packs: CollectionSchemaPack[] = [],
) {
  return matchListFilterRecord(record, filter, schema, packs)
}

const OVERLAY_LIST_FIELDS = new Set(['emoji', 'sortOrder', 'tag', 'createdBy', 'updatedBy', 'shareScope', 'shareRole'])

function overlayListField(field: string) {
  return OVERLAY_LIST_FIELDS.has(String(field ?? '')) || String(field ?? '').startsWith('tag::')
}

export function collectCascadeDescendants(
  pool: DbRecord[],
  seedIds: Iterable<string>,
  parentKey: string,
  allow?: (row: DbRecord, parentId: string) => boolean,
): DbRecord[] {
  if (!parentKey || !pool.length) return []
  const byParent = new Map<string, DbRecord[]>()
  for (const row of pool) {
    const id = String(row.id ?? '')
    const parent = String(row[parentKey] ?? '').trim()
    if (!id || !parent || parent === id) continue
    const list = byParent.get(parent)
    if (list) list.push(row)
    else byParent.set(parent, [row])
  }
  const seen = new Set<string>()
  const queue: string[] = []
  for (const rawId of seedIds) {
    const id = String(rawId ?? '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    queue.push(id)
  }
  const out: DbRecord[] = []
  let head = 0
  while (head < queue.length) {
    const parentId = queue[head++]!
    const kids = byParent.get(parentId)
    if (!kids) continue
    for (const child of kids) {
      const childId = String(child.id ?? '')
      if (!childId || seen.has(childId)) continue
      if (allow && !allow(child, parentId)) continue
      seen.add(childId)
      out.push(child)
      queue.push(childId)
    }
  }
  return out
}

export function selectTreeRootRows(rows: DbRecord[], parentKey: string): DbRecord[] {
  if (!parentKey || !rows.length) return rows
  const byId = new Map<string, DbRecord>()
  const indexById = new Map<string, number>()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!
    const id = String(row.id ?? '')
    if (id) {
      byId.set(id, row)
      if (!indexById.has(id)) indexById.set(id, i)
    }
  }
  const roots: DbRecord[] = []
  // 0 = unvisited, 1 = on current path, 2 = resolved
  const state = new Map<string, number>()
  const cycleRoots = new Set<string>()
  for (const row of rows) {
    const id = String(row.id ?? '')
    if (!id) {
      roots.push(row)
      continue
    }
    const parent = String(row[parentKey] ?? '').trim()
    if (!parent || parent === id || !byId.has(parent)) {
      roots.push(row)
      state.set(id, 2)
    }
  }
  for (const row of rows) {
    const startId = String(row.id ?? '')
    if (!startId || state.get(startId) === 2) continue
    const trail: string[] = []
    let cur: string | undefined = startId
    while (cur && !state.has(cur)) {
      state.set(cur, 1)
      trail.push(cur)
      const node = byId.get(cur)
      const next = node ? String(node[parentKey] ?? '').trim() : ''
      cur = next && byId.has(next) ? next : undefined
    }
    if (cur && state.get(cur) === 1) {
      const cycleStart = trail.indexOf(cur)
      let minIdx = Number.POSITIVE_INFINITY
      let repId = ''
      for (let i = cycleStart; i < trail.length; i += 1) {
        const cid = trail[i]!
        const rowIdx = indexById.get(cid) ?? Number.POSITIVE_INFINITY
        if (rowIdx < minIdx) {
          minIdx = rowIdx
          repId = cid
        }
      }
      if (repId) cycleRoots.add(repId)
    }
    for (const visited of trail) state.set(visited, 2)
  }
  if (!cycleRoots.size) return roots
  const rootIdSet = new Set(roots.map((row) => String(row.id ?? '')))
  return rows.filter((row) => {
    const id = String(row.id ?? '')
    return !id || rootIdSet.has(id) || cycleRoots.has(id)
  })
}

export function listNeedsMatchOverlay(
  filter: Record<string, unknown> | undefined,
  q: string,
  sortField: string,
  sorts?: Array<{ field: string; dir: string }>,
) {
  if (overlayListField(sortField)) return true
  for (const rule of sorts ?? []) {
    if (overlayListField(rule.field)) return true
  }
  if (!filter) return false
  if (filter.$tree && typeof filter.$tree === 'object') return true
  for (const [key, expected] of Object.entries(filter)) {
    if (key.startsWith('$') || key === 'shareScope' || expected == null || expected === '') continue
    if (overlayListField(key)) return true
  }
  return false
}

/** spec.list 真正用到的查询。分组筛选在内存里做，好让并发的组页共用一次整表扫描。 */
export function specListQuery(query: CollectionListQuery): CollectionListQuery {
  const tagId = String(query.filter?.tagId ?? '').trim()
  const sessionId = String(query.filter?.sessionId ?? '').trim()
  const filter = {
    ...(tagId ? { tagId } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
  return {
    ...(query.q != null ? { q: query.q } : {}),
    ...(query.trash != null ? { trash: query.trash } : {}),
    ...(query.ids != null ? { ids: query.ids } : {}),
    ...(Object.keys(filter).length ? { filter } : {}),
  }
}

/**
 * 合并同一微任务拍内并发进入的重复扫描/排序请求，消除原本两层 setImmediate 的人工宏任务延迟。
 */
export function shareInflight<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const hit = map.get(key)
  if (hit) return hit
  const pending = new Promise<T>((resolve, reject) => {
    queueMicrotask(() => {
      try {
        Promise.resolve(run()).then(resolve, reject)
      } catch (err) {
        reject(err)
      }
    })
  })
  map.set(key, pending)
  const cleanup = () => {
    if (map.get(key) === pending) map.delete(key)
  }
  // Use .then(cleanup, cleanup) instead of .finally(cleanup) so rejections never spawn an unhandled derived promise.
  pending.then(cleanup, cleanup)
  return pending
}

export function sortRecords(
  rows: DbRecord[],
  field: string,
  dir: 'asc' | 'desc',
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>,
) {
  const rules = normalizeSorts(sorts, field, dir)
  return sortRecordsBy(rows, rules)
}

export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 200
export const HARD_DELETE_PATHS = new Set([
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
])

export type VisibleSortedPack = {
  rows: DbRecord[]
  personal: DbRecord[]
  workspace: DbRecord[]
  shared: DbRecord[]
}

export function clampPage(limit?: number, offset?: number) {
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.isFinite(Number(limit)) ? Number(limit) : DEFAULT_PAGE_SIZE))
  const start = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0)
  return { limit: size, offset: start }
}

export type TrashPartitionCollabStore = {
  activeWorkspaceId?: () => string | null | undefined
  activeWorkspaceIdAsync?: () => Promise<string | null | undefined>
  isPublicPlugin?: (pluginId: string) => boolean
  isPublicPluginAsync?: (pluginId: string) => Promise<boolean>
  hasUserPluginInstall?: (accountId: string, workspaceId: string, pluginId: string) => boolean
  hasUserPluginInstallAsync?: (accountId: string, workspaceId: string, pluginId: string) => Promise<boolean>
}

export function partitionCollectionRowsByTrash(
  collectionPath: string,
  rows: DbRecord[],
  deletedIds: ReadonlySet<string>,
  collab?: TrashPartitionCollabStore,
): { live: DbRecord[]; trash: DbRecord[] } {
  const actorAccountId = currentAccountId()
  const actorWorkspaceId = currentRequestWorkspaceId() || String(collab?.activeWorkspaceId?.() ?? '').trim()
  const keepUserInstalledPlugin = (row: Record<string, unknown>) =>
    collectionPath === PLUGINS_COLLECTION_PATH &&
    Boolean(
      row.detached === true ||
        row.publicPlugin === true ||
        collab?.isPublicPlugin?.(String(row.id ?? '')) ||
        (actorAccountId &&
          actorWorkspaceId &&
          collab?.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, String(row.id ?? ''))),
    )
  const live: DbRecord[] = []
  const trash: DbRecord[] = []
  for (const row of rows) {
    const id = String(row.id ?? '')
    if (deletedIds.has(id) && !isBuiltinPluginRow(collectionPath, row)) {
      trash.push(row)
      if (keepUserInstalledPlugin(row)) live.push(row)
    } else {
      live.push(row)
    }
  }
  return { live, trash }
}

export async function partitionCollectionRowsByTrashAsync(
  collectionPath: string,
  rows: DbRecord[],
  deletedIds: ReadonlySet<string>,
  collab?: TrashPartitionCollabStore,
): Promise<{ live: DbRecord[]; trash: DbRecord[] }> {
  const actorAccountId = currentAccountId()
  const reqWs = currentRequestWorkspaceId()
  const actorWorkspaceId =
    reqWs ||
    String(
      collab?.activeWorkspaceIdAsync
        ? ((await collab.activeWorkspaceIdAsync()) ?? '')
        : (collab?.activeWorkspaceId?.() ?? ''),
    ).trim()
  const keepUserInstalledPluginAsync = async (row: Record<string, unknown>): Promise<boolean> => {
    if (collectionPath !== PLUGINS_COLLECTION_PATH) return false
    if (row.detached === true || row.publicPlugin === true) return true
    const id = String(row.id ?? '')
    const isPub = collab?.isPublicPluginAsync
      ? await collab.isPublicPluginAsync(id)
      : Boolean(collab?.isPublicPlugin?.(id))
    if (isPub) return true
    if (actorAccountId && actorWorkspaceId) {
      return collab?.hasUserPluginInstallAsync
        ? await collab.hasUserPluginInstallAsync(actorAccountId, actorWorkspaceId, id)
        : Boolean(collab?.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, id))
    }
    return false
  }
  const live: DbRecord[] = []
  const trash: DbRecord[] = []
  for (const row of rows) {
    const id = String(row.id ?? '')
    if (deletedIds.has(id) && !isBuiltinPluginRow(collectionPath, row)) {
      trash.push(row)
      if (await keepUserInstalledPluginAsync(row)) live.push(row)
    } else {
      live.push(row)
    }
  }
  return { live, trash }
}

/** /views 行的 id 是 `表::视图`（表名不带前导斜杠），删视图本体时按它定位。 */
export function rowIdOfView(collection: string, viewId: string) {
  return `${normalizeCollectionPath(collection).replace(/^\//, '')}::${viewId}`
}

/** /views 行里能定位视图本体的 (表, 视图 id) 对。 */
export function viewRowKeys(rows: DbRecord[]) {
  const out: Array<{ collection: string; viewId: string }> = []
  for (const row of rows) {
    const collection = normalizeCollectionPath(String(row.tablePath ?? ''))
    const viewId = String(row.viewId ?? '').trim()
    if (!collection || collection === '/' || !viewId) continue
    out.push({ collection, viewId })
  }
  return out
}
