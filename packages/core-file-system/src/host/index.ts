import {
  biuSqlitePath,
  dataHome,
  dataPath,
  currentAccountId,
  currentRequestWorkspaceId,
  deleteEditorContent,
  listEditorBlocks,
  mutateEditorBlock,
  patchEditorBlock,
  readEditorContent,
  readEditorContentRecord,
  readEditorDocRecord,
  writeEditorContent,
  ASSET_GC_INTERVAL_MS,
} from '@biu/host-plugin-loader/data-dir'
import {
  isEditorContentPayload,
  isEditorDoc,
  isEditorDocPatch,
  parseMarkdownBlocks,
  type EditorBlockRow,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { getAccountPort, getAgentsPort, getBlobPort, getHttpPort, getSessionsPort } from '@biu/host-plugin-loader/ports'
import { getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-plugin-loader/runtime'
import { getAccountService } from '@biu/host-account'
import { type Action as PermissionAction, type AuthorizationService } from '@biu/host-account/authorization'
import { SHARE_ROLE_ENUM, SHARE_SCOPE_ENUM } from '../shared/authz-labels.ts'
import { retainArchivedSchemaValue } from '../shared/tag-value-compat.ts'
import { BoundedMap } from '@biu/biu-ui/cache'
import { Service, type Context } from 'cordis'
import {
  DATABASE_CHANNEL,
  compactRecordDelta,
  databaseChannelPayload,
  type FsdbRecordDelta,
  emptySchemaValue,
  isEmptySchemaValue,
  normalizeSchemaValue,
  pruneSchemaValue,
  sanitizeTagValuesPatch,
  schemaSearchHaystack,
  withBuiltinFields,
  hasCollectionDeleteQuery,
  actionVisibleToUser,
  type CollectionAction,
  type CollectionActionInfo,
  type CollectionInfo,
  type CollectionListQuery,
  type CollectionSchema,
  type CollectionSchemaPack,
  type CollectionFields,
  type CollectionSpec,
  type Database,
  type DbRecord,
  type ListPage,
  type PersonValue,
  isAssignableRecordId,
} from '@biu/type-file-system'
import { type PageBanner } from '../page-banner.ts'
import {
  asIds,
  assertSameTableLinks,
  coerce,
  coerceTagPatch,
  isPlainObject,
  parseContent,
  parseRecords,
  pickWritablePatch,
  takeBannerPatch,
  takeRequestedRecordId,
  unusedRecordId,
} from './schema-coerce.ts'
import { registerDatabaseTools } from './agent-tools.ts'
import { databaseHttpFailure, registerDatabaseHttpRoutes } from './http-routes.ts'
export { databaseHttpFailure }
import { SavedViewsStore, viewRecordId, viewsCollection, type StoredView } from './saved-views.ts'
import { RecordViewsStore, wrapCollectionRecordViews } from './record-views.ts'
import { TagStore } from './tags-store.ts'
import { SharesStore } from './shares-store.ts'
import { isIndexCollection, isPersonalOnlyCollection, isSystemCollection } from '../paths.ts'
import { matchActionWhen } from '../shared/fields.ts'
export { matchActionWhen }
import { dataCollection, isDataOverviewSource, overviewRecord } from './data-collection.ts'
import { type SharedViewDef } from '../share-view-match.ts'
import { FileSystemAssets, collectAssetNames, assetNamesFromMarkdown, assetNamesFromHtml } from './assets-store.ts'
import { tagsCollection, parseStampRecordId } from './tags-collection.ts'
import { trashCollection } from './trash-collection.ts'
import { runWorkspaceAssetGc, type AssetGcNoticeSink } from './asset-gc-run.ts'
import { ContentTurnService } from './content-turn-service.ts'
import {
  DatabaseAccessPolicy,
  isBuiltinPluginRecord,
  isBuiltinPluginRow,
  isRecordInWorkspace,
  resolveScopeTarget,
  type WorkspaceFiles,
} from './access-policy.ts'
import {
  applyRecordPersonOverlay,
  resolveCurrentPerson,
  resolveNamedPerson,
  stampRecordActor,
  touchRecordActor,
  type ActorOverlayHost,
} from './actor-overlay.ts'
import {
  PageRevisionStore,
  type PageRevisionActor,
  type PageRevisionFieldChange,
  type PageRevisionOp,
} from './page-revisions-store.ts'
import {
  executeEditAsset,
  executeEditContent,
  executeEditDoc,
  type DocAssetEditHost,
} from './doc-asset-edit.ts'
import { stripMentionLabels } from '../mention-markup.ts'
import {
  AGENTS_COLLECTION_PATH,
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  MCP_COLLECTION_PATH,
  NOTICES_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  normalizeCollectionPath,
  splitResourcePath,
} from '../paths.ts'
import { matchListFilterRecord, normalizeSorts, parseTagFlatColumnKey, readTagFieldValue, sortRecordsBy } from '../query-logic.ts'
import { actionWhenKeys } from '../shared/fields.ts'

function publicAction(action: CollectionAction): CollectionActionInfo {
  const { run: _run, ...info } = action
  if (!actionVisibleToUser(info)) return { ...info, placement: [] }
  return info
}

const STAMP_FIELD_BLOCKLIST = new Set([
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

function schemaWithTagPack(schema: CollectionSchema, pack: CollectionSchemaPack | null): CollectionSchema {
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

function collectionShareCap(spec: CollectionSpec): boolean {
  if (typeof spec.records?.share === 'boolean') return spec.records.share
  return !isSystemCollection(spec.path) && !isIndexCollection(spec.path) && !isPersonalOnlyCollection(spec.path)
}

function collectionBatchPermissionsCap(spec: CollectionSpec): boolean {
  if (typeof spec.records?.batchPermissions === 'boolean') return spec.records.batchPermissions
  if (normalizeCollectionPath(spec.path) === WORKSPACE_MEMBERS_COLLECTION_PATH) return false
  return collectionShareCap(spec)
}

function schemaFor(spec: CollectionSpec): CollectionSchema {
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

function assertRecordCaps(spec: CollectionSpec) {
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

function collectionCaps(spec: CollectionSpec) {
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

function isEditorContentSpec(spec: CollectionSpec) {
  return schemaFor(spec).contentBackend === 'editorContent'
}

function contentKey(spec: CollectionSpec) {
  return schemaFor(spec).contentField ?? 'content'
}

function withoutContent(spec: CollectionSpec, row: DbRecord): DbRecord {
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

function listedColumnKeys(requested: unknown, labelField: string, schema?: CollectionSchema): string[] | null {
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

type ListDecorateNeed = {
  tag: boolean
  people: boolean
  meta: boolean
  shareScope: boolean
  shareRole: boolean
}

function listDecorateNeed(wanted: string[] | null | undefined): ListDecorateNeed | null {
  if (!wanted?.length) return null
  const set = new Set(wanted)
  const shareScope = set.has('shareScope')
  return {
    tag: shareScope || set.has('tag') || wanted.some((key) => key.startsWith('tag::')),
    people: set.has('createdBy') || set.has('updatedBy'),
    meta: set.has('emoji'),
    shareScope,
    shareRole: set.has('shareRole'),
  }
}

function pickListedFields(row: DbRecord, keys: string[], schema?: CollectionSchema): DbRecord {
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

function publicCollection(item: CollectionSpec): CollectionInfo {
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

function navPath(path: string) {
  return normalizeCollectionPath(path)
}

function navTitle(spec: CollectionSpec) {
  return (spec.view?.title ?? spec.label ?? spec.id).trim()
}

function assertViewAvailable(entry: CollectionSpec, others: CollectionSpec[]) {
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

function matchQuery(record: DbRecord, q: string, packs: CollectionSchemaPack[] = []) {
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

function matchListFilter(record: DbRecord, filter: Record<string, unknown> | undefined, schema: CollectionSchema, packs: CollectionSchemaPack[] = []) {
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
  for (const row of rows) {
    const id = String(row.id ?? '')
    if (id) byId.set(id, row)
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
      const cycleMembers = new Set(trail.slice(trail.indexOf(cur)))
      const firstInRows = rows.find((item) => cycleMembers.has(String(item.id ?? '')))
      if (firstInRows) cycleRoots.add(String(firstInRows.id))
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

/** SQLite 扫描是同步的。套两层 setImmediate，中间那次 poll 才能读到一起进来的分组请求。 */
function shareInflight<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const hit = map.get(key)
  if (hit) return hit
  const pending = new Promise<T>((resolve, reject) => {
    setImmediate(() => {
      setImmediate(() => {
        run().then(resolve, reject)
      })
    })
  })
  map.set(key, pending)
  pending.finally(() => {
    if (map.get(key) === pending) map.delete(key)
  })
  return pending
}

function sortRecords(rows: DbRecord[], field: string, dir: 'asc' | 'desc', sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>) {
  const rules = normalizeSorts(sorts, field, dir)
  return sortRecordsBy(rows, rules)
}

export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 200
const HARD_DELETE_PATHS = new Set([
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
])

type VisibleSortedPack = {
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

/** /views 行的 id 是 `表::视图`（表名不带前导斜杠），删视图本体时按它定位。 */
function rowIdOfView(collection: string, viewId: string) {
  return `${normalizeCollectionPath(collection).replace(/^\//, '')}::${viewId}`
}

/** /views 行里能定位视图本体的 (表, 视图 id) 对。 */
function viewRowKeys(rows: DbRecord[]) {
  const out: Array<{ collection: string; viewId: string }> = []
  for (const row of rows) {
    const collection = normalizeCollectionPath(String(row.tablePath ?? ''))
    const viewId = String(row.viewId ?? '').trim()
    if (!collection || collection === '/' || !viewId) continue
    out.push({ collection, viewId })
  }
  return out
}

export class DatabaseService extends Service implements Database {
  private collections = new Map<string, CollectionSpec>()
  private contentWrites = new Map<string, Promise<void>>()
  tags = new TagStore()
  shares = new SharesStore()
  revisions = new PageRevisionStore()
  assets = new FileSystemAssets()
  viewCatalog?: { viewsFor(collectionPath: string, accountId?: string): SharedViewDef[]; remove?(id: string, accountId?: string): unknown }
  recordViews = new RecordViewsStore()
  savedViews?: SavedViewsStore
  private readonly access: DatabaseAccessPolicy
  private inflightMatches = new Map<string, Promise<DbRecord[]>>()
  private inflightScans = new Map<string, Promise<DbRecord[]>>()
  private inflightVisible = new Map<string, Promise<VisibleSortedPack>>()
  private visibleCache = new BoundedMap<string, VisibleSortedPack>(512)
  private visibleGen = 0

  cacheGeneration() {
    return this.visibleGen
  }
  private batchBumpDepth = 0
  private boundAuth?: AuthorizationService
  private unbindAuth?: () => void
  recycleAssets?: () => void

  private bumpQueued = false
  private pendingBumpTenants = new Map<
    string,
    {
      workspaceId: string
      accountId: string
      paths: Set<string>
      all: boolean
      deltas: Map<string, Array<{ delta: FsdbRecordDelta; privateOnly: boolean }>>
      deltaOverflow: Set<string>
    }
  >()

  constructor(ctx: Context) {
    super(ctx, 'database')
    const initialBlob = getBlobPort(ctx)
    if (initialBlob) this.assets.setBlobStore(initialBlob)
    ctx.inject(['blob'], (inner) => {
      const next = getBlobPort(inner)
      if (!next) return
      this.assets.setBlobStore(next)
      return () => {
        if (this.assets.blobStore() === next) this.assets.setBlobStore(undefined)
      }
    })
    ctx.inject(['account'], (inner) => {
      const auth = getAccountService(inner)?.authorization
      if (!auth) return
      this.unbindAuth?.()
      this.boundAuth = auth
      const off = auth.onInvalidate(() => this.bump())
      this.unbindAuth = off
      return () => {
        off()
        if (this.unbindAuth === off) {
          this.unbindAuth = undefined
          this.boundAuth = undefined
        }
      }
    })
    ctx.effect(() => () => {
      this.unbindAuth?.()
      this.unbindAuth = undefined
      this.boundAuth = undefined
    }, 'database.auth-cleanup')
    this.access = new DatabaseAccessPolicy({
      tags: this.tags,
      shares: this.shares,
      collabStore: () => this.collabStore(),
      authorization: () => this.authorization(),
      deviceWorkspace: () => this.deviceWorkspace(),
    })
  }

  private async serializeContentWrite<T>(path: string, run: () => Promise<T>): Promise<T> {
    const previous = this.contentWrites.get(path) ?? Promise.resolve()
    let release = () => {}
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = previous.then(() => current)
    this.contentWrites.set(path, queued)
    await previous
    try {
      return await run()
    } finally {
      release()
      if (this.contentWrites.get(path) === queued) this.contentWrites.delete(path)
    }
  }

  register(spec: CollectionSpec) {
    const path = normalizeCollectionPath(spec.path || `/${spec.id}`)
    if (path === '/') throw new Error('collection path cannot be /')
    if (splitPath(path).length !== 1) throw new Error(`collection path must be one segment: ${path}`)
    let entry = { ...spec, path }
    return this.ctx.effect(() => {
      if (this.collections.has(entry.id)) throw new Error(`collection already registered: ${entry.id}`)
      if ([...this.collections.values()].some((item) => item.path === path && item.id !== entry.id)) {
        throw new Error(`collection path already registered: ${path}`)
      }
      assertViewAvailable(entry, [...this.collections.values()])
      assertRecordCaps(entry)
      entry = wrapCollectionRecordViews(entry, this.recordViews)
      const view = entry.view
      if (view) entry = { ...entry, view: { ...view, route: navPath(view.route) } }
      this.collections.set(entry.id, entry)
      this.bump()
      return () => {
        this.collections.delete(entry.id)
        this.bump()
      }
    }, `database.register ${entry.id}`)
  }

  collection(pathOrId: string) {
    const path = normalizeCollectionPath(pathOrId)
    return (
      this.collections.get(pathOrId) ??
      [...this.collections.values()].find((item) => item.path === path || item.id === pathOrId)
    )
  }

  collectionsList() {
    return [...this.collections.values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  publishCollection(item: CollectionSpec): CollectionInfo {
    return publicCollection(item)
  }

  collectionShareAllowed(path: string): boolean {
    const normalized = normalizeCollectionPath(path)
    const spec = this.collection(normalized)
    if (spec) return collectionShareCap(spec)
    return !isSystemCollection(normalized) && !isIndexCollection(normalized) && !isPersonalOnlyCollection(normalized)
  }

  collectionBatchPermissionsAllowed(path: string): boolean {
    const normalized = normalizeCollectionPath(path)
    const spec = this.collection(normalized)
    if (spec) return collectionBatchPermissionsCap(spec)
    if (normalized === WORKSPACE_MEMBERS_COLLECTION_PATH) return false
    return this.collectionShareAllowed(normalized)
  }

  private async loadCollectionRows(spec: CollectionSpec, query: CollectionListQuery) {
    const rows = await spec.list(query)
    const idSet = query.ids?.length ? new Set(query.ids) : null
    const listed = idSet ? rows.filter((row) => idSet.has(row.id)) : rows
    const hidden = this.tags.deletedIds(spec.path)
    const builtinPlugin = (row: Record<string, unknown>) => isBuiltinPluginRow(spec.path, row)
    const actorAccountId = currentAccountId()
    const actorWorkspaceId = currentRequestWorkspaceId() || String(this.collabStore()?.activeWorkspaceId?.() ?? '').trim()
    const keepUserInstalledPlugin = (row: Record<string, unknown>) =>
      spec.path === PLUGINS_COLLECTION_PATH &&
      Boolean(
        row.detached === true ||
          row.publicPlugin === true ||
          this.collabStore()?.isPublicPlugin?.(String(row.id ?? '')) ||
          (actorAccountId &&
            actorWorkspaceId &&
            this.collabStore()?.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, String(row.id ?? ''))),
      )
    return query.trash
      ? listed.filter((row) => hidden.has(row.id) && !builtinPlugin(row))
      : listed.filter((row) => !hidden.has(row.id) || builtinPlugin(row) || keepUserInstalledPlugin(row))
  }

  private decorateSlice(spec: CollectionSpec, rows: DbRecord[], wanted?: string[] | null) {
    if (!rows.length) return []
    this.access.clearCaches()
    const need = listDecorateNeed(wanted)
    const packs = !need || need.tag || need.shareScope ? this.tags.list() : undefined
    return rows.map((row) => this.decorateRecord(spec, row, need, packs))
  }

  private collabStore() {
    return getAccountService(this.ctx)?.store
  }

  private logMemberActivity(input: {
    action: string
    collection: string
    recordId?: string
    recordTitle?: string
    detail?: string
  }) {
    if (isSystemCollection(input.collection) || isIndexCollection(input.collection)) return
    try {
      this.collabStore()?.recordActivity?.({
        category: 'data',
        action: input.action,
        collection: input.collection,
        recordId: input.recordId,
        recordTitle: input.recordTitle,
        detail: input.detail,
      })
    } catch {
      /* 活动日志失败不影响主写入流程 */
    }
  }

  private authorization() {
    const auth = getAccountService(this.ctx)?.authorization
    if (auth && auth !== this.boundAuth) {
      this.unbindAuth?.()
      this.boundAuth = auth
      this.unbindAuth = auth.onInvalidate(() => this.bump())
    }
    return auth
  }

  private withLocationShareScope(schema: CollectionSchema) {
    if (!schema.fields.shareScope || !this.deviceWorkspace()) return schema
    return {
      ...schema,
      fields: {
        ...schema.fields,
        shareScope: {
          ...schema.fields.shareScope,
          enum: ['私人', '共享'],
          description: '计算属性。本机空间只有私人（仅自己）和共享（局域网链接）。数据都在这台设备上。',
        },
      },
    }
  }

  private rewriteOverviewRecordPath(path: string) {
    const parts = splitPath(path)
    if (parts.length !== 2 || parts[0] !== 'data') return ''
    const stamp = parseStampRecordId(parts[1]!)
    if (!stamp || stamp.collection === DATA_COLLECTION_PATH) return ''
    if (!this.collection(stamp.collection)) return ''
    return `${stamp.collection}/${stamp.recordId}`
  }

  private overviewRowActions(): CollectionActionInfo[] {
    const out: CollectionActionInfo[] = []
    for (const source of this.collectionsList()) {
      if (!isDataOverviewSource(source.path)) continue
      const seen = new Set<string>()
      for (const action of schemaFor(source).actions ?? []) {
        const places = action.placement ?? ['row', 'detail']
        if (!places.includes('row') || !actionVisibleToUser(action)) continue
        if (seen.has(action.id)) continue
        seen.add(action.id)
        const { run: _run, ...info } = action as CollectionAction
        out.push({ ...info, collection: source.path })
      }
    }
    return out
  }

  private overviewTableEnum() {
    const listed: string[] = []
    for (const source of this.collectionsList()) {
      if (!isDataOverviewSource(source.path)) continue
      const title = String(source.view?.title ?? source.label ?? source.id).trim() || source.path
      if (!listed.includes(title)) listed.push(title)
    }
    return listed
  }

  private withOverviewTableSelect(spec: CollectionSpec, schema: CollectionSchema) {
    if (spec.path !== DATA_COLLECTION_PATH || !schema.fields.table) return schema
    const listed = this.overviewTableEnum()
    return {
      ...schema,
      fields: {
        ...schema.fields,
        table: {
          ...schema.fields.table,
          type: 'select' as const,
          enum: listed,
          enumLabels: Object.fromEntries(listed.map((title) => [title, title])),
        },
      },
    }
  }

  private schemaForCurrent(spec: CollectionSpec, schema = schemaFor(spec)) {
    if (spec.path === DATA_COLLECTION_PATH) schema = { ...schema, actions: this.overviewRowActions() }
    schema = this.withOverviewTableSelect(spec, schema)
    schema = this.withLocationShareScope(schema)
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor) return schema
    const resource = { type: 'collection' as const, workspaceId: actor.workspaceId, collection: spec.path }
    const canUpdate = authorization.authorize(actor, 'resource:update', resource).allowed
    const canCreate = authorization.authorize(actor, 'resource:create', resource).allowed
    const canDelete = authorization.authorize(actor, 'resource:delete', resource).allowed
    if (canUpdate && canCreate && canDelete) return schema
    return {
      ...schema,
      fields: canUpdate
        ? schema.fields
        : Object.fromEntries(Object.entries(schema.fields).map(([key, field]) => [key, { ...field, writable: false }])),
      records: {
        ...schema.records,
        update: Boolean(schema.records?.update && canUpdate),
        create: Boolean(schema.records?.create && canCreate),
        delete: Boolean(schema.records?.delete && canDelete),
      },
    }
  }

  private visibleRecords<T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action: PermissionAction = 'resource:read',
  ) {
    return this.access.visibleRecords(collection, rows, action)
  }

  visibleTagIds(ids: string[], action: PermissionAction = 'resource:read'): Set<string> {
    if (!ids.length) return new Set()
    const visible = this.visibleRecords(
      TAGS_COLLECTION_PATH,
      ids.map((id) => ({ id })),
      action,
    )
    return new Set(visible.map((row) => String(row.id ?? '')))
  }

  recordTagOwnership(id: string) {
    const accountId = currentAccountId().trim()
    if (!accountId) return
    const existing = this.tags.recordMeta(TAGS_COLLECTION_PATH, id)
    if (!existing?.createdBy?.accountId) {
      this.tags.writeRecordMeta(TAGS_COLLECTION_PATH, id, {
        createdBy: { kind: 'user', accountId, name: accountId },
      })
    }
    if (!this.access.recordOwner(TAGS_COLLECTION_PATH, id)) {
      this.attachWorkspaceRecord(TAGS_COLLECTION_PATH, id, { accessMode: 'private' })
    }
  }

  private recordsInScope<T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    scope: 'personal' | 'workspace' | 'shared' | '',
  ) {
    return this.access.recordsInScope(collection, rows, scope)
  }

  private attachWorkspaceRecord(
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) {
    this.access.attachWorkspaceRecord(collection, recordId, policy)
  }

  private pluginCreateScope(args?: Record<string, unknown>): 'personal' | 'workspace' | 'shared' {
    const raw = String(args?.scope ?? '').trim()
    const device = this.deviceWorkspace()
    if (raw === 'shared') return 'shared'
    if (raw === 'workspace' && !device) return 'workspace'
    return 'personal'
  }

  private stampPluginCreateScope(recordId: string, args?: Record<string, unknown>) {
    const scope = this.pluginCreateScope(args)
    this.rememberScope(PLUGINS_COLLECTION_PATH, recordId, scope)
    const raw = String(args?.scope ?? '').trim()
    if ((raw === 'local' || this.deviceWorkspace()) && scope !== 'shared') this.markDeviceRecord(PLUGINS_COLLECTION_PATH, recordId)
  }

  rememberScope(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') {
    this.access.rememberScope(collection, recordId, scope)
  }

  markPublicView(collection: string, recordId: string) {
    this.access.markPublicView(collection, recordId)
  }

  private builtinPlugin(spec: CollectionSpec, id: string, record?: Record<string, unknown> | null) {
    return isBuiltinPluginRecord(spec, id, record)
  }

  private assertLiveRecord(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ) {
    this.access.assertLiveRecord(spec, id, action, record)
  }

  async requirePath(path: string, action: PermissionAction) {
    const parts = splitPath(path)
    if (parts.length === 1) {
      const spec = this.collection(`/${parts[0]}`)
      if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
      const authorization = this.authorization()
      const actor = authorization?.currentActor()
      if (authorization && !actor) throw new Error('permission denied: UNAUTHENTICATED')
      if (authorization) {
        authorization.requireCurrent(action, {
          type: 'collection',
          workspaceId: actor!.workspaceId,
          collection: spec.path,
        })
      }
      return
    }
    if (parts.length !== 2) throw new Error(`invalid resource path: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, record.id, action, record)
  }

  requireAsset(name: string, action: 'resource:read' | 'resource:update') {
    const authorization = this.authorization()
    if (!authorization) return
    const actor = authorization.currentActor()
    if (!actor) throw new Error('permission denied: UNAUTHENTICATED')
    const refs = this.tags.recordsReferencingAsset(name)
    const allowed = refs.some((ref) => {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: ref.collection,
        recordId: ref.record_id,
      }
      return authorization.authorize(actor, action, resource).allowed
    })
    if (allowed) return
    if (action === 'resource:update' && refs.length === 0) {
      authorization.requireCurrent('resource:create', {
        type: 'collection',
        workspaceId: actor.workspaceId,
        collection: PAGES_COLLECTION_PATH,
      })
      return
    }
    throw new Error('permission denied: INSUFFICIENT_PERMISSION')
  }

  /** 校验目标 path 的读写权，并防止用自己有权限的 path 跨页读取或覆写归属于其他记录的文件。 */
  async requireAssetForPath(name: string, path: string, action: 'resource:read' | 'resource:update') {
    await this.requirePath(path, action)
    const authorization = this.authorization()
    if (!authorization) return
    const refs = this.tags.recordsReferencingAsset(name)
    if (refs.length === 0) return
    const parts = splitPath(path)
    if (parts.length === 2) {
      const collection = normalizeCollectionPath(`/${parts[0]}`)
      const recordId = parts[1]!
      if (refs.some((ref) => normalizeCollectionPath(ref.collection) === collection && ref.record_id === recordId)) {
        return
      }
    }
    this.requireAsset(name, action)
  }

  private async matchCollectionRows(
    spec: CollectionSpec,
    query: CollectionListQuery,
    filter: Record<string, unknown> | undefined,
    q: string,
    overlay = true,
  ) {
    const actorSuffix =
      spec.path === SKILLS_COLLECTION_PATH ||
      spec.path === MCP_COLLECTION_PATH ||
      spec.path === WORKSPACE_MEMBERS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH
        ? `\t${resolveScopedWorkspaceId(this.ctx)}\t${currentAccountId()}`
        : ''
    const key = `${spec.path}\t${query.trash ? 1 : 0}\t${q}\t${overlay ? 1 : 0}\t${JSON.stringify(query.filter ?? {})}\t${(query.ids ?? []).join(',')}${actorSuffix}`
    return shareInflight(this.inflightMatches, key, () => this.matchCollectionRowsNow(spec, query, filter, q, overlay))
  }

  private scanCollectionRows(spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) {
    const load = specListQuery(query)
    const actorSuffix =
      spec.path === SKILLS_COLLECTION_PATH ||
      spec.path === MCP_COLLECTION_PATH ||
      spec.path === WORKSPACE_MEMBERS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH
        ? `\t${resolveScopedWorkspaceId(this.ctx)}\t${currentAccountId()}`
        : ''
    const key = `${spec.path}\t${load.trash ? 1 : 0}\t${load.q ?? ''}\t${overlay ? 1 : 0}\t${JSON.stringify(load.filter ?? {})}\t${(load.ids ?? []).join(',')}${actorSuffix}`
    return shareInflight(this.inflightScans, key, () => this.scanCollectionRowsNow(spec, load, overlay))
  }

  private listRemapsRecords(path: string) {
    return (
      path === TRASH_COLLECTION_PATH ||
      path === TAGS_COLLECTION_PATH ||
      path === EDITOR_BLOCKS_COLLECTION_PATH ||
      path === COMMENTS_COLLECTION_PATH
    )
  }

  private preloadRelatedCollections(
    specPath: string,
    rows: DbRecord[],
    auth: AuthorizationService,
    actor: { workspaceId?: string; accountId?: string },
  ) {
    const extraScans: string[] = []
    const workspaceId = String(actor.workspaceId ?? '')
    const accountId = String(actor.accountId ?? '')
    if (!workspaceId || !this.listRemapsRecords(specPath)) return extraScans
    const seen = new Set([specPath])
    for (const row of rows) {
      const target = resolveScopeTarget(specPath, String(row.id ?? ''), row)
      if (!target.collection || seen.has(target.collection)) continue
      seen.add(target.collection)
      extraScans.push(target.collection)
      auth.preloadCollection(workspaceId, target.collection, accountId)
    }
    return extraScans
  }

  /** 并发的分组页共用一次授权和排序。组筛选、$scope 在内存里切。 */
  private visibleSortedCollectionRows(
    spec: CollectionSpec,
    query: CollectionListQuery,
    sortField: string,
    sortDir: 'asc' | 'desc',
    sorts: Array<{ field: string; dir: 'asc' | 'desc' }> | undefined,
    overlay: boolean,
  ) {
    const load = specListQuery(query)
    // /views、/channels、/notices 均在各自实时存储内变动，不走 visibleCache 避免脏读
    if (
      spec.path === VIEWS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH ||
      spec.path === NOTICES_COLLECTION_PATH
    ) {
      return this.visibleSortedCollectionRowsNow(spec, query, sortField, sortDir, sorts, overlay)
    }
    const actor = this.authorization()?.currentActor()
    const actorKey = actor
      ? `${actor.workspaceId}\t${actor.accountId}`
      : `${resolveScopedWorkspaceId(this.ctx)}\t${currentAccountId()}`
    const rules = normalizeSorts(sorts, sortField, sortDir)
    const key = `${spec.path}\t${load.trash ? 1 : 0}\t${load.q ?? ''}\t${overlay ? 1 : 0}\t${JSON.stringify(load.filter ?? {})}\t${(load.ids ?? []).join(',')}\t${JSON.stringify(rules)}\t${actorKey}`
    const cached = this.visibleCache.get(key)
    if (cached) return cached
    return shareInflight(this.inflightVisible, key, async () => {
      const gen = this.visibleGen
      const pack = await this.visibleSortedCollectionRowsNow(spec, query, sortField, sortDir, sorts, overlay)
      if (gen === this.visibleGen) this.visibleCache.set(key, pack)
      return pack
    })
  }

  private async visibleSortedCollectionRowsNow(
    spec: CollectionSpec,
    query: CollectionListQuery,
    sortField: string,
    sortDir: 'asc' | 'desc',
    sorts: Array<{ field: string; dir: 'asc' | 'desc' }> | undefined,
    overlay: boolean,
  ) {
    const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(query.filter?.tagId ?? '').trim() : ''
    const rows = await this.scanCollectionRows(spec, query, Boolean(tagFilter || overlay))
    if (tagFilter) await this.hydrateTagStamps(rows, this.tags.get(tagFilter))
    const auth = this.authorization()
    const actor = auth?.currentActor()
    const extraScans = auth && actor ? this.preloadRelatedCollections(spec.path, rows, auth, actor) : []
    try {
      const visible = sortRecords(this.visibleRecords(spec.path, rows), sortField, sortDir, sorts)
      return this.partitionVisibleRows(spec.path, visible)
    } finally {
      if (auth && actor) {
        for (const collection of extraScans) {
          auth.releaseCollection(actor.workspaceId, collection, actor.accountId)
        }
      }
    }
  }

  private partitionVisibleRows(collection: string, rows: DbRecord[]): VisibleSortedPack {
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor) {
      return { rows, personal: rows, workspace: rows, shared: rows }
    }
    const personal: DbRecord[] = []
    const workspace: DbRecord[] = []
    const shared: DbRecord[] = []
    const isExternal = this.access.isCurrentActorExternal()
    for (const row of rows) {
      const bucket = this.access.scopeBucketFor(collection, row, isExternal)
      if (bucket.workspace) workspace.push(row)
      if (bucket.personal) personal.push(row)
      if (bucket.shared) shared.push(row)
    }
    return { rows, personal, workspace, shared }
  }

  private async scanCollectionRowsNow(spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) {
    const rows = await this.loadCollectionRows(spec, query)
    if (!overlay) return rows
    const packs = schemaFor(spec).fields.tag ? this.tags.list() : undefined
    const baseHost = this.actorHost()
    const personCache = new Map<string, ReturnType<ActorOverlayHost['workspacePerson']>>()
    const cachedActorHost: ActorOverlayHost = {
      ...baseHost,
      workspacePerson: (accountId) => {
        if (personCache.has(accountId)) return personCache.get(accountId)
        const resolved = baseHost.workspacePerson(accountId)
        personCache.set(accountId, resolved)
        return resolved
      },
    }
    return rows.map((row) =>
      this.applyMetaOverlay(
        spec,
        applyRecordPersonOverlay(cachedActorHost, spec, this.applyTagOverlay(spec, row, packs)),
      ),
    )
  }

  private async matchCollectionRowsNow(
    spec: CollectionSpec,
    query: CollectionListQuery,
    filter: Record<string, unknown> | undefined,
    q: string,
    overlay = true,
  ) {
    let schema = schemaFor(spec)
    const packs = this.tags.list()
    const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(filter?.tagId ?? '').trim() : ''
    const tagPack = tagFilter ? this.tags.get(tagFilter) : null
    const rows = await this.scanCollectionRows(spec, query, Boolean(tagFilter || overlay))
    if (tagFilter) {
      schema = schemaWithTagPack(schema, tagPack)
      await this.hydrateTagStamps(rows, tagPack)
    }
    return rows.filter((row) => matchListFilter(row, filter, schema, packs) && matchQuery(row, q, packs))
  }

  private async hydrateTagStamps(rows: DbRecord[], pack: CollectionSchemaPack | null) {
    if (!pack?.fields.length) return
    const wanted = pack.fields.filter((field) => !field.deleted && !STAMP_FIELD_BLOCKLIST.has(field.key))
    if (!wanted.length) return
    for (const row of rows) {
      // stampRows already reads canonical tag values from the source index.
      // Re-reading every source record here turns each detail refresh into N reads.
      const bag = normalizeSchemaValue(row.tag).values[pack.id] ?? {}
      for (const field of wanted) {
        if (bag[field.key] !== undefined) row[field.key] = bag[field.key]
      }
    }
  }

  private disposeSessionAgents(ids: string[]) {
    const agents = getAgentsPort(this.ctx)
    for (const id of ids) agents?.get?.(id)?.dispose?.()
  }

  notifyShareChange() {
    this.access.clearCaches()
    this.bump()
  }

  notifyTagCatalog() {
    this.clearVisibleCaches()
    this.ctx.emit('database/change', TAGS_COLLECTION_PATH)
    const http = getHttpPort(this.ctx)
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    const accountId = currentAccountId()
    http?.broadcast?.(DATABASE_CHANNEL, databaseChannelPayload('tags'), workspaceId || undefined, accountId || undefined)
  }

  purgeWorkspaceCaches(path?: string) {
    this.clearVisibleCaches(path)
  }

  private clearVisibleCaches(targetPath?: string) {
    this.visibleGen += 1
    this.access.clearCaches()
    const clean = String(targetPath ?? '').trim()
    if (!clean) {
      this.inflightMatches.clear()
      this.inflightScans.clear()
      this.inflightVisible.clear()
      this.visibleCache.clear()
      return
    }
    const collection = normalizeCollectionPath(clean)
    if (!collection || collection === TAGS_COLLECTION_PATH) {
      this.inflightMatches.clear()
      this.inflightScans.clear()
      this.inflightVisible.clear()
      this.visibleCache.clear()
      return
    }
    const matchKey = (key: string) =>
      key.startsWith(`${collection}\t`) ||
      key.startsWith(`${DATA_COLLECTION_PATH}\t`) ||
      key.startsWith(`${TAGS_COLLECTION_PATH}\t`)
    for (const key of [...this.inflightMatches.keys()]) {
      if (matchKey(key)) this.inflightMatches.delete(key)
    }
    for (const key of [...this.inflightScans.keys()]) {
      if (matchKey(key)) this.inflightScans.delete(key)
    }
    for (const key of [...this.inflightVisible.keys()]) {
      if (matchKey(key)) this.inflightVisible.delete(key)
    }
    for (const key of [...this.visibleCache.keys()]) {
      if (matchKey(key)) this.visibleCache.delete(key)
    }
  }

  notifyViewCatalog(path?: string) {
    this.clearVisibleCaches(VIEWS_COLLECTION_PATH)
    this.ctx.emit('database/change', VIEWS_COLLECTION_PATH)
    const http = getHttpPort(this.ctx)
    const recPath = String(path ?? '').trim()
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    http?.broadcast?.(
      DATABASE_CHANNEL,
      databaseChannelPayload('views', recPath ? { path: recPath } : {}),
      workspaceId || undefined,
    )
  }

  notifyContent(path: string) {
    // visibleCache 不保存 Markdown 正文，自动保存正文无需清空全空间列表缓存
    const http = getHttpPort(this.ctx)
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    http?.broadcast?.(DATABASE_CHANNEL, databaseChannelPayload('content', { path }), workspaceId || undefined)
  }

  private collapseBumpPaths(paths: Set<string>): string[] {
    if (paths.size <= 1) return [...paths]
    const byCollection = new Map<string, { hasCollection: boolean; records: string[] }>()
    for (const p of paths) {
      const col = normalizeCollectionPath(p)
      if (!col) continue
      let bucket = byCollection.get(col)
      if (!bucket) {
        bucket = { hasCollection: false, records: [] }
        byCollection.set(col, bucket)
      }
      if (p === col) bucket.hasCollection = true
      else bucket.records.push(p)
    }
    const out: string[] = []
    for (const [col, bucket] of byCollection) {
      if (bucket.hasCollection || bucket.records.length > 4) {
        out.push(col)
      } else {
        out.push(...bucket.records)
      }
    }
    return out
  }

  /**
   * 计算记录在 SSE 增量补丁中的广播权限边界：
   * - 'workspace'：单机工作区或空间可见记录，直接随空间广播携带 delta
   * - 'private'：仅本人可见的私人记录，仅携带 private:true 发往当前账号自己的终端
   * - 'fallback'：显式共享给特定协作者的记录，回退无字段的集合路径广播避免跨人泄漏
   */
  private deltaBroadcastVisibility(collectionPath: string, recordId: string, row?: DbRecord): 'workspace' | 'private' | 'fallback' {
    if (this.deviceWorkspace() || !this.authorization()) return 'workspace'
    try {
      if (this.access.hasExternalAccess(collectionPath, recordId)) return 'fallback'
      const stored = this.access.ownershipOf(collectionPath, recordId)
      const label = this.access.shareScopeLabel(collectionPath, recordId, row ?? ({ id: recordId } as DbRecord), stored)
      if (label === '空间') return 'workspace'
      if (label === '私人') return 'private'
      return 'fallback'
    } catch {
      return 'fallback'
    }
  }

  bump(path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean }) {
    if (this.batchBumpDepth > 0) return
    this.clearVisibleCaches(path)
    this.ctx.emit('database/change', path)
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    const accountId = currentAccountId()
    const key = `${workspaceId}\0${accountId}`
    let entry = this.pendingBumpTenants.get(key)
    if (!entry) {
      entry = {
        workspaceId,
        accountId,
        paths: new Set(),
        all: false,
        deltas: new Map(),
        deltaOverflow: new Set(),
      }
      this.pendingBumpTenants.set(key, entry)
    }
    const cleanPath = String(path ?? '').trim()
    if (cleanPath) {
      entry.paths.add(cleanPath)
      const col = normalizeCollectionPath(cleanPath) || cleanPath
      const safeDelta = delta ? compactRecordDelta(delta) : undefined
      if (safeDelta && !entry.deltaOverflow.has(col)) {
        let list = entry.deltas.get(col)
        if (!list) {
          list = []
          entry.deltas.set(col, list)
        }
        if (list.length >= 4) {
          entry.deltaOverflow.add(col)
          entry.deltas.delete(col)
        } else {
          list.push({ delta: safeDelta, privateOnly: Boolean(opts?.privateDelta) })
        }
      } else if (!safeDelta) {
        entry.deltaOverflow.add(col)
        entry.deltas.delete(col)
      }
    } else {
      entry.all = true
    }
    if (this.bumpQueued) return
    this.bumpQueued = true
    queueMicrotask(() => {
      this.bumpQueued = false
      const tenants = [...this.pendingBumpTenants.values()]
      this.pendingBumpTenants.clear()
      const http = getHttpPort(this.ctx)
      for (const tenant of tenants) {
        if (tenant.all || tenant.paths.size === 0) {
          http?.broadcast?.(
            DATABASE_CHANNEL,
            databaseChannelPayload('records'),
            tenant.workspaceId || undefined,
            tenant.accountId || undefined,
          )
        } else {
          const collapsed = this.collapseBumpPaths(tenant.paths)
          let sentTags = false
          let sentNotices = false
          for (const targetPath of collapsed) {
            const col = normalizeCollectionPath(targetPath) || targetPath
            const queuedDeltas = !tenant.deltaOverflow.has(col) ? tenant.deltas.get(col) : undefined
            if (queuedDeltas && queuedDeltas.length > 0 && targetPath === col) {
              for (const item of queuedDeltas) {
                http?.broadcast?.(
                  DATABASE_CHANNEL,
                  databaseChannelPayload('records', {
                    path: targetPath,
                    delta: item.delta,
                    ...(item.privateOnly ? { private: true } : {}),
                  }),
                  tenant.workspaceId || undefined,
                  tenant.accountId || undefined,
                )
              }
            } else {
              http?.broadcast?.(
                DATABASE_CHANNEL,
                databaseChannelPayload('records', { path: targetPath }),
                tenant.workspaceId || undefined,
                tenant.accountId || undefined,
              )
            }
            if (
              !sentTags &&
              (targetPath === TAGS_COLLECTION_PATH || targetPath.startsWith(`${TAGS_COLLECTION_PATH}/`))
            ) {
              sentTags = true
              http?.broadcast?.(
                DATABASE_CHANNEL,
                databaseChannelPayload('tags'),
                tenant.workspaceId || undefined,
                tenant.accountId || undefined,
              )
            }
            if (
              !sentNotices &&
              (targetPath === NOTICES_COLLECTION_PATH || targetPath.startsWith(`${NOTICES_COLLECTION_PATH}/`))
            ) {
              sentNotices = true
              http?.broadcast?.(
                'notices/change',
                { ts: Date.now(), ...(tenant.workspaceId ? { workspaceId: tenant.workspaceId } : {}) },
                tenant.workspaceId || undefined,
                tenant.accountId || undefined,
              )
            }
          }
        }
      }
    })
  }

  async stat(path: string) {
    const parts = splitPath(path)
    if (parts.length === 0) {
      return {
        kind: 'root' as const,
        path: '/',
        collections: this.collectionsList().map((item) => this.publishCollection(item)),
      }
    }
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const caps = collectionCaps(spec)
    if (parts.length === 1) {
      return { kind: 'collection' as const, path: spec.path, id: spec.id, label: spec.label ?? spec.id, view: spec.view ?? null, schema: this.schemaForCurrent(spec), caps }
    }
    if (parts.length === 2) {
      const record = await spec.get(parts[1]!)
      if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
      this.assertLiveRecord(spec, record.id, 'resource:read', record)
      return {
        kind: 'record' as const,
        path: `${spec.path}/${record.id}`,
        id: spec.id,
        label: spec.label ?? spec.id,
        schema: this.schemaForCurrent(spec),
        caps,
        value: withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, record))),
      }
    }
    throw new Error(`path too deep: ${normalizeCollectionPath(path)}`)
  }

  /** 当前账号能读到的记录，带上正文与创建人/编辑人/分享范围等元数据，给本机和集中部署对拷。 */
  async syncedRecords() {
    const out: Array<{ path: string; records: DbRecord[] }> = []
    for (const spec of this.collections.values()) {
      if (!spec.list || !spec.get || spec.path === '/views') continue
      try {
        const listed = await this.list(spec.path)
        if (listed.kind !== 'collection') continue
        const records: DbRecord[] = []
        for (const item of listed.items) {
          const full = await spec.get(String(item.id))
          records.push(full ? ({ ...item, ...(full as DbRecord) } as DbRecord) : item)
        }
        out.push({ path: spec.path, records })
      } catch {
        /* 这张表读不了就跳过，不挡住别的表 */
      }
    }
    return out
  }

  syncedViews(): Record<string, StoredView[]> {
    if (!this.savedViews) return {}
    return this.savedViews.exportAll(currentAccountId())
  }

  applySyncedViews(viewsByPath: Record<string, StoredView[]>): boolean {
    if (!this.savedViews || !viewsByPath || typeof viewsByPath !== 'object') return false
    const accountId = currentAccountId()
    let changed = false
    for (const [path, incoming] of Object.entries(viewsByPath)) {
      if (!Array.isArray(incoming)) continue
      const prev = this.savedViews.viewsFor(path, accountId)
      if (JSON.stringify(prev) === JSON.stringify(incoming)) continue
      this.savedViews.replace(path, incoming, accountId)
      changed = true
    }
    return changed
  }

  /** 按 id 写入。cache/云端权威拉取传 force=true，同步正文、创建人/编辑人/标签/分享范围。 */
  async applySynced(path: string, records: DbRecord[], options?: { force?: boolean }): Promise<boolean> {
    const spec = this.collection(path)
    if (!spec?.get || !spec.create || !spec.update) return false
    const force = options?.force === true
    let changed = false
    for (const record of records) {
      const id = String(record?.id ?? '')
      if (!id) continue
      try {
        const existing = (await spec.get(id)) as DbRecord | null
        const incomingAt = Number(record.updatedAt) || 0
        const existingAt = Number(existing?.updatedAt) || 0
        if (!force && existing && existingAt >= incomingAt) continue
        if (!existing) {
          await spec.create([{ ...record, id }])
          changed = true
        } else if (!force || JSON.stringify(existing) !== JSON.stringify({ ...existing, ...record })) {
          await spec.update(id, record)
          changed = true
        }
        // 同步创建人、编辑人、图标、标签等记录元数据
        const rec = record as Record<string, unknown>
        const metaPatch: {
          emoji?: string
          tags?: string[]
          createdBy?: PersonValue | null
          updatedBy?: PersonValue[] | PersonValue | null
        } = {}
        if (typeof rec.emoji === 'string') metaPatch.emoji = rec.emoji
        if (Array.isArray(rec.tag)) metaPatch.tags = rec.tag.map((item) => String(item).trim()).filter(Boolean)
        if (rec.createdBy && typeof rec.createdBy === 'object') metaPatch.createdBy = rec.createdBy as PersonValue
        if (Array.isArray(rec.updatedBy)) metaPatch.updatedBy = rec.updatedBy as PersonValue[]
        else if (rec.updatedBy && typeof rec.updatedBy === 'object') metaPatch.updatedBy = [rec.updatedBy as PersonValue]
        if (Object.keys(metaPatch).length) {
          const prevMeta = this.tags.recordMeta(spec.path, id)
          this.tags.writeRecordMeta(spec.path, id, metaPatch)
          const nextMeta = this.tags.recordMeta(spec.path, id)
          if (JSON.stringify(prevMeta) !== JSON.stringify(nextMeta)) changed = true
        }
        // 同步分享范围（personal / workspace / shared）
        const shareScope = String(rec.shareScope ?? '').trim()
        if (shareScope === 'shared') {
          this.markPublicView(spec.path, id)
        } else if (shareScope === 'workspace' || shareScope === 'personal') {
          this.rememberScope(spec.path, id, shareScope)
        }
      } catch (error) {
        console.warn('[replica] skip', path, id, error)
      }
    }
    return changed
  }

  private effectiveScopeFilter(filter?: Record<string, unknown>): 'personal' | 'workspace' | 'shared' | '' {
    const raw =
      filter?.$scope === 'workspace' || filter?.$scope === 'personal' || filter?.$scope === 'shared'
        ? filter.$scope
        : ''
    if (raw === 'workspace' && this.deviceWorkspace()) return ''
    return raw
  }

  private async listDataOverview(spec: CollectionSpec, filter?: Record<string, unknown>, page?: ListPage) {
    const schema = { ...schemaFor(spec), actions: this.overviewRowActions() }
    const { limit, offset } = clampPage(page?.limit, page?.offset)
    const q = page?.q ?? ''
    const sortField = page?.sortField?.trim() || 'title'
    const sortDir = page?.sortDir === 'desc' ? 'desc' : 'asc'
    const scopeFilter = this.effectiveScopeFilter(filter)
    const columnKeys = listedColumnKeys(page?.columns, schema.labelField ?? 'title', schema)
    const liveFilter = filter ? { ...filter } : undefined
    if (liveFilter) {
      delete liveFilter.deleted
      delete liveFilter.trash
      delete liveFilter.$scope
      delete liveFilter.$treeRoot
    }
    const tableFilter = normalizeCollectionPath(String(liveFilter?.tablePath ?? ''))
    const tableNameFilter = String(liveFilter?.table ?? '').trim()
    if (liveFilter) {
      delete liveFilter.tablePath
      delete liveFilter.table
    }
    const overlay = listNeedsMatchOverlay(liveFilter, q, sortField, page?.sorts)
    const needsPreDecorate = (() => {
      if (q.trim()) return true
      const decorateFields = new Set(['createdBy', 'updatedBy', 'shareScope', 'shareRole', 'hasExternal', 'actionIds'])
      if (decorateFields.has(sortField)) return true
      for (const rule of page?.sorts ?? []) {
        if (decorateFields.has(rule.field)) return true
      }
      if (!liveFilter) return false
      if (liveFilter.$tree && typeof liveFilter.$tree === 'object') return true
      for (const [key, expected] of Object.entries(liveFilter)) {
        if (key.startsWith('$') || expected == null || expected === '') continue
        if (decorateFields.has(key)) return true
      }
      return false
    })()
    const query: CollectionListQuery = { q: '', trash: false }
    const auth = this.authorization()
    const actor = auth?.currentActor()
    const gathered: DbRecord[] = []
    const rawByOverviewId = new Map<string, { source: CollectionSpec; row: DbRecord }>()
    for (const source of this.collectionsList()) {
      if (!isDataOverviewSource(source.path)) continue
      if (tableFilter && tableFilter !== '/' && source.path !== tableFilter) continue
      if (tableNameFilter) {
        const title = String(source.view?.title ?? source.label ?? source.id).trim() || source.path
        if (title !== tableNameFilter) continue
      }
      if (auth && actor) auth.preloadCollection(actor.workspaceId, source.path, actor.accountId)
      try {
        const pack = await this.visibleSortedCollectionRows(source, query, sortField, sortDir, page?.sorts, overlay)
        const visible = scopeFilter ? pack[scopeFilter] : pack.rows
        if (needsPreDecorate) {
          const decorated = this.decorateSlice(source, visible, null)
          for (const row of decorated) gathered.push(overviewRecord(source, row))
        } else {
          for (const row of visible) {
            const candidate = overviewRecord(source, row)
            rawByOverviewId.set(String(candidate.id), { source, row })
            gathered.push(candidate)
          }
        }
      } finally {
        if (auth && actor) auth.releaseCollection(actor.workspaceId, source.path, actor.accountId)
      }
    }
    const packs = this.tags.list()
    const sorted = sortRecords(
      gathered.filter((row) => matchListFilter(row, liveFilter, schema, packs) && matchQuery(row, q, packs)),
      sortField,
      sortDir,
      page?.sorts,
    )
    const total = sorted.length
    const sliced = sorted.slice(offset, offset + limit)
    let slice = sliced
    if (!needsPreDecorate && sliced.length > 0) {
      const grouped = new Map<string, { source: CollectionSpec; entries: Array<{ idx: number; row: DbRecord }> }>()
      for (let idx = 0; idx < sliced.length; idx += 1) {
        const ref = rawByOverviewId.get(String(sliced[idx]!.id))
        if (!ref) continue
        let bucket = grouped.get(ref.source.path)
        if (!bucket) {
          bucket = { source: ref.source, entries: [] }
          grouped.set(ref.source.path, bucket)
        }
        bucket.entries.push({ idx, row: ref.row })
      }
      const decoratedSlice = [...sliced]
      for (const { source, entries } of grouped.values()) {
        if (auth && actor) auth.preloadCollection(actor.workspaceId, source.path, actor.accountId)
        try {
          const decoratedRows = this.decorateSlice(
            source,
            entries.map((entry) => entry.row),
            columnKeys,
          )
          for (let i = 0; i < entries.length; i += 1) {
            decoratedSlice[entries[i]!.idx] = overviewRecord(source, decoratedRows[i]!)
          }
        } finally {
          if (auth && actor) auth.releaseCollection(actor.workspaceId, source.path, actor.accountId)
        }
      }
      slice = decoratedSlice
    }
    return {
      kind: 'collection' as const,
      path: spec.path,
      id: spec.id,
      label: spec.label ?? spec.id,
      view: spec.view ?? null,
      schema: this.schemaForCurrent(spec, schema),
      total,
      offset,
      limit,
      items: slice.map((row): DbRecord & { path: string; kind: 'record' } => {
        const value = withoutContent(spec, row)
        const picked = columnKeys ? pickListedFields(value, columnKeys) : value
        return {
          ...picked,
          path: `${spec.path}/${row.id}`,
          kind: 'record',
        }
      }),
    }
  }

  async attributeGroups(path: string, field: string, filter?: Record<string, unknown>, q = '') {
    const parsed = parseTagFlatColumnKey(field)
    const spec = this.collection(normalizeCollectionPath(path))
    if (!spec || spec.path === DATA_COLLECTION_PATH || !parsed) return { groups: null }
    const liveFilter = { ...filter }
    const scope = this.effectiveScopeFilter(liveFilter)
    const ids = asIds(liveFilter.$ids)
    const trash = liveFilter.deleted === true || liveFilter.trash === true
    delete liveFilter.$scope
    delete liveFilter.$ids
    delete liveFilter.$treeRoot
    delete liveFilter.deleted
    delete liveFilter.trash
    const query: CollectionListQuery = { q, filter: liveFilter, trash }
    if (ids?.length) query.ids = ids
    const auth = this.authorization()
    const actor = auth?.currentActor()
    const tagId = typeof liveFilter.tag === 'string' && liveFilter.tag !== '' ? liveFilter.tag : undefined
    if (spec.groupPage && !scope && (!auth || !actor)) {
      const pushed = await spec.groupPage({
        field,
        ids: ids?.length ? ids : undefined,
        q,
        filter: liveFilter,
        trash,
        tagId,
      })
      if (pushed) {
        return {
          groups: pushed.map((item) => ({ key: item.key, count: item.count })),
        }
      }
    }
    if (auth && actor) auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
    try {
      const pack = await this.visibleSortedCollectionRows(spec, query, 'id', 'asc', undefined, true)
      const visible = scope === 'personal' || scope === 'workspace' || scope === 'shared' ? pack[scope] : pack.rows
      const schema = schemaFor(spec)
      const packs = this.tags.list()
      const matching = visible.filter(row => matchListFilter(row, liveFilter, schema, packs) && matchQuery(row, q, packs))
      return { groups: this.tags.attributeGroups(spec.path, field, matching.map(row => row.id)) }
    } finally {
      if (auth && actor) auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
    }
  }

  async list(path: string, filter?: Record<string, unknown>, page?: ListPage) {
    const parts = splitPath(path)
    if (parts.length === 0) {
      return {
        kind: 'root' as const,
        path: '/',
        items: this.collectionsList().map((item) => this.publishCollection(item)),
      }
    }
    if (parts.length !== 1) throw new Error(`cannot list: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (spec.path === DATA_COLLECTION_PATH) return this.listDataOverview(spec, filter, page)
    let schema = schemaFor(spec)
    const { limit, offset } = clampPage(page?.limit, page?.offset)
    const q = page?.q ?? ''
    const sortField = page?.sortField?.trim() || 'title'
    const sortDir = page?.sortDir === 'desc' ? 'desc' : 'asc'
    const schemaFilter = typeof filter?.tag === 'string' && filter.tag !== ''
      ? filter.tag
      : ''
    const scopeFilter = this.effectiveScopeFilter(filter)
    const columnKeys = listedColumnKeys(page?.columns, schema.labelField ?? 'title', schema)
    const trash = filter?.deleted === true || filter?.trash === true
    const liveFilter = filter ? { ...filter } : undefined
    const treeRootField = typeof liveFilter?.$treeRoot === 'string' ? liveFilter.$treeRoot.trim() : ''
    const idFilter = asIds(liveFilter?.$ids)
    if (liveFilter) {
      delete liveFilter.deleted
      delete liveFilter.trash
      delete liveFilter.$scope
      delete liveFilter.$ids
      delete liveFilter.$treeRoot
    }
    const query: CollectionListQuery = { q, filter: liveFilter, trash }
    if (idFilter?.length) query.ids = idFilter
    if (schemaFilter && schema.fields.tag && spec.path !== TAGS_COLLECTION_PATH) {
      const stamped = this.tags.stampedIds(spec.path, schemaFilter)
      if (!stamped.size) {
        return {
          kind: 'collection' as const,
          path: spec.path,
          id: spec.id,
          label: spec.label ?? spec.id,
          view: spec.view ?? null,
          schema: this.schemaForCurrent(spec, schema),
          total: 0,
          offset,
          limit,
          items: [],
        }
      }
      query.ids = [...stamped]
    }
    const auth = this.authorization()
    const actor = auth?.currentActor()
    if (spec.listPage && !scopeFilter && !treeRootField && spec.path !== TAGS_COLLECTION_PATH) {
      let pushdownIds: string[] | undefined = idFilter?.length ? idFilter : undefined
      let canPushdown = !auth || !actor
      if (!canPushdown) {
        const rbacIds = this.access.resolvePushdownAllowedIds(spec.path)
        if (rbacIds !== null) {
          canPushdown = true
          if (pushdownIds) {
            const allowSet = new Set(rbacIds)
            pushdownIds = pushdownIds.filter((id) => allowSet.has(id))
          } else {
            pushdownIds = rbacIds
          }
          if (pushdownIds.length === 0) {
            return {
              kind: 'collection' as const,
              path: spec.path,
              id: spec.id,
              label: spec.label ?? spec.id,
              view: spec.view ?? null,
              schema: this.schemaForCurrent(spec, schema),
              total: 0,
              offset,
              limit,
              items: [],
            }
          }
        }
      }
      if (canPushdown) {
        const pushed = await spec.listPage({
          ids: pushdownIds,
          q,
          filter: liveFilter,
          trash,
          tagId: schemaFilter || undefined,
          sortField,
          sortDir,
          sorts: page?.sorts,
          limit,
          offset,
        })
        if (pushed) {
          const slice = this.decorateSlice(spec, pushed.rows, columnKeys)
          return {
            kind: 'collection' as const,
            path: spec.path,
            id: spec.id,
            label: spec.label ?? spec.id,
            view: spec.view ?? null,
            schema: this.schemaForCurrent(spec, schema),
            total: pushed.total,
            offset,
            limit,
            items: slice.map((row): DbRecord & { path: string; kind: unknown } => {
              const value = withoutContent(spec, row)
              const picked = columnKeys ? pickListedFields(value, columnKeys, schema) : value
              return {
                kind: 'record',
                ...picked,
                path: `${spec.path}/${row.id}`,
              }
            }),
          }
        }
      }
    }
    if (auth && actor) auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
    try {
      const overlay = listNeedsMatchOverlay(liveFilter, q, sortField, page?.sorts)
      const pack = await this.visibleSortedCollectionRows(spec, query, sortField, sortDir, page?.sorts, overlay)
      const visible = scopeFilter ? pack[scopeFilter] : pack.rows
      const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(filter?.tagId ?? '').trim() : ''
      if (tagFilter) schema = schemaWithTagPack(schema, this.tags.get(tagFilter))
      const packs = this.tags.list()
      const matched = visible.filter((row) => matchListFilter(row, liveFilter, schema, packs) && matchQuery(row, q, packs))
      const sorted = treeRootField ? selectTreeRootRows(matched, treeRootField) : matched
      const total = sorted.length
      const slice = this.decorateSlice(spec, sorted.slice(offset, offset + limit), columnKeys)
      return {
        kind: 'collection' as const,
        path: spec.path,
        id: spec.id,
        label: spec.label ?? spec.id,
        view: spec.view ?? null,
        schema: this.schemaForCurrent(spec, schema),
        total,
        offset,
        limit,
        items: slice.map((row): DbRecord & { path: string; kind: unknown } => {
          const value = withoutContent(spec, row)
          const picked = columnKeys ? pickListedFields(value, columnKeys, schema) : value
          return {
            kind: 'record',
            ...picked,
            path: `${spec.path}/${row.id}`,
          }
        }),
      }
    } finally {
      if (auth && actor) {
        auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
  }

  async collectTag(id: string) {
    const found = this.tags.collect(id)
    const labels = new Map(this.collectionsList().map((spec) => [spec.path, spec.label ?? spec.id]))
    return {
      tag: found.tag,
      items: found.items
        .filter((item) => !this.tags.isDeleted(item.collection, item.id))
        .filter((item) => this.visibleRecords(item.collection, [{ id: item.id }]).length > 0)
        .map((item) => ({
        ...item,
        collectionLabel: labels.get(item.collection) ?? item.collection,
      })),
    }
  }

  private decorateRecord(
    spec: CollectionSpec,
    row: DbRecord,
    need: ListDecorateNeed | null = null,
    packs?: ReturnType<TagStore['list']>,
  ): DbRecord {
    const withTag = !need || need.tag || need.shareScope ? this.applyTagOverlay(spec, row, packs) : row
    const withPeople = !need || need.people ? this.applyPersonOverlay(spec, withTag) : withTag
    const withMeta = !need || need.meta ? this.applyMetaOverlay(spec, withPeople) : withPeople
    if (isSystemCollection(spec.path) || isIndexCollection(spec.path) || isPersonalOnlyCollection(spec.path)) return withMeta
    if (isBuiltinPluginRow(spec.path, row)) {
      return {
        ...withMeta,
        ...(!need || need.shareScope ? { shareScope: '共享' } : {}),
        ...(!need || need.shareRole ? { shareRole: '查看' } : {}),
      }
    }
    const wantScope = !need || need.shareScope
    const wantRole = !need || need.shareRole
    const recordId = String(row.id ?? '')
    const scopeTarget = wantScope ? resolveScopeTarget(spec.path, recordId, withMeta) : null
    const stored = scopeTarget ? this.access.ownershipOf(scopeTarget.collection, scopeTarget.id) : 'personal'
    const hasExternal = scopeTarget ? this.access.hasExternalAccess(scopeTarget.collection, scopeTarget.id) : false
    return {
      ...withMeta,
      ...(scopeTarget
        ? {
            shareScope: this.access.shareScopeLabel(scopeTarget.collection, scopeTarget.id, withMeta, stored),
            ...(hasExternal ? { hasExternal: true } : {}),
          }
        : {}),
      ...(wantRole ? { shareRole: this.access.shareRoleLabel(spec, withMeta) } : {}),
    }
  }

  private withBanner(spec: CollectionSpec, row: DbRecord): DbRecord {
    const banner = this.tags.recordBanner(spec.path, row.id)
    const next = { ...row }
    delete next.banner
    if (banner) next.banner = banner
    return next
  }

  private refreshContentRefs(spec: CollectionSpec, record: DbRecord, refreshBody = true) {
    const banner = this.tags.recordBanner(spec.path, record.id)
    const properties = this.decorateRecord(spec, record)
    const tag = this.tags.recordTag(spec.path, record.id) ?? properties.tag
    if (refreshBody) {
      const body = readEditorContent(this.tags.ensure(), spec.path, record.id)
      this.tags.replaceContentRefs(
        spec.path,
        record.id,
        assetNamesFromMarkdown(body),
        assetNamesFromHtml(banner && 'html' in banner ? String(banner.html ?? '') : ''),
      )
    }
    this.tags.replaceAssetRefs(spec.path, record.id, collectAssetNames(properties, tag))
  }

  private actorHost(): ActorOverlayHost {
    return {
      tags: this.tags,
      collection: (pathOrId) => this.collection(pathOrId),
      workspacePerson: (accountId) => this.collabStore()?.workspacePerson?.(accountId),
      sessionsService: () => getSessionsPort(this.ctx),
      accountService: () => getAccountService(this.ctx),
    }
  }

  private applyPersonOverlay(spec: CollectionSpec, row: DbRecord): DbRecord {
    return applyRecordPersonOverlay(this.actorHost(), spec, row)
  }

  /** 本机空间：私人与共享都留在这台设备。 */
  private deviceWorkspace() {
    if (getRuntimePolicy().hostMode === 'cloud') return false
    const account = getAccountService(this.ctx)
    const workspaceId = account?.store?.activeWorkspaceId?.() ?? ''
    if (workspaceId && account?.workspaceLocation) return account.workspaceLocation(workspaceId) === 'device'
    return true
  }

  private markDeviceRecord(collection: string, id: string) {
    getAccountService(this.ctx)?.markLocal?.(collection, id)
  }

  /** 侧栏「添加聊天」走 sessions.create，不经过表格的 create，这里补创建人和本地归属。 */
  async touchActor(collection: string, recordId: string) {
    await touchRecordActor(this.actorHost(), collection, recordId)
  }

  private async stampActor(collection: string, recordId: string) {
    await stampRecordActor(this.actorHost(), collection, recordId)
  }

  private namedPerson(person: PersonValue): PersonValue {
    return resolveNamedPerson(this.actorHost(), person)
  }

  applyTagOverlay(spec: CollectionSpec, row: DbRecord, packs?: ReturnType<TagStore['list']>): DbRecord {
    if (!schemaFor(spec).fields.tag) return row
    // Collected rows are projections, not records owned by /tags. Never write
    // them back to /tags: that would collect the projection again on each read.
    const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
    let overlay = this.tags.recordTag(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
    if (!overlay && row.tag != null) {
      const value = normalizeSchemaValue(row.tag)
      if (!isEmptySchemaValue(value)) overlay = stamp ? value : this.persistRecordTag(spec, row.id, value, row)
    }
    if (!overlay) return row
    return { ...row, tag: retainArchivedSchemaValue(overlay, packs ?? this.tags.list()) }
  }

  private applyMetaOverlay(spec: CollectionSpec, row: DbRecord): DbRecord {
    const schema = schemaFor(spec)
    const wantEmoji = Boolean(schema.fields.emoji)
    const wantSortOrder = Boolean(schema.fields.sortOrder)
    if (!wantEmoji && !wantSortOrder) return row
    const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
    const meta = this.tags.recordMeta(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
    if (!meta) return row
    return {
      ...row,
      ...(wantEmoji && meta.emoji !== null ? { emoji: meta.emoji } : {}),
      ...(wantSortOrder && meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
    }
  }

  private collectionCanUpdate(spec: CollectionSpec) {
    return Boolean(spec.records?.update && spec.update)
  }

  private persistRecordTag(spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) {
    const next = normalizeSchemaValue(tag)
    const labelKey = schemaFor(spec).labelField ?? 'title'
    this.tags.writeRecordTag(spec.path, recordId, next, String(record[labelKey] ?? record.id))
    return next
  }

  private indexTagRecord(spec: CollectionSpec, record: DbRecord) {
    if (!schemaFor(spec).fields.tag) return
    const labelKey = schemaFor(spec).labelField ?? 'title'
    this.tags.indexRecord(
      spec.path,
      record.id,
      String(record[labelKey] ?? record.id),
      normalizeSchemaValue(record.tag).tags,
    )
  }

  async read(path: string) {
    const parts = splitPath(path)
    if (parts.length === 0) return this.stat('/')
    if (parts.length === 1) return this.list(`/${parts[0]}`)
    if (parts.length !== 2) throw new Error(`cannot read: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, record.id, 'resource:read', record)
    const decorated = withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, record)))
    return {
      kind: 'record' as const,
      path: `${spec.path}/${record.id}`,
      schema: this.schemaForCurrent(spec),
      value: decorated,
    }
  }

  /**
   * 为聊天室预览卡片精准区分「有权限」「无权限」与「已删除/已移除」，不返回标题、正文或拥有者等任何私密信息。
   * 仅作用于当前登录账号所在工作区内的 `/pages/<id>` 与 `/editor-blocks/<id>`。
   */
  async previewStatus(path: string): Promise<{
    status: 'accessible' | 'forbidden' | 'deleted'
    canRequest?: boolean
    sourcePageStatus?: 'accessible' | 'forbidden' | 'deleted'
  }> {
    const parts = splitPath(path)
    if (parts.length !== 2) return { status: 'deleted' }
    const collection = `/${parts[0]}`
    const recordId = parts[1]!
    if (collection !== PAGES_COLLECTION_PATH && collection !== EDITOR_BLOCKS_COLLECTION_PATH) {
      return { status: 'deleted' }
    }
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (authorization && !actor) {
      throw new Error('permission denied: UNAUTHENTICATED')
    }
    const membership = this.access.workspaceMembership()

    const checkRecord = async (
      col: string,
      id: string,
    ): Promise<'accessible' | 'forbidden' | 'deleted'> => {
      const spec = this.collection(col)
      if (!spec) return 'deleted'
      const rec = await spec.get(id)
      if (!rec || this.tags.isDeleted(col, id)) return 'deleted'
      if (membership && !isRecordInWorkspace(membership, col, id)) return 'deleted'
      if (authorization && actor) {
        const decision = authorization.authorize(actor, 'resource:read', {
          type: 'record',
          workspaceId: actor.workspaceId,
          collection: col,
          recordId: id,
          record: rec as Record<string, unknown>,
        })
        if (!decision.allowed) return 'forbidden'
      }
      return 'accessible'
    }

    if (collection === PAGES_COLLECTION_PATH) {
      const status = await checkRecord(PAGES_COLLECTION_PATH, recordId)
      return { status, ...(status === 'forbidden' ? { canRequest: true } : {}) }
    }

    const parent = resolveScopeTarget(EDITOR_BLOCKS_COLLECTION_PATH, recordId)
    if (parent.collection === EDITOR_BLOCKS_COLLECTION_PATH || !parent.id) {
      return { status: 'deleted', sourcePageStatus: 'deleted' }
    }
    const parentStatus = await checkRecord(parent.collection, parent.id)
    if (parentStatus === 'deleted') {
      return { status: 'deleted', sourcePageStatus: 'deleted' }
    }
    if (parentStatus === 'forbidden') {
      return {
        status: 'forbidden',
        canRequest: parent.collection === PAGES_COLLECTION_PATH,
        sourcePageStatus: 'forbidden',
      }
    }

    const blockSpec = this.collection(EDITOR_BLOCKS_COLLECTION_PATH)
    const block = blockSpec ? await blockSpec.get(recordId) : null
    const hasPayload = Boolean(
      block &&
        (String(block.blockKind ?? block.kind ?? '').trim() ||
          String(block.plugin ?? '').trim() ||
          (block.data != null &&
            (typeof block.data === 'string'
              ? block.data.trim().length > 0
              : Object.keys(block.data as Record<string, unknown>).length > 0))),
    )
    return {
      status: hasPayload ? 'accessible' : 'deleted',
      sourcePageStatus: 'accessible',
    }
  }

  resolveViewFilter(collectionPath: string, viewId: string): {
    viewId: string
    viewName: string
    filter: Record<string, unknown>
    q?: string
    sortField?: string
    sortDir?: 'asc' | 'desc'
  } {
    const colPath = normalizeCollectionPath(collectionPath)
    const rawId = viewId.trim()
    if (!rawId) throw new Error('view_id must be a non-empty string')
    const spec = this.collection(colPath)
    this.savedViews?.ensureSeedViews(colPath, spec ? { path: colPath, label: spec.label, view: spec.view } : { path: colPath })
    const saved = (this.viewCatalog?.viewsFor(colPath, currentAccountId()) ?? []) as Array<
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

  async batchUpdate(
    collectionPath: string,
    options: {
      ids?: string[]
      viewId?: string
      filter?: Record<string, unknown>
      q?: string
      fields?: Record<string, unknown>
      updates?: Array<{ id: string; fields: Record<string, unknown> }>
      dryRun?: boolean
      maxRecords?: number
    },
  ) {
    const parts = splitPath(collectionPath)
    if (parts.length !== 1) throw new Error(`batchUpdate requires a collection path like /pages, got: ${collectionPath}`)
    const colPath = `/${parts[0]}`
    const spec = this.collection(colPath)
    if (!spec) throw new Error(`unknown collection: ${colPath}`)

    const maxRecords = Math.max(1, Math.min(500, Math.floor(Number(options.maxRecords) || 200)))
    const dryRun = options.dryRun === true

    const hasUpdates = Array.isArray(options.updates) && options.updates.length > 0
    const hasFields = Boolean(options.fields && typeof options.fields === 'object' && !Array.isArray(options.fields) && Object.keys(options.fields).length > 0)
    if (!hasUpdates && !hasFields) {
      throw new Error('batchUpdate requires non-empty fields or updates')
    }

    let targets: Array<{ id: string; fields: Record<string, unknown> }> = []
    let matched = 0

    if (hasUpdates) {
      const list = options.updates!.slice(0, maxRecords)
      matched = options.updates!.length
      for (const item of list) {
        const id = String(item?.id ?? '').trim()
        if (!id) throw new Error('each item in updates must include a non-empty id')
        if (!item.fields || typeof item.fields !== 'object' || Array.isArray(item.fields) || !Object.keys(item.fields).length) {
          throw new Error(`updates item ${id} must include non-empty fields`)
        }
        targets.push({ id, fields: item.fields })
      }
    } else {
      const explicitIds = Array.isArray(options.ids)
        ? [...new Set(options.ids.map((item) => String(item ?? '').trim()).filter(Boolean))]
        : []
      const hasView = typeof options.viewId === 'string' && options.viewId.trim().length > 0
      const hasFilter = Boolean(options.filter && Object.keys(options.filter).length > 0)
      const hasQ = typeof options.q === 'string' && options.q.trim().length > 0

      if (!explicitIds.length && !hasView && !hasFilter && !hasQ) {
        throw new Error('batchUpdate requires at least one selector: view_id, ids, filter, or q')
      }

      if (explicitIds.length) {
        matched = explicitIds.length
        targets = explicitIds.slice(0, maxRecords).map((id) => ({ id, fields: options.fields! }))
      } else {
        const viewResolved = hasView ? this.resolveViewFilter(colPath, options.viewId!) : null
        const mergedFilter: Record<string, unknown> = {
          ...(viewResolved?.filter ?? {}),
          ...(options.filter ?? {}),
        }
        const q = hasQ ? options.q!.trim() : (viewResolved?.q ?? '')
        const listed = (await this.list(
          colPath,
          Object.keys(mergedFilter).length ? mergedFilter : undefined,
          { q, limit: maxRecords, offset: 0, columns: ['id'] },
        )) as { total?: number; items?: Array<{ id?: unknown }> }
        const foundIds = (listed.items ?? []).map((item) => String(item?.id ?? '').trim()).filter(Boolean)
        matched = typeof listed.total === 'number' ? listed.total : foundIds.length
        targets = foundIds.map((id) => ({ id, fields: options.fields! }))
      }
    }

    if (dryRun) {
      return {
        ok: true,
        kind: 'batch_updated' as const,
        path: colPath,
        dryRun: true,
        matched,
        targetCount: targets.length,
        truncated: matched > targets.length,
        sampleIds: targets.slice(0, 10).map((item) => item.id),
      }
    }

    const updatedIds: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    this.batchBumpDepth += 1
    try {
      for (const target of targets) {
        try {
          await this.update(`${colPath}/${target.id}`, structuredClone(target.fields))
          updatedIds.push(target.id)
        } catch (error) {
          failed.push({ id: target.id, error: error instanceof Error ? error.message : String(error) })
        }
      }
    } finally {
      this.batchBumpDepth = Math.max(0, this.batchBumpDepth - 1)
    }
    if (updatedIds.length > 0) this.bump(colPath)

    return {
      ok: failed.length === 0,
      kind: 'batch_updated' as const,
      path: colPath,
      matched,
      updated: updatedIds.length,
      truncated: matched > targets.length,
      ids: updatedIds,
      ...(failed.length ? { failed } : {}),
    }
  }

  async update(path: string, content: unknown): Promise<{ kind: 'record'; path: string; value: DbRecord }> {
    const parts = splitPath(path)
    if (parts.length === 2 && parts[0] === 'data') {
      const stamp = parseStampRecordId(parts[1]!)
      if (stamp && stamp.collection !== DATA_COLLECTION_PATH) {
        const written = await this.update(`${stamp.collection}/${stamp.recordId}`, content)
        if (written.kind !== 'record') return written
        const source = this.collection(stamp.collection)
        return {
          ...written,
          path: `${DATA_COLLECTION_PATH}/${parts[1]}`,
          value: source
            ? overviewRecord(source, written.value as DbRecord)
            : { ...(written.value as DbRecord), id: parts[1]! },
        }
      }
    }
    if (parts.length !== 2) throw new Error(`cannot update: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const schema = schemaFor(spec)
    const raw = parseContent(content)
    const current = await spec.get(parts[1]!)
    if (!current) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const rawKeys = Object.keys(raw)
    const personalEnableOnly =
      (spec.path === SKILLS_COLLECTION_PATH || spec.path === MCP_COLLECTION_PATH) &&
      rawKeys.length > 0 &&
      rawKeys.every((key) => key === 'enabled')
    this.assertLiveRecord(spec, current.id, personalEnableOnly ? 'resource:read' : 'resource:update', current)
    const bannerPatch = takeBannerPatch(raw)
    if ('tag' in raw && schema.fields.tag) {
      if (!schema.fields.tag.writable || schema.fields.tag.computed) throw new Error(`field not writable: tag`)
      raw.tag = coerceTagPatch(
        raw.tag,
        normalizeSchemaValue(this.tags.recordTag(spec.path, current.id) ?? this.decorateRecord(spec, current).tag),
        (tagId) => this.tags.get(tagId),
      )
    }
    if (!this.collectionCanUpdate(spec)) {
      const keys = Object.keys(raw)
      const overlayKeys = new Set(['tag', 'emoji', 'sortOrder'])
      if ((keys.length && keys.some((key) => !overlayKeys.has(key))) || (!keys.length && !bannerPatch.present)) {
        throw new Error(`collection cannot update: ${spec.path}`)
      }
      let next: DbRecord = { ...this.decorateRecord(spec, current) }
      if ('tag' in raw) {
        if (!schema.fields.tag?.writable || schema.fields.tag.computed) {
          throw new Error(`field not writable: tag`)
        }
        const nextSchema = coerce(schema.fields.tag, raw.tag)
        next = { ...next, tag: this.persistRecordTag(spec, current.id, nextSchema, next) }
      }
      if ('emoji' in raw) {
        if (!schema.fields.emoji?.writable || schema.fields.emoji.computed) {
          throw new Error(`field not writable: emoji`)
        }
        const meta = this.tags.writeRecordMeta(spec.path, current.id, {
          emoji: String(coerce(schema.fields.emoji!, raw.emoji) ?? ''),
        })
        next = {
          ...next,
          ...(meta.emoji !== null ? { emoji: meta.emoji } : {}),
        }
      }
      if ('sortOrder' in raw) {
        if (!schema.fields.sortOrder?.writable || schema.fields.sortOrder.computed) {
          throw new Error(`field not writable: sortOrder`)
        }
        const meta = this.tags.writeRecordMeta(spec.path, current.id, {
          sortOrder: String(coerce(schema.fields.sortOrder!, raw.sortOrder) ?? ''),
        })
        next = {
          ...next,
          ...(meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
        }
      }
      if (bannerPatch.present) {
        this.tags.writeRecordBanner(spec.path, current.id, bannerPatch.value)
        next = this.withBanner(spec, next)
        this.notifyContent(`${spec.path}/${current.id}`)
      }
      this.refreshContentRefs(spec, next)
      await this.stampActor(spec.path, current.id)
      const fastAfterPatch: Record<string, unknown> = {}
      for (const key of Object.keys(raw)) fastAfterPatch[key] = next[key] ?? null
      if (next.updatedAt !== undefined) fastAfterPatch.updatedAt = next.updatedAt
      const fastVis = this.deltaBroadcastVisibility(spec.path, current.id, next)
      if (fastVis !== 'fallback') {
        this.bump(
          spec.path,
          { op: 'update', collection: spec.path, recordId: current.id, patch: fastAfterPatch, rev: Date.now() },
          { privateDelta: fastVis === 'private' },
        )
      } else {
        this.bump(spec.path)
      }
      const beforeRow = this.decorateRecord(spec, current)
      const beforeSnap: Record<string, unknown> = {}
      const afterSnap: Record<string, unknown> = {}
      for (const key of Object.keys(raw)) {
        beforeSnap[key] = beforeRow[key] ?? null
        afterSnap[key] = next[key] ?? null
      }
      const title = String(next.title ?? next.name ?? current.id).trim() || current.id
      if (Object.keys(beforeSnap).length) {
        await this.ctx.get('contentTurns')?.recordUpdate(`${spec.path}/${current.id}`, title, beforeSnap, afterSnap)
      }
      return {
        kind: 'record' as const,
        path: `${spec.path}/${current.id}`,
        value: withoutContent(spec, this.withBanner(spec, next)),
      }
    }
    const patch = pickWritablePatch(schema, raw)
    await assertSameTableLinks(spec, patch, parts[1])
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    const parentField = spec.schema.parentField
    const moving = Boolean(parentField && parentField in patch && authorization && actor)
    const parentRecordId = moving ? String(patch[parentField!] ?? '').trim() : ''
    const resource = actor
      ? { type: 'record' as const, workspaceId: actor.workspaceId, collection: spec.path, recordId: current.id }
      : null
    const parent = actor && parentRecordId
      ? { type: 'record' as const, workspaceId: actor.workspaceId, collection: spec.path, recordId: parentRecordId }
      : null
    if (moving && resource) authorization!.validateMove(actor!, resource, parent)
    const beforePageFields = spec.path === PAGES_COLLECTION_PATH ? this.snapshotPageFields(spec, current) : null
    let record = Object.keys(patch).length && spec.update ? await spec.update(parts[1]!, patch) : current
    if (moving && resource) authorization!.move(actor!, resource, parent)
    const viewOnly = !bannerPatch.present && Object.keys(patch).length > 0 &&
      Object.keys(patch).every((key) => ['views', 'propViews', 'layouts'].includes(key))
    const skipSharedMeta = viewOnly || personalEnableOnly
    if (!skipSharedMeta) await this.stampActor(spec.path, record.id)
    if ('emoji' in patch) {
      const meta = this.tags.writeRecordMeta(spec.path, record.id, {
        emoji: String(patch.emoji ?? ''),
      })
      record = {
        ...record,
        ...(meta.emoji !== null ? { emoji: meta.emoji } : {}),
      }
    }
    if ('sortOrder' in patch) {
      const meta = this.tags.writeRecordMeta(spec.path, record.id, {
        sortOrder: String(patch.sortOrder ?? ''),
      })
      record = {
        ...record,
        ...(meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
      }
    }
    if (schema.fields.tag && 'tag' in patch) {
      record = { ...record, tag: this.persistRecordTag(spec, record.id, patch.tag, record) }
    }
    if (bannerPatch.present) {
      this.tags.writeRecordBanner(spec.path, record.id, bannerPatch.value)
      this.notifyContent(`${spec.path}/${record.id}`)
    }
    if (!skipSharedMeta) this.indexTagRecord(spec, this.decorateRecord(spec, record))
    this.refreshContentRefs(spec, this.withBanner(spec, record), !skipSharedMeta)
    if (viewOnly) this.notifyViewCatalog(`${spec.path}/${record.id}`)
    else {
      const deltaPatch: Record<string, unknown> = {}
      for (const key of Object.keys(patch)) deltaPatch[key] = record[key] ?? null
      if (record.updatedAt !== undefined) deltaPatch.updatedAt = record.updatedAt
      const vis = !moving && !personalEnableOnly ? this.deltaBroadcastVisibility(spec.path, record.id, record) : 'fallback'
      if (vis !== 'fallback' && Object.keys(deltaPatch).length > 0) {
        this.bump(
          spec.path,
          { op: 'update', collection: spec.path, recordId: record.id, patch: deltaPatch, rev: Date.now() },
          { privateDelta: vis === 'private' },
        )
      } else {
        this.bump(spec.path)
      }
    }
    const beforeSnap: Record<string, unknown> = {}
    const afterSnap: Record<string, unknown> = {}
    for (const key of Object.keys(patch)) {
      beforeSnap[key] = current[key] ?? null
      afterSnap[key] = record[key] ?? null
    }
    const title = String(record.title ?? record.name ?? record.id).trim() || record.id
    if (!skipSharedMeta && Object.keys(patch).length) {
      await this.ctx.get('contentTurns')?.recordUpdate(`${spec.path}/${record.id}`, title, beforeSnap, afterSnap)
      this.logMemberActivity({
        action: 'record.update',
        collection: spec.path,
        recordId: record.id,
        recordTitle: title,
      })
      if (spec.path === PAGES_COLLECTION_PATH && beforePageFields) {
        const afterPageFields = this.snapshotPageFields(spec, record)
        const changes = this.diffPageFields(beforePageFields, afterPageFields)
        if (changes.length) {
          const body = readEditorContent(this.tags.ensure(), PAGES_COLLECTION_PATH, record.id)
          await this.recordPageRevisionSafe({
            recordId: record.id,
            op: 'fields',
            title: String(afterPageFields.title ?? title),
            body,
            fields: afterPageFields,
            changes,
          })
        }
      }
    }
    return { kind: 'record' as const, path: `${spec.path}/${record.id}`, value: withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, record))) }
  }

  /** Sandbox may write only this record's values for one tag, through the normal update channel. */
  async patchTagSandbox(path: string, tagId: string, values: unknown) {
    if (!isPlainObject(values)) throw new Error('patch values must be an object')
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error('sandbox can only patch the current record')
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    await this.requirePath(`${spec.path}/${parts[1]}`, 'resource:update')
    if (spec.path === TAGS_COLLECTION_PATH) throw new Error('tag catalog has no instance property values')
    const schema = schemaFor(spec)
    if (!schema.fields.tag) throw new Error('record has no tag field')
    const current = await spec.get(parts[1]!)
    if (!current) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, current.id, 'resource:update', current)
    const overlay = normalizeSchemaValue(this.decorateRecord(spec, current).tag)
    let id = String(tagId ?? '').trim()
    if (!id) {
      if (overlay.tags.length !== 1) throw new Error('sandbox patch needs a tag id')
      id = overlay.tags[0]!
    }
    const pack = this.tags.get(id)
    if (!pack) throw new Error(`unknown tag: ${id}`)
    const nextValues = sanitizeTagValuesPatch(pack, values)
    const tags = overlay.tags.includes(id) ? overlay.tags : [...overlay.tags, id]
    return this.update(`${spec.path}/${current.id}`, {
      tag: { tags, values: { [id]: nextValues } },
    })
  }

  private async withCreateRecordId(spec: CollectionSpec, patch: Record<string, unknown>, requested: string) {
    if (spec.records?.allocateId === false) {
      return isAssignableRecordId(requested) ? { ...patch, id: requested } : patch
    }
    return { ...patch, id: await unusedRecordId(spec, requested) }
  }

  async create(
    path: string,
    content?: unknown,
    options: { scope?: 'personal' | 'workspace' | 'shared' | 'local' } = {},
  ) {
    const parts = splitPath(path)
    if (parts.length !== 1) throw new Error(`cannot create: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!spec.records?.create || !spec.create) throw new Error(`collection cannot create: ${spec.path}`)
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (spec.path === COMMENTS_COLLECTION_PATH) {
      if (authorization && !actor && getRuntimePolicy().authzMode === 'rbac') {
        throw new Error('permission denied: UNAUTHENTICATED')
      }
    } else if (authorization && actor) {
      authorization.requireCurrent('resource:create', {
        type: 'collection',
        workspaceId: actor.workspaceId,
        collection: spec.path,
      })
    }
    const schema = schemaFor(spec)
    const bodyKey = spec.schema.contentField
    const rows = parseRecords(content)
    if (rows.length > 500) {
      throw new Error(`cannot create more than 500 records in one request (got ${rows.length})`)
    }
    const records: Record<string, unknown>[] = []
    const banners: Array<PageBanner | null | undefined> = []
    const requestedIds: string[] = []
    const initialBodies: Array<string | undefined> = []
    for (const row of rows) {
      const bannerPatch = takeBannerPatch(row)
      banners.push(bannerPatch.present ? bannerPatch.value : undefined)
      requestedIds.push(takeRequestedRecordId(row))
      const rawBody =
        bodyKey && spec.path !== TAGS_COLLECTION_PATH
          ? typeof row[bodyKey] === 'string'
            ? (row[bodyKey] as string)
            : bodyKey !== 'content' && typeof row.content === 'string'
              ? (row.content as string)
              : undefined
          : undefined
      initialBodies.push(rawBody)
      if (rawBody !== undefined) {
        if (bodyKey && bodyKey in row && schema.fields[bodyKey]?.type === 'file') delete row[bodyKey]
        if (bodyKey !== 'content' && 'content' in row && !schema.fields.content) delete row.content
      }
      if ('tag' in row && schema.fields.tag) {
        row.tag = coerceTagPatch(row.tag, emptySchemaValue(), (id) => this.tags.get(id))
      }
      const patch = pickWritablePatch(schema, row)
      await assertSameTableLinks(spec, patch)
      records.push(patch)
    }
    const meaningful = records
      .map((record, index) => ({ record, index }))
      .filter((item) => Object.keys(item.record).length > 0 || initialBodies[item.index] !== undefined)
    const selected = meaningful.length ? meaningful : records.slice(0, 1).map((record, index) => ({ record, index }))
    const payloads: Record<string, unknown>[] = []
    for (const item of selected) {
      const requested = requestedIds[item.index] ?? ''
      payloads.push(await this.withCreateRecordId(spec, item.record, requested))
    }
    if (spec.path === COMMENTS_COLLECTION_PATH && authorization && actor) {
      for (const payload of payloads) {
        const targetPath = String(payload.targetPath ?? '').trim()
        const parsed = targetPath ? splitResourcePath(targetPath) : null
        if (!parsed?.collection || !parsed.recordId || parsed.collection === COMMENTS_COLLECTION_PATH) {
          throw new Error('permission denied: INVALID_COMMENT_TARGET')
        }
        await this.requirePath(`${parsed.collection}/${parsed.recordId}`, 'resource:comment')
      }
    }
    const created = await spec.create(payloads)
    for (const [index, record] of created.entries()) {
      const parentField = spec.schema.parentField
      const parentRecordId = parentField ? String(record[parentField] ?? '').trim() : ''
      if (spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH && spec.path !== COMMENTS_COLLECTION_PATH) {
        const device = this.deviceWorkspace()
        const personalOnly = isPersonalOnlyCollection(spec.path)
        const workspaceOwned = !personalOnly && options.scope === 'workspace' && !device
        const shared = !personalOnly && options.scope === 'shared' && !parentRecordId
        const local = options.scope === 'local' && !parentRecordId
        this.attachWorkspaceRecord(spec.path, record.id, {
          accessMode: personalOnly ? 'private' : parentRecordId ? 'inherit' : workspaceOwned ? 'members' : 'private',
          ...(workspaceOwned ? { memberDefaultRole: 'editor' as const } : {}),
          ...(!personalOnly && parentRecordId ? { parentCollection: spec.path, parentRecordId } : {}),
        })
        if (shared) this.markPublicView(spec.path, record.id)
        if (local || device) this.markDeviceRecord(spec.path, record.id)
      }
      await this.stampActor(spec.path, record.id)
      const sourceIndex = selected[index]?.index ?? index
      const banner = banners[sourceIndex]
      if (banner !== undefined) this.tags.writeRecordBanner(spec.path, record.id, banner)
      const input = payloads[index] ?? records[sourceIndex] ?? record
      const writeEmoji = Boolean(schema.fields.emoji && 'emoji' in input)
      const writeSortOrder = Boolean(schema.fields.sortOrder && 'sortOrder' in input)
      if (writeEmoji || writeSortOrder) {
        this.tags.writeRecordMeta(spec.path, record.id, {
          ...(writeEmoji ? { emoji: String(input.emoji ?? '') } : {}),
          ...(writeSortOrder ? { sortOrder: String(input.sortOrder ?? '') } : {}),
        })
      }
      if (schema.fields.tag) {
        this.persistRecordTag(spec, record.id, input.tag ?? record.tag, record)
      }
      const initialBody = initialBodies[sourceIndex]
      if (initialBody !== undefined && bodyKey) {
        await this.writeContent(`${spec.path}/${record.id}`, initialBody, undefined, { skipRevision: true })
      }
      this.indexTagRecord(spec, this.decorateRecord(spec, record))
      this.refreshContentRefs(spec, this.withBanner(spec, record))
      if (spec.path === PAGES_COLLECTION_PATH) {
        const fields = this.snapshotPageFields(spec, record)
        const body = readEditorContent(this.tags.ensure(), PAGES_COLLECTION_PATH, record.id)
        await this.recordPageRevisionSafe({
          recordId: record.id,
          op: 'create',
          title: String(fields.title ?? record.title ?? ''),
          body,
          fields,
        })
      }
    }
    this.bump(spec.path)
    const items = created.map((record) => ({
      kind: 'record' as const,
      path: `${spec.path}/${record.id}`,
      value: withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, record))),
    }))
    for (const item of items) {
      const title = String(item.value.title ?? item.value.name ?? '').trim() || item.path
      await this.ctx.get('contentTurns')?.recordCreate(item.path, title, item.value)
      this.logMemberActivity({
        action: 'record.create',
        collection: spec.path,
        recordId: String(item.value.id ?? ''),
        recordTitle: title,
      })
    }
    return {
      kind: 'created' as const,
      path: spec.path,
      items,
    }
  }

  /**
   * 复制单条记录到指定归属域（默认复制到当前用户的个人表 'personal'，也可复制到 'workspace'）。
   * 严格遵循源记录的行级与列级可读权限，绝不泄露当前用户无权查看的字段或正文；
   * 源记录、协作者、链接与评论完全不受影响。
   */
  async duplicate(
    path: string,
    options: { scope?: 'personal' | 'workspace' | 'local'; title?: string } = {},
  ): Promise<{
    kind: 'duplicated'
    sourcePath: string
    path: string
    scope: 'personal' | 'workspace' | 'local'
    value: DbRecord
  }> {
    const rewritten = this.rewriteOverviewRecordPath(path)
    if (rewritten) return this.duplicate(rewritten, options)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot duplicate: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!spec.records?.create || !spec.create) throw new Error(`collection cannot create: ${spec.path}`)
    const raw = await spec.get(parts[1]!)
    if (!raw) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, raw.id, 'resource:read', raw)

    const schema = schemaFor(spec)
    const visible = withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, raw))) as Record<string, unknown>
    const payload: Record<string, unknown> = {}
    const parentField = spec.schema.parentField
    for (const [key, value] of Object.entries(visible)) {
      if (key === 'id' || key === parentField) continue
      if (key === 'shareScope' || key === 'shareRole' || key === 'hasExternal' || key === 'createdBy' || key === 'updatedBy') {
        continue
      }
      if (value === undefined) continue
      if (key === 'banner' || key === 'emoji' || schema.fields[key]) {
        payload[key] = value
      }
    }

    const titleField = schema.fields.title ? 'title' : schema.fields.name ? 'name' : ''
    if (titleField) {
      const explicitTitle = typeof options.title === 'string' ? options.title.trim() : ''
      const baseTitle = typeof payload[titleField] === 'string' ? (payload[titleField] as string).trim() : ''
      payload[titleField] = explicitTitle || (baseTitle ? `${baseTitle}（副本）` : '未命名副本')
    }

    const bodyKey = spec.schema.contentField
    if (bodyKey && spec.path !== TAGS_COLLECTION_PATH && schema.fields[bodyKey]) {
      try {
        const bodyRes = await this.content(`${spec.path}/${raw.id}`)
        if (typeof bodyRes.value === 'string') {
          payload[bodyKey] = bodyRes.value
        }
      } catch {
        // 若当前用户对正文列无读取权或无正文内容，跳过正文复制，绝不越权拷贝
      }
    }

    const targetScope = options.scope === 'workspace' ? 'workspace' : options.scope === 'local' ? 'local' : 'personal'
    const created = await this.create(spec.path, [payload], { scope: targetScope })
    const first = created.items[0]
    if (!first) throw new Error('duplicate failed: no record created')
    return {
      kind: 'duplicated' as const,
      sourcePath: `${spec.path}/${raw.id}`,
      path: first.path,
      scope: targetScope,
      value: first.value,
    }
  }

  async remove(path: string, query: CollectionListQuery = {}) {
    const parts = splitPath(path)
    if (parts.length !== 1) throw new Error(`cannot delete: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (spec.path === DATA_COLLECTION_PATH) {
      const ids = (query.ids ?? []).map(String).filter(Boolean)
      const deleted: string[] = []
      for (const id of ids) {
        const stamp = parseStampRecordId(id)
        if (!stamp || stamp.collection === DATA_COLLECTION_PATH) continue
        await this.remove(stamp.collection, { ids: [stamp.recordId], purge: query.purge })
        deleted.push(id)
      }
      return { kind: 'deleted' as const, path: spec.path, ids: deleted }
    }
    if (!spec.records?.delete || !spec.remove) throw new Error(`collection cannot delete: ${spec.path}`)
    if (!hasCollectionDeleteQuery(query)) throw new Error('delete requires ids, q, or filter')
    const schema = schemaFor(spec)
    const q = query.q ?? ''
    const filter = query.filter
    const listQuery: CollectionListQuery = { q, filter, ids: query.ids }
    const schemaFilter = typeof filter?.tag === 'string' && filter.tag !== ''
      ? filter.tag
      : ''
    if (schemaFilter && schema.fields.tag && spec.path !== TAGS_COLLECTION_PATH) {
      const stamped = this.tags.stampedIds(spec.path, schemaFilter)
      if (!stamped.size) return { kind: 'deleted' as const, path: spec.path, ids: [] as string[] }
      listQuery.ids = query.ids?.length ? query.ids.filter((id) => stamped.has(id)) : [...stamped]
    }
    const matchedTrash = await this.matchCollectionRows(spec, { ...listQuery, trash: true }, filter, q)
    const matchedLive = await this.matchCollectionRows(spec, { ...listQuery, trash: false }, filter, q)
    const direct = this.visibleRecords(
      spec.path,
      query.purge ? (matchedTrash.length ? matchedTrash : matchedLive) : matchedLive,
      'resource:delete',
    )
    let matched = direct
    const parentKey = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
    if (parentKey && direct.length) {
      const livePool = await this.loadCollectionRows(spec, { trash: false })
      let pool = livePool
      if (query.purge) {
        const trashPool = await this.loadCollectionRows(spec, { trash: true })
        const seenPool = new Set(trashPool.map((row) => String(row.id)))
        pool = [...trashPool, ...livePool.filter((row) => !seenPool.has(String(row.id)))]
      }
      const allowedIds = new Set(
        this.visibleRecords(spec.path, pool, 'resource:delete').map((row) => String(row.id)),
      )
      const descendants = collectCascadeDescendants(
        pool,
        direct.map((row) => String(row.id)),
        parentKey,
        (row) => allowedIds.has(String(row.id)),
      )
      if (descendants.length) matched = [...direct, ...descendants]
    }
    const ids = [...new Set(matched.map((row) => row.id))]
    if (!ids.length) return { kind: 'deleted' as const, path: spec.path, ids }
    const hard = Boolean(query.purge) || HARD_DELETE_PATHS.has(spec.path)
    if (spec.path === AGENTS_COLLECTION_PATH) this.disposeSessionAgents(ids)
    for (const row of matched) {
      const rec = withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, row)))
      const title = String(rec.title ?? rec.name ?? row.id).trim() || row.id
      await this.ctx.get('contentTurns')?.recordDelete(`${spec.path}/${row.id}`, title, rec)
    }
    if (!hard) {
      const at = Date.now()
      const collab = spec.path === PLUGINS_COLLECTION_PATH ? this.collabStore() : undefined
      const actor = spec.path === PLUGINS_COLLECTION_PATH ? this.authorization()?.currentActor() : null
      const actorAccountId = actor?.accountId || currentAccountId()
      const actorWorkspaceId =
        actor?.workspaceId || currentRequestWorkspaceId() || String(collab?.activeWorkspaceId?.() ?? '').trim()
      for (const id of ids) {
        this.tags.markDeleted(spec.path, id, at)
        this.shares.revokeRecord(spec.path, id)
        // 移入回收站时移除删除者本人的插件锁定安装记录，避免被 keepUserInstalledPlugin 立即复活；
        // 其他成员已锁定的独立版本不受影响。
        if (
          spec.path === PLUGINS_COLLECTION_PATH &&
          actorAccountId &&
          actorWorkspaceId &&
          collab?.isMember?.(actorAccountId, actorWorkspaceId) &&
          collab?.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, id)
        ) {
          collab.removeUserPluginInstall?.(actorAccountId, actorWorkspaceId, id)
        }
      }
      if (ids.length >= 1 && ids.length <= 4) {
        const rev = Date.now()
        for (const row of matched) {
          const id = String(row.id ?? '')
          if (!id) continue
          const vis = this.deltaBroadcastVisibility(spec.path, id, row)
          if (vis !== 'fallback') {
            this.bump(
              spec.path,
              { op: 'delete', collection: spec.path, recordId: id, rev },
              { privateDelta: vis === 'private' },
            )
          } else {
            this.bump(spec.path)
          }
        }
      } else {
        this.bump(spec.path)
      }
      for (const row of matched) {
        const title = String(row.title ?? row.name ?? row.id ?? '').trim()
        this.logMemberActivity({
          action: 'record.delete',
          collection: spec.path,
          recordId: String(row.id ?? ''),
          recordTitle: title,
          detail: '移入回收站',
        })
      }
      return { kind: 'deleted' as const, path: spec.path, ids, trash: true }
    }
    await spec.remove({ ids })
    if (isEditorContentSpec(spec)) {
      const db = this.tags.ensure()
      for (const id of ids) deleteEditorContent(db, spec.path, String(id))
    }
    // 彻底删除父记录后，系统级解绑所有因权限不足等原因幸存的子记录（清空 parentId 与 parent_record_id），杜绝死链接。
    if (parentKey && ids.length) {
      const authorization = this.authorization()
      const workspaceId = authorization?.currentActor()?.workspaceId || resolveScopedWorkspaceId(this.ctx)
      if (authorization && workspaceId) {
        authorization.detachPurgedParents(workspaceId, spec.path, ids)
      }
      if (spec.update) {
        const purgedSet = new Set(ids.map(String))
        try {
          const remaining = await spec.list({})
          for (const row of remaining) {
            const rowId = String(row.id ?? '')
            if (!rowId || purgedSet.has(rowId)) continue
            const rowParent = String(row[parentKey] ?? '').trim()
            if (!rowParent || !purgedSet.has(rowParent)) continue
            await spec.update(rowId, { [parentKey]: '' })
          }
        } catch {
          /* 部分只读/特殊集合不支持 update 时跳过 */
        }
      }
    }
    // 视图是硬删除：/views 只是 savedViews 现生成的一层行，删行必须连视图本体一起删，
    // 否则下一次列表/侧边栏拉取会把它原样吐回来（表现为「删掉的视图自己弹出来」）。
    if (spec.path === VIEWS_COLLECTION_PATH) {
      for (const key of viewRowKeys(matched)) {
        try {
          this.viewCatalog?.remove?.(rowIdOfView(key.collection, key.viewId), currentAccountId())
        } catch {
          /* 视图本体已不在（前端删视图时先走 /api/db/saved-views 整份覆盖） */
        }
      }
    }
    for (const id of ids) {
      this.tags.removeRecord(spec.path, id)
      this.shares.revokeRecord(spec.path, id)
      if (spec.path === PAGES_COLLECTION_PATH) {
        try {
          this.revisions.deleteForRecord(this.tags.ensure(), id)
        } catch {
          /* ignore */
        }
      }
    }
    if (ids.length >= 1 && ids.length <= 4 && !parentKey && spec.path !== VIEWS_COLLECTION_PATH) {
      const rev = Date.now()
      for (const row of matched) {
        const id = String(row.id ?? '')
        if (!id) continue
        const vis = this.deltaBroadcastVisibility(spec.path, id, row)
        if (vis !== 'fallback') {
          this.bump(
            spec.path,
            { op: 'delete', collection: spec.path, recordId: id, rev },
            { privateDelta: vis === 'private' },
          )
        } else {
          this.bump(spec.path)
        }
      }
    } else {
      this.bump(spec.path)
    }
    this.recycleAssets?.()
    return { kind: 'deleted' as const, path: spec.path, ids }
  }

  async restore(path: string, query: CollectionListQuery = {}) {
    const parts = splitPath(path)
    if (parts.length !== 1) throw new Error(`cannot restore: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!hasCollectionDeleteQuery(query)) throw new Error('restore requires ids, q, or filter')
    const direct = this.visibleRecords(
      spec.path,
      await this.matchCollectionRows(
        spec,
        { q: query.q ?? '', filter: query.filter, ids: query.ids, trash: true },
        query.filter,
        query.q ?? '',
      ),
      'resource:restore',
    )
    let matched = direct
    const schema = schemaFor(spec)
    const parentKey = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
    if (parentKey && direct.length) {
      const trashPool = await this.loadCollectionRows(spec, { trash: true })
      const allowedIds = new Set(
        this.visibleRecords(spec.path, trashPool, 'resource:restore').map((row) => String(row.id)),
      )
      const deletedAtOf = (id: string) => this.tags.recordMeta(spec.path, id)?.deletedAt ?? null
      const batchDeletedAt = new Map<string, number>()
      for (const row of direct) {
        const at = deletedAtOf(String(row.id))
        if (at != null) batchDeletedAt.set(String(row.id), at)
      }
      const descendants = collectCascadeDescendants(
        trashPool,
        direct.map((row) => String(row.id)),
        parentKey,
        (row, parentId) => {
          const childId = String(row.id)
          if (!allowedIds.has(childId)) return false
          const parentAt = batchDeletedAt.get(parentId)
          const childAt = deletedAtOf(childId)
          if (parentAt == null || childAt == null || childAt !== parentAt) return false
          batchDeletedAt.set(childId, childAt)
          return true
        },
      )
      if (descendants.length) matched = [...direct, ...descendants]
    }
    const ids = [...new Set(matched.map((row) => row.id))]
    for (const id of ids) this.tags.restoreDeleted(spec.path, id)
    this.bump(spec.path)
    return { kind: 'restored' as const, path: spec.path, ids }
  }

  async listTrash() {
    const items = []
    for (const row of this.tags.listDeleted()) {
      const spec = this.collection(row.collection)
      if (!spec) continue
      const record = await spec.get(row.record_id)
      if (!record) continue
      if (isBuiltinPluginRow(row.collection, record as { builtin?: unknown })) continue
      const authorization = this.authorization()
      const actor = authorization?.currentActor()
      if (authorization && actor) {
        const pluginTrash = row.collection === PLUGINS_COLLECTION_PATH
          && Boolean(this.collabStore()?.isMember?.(actor.accountId, actor.workspaceId))
        if (!pluginTrash && !authorization.authorize(actor, 'resource:read', {
          type: 'record',
          workspaceId: actor.workspaceId,
          collection: row.collection,
          recordId: row.record_id,
        }).allowed) continue
      } else {
        const membership = this.access.workspaceMembership()
        if (membership && !isRecordInWorkspace(membership, row.collection, row.record_id)) continue
      }
      const decorated = this.decorateRecord(spec, record)
      const title = String(decorated.title ?? decorated.name ?? record.id).trim() || record.id
      items.push({
        id: record.id,
        path: `${spec.path}/${record.id}`,
        collection: spec.path,
        collectionLabel: spec.label ?? spec.id,
        title,
        deletedAt: row.deleted_at,
      })
    }
    return { kind: 'trash' as const, items }
  }

  async action(
    path: string,
    actionId: string,
    args?: Record<string, unknown>,
  ): Promise<
    | { kind: 'record'; path: string; value: DbRecord; result?: unknown }
    | { kind: 'deleted'; path: string; ids: string[]; trash?: boolean }
  > {
    const rewritten = this.rewriteOverviewRecordPath(path)
    if (rewritten) return this.action(rewritten, actionId, args)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot action: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const action = spec.actions?.find((item) => item.id === actionId)
    if (!action) throw new Error(`unknown action: ${actionId}`)
    const loaded = await spec.get(parts[1]!)
    const record = loaded ?? (action.allowMissing ? { id: parts[1]! } : null)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const personalLoad =
      spec.path === PLUGINS_COLLECTION_PATH &&
      (actionId === 'start' ||
        actionId === 'stop' ||
        actionId === 'install_version' ||
        actionId === 'uninstall_mine' ||
        actionId === 'versions')
    const pluginTakedown =
      spec.path === PLUGINS_COLLECTION_PATH && (actionId === 'takedown' || actionId === 'lift_takedown')
    const pluginAuthor =
      spec.path === PLUGINS_COLLECTION_PATH &&
      (actionId === 'sandbox' ||
        actionId === 'pack' ||
        actionId === 'repack' ||
        actionId === 'write_file' ||
        actionId === 'rollback_source' ||
        actionId === 'submit_public')
    const builtinPlugin = this.builtinPlugin(spec, parts[1]!, record)
    if (pluginTakedown) {
      if (!this.deviceWorkspace() && !this.collabStore()?.isSuperAdmin?.(currentAccountId())) {
        throw new Error('只有超级管理员可以执行合规下架操作')
      }
    } else if (pluginAuthor) {
      await this.requirePath(spec.path, 'resource:read')
      if (!builtinPlugin && this.access.isRecordTakenByOtherWorkspace(spec.path, record.id)) {
        throw new Error(`unknown record: ${spec.path}/${record.id}`)
      }
      if (loaded && !builtinPlugin) {
        const owner = this.access.recordOwner(spec.path, record.id)
        if (!owner) this.stampPluginCreateScope(record.id, args)
        else this.assertLiveRecord(spec, record.id, 'resource:update', record)
      } else if (loaded && builtinPlugin) {
        this.assertLiveRecord(spec, record.id, 'resource:update', record)
      }
    } else if (personalLoad) {
      this.assertLiveRecord(spec, record.id, 'resource:read', record)
    } else if (loaded || !action.allowMissing) {
      this.assertLiveRecord(spec, record.id, (action.requiredAction ?? 'resource:update') as PermissionAction, record)
    } else {
      await this.requirePath(spec.path, (action.requiredAction ?? 'resource:update') as PermissionAction)
    }
    if (!matchActionWhen(record, action.when)) throw new Error(`action not available: ${actionId}`)
    if ((actionId === 'delete' || actionId === 'trash') && spec.path !== TRASH_COLLECTION_PATH) {
      return this.remove(spec.path, { ids: [parts[1]!] })
    }
    if (!action.run) throw new Error(`action has no handler: ${actionId}`)
    const result = await action.run(parts[1]!, record, args)
    if (actionId === 'add-child' && result && typeof result === 'object' && 'id' in result) {
      const childId = String((result as { id?: unknown }).id ?? '').trim()
      if (childId && spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH) {
        await this.stampActor(spec.path, childId)
        this.attachWorkspaceRecord(spec.path, childId, {
          accessMode: 'inherit',
          parentCollection: spec.path,
          parentRecordId: parts[1]!,
        })
      }
    }
    const afterRun =
      spec.path === PLUGINS_COLLECTION_PATH ? ((await spec.get(parts[1]!)) ?? record) : null
    const isNowBuiltin =
      builtinPlugin || (afterRun != null && this.builtinPlugin(spec, parts[1]!, afterRun))
    if (spec.path === PLUGINS_COLLECTION_PATH && actionId === 'sandbox' && !isNowBuiltin && !this.access.recordOwner(spec.path, parts[1]!)) {
      this.stampPluginCreateScope(parts[1]!, args)
    }
    if (
      spec.path === PLUGINS_COLLECTION_PATH &&
      !isNowBuiltin &&
      (actionId === 'sandbox' || actionId === 'pack' || actionId === 'repack' || actionId === 'write_file')
    ) {
      await this.stampActor(spec.path, parts[1]!)
    }
    const next = afterRun ?? (await spec.get(parts[1]!)) ?? record
    this.indexTagRecord(spec, next)
    this.bump()
    return {
      kind: 'record' as const,
      path: `${spec.path}/${next.id}`,
      value: withoutContent(spec, next),
      ...(result !== undefined ? { result } : {}),
    }
  }

  async content(path: string): Promise<{
    kind: 'content'
    path: string
    field: string
    value: unknown
    version?: number
    doc?: EditorDoc | null
    format?: 'doc-v1' | 'markdown'
  }> {
    const rewritten = this.rewriteOverviewRecordPath(path)
    if (rewritten) return this.content(rewritten)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot content: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const schema = schemaFor(spec)
    const field = schema.contentField ?? 'content'
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, record.id, 'resource:read', record)
    if (!schema.fields[field]) throw new Error(`no content field: ${field}`)
    const editorContent = isEditorContentSpec(spec)
      ? readEditorDocRecord(this.tags.ensure(), spec.path, record.id)
      : null
    const value = editorContent ? editorContent.body : (record[field] ?? null)
    return {
      kind: 'content' as const,
      path: `${spec.path}/${record.id}`,
      field,
      value,
      ...(editorContent
        ? {
            version: editorContent.version,
            format: editorContent.format,
            ...(editorContent.doc ? { doc: editorContent.doc } : {}),
          }
        : {}),
    }
  }

  async writeContent(
    path: string,
    value: unknown,
    expectedVersion?: number,
    opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; patch?: unknown; force?: boolean; compact?: boolean },
  ) {
    const normalized = normalizeCollectionPath(path)
    return this.serializeContentWrite(normalized, () => this.writeContentNow(path, value, expectedVersion, opts))
  }

  private async writeContentNow(
    path: string,
    value: unknown,
    expectedVersion?: number,
    opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; patch?: unknown; force?: boolean; compact?: boolean },
  ): Promise<{
    kind: 'content'
    path: string
    field: string
    value?: unknown
    updatedAt: number
    version?: number
    doc?: EditorDoc | null
    format?: 'doc-v1' | 'markdown'
    merged?: boolean
  }> {
    const rewritten = this.rewriteOverviewRecordPath(path)
    if (rewritten) return this.writeContentNow(rewritten, value, expectedVersion, opts)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot write content: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!spec.update) throw new Error(`collection cannot update: ${spec.path}`)
    const schema = schemaFor(spec)
    const field = schema.contentField ?? 'content'
    const existing = await spec.get(parts[1]!)
    if (!existing) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, existing.id, 'resource:update', existing)
    if (!schema.fields[field]) throw new Error(`no content field: ${field}`)
    const payload = isEditorContentPayload(value) ? value : null
    const rawValue = payload ? payload.body : value
    const rawDoc = payload ? payload.doc : opts?.doc
    const rawBaseDoc = payload ? payload.baseDoc : opts?.baseDoc
    const force = Boolean(payload?.force || opts?.force)
    const doc = isEditorDoc(rawDoc) ? rawDoc : null
    const baseDoc = isEditorDoc(rawBaseDoc) ? rawBaseDoc : null
    const docPatch = isEditorDocPatch(opts?.patch) ? opts.patch : null
    const persisted = typeof rawValue === 'string' ? stripMentionLabels(rawValue) : rawValue
    let merged = false
    let editorContent: { body: string; version: number; doc?: EditorDoc | null; format: 'doc-v1' | 'markdown' } | null = null
    if (isEditorContentSpec(spec)) {
      const written = writeEditorContent(this.tags.ensure(), spec.path, parts[1]!, String(persisted ?? ''), {
        expectedVersion: force ? undefined : expectedVersion,
        doc,
        baseDoc,
        patch: docPatch,
        skipMerge: force,
      })
      merged = Boolean(written.merged)
      editorContent = {
        body: written.body,
        version: written.version,
        ...(written.doc ? { doc: written.doc } : {}),
        format: written.format ?? 'markdown',
      }
    }
    const patch = this.collectionCanUpdate(spec)
      ? pickWritablePatch(schema, { [field]: persisted })
      : { [field]: persisted }
    const record = await spec.update(parts[1]!, patch, isEditorContentSpec(spec) ? { persistContent: false } : undefined)
    await this.stampActor(spec.path, record.id)
    this.refreshContentRefs(spec, this.withBanner(spec, record))
    this.notifyContent(`${spec.path}/${record.id}`)
    if (spec.path === PAGES_COLLECTION_PATH && !opts?.skipRevision) {
      const fields = this.snapshotPageFields(spec, record)
      const nextBody = editorContent ? editorContent.body : String(record[field] ?? '')
      await this.recordPageRevisionSafe({
        recordId: record.id,
        op: 'content',
        title: String(fields.title ?? record.title ?? ''),
        body: nextBody,
        docJson: editorContent?.doc ? JSON.stringify(editorContent.doc) : '',
        fields,
      })
    }
    const compactEcho = opts?.compact === true && !merged && Boolean(editorContent)
    return {
      kind: 'content' as const,
      path: `${spec.path}/${record.id}`,
      field,
      ...(compactEcho ? {} : { value: editorContent ? editorContent.body : (record[field] ?? null) }),
      updatedAt: Math.max(Number(record.updatedAt) || 0, Date.now()),
      ...(editorContent
        ? {
            version: editorContent.version,
            format: editorContent.format,
            ...(!compactEcho && editorContent.doc ? { doc: editorContent.doc } : {}),
          }
        : {}),
      ...(merged ? { merged: true } : {}),
    }
  }

  async listContentBlocks(path: string): Promise<EditorBlockRow[]> {
    const rewritten = this.rewriteOverviewRecordPath(path)
    if (rewritten) return this.listContentBlocks(rewritten)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot list blocks: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    this.assertLiveRecord(spec, record.id, 'resource:read', record)
    const db = this.tags.ensure()
    const rows = listEditorBlocks(db, spec.path, record.id)
    if (rows.length > 0) return rows
    const stored = readEditorDocRecord(db, spec.path, record.id)
    if (!stored.body) return []
    const parsed = parseMarkdownBlocks(stored.body)
    return parsed.doc.content.map((node, rank) => ({
      blockId: String(node.attrs?.blockId ?? node.attrs?.id ?? ''),
      parentId: '',
      rank,
      type: node.type,
      kind: node.type === 'editorBlock' ? String(node.attrs?.kind ?? 'card') : '',
      plugin: node.type === 'editorBlock' ? String(node.attrs?.plugin ?? '') : '',
      attrs: node.attrs ?? {},
      content: node.content ?? [],
      textPlain: (node.content ?? []).map((c) => c.text ?? '').join(''),
      markdown: parsed.rawBlocks.get(String(node.attrs?.blockId ?? '')) ?? '',
    }))
  }

  async mutateContentBlock(
    path: string,
    input: {
      op: 'replace_block' | 'insert_block' | 'delete_block' | 'patch_block'
      blockId?: string
      afterBlockId?: string
      markdown?: string
      plugin?: string
      data?: Record<string, unknown>
      replace?: boolean
    },
    expectedVersion?: number,
  ) {
    const normalized = normalizeCollectionPath(path)
    return this.serializeContentWrite(normalized, async () => {
      const rewritten = this.rewriteOverviewRecordPath(path)
      const target = rewritten || path
      const parts = splitPath(target)
      if (parts.length !== 2) throw new Error(`cannot mutate block: ${normalizeCollectionPath(target)}`)
      const spec = this.collection(`/${parts[0]}`)
      if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
      if (!spec.update) throw new Error(`collection cannot update: ${spec.path}`)
      const existing = await spec.get(parts[1]!)
      if (!existing) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
      this.assertLiveRecord(spec, existing.id, 'resource:update', existing)
      const db = this.tags.ensure()
      let blockId = input.blockId ?? ''
      let rank: number | undefined
      let version: number | undefined
      if (input.op === 'patch_block') {
        if (!input.blockId) throw new Error('block_id is required for patch_block')
        const res = patchEditorBlock(
          db,
          spec.path,
          existing.id,
          input.blockId,
          { plugin: input.plugin, data: input.data, replace: input.replace },
          { expectedVersion },
        )
        version = res.version
      } else {
        const res = mutateEditorBlock(
          db,
          spec.path,
          existing.id,
          input.op === 'delete_block'
            ? { op: 'delete_block', blockId: String(input.blockId ?? '') }
            : input.op === 'replace_block'
              ? { op: 'replace_block', blockId: String(input.blockId ?? ''), markdown: input.markdown }
              : { op: 'insert_block', afterBlockId: input.afterBlockId, markdown: input.markdown },
          { expectedVersion },
        )
        blockId = res.blockId
        rank = res.rank
        version = res.version
      }
      const latest = readEditorDocRecord(db, spec.path, existing.id)
      const schema = schemaFor(spec)
      const field = schema.contentField ?? 'content'
      const record = await spec.update(existing.id, { [field]: latest.body }, { persistContent: false })
      await this.stampActor(spec.path, record.id)
      this.refreshContentRefs(spec, this.withBanner(spec, record))
      this.notifyContent(`${spec.path}/${record.id}`)
      if (spec.path === PAGES_COLLECTION_PATH) {
        const fields = this.snapshotPageFields(spec, record)
        await this.recordPageRevisionSafe({
          recordId: record.id,
          op: 'content',
          title: String(fields.title ?? record.title ?? ''),
          body: latest.body,
          docJson: latest.doc ? JSON.stringify(latest.doc) : '',
          fields,
        })
      }
      return { blockId, rank, version, value: latest.body, ...(latest.doc ? { doc: latest.doc } : {}) }
    })
  }

  private snapshotPageFields(spec: CollectionSpec, row: DbRecord): Record<string, unknown> {
    const decorated = this.decorateRecord(spec, row)
    const tag = normalizeSchemaValue(decorated.tag)
    return {
      title: String(decorated.title ?? ''),
      emoji: String(decorated.emoji ?? ''),
      parentId: String(decorated.parentId ?? ''),
      dependsOn: Array.isArray(decorated.dependsOn) ? decorated.dependsOn.map(String) : [],
      tag,
    }
  }

  private diffPageFields(before: Record<string, unknown>, after: Record<string, unknown>): PageRevisionFieldChange[] {
    const out: PageRevisionFieldChange[] = []
    const basic: Array<[string, string]> = [
      ['title', '标题'],
      ['emoji', '图标'],
      ['parentId', '父级'],
      ['dependsOn', '依赖'],
    ]
    for (const [key, label] of basic) {
      if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
        out.push({ field: key, label, before: before[key] ?? null, after: after[key] ?? null })
      }
    }
    const beforeTag = normalizeSchemaValue(before.tag)
    const afterTag = normalizeSchemaValue(after.tag)
    const tagLabelOf = (tagId: string) => this.tags.get(tagId)?.label?.trim() || tagId
    if (JSON.stringify(beforeTag.tags) !== JSON.stringify(afterTag.tags)) {
      out.push({
        field: 'tag',
        label: '标签',
        before: beforeTag.tags.map(tagLabelOf),
        after: afterTag.tags.map(tagLabelOf),
      })
    }
    const allTagIds = new Set([...Object.keys(beforeTag.values), ...Object.keys(afterTag.values)])
    for (const tagId of allTagIds) {
      const pack = this.tags.get(tagId)
      const prevVals = (beforeTag.values[tagId] ?? {}) as Record<string, unknown>
      const nextVals = (afterTag.values[tagId] ?? {}) as Record<string, unknown>
      const propKeys = new Set([...Object.keys(prevVals), ...Object.keys(nextVals)])
      for (const propKey of propKeys) {
        const bv = prevVals[propKey] ?? null
        const av = nextVals[propKey] ?? null
        if (JSON.stringify(bv) === JSON.stringify(av)) continue
        const propSpec = pack?.fields.find((item) => item.key === propKey)
        out.push({
          field: `tag::${tagId}::${propKey}`,
          label: propSpec?.label?.trim() || propKey,
          before: bv,
          after: av,
        })
      }
    }
    return out
  }

  private async currentRevisionActor(): Promise<PageRevisionActor> {
    try {
      const person = await resolveCurrentPerson(this.actorHost())
      if (person.kind === 'agent') {
        return {
          kind: 'agent',
          id: person.sessionId ?? '',
          name: person.name || 'Agent',
          sessionId: person.sessionId ?? '',
        }
      }
      return {
        kind: 'user',
        id: person.accountId ?? '',
        name: person.name || '用户',
      }
    } catch {
      return { kind: 'user', id: currentAccountId(), name: '用户' }
    }
  }

  private async recordPageRevisionSafe(input: {
    recordId: string
    op: PageRevisionOp
    title: string
    body: string
    docJson?: string
    fields: Record<string, unknown>
    changes?: PageRevisionFieldChange[]
    restoreFromVersion?: number
  }) {
    try {
      const actor = await this.currentRevisionActor()
      return this.revisions.record(this.tags.ensure(), { ...input, actor })
    } catch {
      /* 历史记录失败不影响主写入流程 */
      return null
    }
  }

  async listPageRevisions(recordId: string, opts?: { limit?: number; offset?: number }) {
    const spec = this.collection(PAGES_COLLECTION_PATH)
    if (!spec) throw new Error(`unknown collection: ${PAGES_COLLECTION_PATH}`)
    const current = await spec.get(recordId)
    if (!current) throw new Error(`unknown record: ${PAGES_COLLECTION_PATH}/${recordId}`)
    this.assertLiveRecord(spec, current.id, 'resource:read', current)
    return this.revisions.list(this.tags.ensure(), current.id, opts)
  }

  async getPageRevision(recordId: string, revisionId: number) {
    const spec = this.collection(PAGES_COLLECTION_PATH)
    if (!spec) throw new Error(`unknown collection: ${PAGES_COLLECTION_PATH}`)
    const current = await spec.get(recordId)
    if (!current) throw new Error(`unknown record: ${PAGES_COLLECTION_PATH}/${recordId}`)
    this.assertLiveRecord(spec, current.id, 'resource:read', current)
    const rev = this.revisions.get(this.tags.ensure(), current.id, revisionId)
    if (!rev) throw new Error(`unknown record: revision/${revisionId}`)
    return rev
  }

  async restorePageRevision(recordId: string, revisionId: number) {
    const spec = this.collection(PAGES_COLLECTION_PATH)
    if (!spec || !spec.update) throw new Error(`unknown collection: ${PAGES_COLLECTION_PATH}`)
    const current = await spec.get(recordId)
    if (!current) throw new Error(`unknown record: ${PAGES_COLLECTION_PATH}/${recordId}`)
    this.assertLiveRecord(spec, current.id, 'resource:update', current)
    const rev = this.revisions.get(this.tags.ensure(), current.id, revisionId)
    if (!rev) throw new Error(`unknown record: revision/${revisionId}`)

    const beforeFields = this.snapshotPageFields(spec, current)
    const restoredFields = rev.fields ?? {}
    const updatePatch: Record<string, unknown> = {}
    if (typeof restoredFields.title === 'string' && restoredFields.title.trim()) {
      updatePatch.title = restoredFields.title
    } else if (rev.title) {
      updatePatch.title = rev.title
    }
    if (typeof restoredFields.parentId === 'string') {
      const nextParent = restoredFields.parentId.trim()
      if (!nextParent || (nextParent !== current.id && (await spec.get(nextParent)))) {
        updatePatch.parentId = nextParent
      }
    }
    if (Array.isArray(restoredFields.dependsOn)) {
      const validDeps: string[] = []
      for (const dep of restoredFields.dependsOn.map(String)) {
        if (dep && dep !== current.id && (await spec.get(dep))) validDeps.push(dep)
      }
      updatePatch.dependsOn = validDeps
    }

    let record = Object.keys(updatePatch).length ? await spec.update(current.id, updatePatch) : current
    if (typeof restoredFields.emoji === 'string') {
      const meta = this.tags.writeRecordMeta(spec.path, record.id, { emoji: restoredFields.emoji })
      record = { ...record, ...(meta.emoji !== null ? { emoji: meta.emoji } : {}) }
    }
    if (restoredFields.tag !== undefined) {
      const pruned = pruneSchemaValue(normalizeSchemaValue(restoredFields.tag), this.tags.list())
      record = { ...record, tag: this.persistRecordTag(spec, record.id, pruned, record) }
    }

    let restoredDoc: EditorDoc | null = null
    if (rev.docJson) {
      try {
        const parsed = JSON.parse(rev.docJson) as unknown
        if (isEditorDoc(parsed)) restoredDoc = parsed
      } catch {
        /* ignore */
      }
    }
    await this.writeContent(`${PAGES_COLLECTION_PATH}/${current.id}`, rev.body, undefined, {
      skipRevision: true,
      doc: restoredDoc,
      force: true,
    })
    await this.stampActor(spec.path, record.id)
    this.indexTagRecord(spec, this.decorateRecord(spec, record))
    this.refreshContentRefs(spec, this.withBanner(spec, record))
    this.bump(spec.path)

    const afterFields = this.snapshotPageFields(spec, record)
    const changes = this.diffPageFields(beforeFields, afterFields)
    const createdRev = await this.recordPageRevisionSafe({
      recordId: record.id,
      op: 'restore',
      title: String(afterFields.title ?? record.title ?? ''),
      body: rev.body,
      fields: afterFields,
      changes,
      restoreFromVersion: rev.version,
    })
    this.logMemberActivity({
      action: 'record.update',
      collection: spec.path,
      recordId: record.id,
      recordTitle: String(afterFields.title ?? record.title ?? record.id),
      detail: `恢复到版本 #${rev.version}`,
    })
    return {
      ok: true,
      revision: createdRev,
      value: withoutContent(spec, this.withBanner(spec, this.decorateRecord(spec, record))),
      body: rev.body,
    }
  }

  async contentTitle(path: string) {
    const parts = splitPath(path)
    if (parts.length !== 2) return path
    const spec = this.collection(`/${parts[0]}`)
    const record = spec ? await spec.get(parts[1]!) : null
    const title = String(record?.title ?? record?.name ?? '').trim()
    return title || parts[1] || path
  }

  private docAssetHost(): DocAssetEditHost {
    return {
      collection: (pathOrId) => this.collection(pathOrId),
      content: (path) => this.content(path),
      writeContent: (path, value, expectedVersion, opts) => this.writeContent(path, value, expectedVersion, opts),
      listContentBlocks: (path) => this.listContentBlocks(path),
      mutateContentBlock: (path, input, expectedVersion) => this.mutateContentBlock(path, input, expectedVersion),
      contentTitle: (path) => this.contentTitle(path),
      assertLiveRecord: (spec, id, action, record) => this.assertLiveRecord(spec, id, action, record),
      tags: this.tags,
      assets: this.assets,
      recordContentEdit: async (path, before, after, title) => {
        await this.ctx.get('contentTurns')?.recordEdit(path, before, after, title)
      },
      broadcast: (type, payload) => {
        getHttpPort(this.ctx)?.broadcast?.(type, payload)
      },
    }
  }

  async editContent(path: string, args: Record<string, unknown> = {}) {
    return executeEditContent(this.docAssetHost(), path, args)
  }

  async editAsset(path: string, args: Record<string, unknown> = {}) {
    return executeEditAsset(this.docAssetHost(), path, args)
  }

  async editDoc(path: string, args: Record<string, unknown> = {}) {
    return executeEditDoc(this.docAssetHost(), path, args)
  }
}

export const name = 'core-file-system'
export const inject = ['tools', 'http']

export function apply(ctx: Context) {
  const db = new DatabaseService(ctx)
  db.tags.open(biuSqlitePath())
  const assets = db.assets
  const savedViews = new SavedViewsStore()
  savedViews.open(process.env.VITEST ? ':memory:' : biuSqlitePath())
  db.savedViews = savedViews
  ctx.on('workspace/deleted', ({ workspaceId }) => {
    if (workspaceId) savedViews.clearWorkspace(workspaceId)
    db.purgeWorkspaceCaches()
  })
  db.recordViews.open(biuSqlitePath())
  const account = getAccountService(ctx)
  savedViews.setWorkspaceResolver(() => resolveScopedWorkspaceId(ctx))
  const authorizeViewRecord = (
    workspaceId: string,
    collection: string,
    view: { id: string },
    accountId: string,
    action: 'resource:read' | 'resource:update' | 'resource:manage-permissions' | 'resource:delete',
  ) => {
    if (!account?.authorization || !workspaceId || !accountId) {
      return { allowed: true as const, effectiveRole: 'owner' as const }
    }
    const recId = viewRecordId(collection, view.id)
    if (!recId) return { allowed: false as const, effectiveRole: 'viewer' as const }
    return account.authorization.authorize(
      { type: 'account', accountId, workspaceId },
      action,
      { type: 'record', workspaceId, collection: VIEWS_COLLECTION_PATH, recordId: recId },
    )
  }
  savedViews.setPolicyGuard({
    workspaceOwner: (workspaceId) => account?.store?.workspaceOwnerId?.(workspaceId) ?? null,
    isWorkspaceAdmin: (workspaceId, accountId) => {
      if (!account?.store || !workspaceId || !accountId) return true
      if (account.store.workspaceOwnerId?.(workspaceId) === accountId) return true
      const role = account.store.memberRole?.(accountId, workspaceId)
      return role === 'owner' || role === 'admin'
    },
    isInternalMember: (workspaceId, accountId) => {
      if (!account?.store || !workspaceId || !accountId) return true
      const member = account.store.memberById?.(workspaceId, accountId)
      return !member || member.member_kind === 'member'
    },
    memberViewGrantCount: (workspaceId, viewId) =>
      account?.store?.memberViewGrantCount?.(workspaceId, viewId) ?? 0,
    onMemberViewChanged: () => {
      account?.authorization?.invalidateAll()
    },
    canSeeView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:read').allowed,
    canModifyView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:update').allowed,
    canManageView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:manage-permissions').allowed,
    canRemoveView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:delete').allowed,
    viewRoleFor: (workspaceId, collection, view, accountId) => {
      const decision = authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:read')
      return decision.allowed ? decision.effectiveRole : null
    },
    shareScopesFor: (workspaceId) =>
      account?.store?.collectionOwnership?.(workspaceId, VIEWS_COLLECTION_PATH) ?? new Map(),
    externalSharedIdsFor: (workspaceId) => {
      const set = new Set<string>(
        account?.store?.collectionExternalSharedIds?.(workspaceId, VIEWS_COLLECTION_PATH) ?? [],
      )
      for (const share of db.shares.listRecords(VIEWS_COLLECTION_PATH)) {
        if (!share.workspaceId || share.workspaceId === workspaceId) {
          if (share.recordId) set.add(share.recordId)
        }
      }
      return set
    },
    onCreated: (workspaceId, collection, view, ownerAccountId, initialPolicy) => {
      if (!workspaceId || !account?.store?.attachAs) return
      const recId = viewRecordId(collection, view.id)
      if (!recId) return
      const ownerId = ownerAccountId || account.store.workspaceOwnerId?.(workspaceId) || ''
      if (!ownerId) return
      account.store.attachAs(workspaceId, VIEWS_COLLECTION_PATH, recId, ownerId, {
        accessMode: initialPolicy?.accessMode ?? 'private',
        memberDefaultRole: initialPolicy?.memberDefaultRole ?? 'viewer',
      })
    },
    onRemoved: (workspaceId, collection, viewId) => {
      const recId = viewRecordId(collection, viewId)
      if (!recId) return
      if (workspaceId) {
        account?.store?.detachRecord?.(workspaceId, VIEWS_COLLECTION_PATH, recId)
      }
      db.shares.revokeRecord(VIEWS_COLLECTION_PATH, recId)
    },
  })
  const activeDataLocation = (): 'device' | 'cloud' => {
    if (getRuntimePolicy().hostMode === 'cloud') return 'cloud'
    const workspaceId = account?.store?.activeWorkspaceId?.()
    return workspaceId && account?.workspaceLocation?.(workspaceId) === 'cloud' ? 'cloud' : 'device'
  }
  db.viewCatalog = savedViews
  account?.authorization?.setMemberViewLockChecker((workspaceId, viewId) =>
    savedViews.isLockedMemberView(workspaceId, viewId),
  )
  account?.authorization?.setMemberViewMatcher((workspaceId, viewId, accountId) => {
    if (!account.store) return false
    const view = savedViews.getMemberView(workspaceId, viewId)
    if (!view || !view.locked) return false
    const member = account.store.memberById?.(workspaceId, accountId)
    if (!member) return false
    const memberSpec = db.collection(WORKSPACE_MEMBERS_COLLECTION_PATH)
    const baseRow: DbRecord = {
      id: member.id,
      title: member.name || member.email,
      name: member.name,
      email: member.email,
      role: member.role,
      membershipKind: member.member_kind,
      joinedAt: member.created_at,
    }
    const taggedRow = memberSpec ? db.applyTagOverlay(memberSpec, baseRow) : baseRow
    const filter: Record<string, unknown> = { ...(view.filters ?? {}) }
    if (view.filterTree) filter.$tree = view.filterTree
    return matchListFilterRecord(taggedRow, filter, memberSpec?.schema as never, db.tags.list())
  })
  const shares = db.shares
  shares.open(process.env.VITEST ? ':memory:' : biuSqlitePath())
  const tags = db.tags
  db.register(dataCollection(() => db.collectionsList()))
  db.register(viewsCollection(savedViews, () => db.collectionsList().map((item) => db.publishCollection(item)), () => currentAccountId()))
  db.register(tagsCollection(tags, () => db.collectionsList().map((item) => ({
    id: item.id,
    path: item.path,
    label: item.label ?? item.id,
  }))))
  const sqlitePath = biuSqlitePath()
  const gcHooks = () => {
    let notices: AssetGcNoticeSink | undefined
    try {
      notices = ctx.get('notices') as AssetGcNoticeSink | undefined
    } catch {
      notices = undefined
    }
    return {
      db: db.tags.ensure(),
      assetsDir: db.assets.root(),
      sqlitePath,
      notices,
    }
  }
  db.register(trashCollection(db, gcHooks))
  db.recycleAssets = () => {
    if (process.env.VITEST) return
    void runWorkspaceAssetGc(gcHooks())
  }
  ctx.effect(() => {
    if (!process.env.VITEST) void runWorkspaceAssetGc(gcHooks())
    const tick = setInterval(() => {
      if (process.env.VITEST) return
      void runWorkspaceAssetGc(gcHooks())
    }, ASSET_GC_INTERVAL_MS)
    tick.unref()
    return () => clearInterval(tick)
  }, 'core-file-system.asset-gc')
  const contentTurns = new ContentTurnService(ctx).open(
    process.env.VITEST ? ':memory:' : dataPath(dataHome(), 'content-turns.json'),
  )
  ctx.http.route('GET', '/api/content-turns/file', async (route) => {
    const session = String(route.query.get('session') ?? '').trim()
    const turn = Number(route.query.get('turn'))
    const path = String(route.query.get('path') ?? '').trim()
    if (getRuntimePolicy().authzMode === 'rbac') {
      const accountId = currentAccountId().trim()
      const canReadSession = Boolean(accountId && session && getAccountPort(ctx)?.store?.canReadRecord?.('/agents', session))
      if (!canReadSession) {
        route.send(403, { error: '无权访问该会话的内容变更快照' })
        return
      }
      if (path.startsWith('/')) {
        try {
          await db.requirePath(path, 'resource:read')
        } catch {
          route.send(403, { error: '无权访问目标文档的内容变更快照' })
          return
        }
      }
    }
    const file = contentTurns.snapshot(session, turn, path)
    if (!file) {
      route.send(404, { error: 'missing' })
      return
    }
    route.send(200, { before: file.before, after: file.after })
  })
  registerDatabaseTools(ctx, db)

  registerDatabaseHttpRoutes(ctx, db, { savedViews, shares, tags, assets, activeDataLocation })
}
