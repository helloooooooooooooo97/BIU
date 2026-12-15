import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { Service, type Context, type Fiber, type Plugin } from 'cordis'
import { findRepoRoot, readCordisConfig } from '@biu/host-plugin-loader'
import { matchesIfNoneMatch, parseRequestLocale, sendNotModified } from '@biu/host-http'
import type { CatalogEntry } from './catalog.ts'
import { kernelCatalogRows } from './kernel-rows.ts'
import {
  flattenLocaleObject,
  localizePluginMetadata,
  normalizePluginLocaleFileKey,
  parsePluginLocalesRecord,
  readPluginLocales,
  type LocalizablePluginMetadata,
  type LocalizedPluginMetadata,
  type PluginContributes,
  type PluginLocaleBundles,
  type PluginLocaleMessages,
} from './plugin-i18n.ts'
import { resolveCatalog } from './resolve-catalog.ts'
import { HUB_CHANGE } from '@biu/types/http'
import { runWithToolOrigin } from '@biu/host-tools'
import { currentAccountId, currentRequestWorkspaceId, runWithPlugin } from '@biu/host-runtime/data-paths'
import { getAccountPort, getHttpPort, getObservabilityPort, getRealtimePort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { wrapStorePlugin } from './store-context.ts'

export { HUB_CHANGE }
export {
  STORE_ALLOWED_SERVICES,
  STORE_BLOCKED_BROADCAST_TYPES,
  STORE_BLOCKED_SERVICES,
  STORE_BROADCAST_MAX_PER_WINDOW,
  STORE_BROADCAST_WINDOW_MS,
  STORE_RESERVED_ROUTE_PREFIXES,
  STORE_RESERVED_WS_EXACT,
  StoreCapabilityError,
  assertStoreBroadcastAllowed,
  assertStoreRouteAllowed,
  assertStoreServicesAllowed,
  assertStoreWsAllowed,
  createRestrictedStoreContext,
  createStorePluginContext,
  wrapStorePlugin,
} from './store-context.ts'

const STATE = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

function publishRealtimeSafe(ctx: Context, payload: Record<string, unknown>) {
  const rt = getRealtimePort(ctx)
  if (!rt?.publish) return
  try {
    const pending = rt.publish('biu:ws:broadcast', payload)
    if (pending && typeof (pending as Promise<void>).catch === 'function') {
      ;(pending as Promise<void>).catch((err) => {
        ctx.logger?.('hub')?.warn(`realtime publish failed: ${String(err)}`)
      })
    }
  } catch (err) {
    ctx.logger?.('hub')?.warn(`realtime publish failed: ${String(err)}`)
  }
}

function broadcastPluginsChanged(ctx: Context) {
  const payload = { ts: Date.now() }
  const http = getHttpPort(ctx)
  if (http?.broadcast) {
    http.broadcast('plugins/changed', payload)
    return
  }
  publishRealtimeSafe(ctx, {
    type: 'plugins/changed',
    payload,
  })
}

interface ForkRecord {
  entry: CatalogEntry
  fiber?: Fiber
  failed?: boolean
  error?: string
}

export class HubService extends Service {
  private forks = new Map<string, ForkRecord>()
  private opLocks = new Map<string, Promise<void>>()
  private readonly heldOpLocks = new AsyncLocalStorage<Set<string>>()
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
    const runDetached = AsyncLocalStorage.snapshot()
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
        // Run in the constructor's detached AsyncLocalStorage snapshot so global
        // broadcasts never inherit a stale workspaceId/accountId from whichever
        // request happened to schedule snapTimer.
        runDetached(() => {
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
          for (const ws of workspaces) {
            if (typeof httpSvc?.broadcastWorkspace === 'function') {
              httpSvc.broadcastWorkspace(ws, 'plugins/changed', { ts })
            } else if (typeof httpSvc?.broadcast === 'function') {
              httpSvc.broadcast('plugins/changed', { ts, workspaceId: ws }, ws, '')
            } else {
              publishRealtimeSafe(ctx, {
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
              publishRealtimeSafe(ctx, {
                type: 'plugins/changed',
                payload: { ts, accountId: acct },
                accountId: acct,
              })
            }
          }
        })
      }, 40)
      snapTimer.unref?.()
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
    this.wireObservability(ctx)
  }

  getHubGaugeStats(): { plugins: number; activePlugins: number; failedPlugins: number; activeOpLocks: number } {
    let activePlugins = 0
    let failedPlugins = 0
    for (const rec of this.forks.values()) {
      if (rec.failed) failedPlugins += 1
      else if (rec.fiber && rec.fiber.uid !== null) activePlugins += 1
    }
    return {
      plugins: this.forks.size,
      activePlugins,
      failedPlugins,
      activeOpLocks: this.opLocks.size,
    }
  }

  wireObservability(ctx: Context) {
    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('hub', () => this.getHubGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'hub.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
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

  snapshot(locale?: string) {
    const plugins = [
      ...this.kernelRows(),
      ...[...this.forks.values()].map(({ entry, fiber, failed, error }) => {
        const localized = localizePluginMetadata(
          {
            name: entry.name,
            blurb: entry.blurb,
            description: entry.description,
            contributes: entry.contributes,
            locales: entry.locales,
          },
          locale,
        )
        return {
          id: entry.id,
          name: localized.name,
          layer: entry.layer,
          blurb: localized.blurb,
          ...(localized.description ? { description: localized.description } : {}),
          ...(localized.contributes ? { contributes: localized.contributes } : {}),
          inject: entry.inject ?? [],
          togglable: entry.togglable,
          enabled: Boolean(fiber && fiber.uid !== null && !failed),
          state: failed ? 'failed' : fiber ? STATE[fiber.state] ?? String(fiber.state) : 'off',
          ...(error ? { error } : {}),
          ...(entry.web ? { web: entry.web } : {}),
          ...(entry.packageName ? { packageName: entry.packageName } : {}),
        }
      }),
    ]
    return {
      seq: ++this.seq,
      plugins,
      collections: listSnapshotCollections(this.ctx),
    }
  }

  private async resolveStorePluginAccess(accountId: string, workspaceId: string): Promise<{
    allowed: Set<string>
    pinned: Map<string, string>
  }> {
    const allowed = new Set<string>()
    const pinned = new Map<string, string>()
    const storeIds: string[] = []
    for (const { entry } of this.forks.values()) {
      if (isStorePackage(entry.packageName)) storeIds.push(entry.id)
    }
    if (storeIds.length === 0) return { allowed, pinned }

    const store = getAccountPort(this.ctx)?.store as
      | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
          listUserPluginInstalls?: (
            accountId: string,
            workspaceId: string,
          ) => Array<{ pluginId: string; versionHash?: string; enabled: boolean }>
          listUserPluginInstallsAsync?: (
            accountId: string,
            workspaceId: string,
          ) => Promise<Array<{ pluginId: string; versionHash?: string; enabled: boolean }>>
        })
      | undefined
    if (!store) return { allowed, pinned }

    // Fast batch path: 2 SQL queries total instead of 5*N per-plugin queries
    const hasBatchInstalls =
      typeof store.listUserPluginInstallsAsync === 'function' || typeof store.listUserPluginInstalls === 'function'
    const hasBatchBundles = Boolean(store.activations?.bundlesForKindAsync || store.activations?.bundlesForKind)
    if (hasBatchInstalls && hasBatchBundles) {
      if (!accountId || !workspaceId) return { allowed, pinned }
      if (store.isMemberAsync || store.isMember) {
        const isMember = store.isMemberAsync
          ? await store.isMemberAsync(accountId, workspaceId)
          : store.isMember!(accountId, workspaceId)
        if (!isMember) return { allowed, pinned }
      }
      const installs = store.listUserPluginInstallsAsync
        ? await store.listUserPluginInstallsAsync(accountId, workspaceId)
        : store.listUserPluginInstalls!(accountId, workspaceId)
      const installByPlugin = new Map<string, { versionHash?: string; enabled: boolean }>()
      for (const inst of installs) {
        installByPlugin.set(inst.pluginId, inst)
      }
      const bundles = store.activations!.bundlesForKindAsync
        ? await store.activations!.bundlesForKindAsync({
            workspaceId,
            resourceKind: 'plugin',
            accountId,
          })
        : (store.activations!.bundlesForKind?.({
            workspaceId,
            resourceKind: 'plugin',
            accountId,
          }) ?? new Map())
      for (const pluginId of storeIds) {
        const install = installByPlugin.get(pluginId)
        const bundle = bundles.get(pluginId)
        let isAllowed = false
        if (bundle?.personalRule) {
          if (bundle.personalRule.enabled) {
            // listUserPluginInstalls already excludes taken-down plugins
            const takenDown = install
              ? false
              : store.isPluginTakenDownAsync
                ? await store.isPluginTakenDownAsync(pluginId)
                : Boolean(store.isPluginTakenDown?.(pluginId))
            isAllowed = !takenDown
          }
        } else {
          isAllowed = Boolean(install?.enabled)
        }
        if (isAllowed) {
          allowed.add(pluginId)
          if (install?.versionHash) pinned.set(pluginId, install.versionHash)
        }
      }
      return { allowed, pinned }
    }

    // Fallback for lightweight/mock stores: single pass per store plugin
    for (const pluginId of storeIds) {
      const canAccess = store.canAccessPluginAsync
        ? await store.canAccessPluginAsync(accountId, workspaceId, pluginId)
        : Boolean(store.canAccessPlugin?.(accountId, workspaceId, pluginId))
      if (!canAccess) continue
      allowed.add(pluginId)
      const ver = store.pinnedPluginVersionAsync
        ? await store.pinnedPluginVersionAsync(accountId, workspaceId, pluginId)
        : store.pinnedPluginVersion?.(accountId, workspaceId, pluginId)
      if (ver) pinned.set(pluginId, ver)
    }
    return { allowed, pinned }
  }

  private computeSnapshotEtag(
    accountId: string,
    workspaceId: string,
    cols: Array<{ id: string; path: string; label?: string }>,
    access: { allowed: Set<string>; pinned: Map<string, string> },
    locale?: string,
  ): string {
    const hash = createHash('sha1')
    hash.update(`gen:${this.stateGen}\0acct:${accountId}\0ws:${workspaceId}\0loc:${locale ?? ''}\0`)
    for (const col of cols) {
      hash.update(`c:${col.id}:${col.path}:${col.label ?? ''}\0`)
    }
    for (const { entry, fiber } of this.forks.values()) {
      if (!isStorePackage(entry.packageName)) continue
      if (!access.allowed.has(entry.id)) continue
      const pinned = access.pinned.get(entry.id) ?? ''
      const enabled = Boolean(fiber && fiber.uid !== null)
      hash.update(`p:${entry.id}:${enabled ? 1 : 0}:${pinned}:${entry.web ?? ''}\0`)
    }
    const fp = hash.digest('hex').slice(0, 12)
    return `W/"snap-${this.stateGen}-${cols.length}-${fp}"`
  }

  private buildSnapshotFor(
    workspaceId: string,
    collections: ReturnType<typeof listSnapshotCollections>,
    access: { allowed: Set<string>; pinned: Map<string, string> },
    locale?: string,
  ) {
    const plugins: Array<{
      id: string
      name: string
      layer: string
      blurb: string
      description?: string
      contributes?: PluginContributes
      inject: string[]
      togglable: boolean
      enabled: boolean
      state: string
      error?: string
      web?: string
      packageName?: string
    }> = [...this.kernelRows()]
    for (const { entry, fiber, failed, error } of this.forks.values()) {
      const storePkg = isStorePackage(entry.packageName)
      if (storePkg && !access.allowed.has(entry.id)) continue
      let web = entry.web
      if (storePkg && web) {
        const pinned = access.pinned.get(entry.id)
        const baseWeb = pinned
          ? `/api/plugin-store/files/${encodeURIComponent(entry.id)}/web.js?v=${encodeURIComponent(pinned)}`
          : web
        const separator = baseWeb.includes('?') ? '&' : '?'
        web = `${baseWeb}${separator}workspaceId=${encodeURIComponent(workspaceId)}`
      }
      const localized = localizePluginMetadata(
        {
          name: entry.name,
          blurb: entry.blurb,
          description: entry.description,
          contributes: entry.contributes,
          locales: entry.locales,
        },
        locale,
      )
      plugins.push({
        id: entry.id,
        name: localized.name,
        layer: entry.layer,
        blurb: localized.blurb,
        ...(localized.description ? { description: localized.description } : {}),
        ...(localized.contributes ? { contributes: localized.contributes } : {}),
        inject: entry.inject ?? [],
        togglable: entry.togglable,
        enabled: Boolean(fiber && fiber.uid !== null && !failed),
        state: failed ? 'failed' : fiber ? STATE[fiber.state] ?? String(fiber.state) : 'off',
        ...(error ? { error } : {}),
        ...(web ? { web } : {}),
        ...(entry.packageName ? { packageName: entry.packageName } : {}),
      })
    }
    return {
      seq: ++this.seq,
      plugins,
      collections,
    }
  }

  /** 单次查询构造 ETag 与延迟快照生成器，避免 GET /api/snapshot 在 ETag 与正文阶段重复查库。 */
  async prepareSnapshot(accountId: string, workspaceId: string, locale?: string) {
    const collections = listSnapshotCollections(this.ctx)
    const access = await this.resolveStorePluginAccess(accountId, workspaceId)
    const etag = this.computeSnapshotEtag(accountId, workspaceId, collections, access, locale)
    return {
      etag,
      buildSnapshot: () => this.buildSnapshotFor(workspaceId, collections, access, locale),
    }
  }

  async snapshotEtag(accountId: string, workspaceId: string, locale?: string): Promise<string> {
    const collections = listSnapshotCollections(this.ctx)
    const access = await this.resolveStorePluginAccess(accountId, workspaceId)
    return this.computeSnapshotEtag(accountId, workspaceId, collections, access, locale)
  }

  async snapshotFor(accountId: string, workspaceId: string, locale?: string) {
    const collections = listSnapshotCollections(this.ctx)
    const access = await this.resolveStorePluginAccess(accountId, workspaceId)
    return this.buildSnapshotFor(workspaceId, collections, access, locale)
  }

  private withPluginLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const held = this.heldOpLocks.getStore()
    if (held?.has(id)) {
      return fn()
    }
    const runWithHeld = () => {
      const nextHeld = new Set(held)
      nextHeld.add(id)
      return this.heldOpLocks.run(nextHeld, fn)
    }
    const prev = this.opLocks.get(id) ?? Promise.resolve()
    const next = prev.then(runWithHeld, runWithHeld)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.opLocks.set(id, tail)
    void tail.finally(() => {
      if (this.opLocks.get(id) === tail) this.opLocks.delete(id)
    })
    return next
  }

  /** 运行时挂上商店已安装包（预编译 ESM），不改 cordis.plugins.json。 */
  async adopt(entry: CatalogEntry) {
    return this.withPluginLock(entry.id, async () => {
      const existing = this.forks.get(entry.id)
      if (existing && !isStorePackage(existing.entry.packageName)) {
        throw new Error(`cannot replace built-in plugin ${entry.id}`)
      }
      if (existing?.fiber) await this.unmount(entry.id)
      this.forks.set(entry.id, { entry })
      if (entry.enabled !== false) await this.mount(entry.id)
      this.ctx.emit(HUB_CHANGE)
      return this.snapshot()
    })
  }

  /** 卸掉商店包，内置 cap 不能走这条路径。 */
  async drop(id: string) {
    return this.withPluginLock(id, async () => {
      const existing = this.forks.get(id)
      if (!existing) return this.snapshot()
      if (!isStorePackage(existing.entry.packageName)) {
        throw new Error(`cannot drop built-in plugin ${id}`)
      }
      await this.unmount(id)
      this.forks.delete(id)
      this.ctx.emit(HUB_CHANGE)
      return this.snapshot()
    })
  }

  /** 运行时隔离插件异常崩溃后标记失败状态、回收 Fiber 与路由/工具，不拖垮主进程。 */
  async markPluginFailed(id: string, reason: string) {
    return this.withPluginLock(id, async () => {
      const record = this.forks.get(id)
      if (!record) return
      const fiber = record.fiber
      record.fiber = undefined
      record.failed = true
      record.error = reason
      if (fiber) {
        await fiber.dispose().catch(() => undefined)
      }
      this.ctx.emit(HUB_CHANGE)
    })
  }

  private async mount(id: string) {
    const record = this.forks.get(id)
    if (!record || (record.fiber && record.fiber.uid !== null)) return
    record.failed = false
    record.error = undefined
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
    try {
      await record.fiber
    } catch (error) {
      record.failed = true
      record.error = error instanceof Error ? error.message : String(error)
      const failedFiber = record.fiber
      record.fiber = undefined
      if (failedFiber && failedFiber.uid !== null) {
        await failedFiber.dispose().catch(() => undefined)
      }
      throw error
    }
  }

  private async unmount(id: string) {
    const record = this.forks.get(id)
    if (!record?.fiber) return
    const fiber = record.fiber
    record.fiber = undefined
    await fiber.dispose()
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
export {
  flattenLocaleObject,
  localizePluginMetadata,
  normalizePluginLocaleFileKey,
  parsePluginLocalesRecord,
  readPluginLocales,
  type LocalizablePluginMetadata,
  type LocalizedPluginMetadata,
  type PluginContributes,
  type PluginLocaleBundles,
  type PluginLocaleMessages,
}

export const name = 'hub'
export const inject = [] as const

export function registerSnapshotRoute(ctx: Context, hubInstance?: HubService) {
  const hub = hubInstance ?? (ctx.hub as HubService)
  ctx.http.route('GET', '/api/snapshot', async (route) => {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const locale = parseRequestLocale(route.req)
    const { etag, buildSnapshot } = await hub.prepareSnapshot(accountId, workspaceId, locale)
    const vary = 'Authorization, Cookie, X-Biu-Workspace-Id, Accept-Language, X-Biu-Locale'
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
    route.send(200, buildSnapshot())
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
