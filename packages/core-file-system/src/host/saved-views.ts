import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { CollectionInfo, CollectionSpec, DbRecord } from '@biu/type-file-system'
import type { TableRef } from '../catalog-views.ts'
import type { SavedViewFieldPatch } from '../shared/saved-view.ts'
import { VIEWS_COLLECTION_PATH, normalizeCollectionPath } from '../paths.ts'
import { VIEWS_COLLECTION_BLURB, VIEWS_COLLECTION_SCHEMA } from './saved-views/collection-schema.ts'
import {
  applyViewPatchOp,
  createViewRowOp,
  ensureSeedViewsOp,
  removeViewRowOp,
  replaceViewsOp,
  writeViewRowOp,
  type SavedViewsMutationContext,
} from './saved-views/mutations.ts'
import {
  applyHydratedRowsToMap,
  persistDeltaWithDriverAsync,
  queryWorkspaceViewRows,
} from './saved-views/persistence.ts'
import { clientViewFromDbRow } from './saved-views/projection.ts'
import {
  clientViewsForOp,
  exportAllViewsOp,
  getMemberViewOp,
  getViewRowByIdOp,
  listMemberViewsOp,
  listViewRowsOp,
  viewsForOp,
  type SavedViewsQueryContext,
} from './saved-views/queries.ts'
import {
  viewRecordId,
  type InitialViewPolicy,
  type PolicyViewGuard,
  type StoredView,
} from './saved-views/types.ts'

export {
  clientViewFromDbRow,
  viewRecordId,
  type InitialViewPolicy,
  type PolicyViewGuard,
  type StoredView,
}

export class SavedViewsStore {
  private byPath = new Map<string, StoredView[]>()
  private rootDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private persistChain: Promise<void> = Promise.resolve()
  private hydratedWorkspaces = new Set<string>()
  private inflightHydrations = new Map<string, Promise<void>>()
  private workspaceResolver?: () => string
  private policyGuard?: PolicyViewGuard
  private preReadHooks = new Map<string, Set<(workspaceId: string) => Promise<void> | void>>()

  constructor(driver?: SqlDriverPort, opts?: { ownsDriver?: boolean }) {
    if (driver) this.setSqlDriver(driver, opts)
  }

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.rootDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.byPath.clear()
    this.hydratedWorkspaces.clear()
    this.inflightHydrations.clear()
    return this
  }

  private closeOwnedDriver(except?: SqlDriverPort | null) {
    if (!this.rootDriver || this.rootDriver === except) return
    const prev = this.rootDriver
    const owned = this.ownsDriver
    this.rootDriver = null
    this.ownsDriver = false
    if (owned) {
      void prev.close().catch(() => undefined)
    }
  }

  dispose() {
    this.closeOwnedDriver()
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  private driverForWorkspace(workspaceId: string): SqlDriverPort | null {
    if (!this.rootDriver) return null
    const ws = workspaceId.trim()
    return typeof this.rootDriver.forWorkspace === 'function' ? this.rootDriver.forWorkspace(ws) : this.rootDriver
  }

  async ensureWorkspaceHydratedAsync(explicitWorkspaceId?: string): Promise<void> {
    if (!this.rootDriver) return
    const ws = (explicitWorkspaceId !== undefined ? explicitWorkspaceId : (this.workspaceResolver?.() ?? '')).trim()
    const key = ws || '__root__'
    if (this.hydratedWorkspaces.has(key)) return
    const inflight = this.inflightHydrations.get(key)
    if (inflight) return inflight
    const task = (async () => {
      await this.persistChain
      const driver = this.driverForWorkspace(ws)
      if (!driver) return
      const rows = await queryWorkspaceViewRows(driver, ws)
      applyHydratedRowsToMap(this.byPath, rows, ws || undefined)
      this.hydratedWorkspaces.add(key)
    })().finally(() => {
      this.inflightHydrations.delete(key)
    })
    this.inflightHydrations.set(key, task)
    return task
  }

  async flushAsync(): Promise<void> {
    await this.persistChain
  }

  getCacheStats(): { size: number; maxSize: number; workspaces: number } {
    const wsSet = new Set<string>(this.hydratedWorkspaces)
    for (const key of this.byPath.keys()) {
      const tab = key.indexOf('\t')
      const ws = tab >= 0 ? key.slice(0, tab) : ''
      wsSet.add(ws || '__root__')
    }
    const workspaces = wsSet.size
    return { size: workspaces, maxSize: 64, workspaces }
  }

  setWorkspaceResolver(resolver: () => string) {
    this.workspaceResolver = resolver
  }

  setPolicyGuard(guard: PolicyViewGuard) {
    this.policyGuard = guard
  }

  /** 注册指定集合视图读取前的异步钩子（例如存量模板一次性幂等迁入 /agents 默认视图）。 */
  registerPreReadHook(collectionPath: string, hook: (workspaceId: string) => Promise<void> | void): () => void {
    const path = normalizeCollectionPath(collectionPath)
    let hooks = this.preReadHooks.get(path)
    if (!hooks) {
      hooks = new Set()
      this.preReadHooks.set(path, hooks)
    }
    hooks.add(hook)
    return () => {
      hooks?.delete(hook)
      if (hooks?.size === 0) this.preReadHooks.delete(path)
    }
  }

  async runPreReadHooksAsync(collectionPath: string, explicitWorkspaceId?: string): Promise<void> {
    const path = normalizeCollectionPath(collectionPath)
    const hooks = this.preReadHooks.get(path)
    if (!hooks?.size) return
    const ws = this.resolveWorkspaceId(explicitWorkspaceId)
    for (const hook of [...hooks]) {
      await hook(ws)
    }
  }

  /**
   * 异步预热 policyGuard 所需的授权/归属/分享缓存并在隔离作用域内执行回调，
   * 让同步 `viewsFor` / `clientViewsFor` / `applyPatch` / `replace` / `ensureSeedViews` 命中内存缓存。
   */
  async runWithWarmedPolicyAsync<T>(
    accountId: string,
    fn: () => Promise<T> | T,
    explicitWorkspaceId?: string,
  ): Promise<T> {
    const ws = (explicitWorkspaceId !== undefined ? explicitWorkspaceId : (this.workspaceResolver?.() ?? '')).trim()
    await this.ensureWorkspaceHydratedAsync(ws)
    if (!this.policyGuard?.withWarmedPolicy || !ws) {
      return await fn()
    }
    const prefix = `${ws}\t`
    const recIds: string[] = []
    for (const [key, list] of this.byPath) {
      if (!key.startsWith(prefix)) continue
      const col = key.slice(prefix.length)
      for (const view of list) {
        const recId = viewRecordId(col, view.id)
        if (recId) recIds.push(recId)
      }
    }
    return this.policyGuard.withWarmedPolicy(ws, accountId, recIds, fn)
  }

  private resolveWorkspaceId(explicit?: string): string {
    return explicit !== undefined ? explicit : (this.workspaceResolver?.() ?? '')
  }

  /** 增量写盘：只 upsert/delete 本次变更的 view_id，写入服务端单调 revision。 */
  private persistDelta(collectionPath: string, upserted: StoredView[], removedKeys: string[], workspaceId: string) {
    if (!upserted.length && !removedKeys.length) return
    const driver = this.driverForWorkspace(workspaceId)
    if (!driver) return
    const upCopy = upserted.map((v) => ({ ...v }))
    const remCopy = [...removedKeys]
    this.persistChain = this.persistChain
      .then(() => persistDeltaWithDriverAsync(driver, collectionPath, upCopy, remCopy, workspaceId))
      .catch((err) => {
        console.warn('[saved-views] async persistDelta failed:', err)
      })
  }

  private workspacePaths(workspaceId: string): string[] {
    const prefix = `${workspaceId}\t`
    const paths: string[] = []
    for (const key of this.byPath.keys()) {
      if (key.startsWith(prefix)) paths.push(key.slice(prefix.length))
    }
    return paths
  }

  private queryContext(): SavedViewsQueryContext {
    return {
      byPath: this.byPath,
      getPolicyGuard: () => this.policyGuard,
      workspacePaths: (ws) => this.workspacePaths(ws),
      ensureSeedViews: (path, table, ws) => this.ensureSeedViews(path, table, ws),
    }
  }

  private mutationContext(): SavedViewsMutationContext {
    return {
      ...this.queryContext(),
      persistDelta: (path, upserted, removed, ws) => this.persistDelta(path, upserted, removed, ws),
      clientViewsFor: (path, accountId, ws) => this.clientViewsFor(path, accountId, ws),
    }
  }

  /** 查找 `/workspace-members` 下的某个存储视图（用于动态成员视图匹配与瞬时展开）。 */
  getMemberView(workspaceId: string, viewId: string): StoredView | null {
    return getMemberViewOp(this.queryContext(), workspaceId, viewId)
  }

  /** 判断指定 `/workspace-members` 视图是否为管理员锁定视图（可作为动态成员组授权）。 */
  isLockedMemberView(workspaceId: string, viewId: string): boolean {
    const view = this.getMemberView(workspaceId, viewId)
    return Boolean(view && view.locked === true)
  }

  /** 列出当前用户可见的所有 `/workspace-members` 视图（区分管理员锁定动态组与普通快捷名单）。 */
  listMemberViews(workspaceId: string, accountId: string): StoredView[] {
    return listMemberViewsOp(this.queryContext(), workspaceId, accountId)
  }

  ensureSeedViews(collectionPath: string, table?: TableRef, workspaceId = this.resolveWorkspaceId()): StoredView[] {
    return ensureSeedViewsOp(this.mutationContext(), collectionPath, table, workspaceId)
  }

  clearWorkspace(workspaceId: string) {
    const prefix = `${workspaceId}\t`
    for (const key of [...this.byPath.keys()]) {
      if (key.startsWith(prefix)) this.byPath.delete(key)
    }
    this.hydratedWorkspaces.delete(workspaceId)
  }

  viewsFor(collectionPath: string, accountId = '', workspaceId = this.resolveWorkspaceId()): StoredView[] {
    return viewsForOp(this.queryContext(), collectionPath, accountId, workspaceId)
  }

  /** 返回给前端/HTTP 响应的权威视图列表（附带 viewRole、shareScope、hasExternal、locked、revision）。 */
  clientViewsFor(collectionPath: string, accountId = '', workspaceId = this.resolveWorkspaceId()): StoredView[] {
    return clientViewsForOp(this.queryContext(), collectionPath, accountId, workspaceId)
  }

  exportAll(accountId = '', workspaceId = this.resolveWorkspaceId()): Record<string, StoredView[]> {
    return exportAllViewsOp(this.queryContext(), accountId, workspaceId)
  }

  replace(collectionPath: string, views: StoredView[], accountId = '', workspaceId = this.resolveWorkspaceId()) {
    replaceViewsOp(this.mutationContext(), collectionPath, views, accountId, workspaceId)
  }

  applyPatch(
    collectionPath: string,
    patch: { upsert?: Array<SavedViewFieldPatch | StoredView>; remove?: string[] },
    accountId = '',
    workspaceId = this.resolveWorkspaceId(),
  ) {
    return applyViewPatchOp(this.mutationContext(), collectionPath, patch, accountId, workspaceId)
  }

  rows(tables: CollectionInfo[], accountId = '', workspaceId = this.resolveWorkspaceId()): DbRecord[] {
    return listViewRowsOp(this.queryContext(), tables, accountId, workspaceId)
  }

  rowById(id: string, tables: CollectionInfo[], accountId = '', workspaceId = this.resolveWorkspaceId()): DbRecord | null {
    return getViewRowByIdOp(this.queryContext(), id, tables, accountId, workspaceId)
  }

  create(fields: Record<string, unknown>, tables: CollectionInfo[], accountId = '', workspaceId = this.resolveWorkspaceId()): DbRecord {
    return createViewRowOp(this.mutationContext(), fields, tables, accountId, workspaceId)
  }

  remove(id: string, accountId = '', tables: CollectionInfo[] = [], workspaceId = this.resolveWorkspaceId()): boolean {
    return removeViewRowOp(this.mutationContext(), id, accountId, tables, workspaceId)
  }

  write(id: string, patch: Record<string, unknown>, accountId = '', tables: CollectionInfo[] = [], workspaceId = this.resolveWorkspaceId()): DbRecord {
    return writeViewRowOp(this.mutationContext(), id, patch, accountId, tables, workspaceId)
  }
}

export function viewsCollection(
  store: SavedViewsStore,
  tables: () => CollectionInfo[],
  accountId: () => string = () => '',
): CollectionSpec {
  const list = () => store.rows(tables(), accountId())
  return {
    id: 'views',
    path: VIEWS_COLLECTION_PATH,
    label: '视图',
    view: {
      moduleId: 'views-db',
      route: '/db-views',
      title: '视图',
      inspector: false,
      sidebar: false,
      blurb: VIEWS_COLLECTION_BLURB,
      order: 17,
      icon: 'eye',
    },
    records: { update: true, create: true, delete: true, allocateId: false },
    schema: VIEWS_COLLECTION_SCHEMA,
    list: () =>
      store.runWithWarmedPolicyAsync(accountId(), async () => {
        const currentTables = tables()
        for (const table of currentTables) {
          store.ensureSeedViews(table.path, table)
          await store.runPreReadHooksAsync(table.path)
        }
        return list()
      }),
    get: (id) =>
      store.runWithWarmedPolicyAsync(accountId(), async () => {
        const cut = String(id ?? '').indexOf('::')
        if (cut > 0) {
          const tablePath = normalizeCollectionPath(String(id).slice(0, cut))
          const table = tables().find((item) => normalizeCollectionPath(item.path) === tablePath)
          if (table) store.ensureSeedViews(tablePath, table)
          await store.runPreReadHooksAsync(tablePath)
        }
        return store.rowById(id, tables(), accountId())
      }),
    update: (id, patch) =>
      store.runWithWarmedPolicyAsync(accountId(), async () => {
        const row = store.write(id, patch, accountId(), tables())
        await store.flushAsync()
        return row
      }),
    create: (rows) =>
      store.runWithWarmedPolicyAsync(accountId(), async () => {
        const created = rows.map((fields) => store.create(fields, tables(), accountId()))
        await store.flushAsync()
        return created
      }),
    remove: async (query) =>
      store.runWithWarmedPolicyAsync(accountId(), async () => {
        const ids = query.ids ?? []
        for (const id of ids) store.remove(id, accountId())
        await store.flushAsync()
        return ids
      }),
  }
}
