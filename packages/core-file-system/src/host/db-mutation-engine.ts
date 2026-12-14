import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  deleteEditorContent,
  deleteEditorContentAsync,
  readEditorDocRecord,
  readEditorDocRecordAsync,
} from '@biu/host-storage/editor-content'
import { createSqlParams, queryNativeOrFallback, queryOneNativeOrFallback } from '@biu/host-storage/sql-portable'
import { getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { AccountService } from '@biu/host-account'
import type { Action as PermissionAction, AuthorizationService } from '@biu/host-account/authorization'
import type { Context } from 'cordis'
import {
  emptySchemaValue,
  hasCollectionDeleteQuery,
  isAssignableRecordId,
  normalizeSchemaValue,
  sanitizeTagValuesPatch,
  type CollectionListQuery,
  type CollectionSpec,
  type DbRecord,
  type FsdbRecordDelta,
  type ListPage,
  type PersonValue,
} from '@biu/type-file-system'
import type { PageBanner } from '../page-banner.ts'
import {
  AGENTS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  MCP_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  isPersonalOnlyCollection,
  normalizeCollectionPath,
  splitResourcePath,
} from '../paths.ts'
import { matchActionWhen } from '../shared/fields.ts'
import {
  type DatabaseAccessPolicy,
  isBuiltinPluginRecord,
  isBuiltinPluginRow,
  isRecordInWorkspace,
} from './access-policy.ts'
import { overviewRecord } from './data-collection.ts'
import type { DatabaseContentRevisions } from './db-content-revisions.ts'
import type { DatabaseQueryEngine } from './db-query-engine.ts'
import {
  HARD_DELETE_PATHS,
  collectCascadeDescendants,
  isEditorContentSpec,
  partitionCollectionRowsByTrashAsync,
  rowIdOfView,
  schemaFor,
  splitPath,
  viewRowKeys,
  withoutContent,
} from './db-query-helpers.ts'
import type { PageRevisionStore } from './page-revisions-store.ts'
import {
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
import type { SharesStore } from './shares-store.ts'
import { parseStampRecordId } from './tags-collection.ts'
import type { TagStore } from './tags-store.ts'

export type DatabaseMutationHost = {
  ctx: Context
  tags: TagStore
  shares: SharesStore
  revisions: PageRevisionStore
  access: DatabaseAccessPolicy
  query: DatabaseQueryEngine
  contentService: DatabaseContentRevisions
  getViewCatalog: () =>
    | {
        remove?(id: string, accountId?: string): unknown
        runWithWarmedPolicyAsync?<T>(accountId: string, fn: () => Promise<T> | T, explicitWorkspaceId?: string): Promise<T>
        flushAsync?(): Promise<void>
      }
    | undefined
  getRecycleAssets: () => (() => void) | undefined
  collection: (pathOrId: string) => CollectionSpec | undefined
  collections: () => Iterable<CollectionSpec>
  collabStore: () => AccountService['store'] | undefined
  authorization: () => AuthorizationService | undefined
  deviceWorkspace: () => boolean
  markDeviceRecord: (collection: string, id: string) => void
  rememberScopeAsync: (collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') => Promise<void>
  markPublicViewAsync: (collection: string, recordId: string) => Promise<void>
  attachWorkspaceRecord: (
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) => void
  attachWorkspaceRecordAsync?: (
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) => Promise<void>
  stampPluginCreateScope: (recordId: string, args?: Record<string, unknown>) => void
  stampPluginCreateScopeAsync?: (recordId: string, args?: Record<string, unknown>) => Promise<void>
  rewriteOverviewRecordPath: (path: string) => string
  requirePath: (path: string, action: PermissionAction) => Promise<void>
  visibleRecords: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action?: PermissionAction,
  ) => T[]
  visibleRecordsAsync?: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action?: PermissionAction,
  ) => Promise<T[]>
  assertLiveRecord: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => void
  assertLiveRecordAsync?: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => Promise<void>
  collectionCanUpdate: (spec: CollectionSpec) => boolean
  decorateRecord: (spec: CollectionSpec, row: DbRecord) => DbRecord
  decorateRecordAsync?: (spec: CollectionSpec, row: DbRecord) => Promise<DbRecord>
  withBanner: (spec: CollectionSpec, row: DbRecord) => DbRecord
  stampActor: (collection: string, recordId: string) => Promise<void>
  persistRecordTag: (spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) => unknown
  persistRecordTagAsync?: (spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) => Promise<unknown>
  indexTagRecord: (spec: CollectionSpec, record: DbRecord) => void
  indexTagRecordAsync?: (spec: CollectionSpec, record: DbRecord) => Promise<void>
  refreshContentRefs: (spec: CollectionSpec, record: DbRecord, refreshBody?: boolean, knownBody?: string, decorated?: DbRecord) => void
  refreshContentRefsAsync?: (spec: CollectionSpec, record: DbRecord, refreshBody?: boolean, knownBody?: string, decorated?: DbRecord) => Promise<void>
  disposeSessionAgents: (ids: string[]) => void
  notifyContent: (path: string) => void
  notifyContentAsync?: (path: string) => Promise<void>
  notifyViewCatalog: (path?: string) => void
  deltaBroadcastVisibility: (collectionPath: string, recordId: string, row?: DbRecord) => 'workspace' | 'private' | 'fallback'
  deltaBroadcastVisibilityAsync?: (collectionPath: string, recordId: string, row?: DbRecord) => Promise<'workspace' | 'private' | 'fallback'>
  bump: (path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean; workspaceId?: string }) => void
  withBatchBump: <T>(run: () => Promise<T>) => Promise<T>
  list: (path: string, filter?: Record<string, unknown>, page?: ListPage) => ReturnType<DatabaseQueryEngine['list']>
  logMemberActivity: (input: {
    action: string
    collection: string
    recordId?: string
    recordTitle?: string
    detail?: string
  }) => void
}

import {
  isSqliteTxActive,
  isSqliteTxOwnedByCurrentContext,
  nextSqliteSavepointName,
  runInSqliteTx,
} from './sqlite-tx.ts'

export { isSqliteTxActive, isSqliteTxOwnedByCurrentContext, runInSqliteTx }

export class DatabaseMutationEngine {
  constructor(private readonly host: DatabaseMutationHost) {}

  private async getRecordShallow(spec: CollectionSpec, id: string): Promise<DbRecord | null> {
    if (isEditorContentSpec(spec) && spec.path === PAGES_COLLECTION_PATH && spec.listPage) {
      const rows = await spec.list({ ids: [id] })
      const hit = rows.find((row) => row.id === id)
      if (hit) return hit
    }
    return (await spec.get(id)) ?? null
  }

  private async fetchRowsByIds(spec: CollectionSpec, rawIds: string[]): Promise<DbRecord[]> {
    const uniqueIds = [...new Set(rawIds.map(String).filter(Boolean))]
    if (!uniqueIds.length) return []
    if (spec.path === PAGES_COLLECTION_PATH && spec.listPage) {
      const rows = await spec.list({ ids: uniqueIds })
      const idSet = new Set(uniqueIds)
      return rows.filter((row) => idSet.has(String(row.id)))
    }
    if (typeof spec.get === 'function') {
      const fetched = await Promise.all(uniqueIds.map((id) => spec.get(id)))
      return fetched.filter((row): row is DbRecord => Boolean(row))
    }
    const idSet = new Set(uniqueIds)
    const rows = await spec.list({ ids: uniqueIds })
    return rows.filter((row) => idSet.has(String(row.id)))
  }

  private useAsyncAuthz(): boolean {
    return this.host.tags.hasSqlDriver() || this.host.collabStore()?.sql?.dialect === 'postgres'
  }

  private async partitionRowsByTrashAsync(spec: CollectionSpec, rows: DbRecord[]): Promise<{ live: DbRecord[]; trash: DbRecord[] }> {
    const deleted = await this.host.tags.deletedIdsAsync(spec.path)
    return partitionCollectionRowsByTrashAsync(spec.path, rows, deleted, this.host.collabStore())
  }

  private async isSqlBackedPagesAsync(sampleId: string): Promise<boolean> {
    if (!sampleId) return false
    const driver = this.host.tags.driverFor()
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const hit = await queryOneNativeOrFallback(driver, `SELECT 1 FROM pages WHERE id = ${p.add(sampleId)} LIMIT 1`, p.params)
        return Boolean(hit)
      } catch {
        return false
      }
    }
    try {
      const db = this.host.tags.ensure()
      const hit = db.prepare('SELECT 1 FROM pages WHERE id = ? LIMIT 1').get(sampleId)
      return Boolean(hit)
    } catch {
      return false
    }
  }

  private async querySqlPageDescendantsAsync(rootIds: string[]): Promise<DbRecord[]> {
    if (!rootIds.length) return []
    const driver = this.host.tags.driverFor()
    if (!driver) return this.querySqlPageDescendants(rootIds)
    const visited = new Set<string>(rootIds.map(String))
    let frontier = [...visited]
    const found: DbRecord[] = []
    const chunkSize = driver.dialect === 'postgres' ? 2000 : 200
    while (frontier.length > 0) {
      const nextFrontier: string[] = []
      for (let i = 0; i < frontier.length; i += chunkSize) {
        const chunk = frontier.slice(i, i + chunkSize)
        const p = createSqlParams(driver.dialect)
        const inClause = p.inList(chunk)
        const rows = await queryNativeOrFallback<{
          id: string
          title: string
          parent_id: string | null
          depends_on_json: string
          emoji: string
          created_at: number
          updated_at: number
        }>(
          driver,
          `SELECT id, title, parent_id, depends_on_json, emoji, created_at, updated_at
           FROM pages WHERE parent_id ${inClause}`,
          p.params,
        )
        for (const r of rows) {
          if (visited.has(r.id)) continue
          visited.add(r.id)
          nextFrontier.push(r.id)
          let dependsOn: string[] = []
          try {
            const parsed = JSON.parse(r.depends_on_json || '[]')
            if (Array.isArray(parsed)) dependsOn = parsed.map(String)
          } catch {
            dependsOn = []
          }
          found.push({
            id: r.id,
            title: r.title,
            parentId: r.parent_id ?? null,
            dependsOn,
            emoji: r.emoji ?? '',
            createdAt: Number(r.created_at) || 0,
            updatedAt: Number(r.updated_at) || 0,
          })
        }
      }
      frontier = nextFrontier
    }
    return found
  }

  private async querySqlPageDirectChildrenIdsAsync(parentIds: string[]): Promise<string[]> {
    if (!parentIds.length) return []
    const driver = this.host.tags.driverFor()
    if (!driver) return this.querySqlPageDirectChildrenIds(parentIds)
    const out: string[] = []
    const purgedSet = new Set(parentIds.map(String))
    const chunkSize = driver.dialect === 'postgres' ? 2000 : 200
    for (let i = 0; i < parentIds.length; i += chunkSize) {
      const chunk = parentIds.slice(i, i + chunkSize)
      const p = createSqlParams(driver.dialect)
      const inClause = p.inList(chunk)
      const rows = await queryNativeOrFallback<{ id: string }>(
        driver,
        `SELECT id FROM pages WHERE parent_id ${inClause}`,
        p.params,
      )
      for (const r of rows) {
        if (r.id && !purgedSet.has(r.id)) out.push(r.id)
      }
    }
    return out
  }

  private querySqlPageDescendants(rootIds: string[]): DbRecord[] {
    if (!rootIds.length) return []
    const db = this.host.tags.ensure()
    const visited = new Set<string>(rootIds.map(String))
    let frontier = [...visited]
    const found: DbRecord[] = []
    while (frontier.length > 0) {
      const nextFrontier: string[] = []
      // SQLite max host params safety: chunk by 200
      for (let i = 0; i < frontier.length; i += 200) {
        const chunk = frontier.slice(i, i + 200)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT id, title, parent_id, depends_on_json, emoji, created_at, updated_at
             FROM pages WHERE parent_id IN (${placeholders})`,
          )
          .all(...chunk) as Array<{
          id: string
          title: string
          parent_id: string | null
          depends_on_json: string
          emoji: string
          created_at: number
          updated_at: number
        }>
        for (const r of rows) {
          if (visited.has(r.id)) continue
          visited.add(r.id)
          nextFrontier.push(r.id)
          let dependsOn: string[] = []
          try {
            const parsed = JSON.parse(r.depends_on_json || '[]')
            if (Array.isArray(parsed)) dependsOn = parsed.map(String)
          } catch {
            dependsOn = []
          }
          found.push({
            id: r.id,
            title: r.title,
            parentId: r.parent_id ?? null,
            dependsOn,
            emoji: r.emoji ?? '',
            createdAt: Number(r.created_at) || 0,
            updatedAt: Number(r.updated_at) || 0,
          })
        }
      }
      frontier = nextFrontier
    }
    return found
  }

  private querySqlPageDirectChildrenIds(parentIds: string[]): string[] {
    if (!parentIds.length) return []
    const db = this.host.tags.ensure()
    const out: string[] = []
    const purgedSet = new Set(parentIds.map(String))
    for (let i = 0; i < parentIds.length; i += 200) {
      const chunk = parentIds.slice(i, i + 200)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT id FROM pages WHERE parent_id IN (${placeholders})`)
        .all(...chunk) as Array<{ id: string }>
      for (const r of rows) {
        if (r.id && !purgedSet.has(r.id)) out.push(r.id)
      }
    }
    return out
  }

  private notifyContent(path: string) {
    this.host.notifyContent(path)
  }

  private notifyViewCatalog(path?: string) {
    this.host.notifyViewCatalog(path)
  }

  /** 当前账号能读到的记录，带上正文与创建人/编辑人/分享范围等元数据，给本机和集中部署对拷。 */
  async syncedRecords() {
    const out: Array<{ path: string; records: DbRecord[] }> = []
    for (const spec of this.host.collections()) {
      if (!spec.list || !spec.get || spec.path === '/views') continue
      try {
        const listed = await this.host.list(spec.path)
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

  /** 按 id 写入。cache/云端权威拉取传 force=true，同步正文、创建人/编辑人/标签/分享范围。 */
  async applySynced(path: string, records: DbRecord[], options?: { force?: boolean }): Promise<boolean> {
    const spec = this.host.collection(path)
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
          const prevMeta = await this.host.tags.recordMetaAsync(spec.path, id)
          await this.host.tags.writeRecordMetaAsync(spec.path, id, metaPatch)
          const nextMeta = await this.host.tags.recordMetaAsync(spec.path, id)
          if (JSON.stringify(prevMeta) !== JSON.stringify(nextMeta)) changed = true
        }
        // 同步分享范围（personal / workspace / shared）
        const shareScope = String(rec.shareScope ?? '').trim()
        if (shareScope === 'shared') {
          await this.host.markPublicViewAsync(spec.path, id)
        } else if (shareScope === 'workspace' || shareScope === 'personal') {
          await this.host.rememberScopeAsync(spec.path, id, shareScope)
        }
      } catch (error) {
        console.warn('[replica] skip', path, id, error)
      }
    }
    return changed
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
    const spec = this.host.collection(colPath)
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
        const viewResolved = hasView ? await this.host.query.resolveViewFilterAsync(colPath, options.viewId!) : null
        const mergedFilter: Record<string, unknown> = {
          ...(viewResolved?.filter ?? {}),
          ...(options.filter ?? {}),
        }
        const q = hasQ ? options.q!.trim() : (viewResolved?.q ?? '')
        const listed = (await this.host.list(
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
    const parentField = spec.schema.parentField
    const hasParentMove = Boolean(
      parentField && this.host.authorization() && targets.some((t) => parentField in t.fields),
    )
    const hasDriver = this.host.tags.hasSqlDriver()
    const tagsDb = hasDriver ? null : this.host.tags.ensure()
    const useSingleTx = Boolean(tagsDb && !hasParentMove && targets.length > 0)
    await this.host.withBatchBump(async () => {
      const runAll = async () => {
        for (const target of targets) {
          const useSavepoint = Boolean(tagsDb && useSingleTx && isSqliteTxActive(tagsDb))
          const spName = useSavepoint ? nextSqliteSavepointName('batch_update_item') : ''
          if (spName && tagsDb) tagsDb.exec(`SAVEPOINT ${spName}`)
          try {
            await this.update(`${colPath}/${target.id}`, structuredClone(target.fields))
            if (spName && tagsDb) tagsDb.exec(`RELEASE SAVEPOINT ${spName}`)
            updatedIds.push(target.id)
          } catch (error) {
            if (spName && tagsDb) {
              try {
                tagsDb.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
                tagsDb.exec(`RELEASE SAVEPOINT ${spName}`)
              } catch {
                /* ignore */
              }
            }
            failed.push({ id: target.id, error: error instanceof Error ? error.message : String(error) })
          }
        }
      }
      if (useSingleTx && tagsDb) {
        await runInSqliteTx(tagsDb, runAll)
      } else {
        await runAll()
      }
    })
    if (updatedIds.length > 0) this.host.bump(colPath)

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

  /**
   * Keep the actor's RBAC collection scan alive for the whole mutation lifecycle (assert → write → decorate →
   * refreshContentRefs) so `resource_policies` is read once instead of after every refCount drop to zero.
   * Authorization writes (attach / move) still drop the scan themselves, so this never serves stale grants.
   */
  private async withCollectionPreload<T>(collection: string, run: () => Promise<T>): Promise<T> {
    const authorization = this.host.authorization()
    if (!authorization || typeof authorization.releaseCollection !== 'function') {
      return run()
    }
    const useAsync = this.useAsyncAuthz()
    const actor =
      useAsync && typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
    if (!actor) return run()
    if (useAsync && typeof authorization.preloadCollectionAsync === 'function') {
      await authorization.preloadCollectionAsync(actor.workspaceId, collection, actor.accountId)
    } else if (typeof authorization.preloadCollection === 'function') {
      authorization.preloadCollection(actor.workspaceId, collection, actor.accountId)
    } else {
      return run()
    }
    try {
      return await run()
    } finally {
      authorization.releaseCollection(actor.workspaceId, collection, actor.accountId)
    }
  }

  private mutationCollection(path: string): CollectionSpec | undefined {
    const parts = splitPath(path)
    if (!parts.length || parts[0] === 'data') return undefined
    return this.host.collection(`/${parts[0]}`)
  }

  async update(path: string, content: unknown): Promise<{ kind: 'record'; path: string; value: DbRecord }> {
    const spec = splitPath(path).length === 2 ? this.mutationCollection(path) : undefined
    if (!spec) return this.updateNow(path, content)
    return this.withCollectionPreload(spec.path, () => this.updateNow(path, content))
  }

  private async updateNow(path: string, content: unknown): Promise<{ kind: 'record'; path: string; value: DbRecord }> {
    const parts = splitPath(path)
    if (parts.length === 2 && parts[0] === 'data') {
      const stamp = parseStampRecordId(parts[1]!)
      if (stamp && stamp.collection !== DATA_COLLECTION_PATH) {
        const written = await this.update(`${stamp.collection}/${stamp.recordId}`, content)
        if (written.kind !== 'record') return written
        const source = this.host.collection(stamp.collection)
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
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const schema = schemaFor(spec)
    const raw = parseContent(content)
    const bodyKey = spec.schema.contentField
    const touchesBodyInRaw = Boolean(bodyKey && bodyKey in raw)
    const current = touchesBodyInRaw ? await spec.get(parts[1]!) : await this.getRecordShallow(spec, parts[1]!)
    if (!current) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const rawKeys = Object.keys(raw)
    const personalEnableOnly =
      (spec.path === SKILLS_COLLECTION_PATH || spec.path === MCP_COLLECTION_PATH) &&
      rawKeys.length > 0 &&
      rawKeys.every((key) => key === 'enabled')
    const driver = this.host.tags.driverFor()
    if (driver) {
      await this.host.tags.deletedIdsAsync(spec.path)
      await this.host.tags.ensureListCachedAsync()
      if (this.host.shares.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
    }
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, current.id, personalEnableOnly ? 'resource:read' : 'resource:update', current)
    } else {
      this.host.assertLiveRecord(spec, current.id, personalEnableOnly ? 'resource:read' : 'resource:update', current)
    }
    const bannerPatch = takeBannerPatch(raw)
    let decoratedCurrentCache: DbRecord | null = null
    const getDecoratedCurrentAsync = async () => {
      if (decoratedCurrentCache) return decoratedCurrentCache
      const runDecorate = () =>
        this.host.decorateRecordAsync ? this.host.decorateRecordAsync(spec, current) : Promise.resolve(this.host.decorateRecord(spec, current))
      decoratedCurrentCache = driver
        ? await this.host.tags.withPrefetchedOverlaysAsync(
            [{ collection: spec.path, recordId: current.id }],
            { tags: true, meta: true, banners: true, warmList: true },
            runDecorate,
          )
        : await runDecorate()
      return decoratedCurrentCache
    }
    if ('tag' in raw && schema.fields.tag) {
      if (!schema.fields.tag.writable || schema.fields.tag.computed) throw new Error(`field not writable: tag`)
      const existingTag = await this.host.tags.recordTagAsync(spec.path, current.id)
      const fallbackTag = existingTag ?? (await getDecoratedCurrentAsync()).tag
      raw.tag = coerceTagPatch(
        raw.tag,
        normalizeSchemaValue(fallbackTag),
        (tagId) => this.host.tags.get(tagId),
      )
    }
    if (!this.host.collectionCanUpdate(spec)) {
      const keys = Object.keys(raw)
      const overlayKeys = new Set(['tag', 'emoji', 'sortOrder'])
      if ((keys.length && keys.some((key) => !overlayKeys.has(key))) || (!keys.length && !bannerPatch.present)) {
        throw new Error(`collection cannot update: ${spec.path}`)
      }
      const beforeRow = await getDecoratedCurrentAsync()
      let next: DbRecord = { ...beforeRow }
      if ('tag' in raw) {
        if (!schema.fields.tag?.writable || schema.fields.tag.computed) {
          throw new Error(`field not writable: tag`)
        }
        const nextSchema = coerce(schema.fields.tag, raw.tag)
        const persisted =
          driver && this.host.persistRecordTagAsync
            ? await this.host.persistRecordTagAsync(spec, current.id, nextSchema, next)
            : this.host.persistRecordTag(spec, current.id, nextSchema, next)
        next = { ...next, tag: persisted }
      }
      if ('emoji' in raw) {
        if (!schema.fields.emoji?.writable || schema.fields.emoji.computed) {
          throw new Error(`field not writable: emoji`)
        }
        const meta = await this.host.tags.writeRecordMetaAsync(spec.path, current.id, {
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
        const meta = await this.host.tags.writeRecordMetaAsync(spec.path, current.id, {
          sortOrder: String(coerce(schema.fields.sortOrder!, raw.sortOrder) ?? ''),
        })
        next = {
          ...next,
          ...(meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
        }
      }
      if (bannerPatch.present) {
        await this.host.tags.writeRecordBannerAsync(spec.path, current.id, bannerPatch.value)
        next = driver
          ? await this.host.tags.withPrefetchedOverlaysAsync(
              [{ collection: spec.path, recordId: current.id }],
              { banners: true },
              () => this.host.withBanner(spec, next),
            )
          : this.host.withBanner(spec, next)
        if (this.host.notifyContentAsync) await this.host.notifyContentAsync(`${spec.path}/${current.id}`)
        else this.notifyContent(`${spec.path}/${current.id}`)
      }
      if (driver && this.host.refreshContentRefsAsync) {
        await this.host.refreshContentRefsAsync(spec, next, bannerPatch.present, undefined, next)
      } else {
        this.host.refreshContentRefs(spec, next, bannerPatch.present, undefined, next)
      }
      await this.host.stampActor(spec.path, current.id)
      const fastAfterPatch: Record<string, unknown> = {}
      for (const key of Object.keys(raw)) fastAfterPatch[key] = next[key] ?? null
      if (next.updatedAt !== undefined) fastAfterPatch.updatedAt = next.updatedAt
      const fastVis = this.host.deltaBroadcastVisibilityAsync
        ? await this.host.deltaBroadcastVisibilityAsync(spec.path, current.id, next)
        : this.host.deltaBroadcastVisibility(spec.path, current.id, next)
      if (fastVis !== 'fallback') {
        this.host.bump(
          spec.path,
          { op: 'update', collection: spec.path, recordId: current.id, patch: fastAfterPatch, rev: Date.now() },
          { privateDelta: fastVis === 'private' },
        )
      } else {
        this.host.bump(spec.path)
      }
      const beforeSnap: Record<string, unknown> = {}
      const afterSnap: Record<string, unknown> = {}
      for (const key of Object.keys(raw)) {
        beforeSnap[key] = beforeRow[key] ?? null
        afterSnap[key] = next[key] ?? null
      }
      const title = String(next.title ?? next.name ?? current.id).trim() || current.id
      if (Object.keys(beforeSnap).length) {
        await this.host.ctx.get('contentTurns')?.recordUpdate(`${spec.path}/${current.id}`, title, beforeSnap, afterSnap)
      }
      const finalVal = bannerPatch.present
        ? next
        : driver
          ? await this.host.tags.withPrefetchedOverlaysAsync(
              [{ collection: spec.path, recordId: current.id }],
              { banners: true },
              () => this.host.withBanner(spec, next),
            )
          : this.host.withBanner(spec, next)
      return {
        kind: 'record' as const,
        path: `${spec.path}/${current.id}`,
        value: withoutContent(spec, finalVal),
      }
    }
    const patch = pickWritablePatch(schema, raw)
    await assertSameTableLinks(spec, patch, parts[1])
    const authorization = this.host.authorization()
    const actor = authorization
      ? this.useAsyncAuthz() && typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
      : null
    const parentField = spec.schema.parentField
    const hasParentPatch = Boolean(parentField && parentField in patch)
    const nextParentId = hasParentPatch ? String(patch[parentField!] ?? '').trim() : ''
    const moving = Boolean(hasParentPatch && authorization && actor)
    const parentRecordId = moving ? nextParentId : ''
    const resource = actor
      ? { type: 'record' as const, workspaceId: actor.workspaceId, collection: spec.path, recordId: current.id }
      : null
    const parent = actor && parentRecordId
      ? { type: 'record' as const, workspaceId: actor.workspaceId, collection: spec.path, recordId: parentRecordId }
      : null
    if (moving && resource) {
      if (typeof authorization!.validateMoveAsync === 'function') {
        await authorization!.validateMoveAsync(actor!, resource, parent)
      } else {
        authorization!.validateMove(actor!, resource, parent)
      }
    }
    if (nextParentId) {
      if (this.host.assertLiveRecordAsync) {
        await this.host.assertLiveRecordAsync(spec, nextParentId, 'resource:read')
      } else {
        this.host.assertLiveRecord(spec, nextParentId, 'resource:read')
      }
      if (await this.host.access.isRecordTakenByOtherWorkspaceAsync(spec.path, nextParentId)) {
        throw new Error(`unknown record: ${spec.path}/${nextParentId}`)
      }
    }
    const beforePageFields =
      spec.path === PAGES_COLLECTION_PATH
        ? this.host.contentService.snapshotPageFields(spec, current, await getDecoratedCurrentAsync())
        : null
    const touchesBodyInPatch = Boolean(bodyKey && bodyKey in patch)
    const editorBacked = isEditorContentSpec(spec)
    const viewOnly =
      !bannerPatch.present &&
      Object.keys(patch).length > 0 &&
      Object.keys(patch).every((key) => ['views', 'propViews', 'layouts'].includes(key))
    const skipSharedMeta = viewOnly || personalEnableOnly
    const persistedTag = Boolean(schema.fields.tag && 'tag' in patch)
    // Record write + actor stamp + meta/tag/banner overlays + tag index + content_refs + page field revision:
    // - On legacy sync SQLite (!driver && !moving), coalesce into ONE SQLite tx (1 COMMIT / fsync).
    // - On native async SqlDriverPort (driver), run 100% natively async without touching tags.ensure().
    const persist = async () => {
      let record =
        Object.keys(patch).length && spec.update
          ? await spec.update(
              parts[1]!,
              patch,
              editorBacked && !touchesBodyInPatch ? { persistContent: false } : undefined,
            )
          : current
      if (moving && resource) {
        if (typeof authorization!.moveAsync === 'function') {
          await authorization!.moveAsync(actor!, resource, parent)
        } else {
          authorization!.move(actor!, resource, parent)
        }
      }
      if (!skipSharedMeta) await this.host.stampActor(spec.path, record.id)
      if ('emoji' in patch) {
        const meta = await this.host.tags.writeRecordMetaAsync(spec.path, record.id, {
          emoji: String(patch.emoji ?? ''),
        })
        record = {
          ...record,
          ...(meta.emoji !== null ? { emoji: meta.emoji } : {}),
        }
      }
      if ('sortOrder' in patch) {
        const meta = await this.host.tags.writeRecordMetaAsync(spec.path, record.id, {
          sortOrder: String(patch.sortOrder ?? ''),
        })
        record = {
          ...record,
          ...(meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
        }
      }
      if (persistedTag) {
        const persisted =
          driver && this.host.persistRecordTagAsync
            ? await this.host.persistRecordTagAsync(spec, record.id, patch.tag, record)
            : this.host.persistRecordTag(spec, record.id, patch.tag, record)
        record = { ...record, tag: persisted }
      }
      if (bannerPatch.present) {
        await this.host.tags.writeRecordBannerAsync(spec.path, record.id, bannerPatch.value)
        if (this.host.notifyContentAsync) await this.host.notifyContentAsync(`${spec.path}/${record.id}`)
        else this.notifyContent(`${spec.path}/${record.id}`)
      }
      const decorateUpdated = async () => {
        const dec = this.host.decorateRecordAsync
          ? await this.host.decorateRecordAsync(spec, record)
          : this.host.decorateRecord(spec, record)
        return { decoratedRecord: dec, withBannerRecord: this.host.withBanner(spec, dec) }
      }
      const { decoratedRecord, withBannerRecord } = driver
        ? await this.host.tags.withPrefetchedOverlaysAsync(
            [{ collection: spec.path, recordId: record.id }],
            { tags: true, meta: true, banners: true, warmList: true },
            decorateUpdated,
          )
        : await decorateUpdated()
      // persistRecordTag already invoked tags.indexRecord; only re-index when tag wasn't just written (e.g. title changed).
      if (!skipSharedMeta && !persistedTag) {
        if (driver && this.host.indexTagRecordAsync) {
          await this.host.indexTagRecordAsync(spec, decoratedRecord)
        } else {
          this.host.indexTagRecord(spec, decoratedRecord)
        }
      }
      const refreshBody = !skipSharedMeta && (bannerPatch.present || touchesBodyInPatch)
      const knownBody =
        touchesBodyInPatch && bodyKey && typeof record[bodyKey] === 'string'
          ? (record[bodyKey] as string)
          : undefined
      if (driver && this.host.refreshContentRefsAsync) {
        await this.host.refreshContentRefsAsync(spec, withBannerRecord, refreshBody, knownBody, decoratedRecord)
      } else {
        this.host.refreshContentRefs(spec, withBannerRecord, refreshBody, knownBody, decoratedRecord)
      }
      // Page field revision joins the same transaction on SQLite (and runs natively async on SqlDriverPort).
      if (!skipSharedMeta && Object.keys(patch).length && spec.path === PAGES_COLLECTION_PATH && beforePageFields) {
        const revTitle = String(record.title ?? record.name ?? record.id).trim() || record.id
        const afterPageFields = this.host.contentService.snapshotPageFields(spec, record, decoratedRecord)
        const changes = this.host.contentService.diffPageFields(beforePageFields, afterPageFields)
        if (changes.length) {
          const editorDocRecord = driver
            ? await readEditorDocRecordAsync(driver, PAGES_COLLECTION_PATH, record.id)
            : readEditorDocRecord(this.host.tags.ensure(), PAGES_COLLECTION_PATH, record.id)
          const body = knownBody !== undefined ? knownBody : editorDocRecord.body
          const docJson = editorDocRecord.doc
            ? JSON.stringify(editorDocRecord.doc)
            : editorDocRecord.version > 0
              ? ''
              : undefined
          await this.host.contentService.recordPageRevisionSafe({
            recordId: record.id,
            op: 'fields',
            title: String(afterPageFields.title ?? revTitle),
            body,
            ...(docJson !== undefined ? { docJson } : {}),
            fields: afterPageFields,
            changes,
          })
        }
      }
      return { record, decoratedRecord, withBannerRecord, knownBody }
    }
    const persisted = driver || moving ? await persist() : await runInSqliteTx(this.host.tags.ensure(), persist)
    const { record, withBannerRecord } = persisted
    if (viewOnly) this.notifyViewCatalog(`${spec.path}/${record.id}`)
    else {
      const deltaPatch: Record<string, unknown> = {}
      for (const key of Object.keys(patch)) deltaPatch[key] = record[key] ?? null
      if (record.updatedAt !== undefined) deltaPatch.updatedAt = record.updatedAt
      const vis =
        !moving && !personalEnableOnly
          ? this.host.deltaBroadcastVisibilityAsync
            ? await this.host.deltaBroadcastVisibilityAsync(spec.path, record.id, record)
            : this.host.deltaBroadcastVisibility(spec.path, record.id, record)
          : 'fallback'
      if (vis !== 'fallback' && Object.keys(deltaPatch).length > 0) {
        this.host.bump(
          spec.path,
          { op: 'update', collection: spec.path, recordId: record.id, patch: deltaPatch, rev: Date.now() },
          { privateDelta: vis === 'private' },
        )
      } else {
        this.host.bump(spec.path)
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
      await this.host.ctx.get('contentTurns')?.recordUpdate(`${spec.path}/${record.id}`, title, beforeSnap, afterSnap)
      this.host.logMemberActivity({
        action: 'record.update',
        collection: spec.path,
        recordId: record.id,
        recordTitle: title,
      })
    }
    return {
      kind: 'record' as const,
      path: `${spec.path}/${record.id}`,
      value: withoutContent(spec, withBannerRecord),
    }
  }

  /** Sandbox may write only this record's values for one tag, through the normal update channel. */
  async patchTagSandbox(path: string, tagId: string, values: unknown) {
    if (!isPlainObject(values)) throw new Error('patch values must be an object')
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error('sandbox can only patch the current record')
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    await this.host.requirePath(`${spec.path}/${parts[1]}`, 'resource:update')
    if (spec.path === TAGS_COLLECTION_PATH) throw new Error('tag catalog has no instance property values')
    const schema = schemaFor(spec)
    if (!schema.fields.tag) throw new Error('record has no tag field')
    const current = await spec.get(parts[1]!)
    if (!current) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, current.id, 'resource:update', current)
    } else {
      this.host.assertLiveRecord(spec, current.id, 'resource:update', current)
    }
    const readDecoratedTag = async () =>
      normalizeSchemaValue(
        (this.host.decorateRecordAsync
          ? await this.host.decorateRecordAsync(spec, current)
          : this.host.decorateRecord(spec, current)
        ).tag,
      )
    const overlay = driver
      ? await this.host.tags.withPrefetchedOverlaysAsync(
          [{ collection: spec.path, recordId: current.id }],
          { tags: true, meta: true, warmList: true },
          readDecoratedTag,
        )
      : await readDecoratedTag()
    let id = String(tagId ?? '').trim()
    if (!id) {
      if (overlay.tags.length !== 1) throw new Error('sandbox patch needs a tag id')
      id = overlay.tags[0]!
    }
    const pack = await this.host.tags.getAsync(id)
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
    const spec = splitPath(path).length === 1 ? this.mutationCollection(path) : undefined
    if (!spec) return this.createNow(path, content, options)
    return this.withCollectionPreload(spec.path, () => this.createNow(path, content, options))
  }

  private async createNow(
    path: string,
    content?: unknown,
    options: { scope?: 'personal' | 'workspace' | 'shared' | 'local' } = {},
  ) {
    const parts = splitPath(path)
    if (parts.length !== 1) throw new Error(`cannot create: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!spec.records?.create || !spec.create) throw new Error(`collection cannot create: ${spec.path}`)
    const authorization = this.host.authorization()
    const actor = authorization
      ? typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
      : null
    if (spec.path === COMMENTS_COLLECTION_PATH) {
      if (authorization && !actor && getRuntimePolicy().authzMode === 'rbac') {
        throw new Error('permission denied: UNAUTHENTICATED')
      }
    } else if (authorization && actor) {
      if (typeof authorization.requireCurrentAsync === 'function') {
        await authorization.requireCurrentAsync('resource:create', {
          type: 'collection',
          workspaceId: actor.workspaceId,
          collection: spec.path,
        })
      } else {
        authorization.requireCurrent('resource:create', {
          type: 'collection',
          workspaceId: actor.workspaceId,
          collection: spec.path,
        })
      }
    }
    const schema = schemaFor(spec)
    const bodyKey = spec.schema.contentField
    const rows = parseRecords(content)
    if (rows.length > 500) {
      throw new Error(`cannot create more than 500 records in one request (got ${rows.length})`)
    }
    const parentField = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
    const records: Record<string, unknown>[] = []
    const banners: Array<PageBanner | null | undefined> = []
    const requestedIds: string[] = []
    const initialBodies: Array<string | undefined> = []
    for (const row of rows) {
      const bannerPatch = takeBannerPatch(row)
      banners.push(bannerPatch.present ? bannerPatch.value : undefined)
      const requestedId = takeRequestedRecordId(row)
      requestedIds.push(requestedId)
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
        if (this.host.tags.hasSqlDriver()) await this.host.tags.ensureListCachedAsync()
        row.tag = coerceTagPatch(row.tag, emptySchemaValue(), (id) => this.host.tags.get(id))
      }
      const patch = pickWritablePatch(schema, row)
      if (parentField && parentField in patch) {
        const parentRecordId = String(patch[parentField] ?? '').trim()
        if (parentRecordId) {
          if (requestedId && parentRecordId === requestedId) {
            throw new Error('cannot link a record to itself')
          }
          if (authorization && actor) {
            const target =
              typeof authorization.authorizeAsync === 'function'
                ? await authorization.authorizeAsync(actor, 'resource:create-child', {
                    type: 'record',
                    workspaceId: actor.workspaceId,
                    collection: spec.path,
                    recordId: parentRecordId,
                  })
                : authorization.authorize(actor, 'resource:create-child', {
                    type: 'record',
                    workspaceId: actor.workspaceId,
                    collection: spec.path,
                    recordId: parentRecordId,
                  })
            if (!target.allowed) throw new Error(`permission denied: ${target.reason}`)
          }
          if (this.host.tags.hasSqlDriver()) await this.host.tags.deletedIdsAsync(spec.path)
          if (this.host.assertLiveRecordAsync) {
            await this.host.assertLiveRecordAsync(spec, parentRecordId, 'resource:read')
          } else {
            this.host.assertLiveRecord(spec, parentRecordId, 'resource:read')
          }
          if (await this.host.access.isRecordTakenByOtherWorkspaceAsync(spec.path, parentRecordId)) {
            throw new Error(`unknown record: ${spec.path}/${parentRecordId}`)
          }
        }
      }
      await assertSameTableLinks(spec, patch, requestedId || undefined)
      records.push(patch)
    }
    const meaningful = records
      .map((record, index) => ({ record, index }))
      .filter((item) => Object.keys(item.record).length > 0 || initialBodies[item.index] !== undefined)
    const selected = meaningful.length ? meaningful : records.slice(0, 1).map((record, index) => ({ record, index }))
    const payloads: Record<string, unknown>[] = []
    for (const item of selected) {
      const requested = requestedIds[item.index] ?? ''
      const payload = await this.withCreateRecordId(spec, item.record, requested)
      const allocatedId = String(payload.id ?? '').trim()
      if (parentField && allocatedId && String(payload[parentField] ?? '').trim() === allocatedId) {
        throw new Error('cannot link a record to itself')
      }
      payloads.push(payload)
    }
    if (spec.path === COMMENTS_COLLECTION_PATH && authorization && actor) {
      for (const payload of payloads) {
        const targetPath = String(payload.targetPath ?? '').trim()
        const parsed = targetPath ? splitResourcePath(targetPath) : null
        if (!parsed?.collection || !parsed.recordId || parsed.collection === COMMENTS_COLLECTION_PATH) {
          throw new Error('permission denied: INVALID_COMMENT_TARGET')
        }
        await this.host.requirePath(`${parsed.collection}/${parsed.recordId}`, 'resource:comment')
      }
    }
    const driver = this.host.tags.driverFor()
    const tagsDb = driver ? null : this.host.tags.ensure()
    if (driver) {
      await this.host.tags.ensureListCachedAsync()
      if (this.host.shares.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
    }
    const needsAccountAttach =
      spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH &&
      spec.path !== COMMENTS_COLLECTION_PATH &&
      Boolean(this.host.collabStore())
    const device = this.host.deviceWorkspace()
    const personalOnly = isPersonalOnlyCollection(spec.path)
    const editorBacked = isEditorContentSpec(spec)
    const items: Array<{ kind: 'record'; path: string; value: DbRecord }> = []

    const runPostCreate = async (created: DbRecord[]) => {
      for (const [index, record] of created.entries()) {
        const parentRecordId = parentField ? String(record[parentField] ?? '').trim() : ''
        if (spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH && spec.path !== COMMENTS_COLLECTION_PATH) {
          const shared = !personalOnly && options.scope === 'shared' && !parentRecordId
          if (shared) {
            await this.host.markPublicViewAsync(spec.path, record.id)
          }
        }
        await this.host.stampActor(spec.path, record.id)
        const sourceIndex = selected[index]?.index ?? index
        const banner = banners[sourceIndex]
        if (banner !== undefined) await this.host.tags.writeRecordBannerAsync(spec.path, record.id, banner)
        const input = payloads[index] ?? records[sourceIndex] ?? record
        const writeEmoji = Boolean(schema.fields.emoji && 'emoji' in input)
        const writeSortOrder = Boolean(schema.fields.sortOrder && 'sortOrder' in input)
        if (writeEmoji || writeSortOrder) {
          await this.host.tags.writeRecordMetaAsync(spec.path, record.id, {
            ...(writeEmoji ? { emoji: String(input.emoji ?? '') } : {}),
            ...(writeSortOrder ? { sortOrder: String(input.sortOrder ?? '') } : {}),
          })
        }
        if (schema.fields.tag) {
          if (driver && this.host.persistRecordTagAsync) {
            await this.host.persistRecordTagAsync(spec, record.id, input.tag ?? record.tag, record)
          } else {
            this.host.persistRecordTag(spec, record.id, input.tag ?? record.tag, record)
          }
        }
        const initialBody = initialBodies[sourceIndex]
        let persistedBody = ''
        if (initialBody !== undefined && bodyKey) {
          const written = await this.host.contentService.writeContent(
            `${spec.path}/${record.id}`,
            initialBody,
            undefined,
            { skipRevision: true },
          )
          persistedBody = typeof written.value === 'string' ? written.value : initialBody
        }
        const decorateCreated = async () => {
          const dec = this.host.decorateRecordAsync
            ? await this.host.decorateRecordAsync(spec, record)
            : this.host.decorateRecord(spec, record)
          return { decoratedRecord: dec, withBannerRecord: this.host.withBanner(spec, dec) }
        }
        const { decoratedRecord, withBannerRecord } = driver
          ? await this.host.tags.withPrefetchedOverlaysAsync(
              [{ collection: spec.path, recordId: record.id }],
              { tags: true, meta: true, banners: true, warmList: true },
              decorateCreated,
            )
          : await decorateCreated()
        // persistRecordTag already invoked tags.indexRecord; only index if tag field wasn't persisted above
        if (!schema.fields.tag) {
          if (driver && this.host.indexTagRecordAsync) {
            await this.host.indexTagRecordAsync(spec, decoratedRecord)
          } else {
            this.host.indexTagRecord(spec, decoratedRecord)
          }
        }
        // If writeContent just ran on an editorContent spec, writeEditorContent already synced content_refs.
        const refreshBody = !(initialBody !== undefined && editorBacked)
        if (driver && this.host.refreshContentRefsAsync) {
          await this.host.refreshContentRefsAsync(spec, withBannerRecord, refreshBody, persistedBody, decoratedRecord)
        } else {
          this.host.refreshContentRefs(spec, withBannerRecord, refreshBody, persistedBody, decoratedRecord)
        }
        if (spec.path === PAGES_COLLECTION_PATH) {
          const fields = this.host.contentService.snapshotPageFields(spec, record, decoratedRecord)
          await this.host.contentService.recordPageRevisionSafe({
            recordId: record.id,
            op: 'create',
            title: String(fields.title ?? record.title ?? ''),
            body: persistedBody,
            fields,
          })
        }
        items.push({
          kind: 'record' as const,
          path: `${spec.path}/${record.id}`,
          value: withoutContent(spec, withBannerRecord),
        })
      }
    }

    await this.host.withBatchBump(async () => {
      if (!needsAccountAttach) {
        if (tagsDb) {
          // Single SQLite transaction for both spec.create and all post-create metadata/tags/content/revisions.
          await runInSqliteTx(tagsDb, async () => {
            const created = await spec.create!(payloads)
            await runPostCreate(created)
          })
        } else {
          const created = await spec.create!(payloads)
          await runPostCreate(created)
        }
      } else {
        // Keep account DB attaches in their own single transaction to avoid cross-connection lock contention
        // on dual-handle / sharded SQLite setups, while batching all 500 creates into 1 tx per DB.
        const created = tagsDb ? await runInSqliteTx(tagsDb, () => spec.create!(payloads)) : await spec.create!(payloads)
        const attachAllAsync = async () => {
          for (const record of created) {
            const parentRecordId = parentField ? String(record[parentField] ?? '').trim() : ''
            const workspaceOwned = !personalOnly && options.scope === 'workspace' && !device
            const local = options.scope === 'local' && !parentRecordId
            const policy = {
              accessMode: personalOnly ? ('private' as const) : parentRecordId ? ('inherit' as const) : workspaceOwned ? ('members' as const) : ('private' as const),
              ...(workspaceOwned ? { memberDefaultRole: 'editor' as const } : {}),
              ...(!personalOnly && parentRecordId ? { parentCollection: spec.path, parentRecordId } : {}),
            }
            if (this.host.attachWorkspaceRecordAsync) {
              await this.host.attachWorkspaceRecordAsync(spec.path, record.id, policy)
            } else {
              this.host.attachWorkspaceRecord(spec.path, record.id, policy)
            }
            if (local || device) this.host.markDeviceRecord(spec.path, record.id)
          }
        }
        if (authorization && typeof authorization.runBatchAsync === 'function') {
          await authorization.runBatchAsync(attachAllAsync)
        } else if (authorization && !this.host.attachWorkspaceRecordAsync) {
          authorization.runBatch(() => {
            for (const record of created) {
              const parentRecordId = parentField ? String(record[parentField] ?? '').trim() : ''
              const workspaceOwned = !personalOnly && options.scope === 'workspace' && !device
              const local = options.scope === 'local' && !parentRecordId
              this.host.attachWorkspaceRecord(spec.path, record.id, {
                accessMode: personalOnly ? 'private' : parentRecordId ? 'inherit' : workspaceOwned ? 'members' : 'private',
                ...(workspaceOwned ? { memberDefaultRole: 'editor' as const } : {}),
                ...(!personalOnly && parentRecordId ? { parentCollection: spec.path, parentRecordId } : {}),
              })
              if (local || device) this.host.markDeviceRecord(spec.path, record.id)
            }
          })
        } else {
          await attachAllAsync()
        }
        if (tagsDb) {
          await runInSqliteTx(tagsDb, () => runPostCreate(created))
        } else {
          await runPostCreate(created)
        }
      }
    })
    this.host.bump(spec.path)
    for (const item of items) {
      const title = String(item.value.title ?? item.value.name ?? '').trim() || item.path
      await this.host.ctx.get('contentTurns')?.recordCreate(item.path, title, item.value)
      this.host.logMemberActivity({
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
    const rewritten = this.host.rewriteOverviewRecordPath(path)
    if (rewritten) return this.duplicate(rewritten, options)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot duplicate: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!spec.records?.create || !spec.create) throw new Error(`collection cannot create: ${spec.path}`)
    const raw = await spec.get(parts[1]!)
    if (!raw) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    if (this.host.tags.hasSqlDriver()) {
      await this.host.tags.deletedIdsAsync(spec.path)
      if (this.host.shares.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
    }
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, raw.id, 'resource:read', raw)
    } else {
      this.host.assertLiveRecord(spec, raw.id, 'resource:read', raw)
    }

    const schema = schemaFor(spec)
    const visible = (await this.host.tags.withPrefetchedOverlaysAsync(
      [{ collection: spec.path, recordId: raw.id }],
      { tags: true, meta: true, banners: true, warmList: true },
      async () => {
        const dec = this.host.decorateRecordAsync
          ? await this.host.decorateRecordAsync(spec, raw)
          : this.host.decorateRecord(spec, raw)
        return withoutContent(spec, this.host.withBanner(spec, dec))
      },
    )) as Record<string, unknown>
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
        const bodyRes = await this.host.contentService.content(`${spec.path}/${raw.id}`)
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
    const spec = this.host.collection(`/${parts[0]}`)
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
    const schemaFilter = typeof filter?.tag === 'string' && filter.tag !== '' ? filter.tag : ''
    if (schemaFilter && schema.fields.tag && spec.path !== TAGS_COLLECTION_PATH) {
      const stamped = await this.host.tags.stampedIdsAsync(spec.path, schemaFilter)
      if (!stamped.size) return { kind: 'deleted' as const, path: spec.path, ids: [] as string[] }
      listQuery.ids = query.ids?.length ? query.ids.filter((id) => stamped.has(id)) : [...stamped]
    }
    const directIdsOnly = Boolean(
      listQuery.ids?.length && !q && (!filter || Object.keys(filter).length === 0),
    )
    let targetRows: DbRecord[]
    let purgingTrash = false
    if (directIdsOnly) {
      const fetched = await this.fetchRowsByIds(spec, listQuery.ids!)
      const { live, trash } = await this.partitionRowsByTrashAsync(spec, fetched)
      purgingTrash = Boolean(query.purge && trash.length > 0)
      targetRows = query.purge ? (trash.length ? trash : live) : live
    } else if (query.purge) {
      const matchedTrash = await this.host.query.matchCollectionRows(spec, { ...listQuery, trash: true }, filter, q)
      purgingTrash = matchedTrash.length > 0
      targetRows = matchedTrash.length
        ? matchedTrash
        : await this.host.query.matchCollectionRows(spec, { ...listQuery, trash: false }, filter, q)
    } else {
      targetRows = await this.host.query.matchCollectionRows(spec, { ...listQuery, trash: false }, filter, q)
    }
    const driver = this.host.tags.driverFor()
    if (driver) {
      await this.host.tags.deletedIdsAsync(spec.path)
      await this.host.tags.ensureListCachedAsync()
      if (this.host.shares.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
    }
    const direct = this.host.visibleRecordsAsync
      ? await this.host.visibleRecordsAsync(spec.path, targetRows, 'resource:delete')
      : this.host.visibleRecords(spec.path, targetRows, 'resource:delete')
    let matched = direct
    const parentKey = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
    const sqlBackedPages = Boolean(
      parentKey === 'parentId' &&
        spec.path === PAGES_COLLECTION_PATH &&
        direct.length > 0 &&
        (await this.isSqlBackedPagesAsync(String(direct[0]!.id))),
    )
    if (parentKey && direct.length) {
      if (sqlBackedPages) {
        const sqlDesc = await this.querySqlPageDescendantsAsync(direct.map((row) => String(row.id)))
        if (sqlDesc.length > 0) {
          const { live, trash } = await this.partitionRowsByTrashAsync(spec, sqlDesc)
          const pool = query.purge
            ? purgingTrash
              ? trash
              : (() => {
                  const seen = new Set(trash.map((row) => String(row.id)))
                  return [...trash, ...live.filter((row) => !seen.has(String(row.id)))]
                })()
            : live
          const allowedRows = this.host.visibleRecordsAsync
            ? await this.host.visibleRecordsAsync(spec.path, pool, 'resource:delete')
            : this.host.visibleRecords(spec.path, pool, 'resource:delete')
          const allowedIds = new Set(allowedRows.map((row) => String(row.id)))
          const descendants = collectCascadeDescendants(
            pool,
            direct.map((row) => String(row.id)),
            parentKey,
            (row) => allowedIds.has(String(row.id)),
          )
          if (descendants.length) matched = [...direct, ...descendants]
        }
      } else {
        let pool: DbRecord[]
        if (query.purge && purgingTrash) {
          pool = await this.host.query.loadCollectionRows(spec, { trash: true })
        } else {
          const livePool = await this.host.query.loadCollectionRows(spec, { trash: false })
          pool = livePool
          if (query.purge) {
            const trashPool = await this.host.query.loadCollectionRows(spec, { trash: true })
            const seenPool = new Set(trashPool.map((row) => String(row.id)))
            pool = [...trashPool, ...livePool.filter((row) => !seenPool.has(String(row.id)))]
          }
        }
        const allowedPoolRows = this.host.visibleRecordsAsync
          ? await this.host.visibleRecordsAsync(spec.path, pool, 'resource:delete')
          : this.host.visibleRecords(spec.path, pool, 'resource:delete')
        const allowedIds = new Set(allowedPoolRows.map((row) => String(row.id)))
        const descendants = collectCascadeDescendants(
          pool,
          direct.map((row) => String(row.id)),
          parentKey,
          (row) => allowedIds.has(String(row.id)),
        )
        if (descendants.length) matched = [...direct, ...descendants]
      }
    }
    const ids = [...new Set(matched.map((row) => row.id))]
    if (!ids.length) return { kind: 'deleted' as const, path: spec.path, ids }
    const hard = Boolean(query.purge) || HARD_DELETE_PATHS.has(spec.path)
    if (spec.path === AGENTS_COLLECTION_PATH) this.host.disposeSessionAgents(ids)
    await this.host.tags.withPrefetchedOverlaysAsync(
      matched.map((row) => ({ collection: spec.path, recordId: String(row.id ?? '') })),
      { tags: true, meta: true, banners: true, warmList: true },
      async () => {
        for (const row of matched) {
          const decorated = this.host.decorateRecordAsync
            ? await this.host.decorateRecordAsync(spec, row)
            : this.host.decorateRecord(spec, row)
          const rec = withoutContent(spec, this.host.withBanner(spec, decorated))
          const title = String(rec.title ?? rec.name ?? row.id).trim() || row.id
          await this.host.ctx.get('contentTurns')?.recordDelete(`${spec.path}/${row.id}`, title, rec)
        }
      },
    )
    if (!hard) {
      const detachedRows =
        spec.path === PLUGINS_COLLECTION_PATH ? matched.filter((row) => row.detached === true) : []
      const detachedIdSet = new Set(detachedRows.map((row) => String(row.id)))
      const normalIds = ids.filter((id) => !detachedIdSet.has(id))
      if (detachedRows.length) {
        await spec.remove({ ids: detachedRows.map((row) => String(row.id)) })
      }
      const at = Date.now()
      const collab = spec.path === PLUGINS_COLLECTION_PATH ? this.host.collabStore() : undefined
      const authForPlugin = spec.path === PLUGINS_COLLECTION_PATH ? this.host.authorization() : undefined
      const actor = authForPlugin
        ? typeof authForPlugin.currentActorAsync === 'function'
          ? await authForPlugin.currentActorAsync()
          : authForPlugin.currentActor()
        : null
      const actorAccountId = actor?.accountId || currentAccountId()
      const actorWorkspaceId =
        actor?.workspaceId ||
        currentRequestWorkspaceId() ||
        String(
          collab?.activeWorkspaceIdAsync
            ? ((await collab.activeWorkspaceIdAsync()) ?? '')
            : (collab?.activeWorkspaceId?.() ?? ''),
        ).trim()
      if (normalIds.length > 0) {
        if (driver) {
          const isMember =
            spec.path === PLUGINS_COLLECTION_PATH && actorAccountId && actorWorkspaceId
              ? collab?.isMemberAsync
                ? await collab.isMemberAsync(actorAccountId, actorWorkspaceId)
                : Boolean(collab?.isMember?.(actorAccountId, actorWorkspaceId))
              : false
          for (const id of normalIds) {
            await this.host.tags.markDeletedAsync(spec.path, id, at)
            await this.host.shares.revokeRecordAsync(spec.path, id)
            if (spec.path === PLUGINS_COLLECTION_PATH && isMember) {
              const installed = collab?.hasUserPluginInstallAsync
                ? await collab.hasUserPluginInstallAsync(actorAccountId, actorWorkspaceId, id)
                : Boolean(collab?.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, id))
              if (installed) {
                if (collab?.removeUserPluginInstallAsync) {
                  await collab.removeUserPluginInstallAsync(actorAccountId, actorWorkspaceId, id)
                } else {
                  collab?.removeUserPluginInstall?.(actorAccountId, actorWorkspaceId, id)
                }
              }
            }
          }
        } else {
          const tagsDb = this.host.tags.ensure()
          await runInSqliteTx(tagsDb, () => {
            for (const id of normalIds) {
              this.host.tags.markDeleted(spec.path, id, at)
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
          })
          for (const id of normalIds) {
            await this.host.shares.revokeRecordAsync(spec.path, id)
          }
        }
      }
      if (ids.length >= 1 && ids.length <= 4 && !detachedRows.length) {
        const rev = Date.now()
        for (const row of matched) {
          const id = String(row.id ?? '')
          if (!id) continue
          const vis = this.host.deltaBroadcastVisibilityAsync
          ? await this.host.deltaBroadcastVisibilityAsync(spec.path, id, row)
          : this.host.deltaBroadcastVisibility(spec.path, id, row)
          if (vis !== 'fallback') {
            this.host.bump(
              spec.path,
              { op: 'delete', collection: spec.path, recordId: id, rev },
              { privateDelta: vis === 'private' },
            )
          } else {
            this.host.bump(spec.path)
          }
        }
      } else {
        this.host.bump(spec.path)
      }
      for (const row of matched) {
        const title = String(row.title ?? row.name ?? row.id ?? '').trim()
        this.host.logMemberActivity({
          action: 'record.delete',
          collection: spec.path,
          recordId: String(row.id ?? ''),
          recordTitle: title,
          detail: detachedIdSet.has(String(row.id ?? '')) ? '移除独立快照副本' : '移入回收站',
        })
      }
      return { kind: 'deleted' as const, path: spec.path, ids, ...(normalIds.length ? { trash: true } : {}) }
    }
    await spec.remove({ ids })
    if (isEditorContentSpec(spec)) {
      if (driver) {
        for (const id of ids) {
          await deleteEditorContentAsync(driver, spec.path, String(id))
        }
      } else {
        const db = this.host.tags.ensure()
        await runInSqliteTx(db, () => {
          for (const id of ids) deleteEditorContent(db, spec.path, String(id), { transaction: false })
        })
      }
    }
    // 彻底删除父记录后，系统级解绑所有因权限不足等原因幸存的子记录（清空 parentId 与 parent_record_id），杜绝死链接。
    if (parentKey && ids.length) {
      const authorization = this.host.authorization()
      const actor = authorization
        ? this.useAsyncAuthz() && typeof authorization.currentActorAsync === 'function'
          ? await authorization.currentActorAsync()
          : authorization.currentActor()
        : null
      const workspaceId = actor?.workspaceId || resolveScopedWorkspaceId(this.host.ctx)
      if (authorization && workspaceId) {
        if (typeof authorization.detachPurgedParentsAsync === 'function') {
          await authorization.detachPurgedParentsAsync(workspaceId, spec.path, ids)
        } else {
          authorization.detachPurgedParents(workspaceId, spec.path, ids)
        }
      }
      if (spec.update) {
        const purgedSet = new Set(ids.map(String))
        try {
          if (sqlBackedPages) {
            const orphanIds = await this.querySqlPageDirectChildrenIdsAsync(ids)
            for (const rowId of orphanIds) {
              await spec.update(rowId, { [parentKey]: '' })
            }
          } else {
            const remaining = await spec.list({})
            for (const row of remaining) {
              const rowId = String(row.id ?? '')
              if (!rowId || purgedSet.has(rowId)) continue
              const rowParent = String(row[parentKey] ?? '').trim()
              if (!rowParent || !purgedSet.has(rowParent)) continue
              await spec.update(rowId, { [parentKey]: '' })
            }
          }
        } catch {
          /* 部分只读/特殊集合不支持 update 时跳过 */
        }
      }
    }
    // 视图是硬删除：/views 只是 savedViews 现生成的一层行，删行必须连视图本体一起删，
    // 否则下一次列表/侧边栏拉取会把它原样吐回来（表现为「删掉的视图自己弹出来」）。
    if (spec.path === VIEWS_COLLECTION_PATH) {
      const viewCatalog = this.host.getViewCatalog()
      const keys = viewRowKeys(matched)
      if (viewCatalog?.remove && keys.length > 0) {
        const accountId = currentAccountId()
        const removeViews = async () => {
          for (const key of keys) {
            try {
              viewCatalog.remove?.(rowIdOfView(key.collection, key.viewId), accountId)
            } catch {
              /* 视图本体已不在（前端删视图时先走 /api/db/saved-views 整份覆盖） */
            }
          }
          await viewCatalog.flushAsync?.()
        }
        if (viewCatalog.runWithWarmedPolicyAsync) {
          await viewCatalog.runWithWarmedPolicyAsync(accountId, removeViews)
        } else {
          await removeViews()
        }
      }
    }
    const revDriver = driver ?? this.host.tags.ensureDriver()
    if (driver) {
      for (const id of ids) {
        await this.host.tags.removeRecordAsync(spec.path, id)
        await this.host.shares.revokeRecordAsync(spec.path, id)
        if (spec.path === PAGES_COLLECTION_PATH) {
          try {
            await this.host.revisions.deleteForRecordAsync(revDriver, id)
          } catch {
            /* ignore */
          }
        }
      }
    } else {
      const tagsDb = this.host.tags.ensure()
      await runInSqliteTx(tagsDb, () => {
        for (const id of ids) {
          this.host.tags.removeRecord(spec.path, id)
        }
      })
      for (const id of ids) {
        await this.host.shares.revokeRecordAsync(spec.path, id)
      }
      if (spec.path === PAGES_COLLECTION_PATH) {
        for (const id of ids) {
          try {
            await this.host.revisions.deleteForRecordAsync(revDriver, id)
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (ids.length >= 1 && ids.length <= 4 && !parentKey && spec.path !== VIEWS_COLLECTION_PATH) {
      const rev = Date.now()
      for (const row of matched) {
        const id = String(row.id ?? '')
        if (!id) continue
        const vis = this.host.deltaBroadcastVisibilityAsync
          ? await this.host.deltaBroadcastVisibilityAsync(spec.path, id, row)
          : this.host.deltaBroadcastVisibility(spec.path, id, row)
        if (vis !== 'fallback') {
          this.host.bump(
            spec.path,
            { op: 'delete', collection: spec.path, recordId: id, rev },
            { privateDelta: vis === 'private' },
          )
        } else {
          this.host.bump(spec.path)
        }
      }
    } else {
      this.host.bump(spec.path)
    }
    this.host.getRecycleAssets()?.()
    return { kind: 'deleted' as const, path: spec.path, ids }
  }

  async restore(path: string, query: CollectionListQuery = {}) {
    const parts = splitPath(path)
    if (parts.length !== 1) throw new Error(`cannot restore: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!hasCollectionDeleteQuery(query)) throw new Error('restore requires ids, q, or filter')
    const directIdsOnly = Boolean(
      query.ids?.length && !(query.q ?? '') && (!query.filter || Object.keys(query.filter).length === 0),
    )
    const trashMatches = directIdsOnly
      ? (await this.partitionRowsByTrashAsync(spec, await this.fetchRowsByIds(spec, query.ids!))).trash
      : await this.host.query.matchCollectionRows(
          spec,
          { q: query.q ?? '', filter: query.filter, ids: query.ids, trash: true },
          query.filter,
          query.q ?? '',
        )
    const direct = this.host.visibleRecordsAsync
      ? await this.host.visibleRecordsAsync(spec.path, trashMatches, 'resource:restore')
      : this.host.visibleRecords(spec.path, trashMatches, 'resource:restore')
    let matched = direct
    const schema = schemaFor(spec)
    const parentKey = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
    if (parentKey && direct.length) {
      const hidden = await this.host.tags.deletedIdsAsync(spec.path)
      if (hidden.size > direct.length) {
        const trashPool = (await this.partitionRowsByTrashAsync(spec, await this.fetchRowsByIds(spec, [...hidden]))).trash
        const allowedRestore = this.host.visibleRecordsAsync
          ? await this.host.visibleRecordsAsync(spec.path, trashPool, 'resource:restore')
          : this.host.visibleRecords(spec.path, trashPool, 'resource:restore')
        const allowedIds = new Set(allowedRestore.map((row) => String(row.id)))
        const metaBatch = await this.host.tags.recordMetasBatchAsync(
          spec.path,
          [...direct.map((row) => String(row.id)), ...trashPool.map((row) => String(row.id))],
        )
        const deletedAtOf = (id: string) => metaBatch.get(id)?.deletedAt ?? null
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
    }
    const ids = [...new Set(matched.map((row) => row.id))]
    if (ids.length > 0) {
      if (this.host.tags.hasSqlDriver()) {
        for (const id of ids) await this.host.tags.restoreDeletedAsync(spec.path, id)
      } else {
        await runInSqliteTx(this.host.tags.ensure(), () => {
          for (const id of ids) this.host.tags.restoreDeleted(spec.path, id)
        })
      }
    }
    this.host.bump(spec.path)
    return { kind: 'restored' as const, path: spec.path, ids }
  }

  async listTrash() {
    const deletedRows = await this.host.tags.listDeletedAsync()
    if (!deletedRows.length) return { kind: 'trash' as const, items: [] }

    // Batch-load records per collection (using shallow list for /pages so we never hydrate full editor_content bodies)
    const idsByCol = new Map<string, string[]>()
    for (const row of deletedRows) {
      let list = idsByCol.get(row.collection)
      if (!list) {
        list = []
        idsByCol.set(row.collection, list)
      }
      list.push(row.record_id)
    }

    const authorization = this.host.authorization()
    const actor = authorization
      ? typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
      : null
    const useAsyncMembership = !authorization || !actor ? this.useAsyncAuthz() : false
    const membership = !authorization || !actor ? (useAsyncMembership ? null : this.host.access.workspaceMembership()) : null
    const recordMapByCol = new Map<string, Map<string, DbRecord>>()
    const preloadedCols: string[] = []

    try {
      for (const [col, ids] of idsByCol) {
        const spec = this.host.collection(col)
        if (!spec) continue
        if (authorization && actor) {
          if (typeof authorization.preloadCollectionAsync === 'function') {
            await authorization.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
          } else {
            authorization.preloadCollection(actor.workspaceId, col, actor.accountId)
          }
          preloadedCols.push(col)
        }
        const fetched = await this.fetchRowsByIds(spec, ids)
        const byId = new Map<string, DbRecord>()
        for (const rec of fetched) byId.set(String(rec.id), rec)
        recordMapByCol.set(col, byId)
      }

      const candidates: Array<{
        row: { collection: string; record_id: string; deleted_at: number }
        spec: CollectionSpec
        record: DbRecord
      }> = []

      for (const row of deletedRows) {
        const spec = this.host.collection(row.collection)
        if (!spec) continue
        const record = recordMapByCol.get(row.collection)?.get(row.record_id)
        if (!record) continue
        if (isBuiltinPluginRow(row.collection, record as { builtin?: unknown })) continue
        if (authorization && actor) {
          const store = this.host.collabStore()
          const pluginTrash =
            row.collection === PLUGINS_COLLECTION_PATH &&
            (store?.isMemberAsync
              ? await store.isMemberAsync(actor.accountId, actor.workspaceId)
              : Boolean(store?.isMember?.(actor.accountId, actor.workspaceId)))
          const dec = pluginTrash
            ? { allowed: true }
            : typeof authorization.authorizeAsync === 'function'
              ? await authorization.authorizeAsync(actor, 'resource:read', {
                  type: 'record',
                  workspaceId: actor.workspaceId,
                  collection: row.collection,
                  recordId: row.record_id,
                })
              : authorization.authorize(actor, 'resource:read', {
                  type: 'record',
                  workspaceId: actor.workspaceId,
                  collection: row.collection,
                  recordId: row.record_id,
                })
          if (!dec.allowed) {
            continue
          }
        } else if (useAsyncMembership) {
          if (!(await this.host.access.isRecordInWorkspaceAsync(row.collection, row.record_id))) {
            continue
          }
        } else if (membership && !isRecordInWorkspace(membership, row.collection, row.record_id)) {
          continue
        }
        candidates.push({ row, spec, record })
      }

      const buildItemsAsync = async () =>
        Promise.all(
          candidates.map(async ({ row, spec, record }) => {
            const decorated = this.host.decorateRecordAsync
              ? await this.host.decorateRecordAsync(spec, record)
              : this.host.decorateRecord(spec, record)
            const title = String(decorated.title ?? decorated.name ?? record.id).trim() || record.id
            return {
              id: record.id,
              path: `${spec.path}/${record.id}`,
              collection: spec.path,
              collectionLabel: spec.label ?? spec.id,
              title,
              deletedAt: row.deleted_at,
            }
          }),
        )

      const items =
        candidates.length > 0
          ? await this.host.tags.withPrefetchedOverlaysAsync(
              candidates.map(({ row }) => ({ collection: row.collection, recordId: row.record_id })),
              { tags: true, meta: true, warmList: true },
              buildItemsAsync,
            )
          : await buildItemsAsync()
      return { kind: 'trash' as const, items }
    } finally {
      if (authorization && actor) {
        for (const col of preloadedCols) {
          authorization.releaseCollection(actor.workspaceId, col, actor.accountId)
        }
      }
    }
  }

  async action(
    path: string,
    actionId: string,
    args?: Record<string, unknown>,
  ): Promise<
    | { kind: 'record'; path: string; value: DbRecord; result?: unknown }
    | { kind: 'deleted'; path: string; ids: string[]; trash?: boolean }
  > {
    const rewritten = this.host.rewriteOverviewRecordPath(path)
    if (rewritten) return this.action(rewritten, actionId, args)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot action: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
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
    const builtinPlugin = isBuiltinPluginRecord(spec, parts[1]!, record)
    if (this.host.tags.hasSqlDriver()) {
      await this.host.tags.deletedIdsAsync(spec.path)
    }
    const assertLive = (id: string, act: PermissionAction, rec?: { id?: unknown }) =>
      this.host.assertLiveRecordAsync
        ? this.host.assertLiveRecordAsync(spec, id, act, rec)
        : Promise.resolve(this.host.assertLiveRecord(spec, id, act, rec))
    if (pluginTakedown) {
      const store = this.host.collabStore()
      const isAdmin = store?.isSuperAdminAsync
        ? await store.isSuperAdminAsync(currentAccountId())
        : Boolean(store?.isSuperAdmin?.(currentAccountId()))
      if (!this.host.deviceWorkspace() && !isAdmin) {
        throw new Error('只有超级管理员可以执行合规下架操作')
      }
    } else if (pluginAuthor) {
      await this.host.requirePath(spec.path, 'resource:read')
      if (!builtinPlugin && (await this.host.access.isRecordTakenByOtherWorkspaceAsync(spec.path, record.id))) {
        throw new Error(`unknown record: ${spec.path}/${record.id}`)
      }
      if (loaded && !builtinPlugin) {
        const owner = await this.host.access.recordOwnerAsync(spec.path, record.id)
        if (!owner) {
          if (this.host.stampPluginCreateScopeAsync) await this.host.stampPluginCreateScopeAsync(record.id, args)
          else this.host.stampPluginCreateScope(record.id, args)
        } else {
          await assertLive(record.id, 'resource:update', record)
        }
      } else if (loaded && builtinPlugin) {
        await assertLive(record.id, 'resource:update', record)
      }
    } else if (personalLoad) {
      await assertLive(record.id, 'resource:read', record)
    } else if (loaded || !action.allowMissing) {
      await assertLive(record.id, (action.requiredAction ?? 'resource:update') as PermissionAction, record)
    } else {
      await this.host.requirePath(spec.path, (action.requiredAction ?? 'resource:update') as PermissionAction)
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
        await this.host.stampActor(spec.path, childId)
        const childPolicy = {
          accessMode: 'inherit' as const,
          parentCollection: spec.path,
          parentRecordId: parts[1]!,
        }
        if (this.host.attachWorkspaceRecordAsync) {
          await this.host.attachWorkspaceRecordAsync(spec.path, childId, childPolicy)
        } else {
          this.host.attachWorkspaceRecord(spec.path, childId, childPolicy)
        }
      }
    }
    const afterRun =
      spec.path === PLUGINS_COLLECTION_PATH ? ((await spec.get(parts[1]!)) ?? record) : null
    const isNowBuiltin = builtinPlugin || (afterRun != null && isBuiltinPluginRecord(spec, parts[1]!, afterRun))
    if (
      spec.path === PLUGINS_COLLECTION_PATH &&
      actionId === 'sandbox' &&
      !isNowBuiltin &&
      !(await this.host.access.recordOwnerAsync(spec.path, parts[1]!))
    ) {
      if (this.host.stampPluginCreateScopeAsync) await this.host.stampPluginCreateScopeAsync(parts[1]!, args)
      else this.host.stampPluginCreateScope(parts[1]!, args)
    }
    if (
      spec.path === PLUGINS_COLLECTION_PATH &&
      !isNowBuiltin &&
      (actionId === 'sandbox' || actionId === 'pack' || actionId === 'repack' || actionId === 'write_file')
    ) {
      await this.host.stampActor(spec.path, parts[1]!)
    }
    const next = afterRun ?? (await spec.get(parts[1]!)) ?? record
    if (this.host.tags.hasSqlDriver() && this.host.indexTagRecordAsync) {
      await this.host.indexTagRecordAsync(spec, next)
    } else {
      this.host.indexTagRecord(spec, next)
    }
    this.host.bump(
      spec.path === TRASH_COLLECTION_PATH || spec.path === PLUGINS_COLLECTION_PATH ? undefined : spec.path,
    )
    return {
      kind: 'record' as const,
      path: `${spec.path}/${next.id}`,
      value: withoutContent(spec, next),
      ...(result !== undefined ? { result } : {}),
    }
  }
}
