import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { Service, type Context, type Fiber, type Plugin } from 'cordis'
import { findRepoRoot, readCordisConfig } from '@biu/host-plugin-loader'
import { matchesIfNoneMatch, sendNotModified } from '@biu/host-http'
import type { CatalogEntry } from './catalog.ts'
import { kernelCatalogRows } from './kernel-rows.ts'
import { resolveCatalog } from './resolve-catalog.ts'
import { HUB_CHANGE } from '@biu/types/http'
import { runWithToolOrigin } from '@biu/host-tools'
import { currentAccountId, currentRequestWorkspaceId, runWithPlugin } from '@biu/host-plugin-loader/data-dir'
import { getAccountPort, getHttpPort, getRealtimePort } from '@biu/host-plugin-loader/ports'
import { wrapStorePlugin } from './store-context.ts'

export { HUB_CHANGE }
export {
  STORE_ALLOWED_SERVICES,
  STORE_BLOCKED_SERVICES,
  STORE_RESERVED_ROUTE_PREFIXES,
  STORE_RESERVED_WS_EXACT,
  StoreCapabilityError,
  assertStoreRouteAllowed,
  assertStoreServicesAllowed,
  assertStoreWsAllowed,
  createRestrictedStoreContext,
  wrapStorePlugin,
} from './store-context.ts'

const STATE = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

function broadcastPluginsChanged(ctx: Context) {
  const payload = { ts: Date.now() }
  const http = getHttpPort(ctx)
  if (http?.broadcast) {
    http.broadcast('plugins/changed', payload)
    return
  }
  void getRealtimePort(ctx)?.publish?.('biu:ws:broadcast', {
    type: 'plugins/changed',
    payload,
  })
}

interface ForkRecord {
  entry: CatalogEntry
  fiber?: Fiber
}

export class HubService extends Service {
  private forks = new Map<string, ForkRecord>()
  private seq = 0
  private stateGen = 1
  private cachedKernelRows: {
    root: string
    mtimeMs: number
    checkedAt: number
    rows: ReturnType<typeof kernelCatalogRows>
  } | null = null

  constructor(ctx: Context, catalog: CatalogEntry[]) {
    super(ctx, 'hub')
    let snapTimer: ReturnType<typeof setTimeout> | null = null
    let pendingGlobal = false
    const pendingWorkspaces = new Set<string>()
    const pendingAccounts = new Set<string>()
    const pushSnapshot = () => {
      this.stateGen += 1
      const wsId = currentRequestWorkspaceId().trim()
      const acctId = currentAccountId().trim()
      if (wsId) pendingWorkspaces.add(wsId)
      else if (acctId) pendingAccounts.add(acctId)
      else pendingGlobal = true
      if (snapTimer) return
      snapTimer = setTimeout(() => {
        snapTimer = null
        const ts = Date.now()
        const sendGlobal = pendingGlobal
        const workspaces = [...pendingWorkspaces]
        const accounts = [...pendingAccounts]
        pendingGlobal = false
        pendingWorkspaces.clear()
        pendingAccounts.clear()
        // Snapshot contains an account-specific plugin manifest. Push only an
        // invalidation signal; every browser pulls its own filtered snapshot.
        if (sendGlobal) {
          broadcastPluginsChanged(ctx)
          return
        }
        const httpSvc = getHttpPort(ctx) as
          | {
              broadcast?: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void
              broadcastWorkspace?: (workspaceId: string, type: string, payload: unknown) => void
              broadcastAccount?: (accountId: string, type: string, payload: unknown) => void
            }
          | undefined
        const rt = getRealtimePort(ctx)
        for (const ws of workspaces) {
          if (typeof httpSvc?.broadcastWorkspace === 'function') {
            httpSvc.broadcastWorkspace(ws, 'plugins/changed', { ts })
          } else if (typeof httpSvc?.broadcast === 'function') {
            httpSvc.broadcast('plugins/changed', { ts, workspaceId: ws }, ws, '')
          } else {
            void rt?.publish?.('biu:ws:broadcast', {
              type: 'plugins/changed',
              payload: { ts, workspaceId: ws },
              workspaceId: ws,
            })
          }
        }
        for (const acct of accounts) {
          if (typeof httpSvc?.broadcastAccount === 'function') {
            httpSvc.broadcastAccount(acct, 'plugins/changed', { ts })
          } else if (typeof httpSvc?.broadcast === 'function') {
            httpSvc.broadcast('plugins/changed', { ts, accountId: acct }, undefined, acct)
          } else {
            void rt?.publish?.('biu:ws:broadcast', {
              type: 'plugins/changed',
              payload: { ts, accountId: acct },
              accountId: acct,
            })
          }
        }
      }, 40)
    }
    ctx.effect(() => () => {
      if (snapTimer) {
        clearTimeout(snapTimer)
        snapTimer = null
      }
    }, 'hub.snap-timer')
    ctx.on('internal/status', () => pushSnapshot())
    ctx.on(HUB_CHANGE, () => pushSnapshot())
    for (const entry of catalog) {
      this.forks.set(entry.id, { entry })
    }
  }

  /** 等内核插件 ACTIVE 后再对外提供 snapshot，避免前端拿到 enabled:false 而不挂 chat-ui。 */
  async mountEnabled() {
    for (const record of this.forks.values()) {
      if (record.entry.enabled) await this.mount(record.entry.id)
    }
  }

  private kernelRows() {
    const now = Date.now()
    const cached = this.cachedKernelRows
    if (cached && now - cached.checkedAt < 1000) return cached.rows
    const root = findRepoRoot()
    let mtimeMs = -1
    try {
      mtimeMs = statSync(join(root, 'cordis.plugins.json')).mtimeMs
    } catch {
      mtimeMs = -1
    }
    if (cached && cached.root === root && cached.mtimeMs === mtimeMs) {
      cached.checkedAt = now
      return cached.rows
    }
    const config = readCordisConfig(root)
    const rows = [
      ...kernelCatalogRows(config.host ?? [], 'host'),
      ...kernelCatalogRows(config.web ?? [], 'web'),
    ]
    this.cachedKernelRows = { root, mtimeMs, checkedAt: now, rows }
    return rows
  }

  snapshot() {
    const plugins = [
      ...this.kernelRows(),
      ...[...this.forks.values()].map(({ entry, fiber }) => ({
        id: entry.id,
        name: entry.name,
        layer: entry.layer,
        blurb: entry.blurb,
        inject: entry.inject ?? [],
        togglable: entry.togglable,
        enabled: Boolean(fiber && fiber.uid !== null),
        state: fiber ? STATE[fiber.state] ?? String(fiber.state) : 'off',
        ...(entry.web ? { web: entry.web } : {}),
        ...(entry.packageName ? { packageName: entry.packageName } : {}),
      })),
    ]
    return {
      seq: ++this.seq,
      plugins,
      collections: listSnapshotCollections(this.ctx),
    }
  }

  snapshotEtag(accountId: string, workspaceId: string): string {
    const db = this.ctx.get('database') as
      | { collectionsList?: () => Array<{ id: string; path: string; label?: string }> }
      | undefined
    const cols = db?.collectionsList ? db.collectionsList() : []
    const store = getAccountPort(this.ctx)?.store
    const hash = createHash('sha1')
    hash.update(`gen:${this.stateGen}\0acct:${accountId}\0ws:${workspaceId}\0`)
    for (const col of cols) {
      hash.update(`c:${col.id}:${col.path}:${col.label ?? ''}\0`)
    }
    for (const { entry, fiber } of this.forks.values()) {
      if (!isStorePackage(entry.packageName)) continue
      const allowed = Boolean(store?.canAccessPlugin?.(accountId, workspaceId, entry.id))
      if (!allowed) continue
      const pinned = store?.pinnedPluginVersion?.(accountId, workspaceId, entry.id) ?? ''
      const enabled = Boolean(fiber && fiber.uid !== null)
      hash.update(`p:${entry.id}:${enabled ? 1 : 0}:${pinned}:${entry.web ?? ''}\0`)
    }
    const fp = hash.digest('hex').slice(0, 12)
    return `W/"snap-${this.stateGen}-${cols.length}-${fp}"`
  }

  snapshotFor(accountId: string, workspaceId: string) {
    const snapshot = this.snapshot()
    const store = getAccountPort(this.ctx)?.store
    const allowed = new Set(
      snapshot.plugins
        .filter(
          (plugin) =>
            !isStorePackage(plugin.packageName) ||
            Boolean(store?.canAccessPlugin?.(accountId, workspaceId, plugin.id)),
        )
        .map((plugin) => plugin.id),
    )
    const plugins = snapshot.plugins
      .filter((plugin) => allowed.has(plugin.id))
      .map((plugin) => {
        if (!isStorePackage(plugin.packageName) || !plugin.web) return plugin
        const pinned = store?.pinnedPluginVersion?.(accountId, workspaceId, plugin.id)
        const baseWeb = pinned
          ? `/api/plugin-store/files/${encodeURIComponent(plugin.id)}/web.js?v=${encodeURIComponent(pinned)}`
          : plugin.web
        const separator = baseWeb.includes('?') ? '&' : '?'
        return {
          ...plugin,
          web: `${baseWeb}${separator}workspaceId=${encodeURIComponent(workspaceId)}`,
        }
      })
    return {
      ...snapshot,
      plugins,
    }
  }

  /** 运行时挂上商店已安装包（预编译 ESM），不改 cordis.plugins.json。 */
  async adopt(entry: CatalogEntry) {
    const existing = this.forks.get(entry.id)
    if (existing && !isStorePackage(existing.entry.packageName)) {
      throw new Error(`cannot replace built-in plugin ${entry.id}`)
    }
    if (existing?.fiber) await this.unmount(entry.id)
    this.forks.set(entry.id, { entry })
    if (entry.enabled !== false) await this.mount(entry.id)
    this.ctx.emit(HUB_CHANGE)
    return this.snapshot()
  }

  /** 卸掉商店包，内置 cap 不能走这条路径。 */
  async drop(id: string) {
    const existing = this.forks.get(id)
    if (!existing) return this.snapshot()
    if (!isStorePackage(existing.entry.packageName)) {
      throw new Error(`cannot drop built-in plugin ${id}`)
    }
    await this.unmount(id)
    this.forks.delete(id)
    this.ctx.emit(HUB_CHANGE)
    return this.snapshot()
  }

  private async mount(id: string) {
    const record = this.forks.get(id)
    if (!record || (record.fiber && record.fiber.uid !== null)) return
    if (isStorePackage(record.entry.packageName)) {
      const wrapped = wrapStorePlugin(record.entry.plugin as Plugin, id)
      runWithPlugin(id, () =>
        runWithToolOrigin('store', () => {
          record.fiber = this.ctx.plugin(wrapped, record.entry.config)
        }),
      )
    } else {
      record.fiber = this.ctx.plugin(record.entry.plugin as Plugin, record.entry.config)
    }
    await record.fiber
  }

  private async unmount(id: string) {
    const record = this.forks.get(id)
    if (!record?.fiber) return
    await record.fiber.dispose()
    record.fiber = undefined
  }
}

/** 从 Cordis root reflect 动态发现所有已激活 Service，替代手写硬编码服务清单。 */
export function listActiveServices(ctx: Context): string[] {
  const props = (
    ctx.root as unknown as {
      reflect?: { props?: Record<string, { type?: string } | undefined> }
    }
  ).reflect?.props
  if (!props) return []
  return Object.keys(props)
    .filter((name) => props[name]?.type === 'service' && Boolean(ctx.get(name)))
    .sort()
}

function listSnapshotCollections(ctx: Context) {
  const db = ctx.get('database') as
    | { collectionsList?: () => Array<{ id: string; path: string; label?: string; view?: unknown }> }
    | undefined
  if (!db?.collectionsList) return []
  return db.collectionsList().map((item) => ({
    id: item.id,
    path: item.path,
    kind: 'collection' as const,
    label: item.label ?? item.id,
    view: item.view ?? null,
  }))
}

function isStorePackage(packageName?: string) {
  return typeof packageName === 'string' && packageName.startsWith('store:')
}

export type { CatalogEntry } from './catalog.ts'

export const name = 'hub'
export const inject = [] as const

export function registerSnapshotRoute(ctx: Context, hubInstance?: HubService) {
  const hub = hubInstance ?? (ctx.hub as HubService)
  ctx.http.route('GET', '/api/snapshot', (route) => {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const etag = hub.snapshotEtag(accountId, workspaceId)
    const vary = 'Authorization, Cookie, X-Biu-Workspace-Id'
    route.res.setHeader('cache-control', 'private, no-cache')
    route.res.setHeader('etag', etag)
    route.res.setHeader('vary', vary)
    if (matchesIfNoneMatch(route.req.headers['if-none-match'], etag)) {
      sendNotModified(route.req, route.res, {
        'cache-control': 'private, no-cache',
        etag,
        vary,
      })
      return
    }
    route.send(200, hub.snapshotFor(accountId, workspaceId))
  })
}

export async function apply(ctx: Context) {
  const catalog = await resolveCatalog()
  const hub = new HubService(ctx, catalog)
  await hub.mountEnabled()
  ctx.inject(['http'], (httpCtx) => {
    registerSnapshotRoute(httpCtx, hub)
  })
  broadcastPluginsChanged(ctx)
}
