import { statSync } from 'node:fs'
import { join } from 'node:path'
import { Service, type Context, type Fiber, type Plugin } from 'cordis'
import { findRepoRoot, readCordisConfig } from '@biu/host-plugin-loader'
import type { CatalogEntry } from './catalog.ts'
import { kernelCatalogRows } from './kernel-rows.ts'
import { resolveCatalog } from './resolve-catalog.ts'
import type { PageSpec } from '@biu/types/http'
import { HUB_CHANGE, HUB_CHANNEL_EVENT, HUB_CHANNEL_SNAPSHOT } from '@biu/types/http'
import { runWithToolOrigin } from '@biu/host-tools'
import { currentAccountId, currentRequestWorkspaceId, runWithPlugin } from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { getAccountPort } from '@biu/host-plugin-loader/ports'

export { HUB_CHANGE, HUB_CHANNEL_EVENT, HUB_CHANNEL_SNAPSHOT }

const STATE = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

interface ForkRecord {
  entry: CatalogEntry
  fiber?: Fiber
}

export class HubService extends Service {
  private forks = new Map<string, ForkRecord>()
  private pages: PageSpec[] = []
  private events: Array<{ id: string; ts: number; mode: string; name: string; args: unknown[] }> = []
  private seq = 0
  private eventSeq = 0
  private cachedKernelRows: {
    root: string
    mtimeMs: number
    checkedAt: number
    rows: ReturnType<typeof kernelCatalogRows>
  } | null = null

  constructor(ctx: Context, catalog: CatalogEntry[]) {
    super(ctx, 'hub')
    ctx.on('internal/dispatch', (mode, name, args) => {
      if (skipHubEvent(name, args)) return
      this.eventSeq += 1
      const entry = {
        id: `evt-${this.eventSeq}`,
        ts: Date.now(),
        mode,
        name,
        args: cloneEventArgs(args),
      }
      this.events.unshift(entry)
      if (this.events.length > 80) this.events.length = 80
      if (!shouldBroadcastHubEvent(name)) return
      const wsId = currentRequestWorkspaceId().trim()
      const acctId = currentAccountId().trim()
      if (getRuntimePolicy().authzMode === 'rbac') {
        if (!wsId || !acctId) return
        if (!getAccountPort(ctx)?.store?.isSuperAdmin?.(acctId)) return
      }
      ctx.http.broadcast(HUB_CHANNEL_EVENT, entry, wsId || undefined, acctId || undefined)
    })
    let snapTimer: ReturnType<typeof setTimeout> | null = null
    const pushSnapshot = () => {
      if (snapTimer) return
      snapTimer = setTimeout(() => {
        snapTimer = null
        // Snapshot contains an account-specific plugin manifest. Push only an
        // invalidation signal; every browser pulls its own filtered snapshot.
        ctx.http.broadcast('plugins/changed', { ts: Date.now() })
      }, 40)
    }
    ctx.effect(() => () => {
      if (snapTimer) {
        clearTimeout(snapTimer)
        snapTimer = null
      }
    }, 'hub.snap-timer')
    ctx.on('internal/status', pushSnapshot)
    ctx.on(HUB_CHANGE, pushSnapshot)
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

  // 在hub注册对应的插件
  register(page: PageSpec) {
    return this.ctx.effect(() => {
      this.pages.push(page)
      this.ctx.emit(HUB_CHANGE)
      return () => {
        this.pages = this.pages.filter((item) => item !== page)
        this.ctx.emit(HUB_CHANGE)
      }
    }, `hub.registerPage ${page.id}`)
  }

  listEvents() {
    return [...this.events]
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
      pages: [...this.pages],
      routes: this.ctx.http.listRoutes(),
      events: this.events,
      tools: this.ctx.tools.names(),
      collections: listSnapshotCollections(this.ctx),
      services: listActiveServices(this.ctx),
    }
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
    const allowDebugEvents =
      getRuntimePolicy().authzMode !== 'rbac' || Boolean(accountId && store?.isSuperAdmin?.(accountId))
    return {
      ...snapshot,
      events: allowDebugEvents ? snapshot.events : [],
      plugins,
      pages: snapshot.pages.filter((page) => allowed.has(page.plugin)),
    }
  }

  async setEnabled(id: string, enabled: boolean) {
    const record = this.forks.get(id)
    if (!record) throw new Error(`unknown plugin: ${id}`)
    if (!record.entry.togglable) throw new Error(`${id} 是核心层，不能卸载`)
    if (enabled) await this.mount(id)
    else await this.unmount(id)
    this.ctx.emit(HUB_CHANGE)
    return this.snapshot()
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
    const mount = () => {
      record.fiber = this.ctx.plugin(record.entry.plugin as Plugin, record.entry.config)
    }
    if (isStorePackage(record.entry.packageName)) {
      runWithPlugin(id, () => runWithToolOrigin('store', mount))
    }
    else mount()
    await record.fiber
  }

  private async unmount(id: string) {
    const record = this.forks.get(id)
    if (!record?.fiber) return
    await record.fiber.dispose()
    record.fiber = undefined
  }
}

const MAX_EVENT_STRING_LEN = 240
const MAX_EVENT_ARRAY_ITEMS = 12
const MAX_EVENT_OBJECT_KEYS = 16
const MAX_EVENT_DEPTH = 3

function summarizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t === 'string') {
    const s = value as string
    return s.length > MAX_EVENT_STRING_LEN ? `${s.slice(0, MAX_EVENT_STRING_LEN)}…` : s
  }
  if (t === 'number' || t === 'boolean') return value
  if (t === 'function') return '[fn]'
  if (t === 'bigint') return String(value)
  if (t !== 'object') return String(value)
  const obj = value as object
  if (seen.has(obj)) return '[circular]'
  if (depth >= MAX_EVENT_DEPTH) return Array.isArray(obj) ? `[array(${obj.length})]` : '[object]'
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      const len = Math.min(obj.length, MAX_EVENT_ARRAY_ITEMS)
      const out: unknown[] = new Array(len)
      for (let i = 0; i < len; i += 1) out[i] = summarizeValue(obj[i], depth + 1, seen)
      if (obj.length > MAX_EVENT_ARRAY_ITEMS) out.push(`…+${obj.length - MAX_EVENT_ARRAY_ITEMS}`)
      return out
    }
    if (obj instanceof Error) {
      return { name: obj.name, message: summarizeValue(obj.message, depth + 1, seen) }
    }
    if (obj instanceof Uint8Array || Buffer.isBuffer(obj)) {
      return `[bytes(${obj.byteLength})]`
    }
    const rec = obj as Record<string, unknown>
    const out: Record<string, unknown> = {}
    let count = 0
    for (const key of Object.keys(rec)) {
      if (count >= MAX_EVENT_OBJECT_KEYS) {
        out['…'] = `+${Object.keys(rec).length - count} keys`
        break
      }
      out[key] = summarizeValue(rec[key], depth + 1, seen)
      count += 1
    }
    return out
  } finally {
    seen.delete(obj)
  }
}

function cloneEventArgs(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [summarizeValue(value, 0, new WeakSet())]
  const seen = new WeakSet<object>()
  const len = Math.min(value.length, MAX_EVENT_ARRAY_ITEMS)
  const out: unknown[] = new Array(len)
  for (let i = 0; i < len; i += 1) {
    out[i] = summarizeValue(value[i], 0, seen)
  }
  return out
}

const REDUNDANT_HUB_WS_EVENTS = new Set([
  'session/event',
  'session/finished',
  'agent/status',
  'agent/inbox',
  'database/change',
  'tools/post-execute',
  'fs/read',
  'fs/write',
  'fs/list',
])

/** 已有专用 WS 频道或高噪声内部事件仅保留在本地 ring buffer 供排查，不重复经 HUB_CHANNEL_EVENT 二次推送。 */
export function shouldBroadcastHubEvent(name: string) {
  return !REDUNDANT_HUB_WS_EVENTS.has(name)
}

/** 心跳和路由登记会把 EventLog / WS 打满；FS 登记多条 /api/db 路由后更明显。 */
export function skipHubEvent(name: string, args?: unknown[]) {
  if (name.startsWith('internal/')) return true
  if (name === 'llm/stream' || name === 'clock/tick' || name === 'hub/change' || name === 'account/request') return true
  if (name === 'session/event') {
    const payload = args?.[0] as { event?: { type?: string; partial?: boolean } } | undefined
    if (payload?.event?.type === 'assistant/chunk') return true
    if (payload?.event?.type === 'tool/call' && payload?.event?.partial) return true
  }
  return false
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
export const inject = ['http', 'tools']

export async function apply(ctx: Context) {
  const catalog = await resolveCatalog()
  const hub = new HubService(ctx, catalog)
  await hub.mountEnabled()
  ctx.http.route('GET', '/api/snapshot', (route) => {
    route.res.setHeader('cache-control', 'private, no-store')
    route.res.setHeader('vary', 'Authorization, Cookie, X-Biu-Workspace-Id')
    route.send(200, ctx.hub.snapshotFor(currentAccountId(), currentRequestWorkspaceId()))
  })
  ctx.http.broadcast('plugins/changed', { ts: Date.now() })
  ctx.http.route('POST', '/api/plugins/:id', async (route) => {
    if (getRuntimePolicy().authzMode === 'rbac') {
      const accountId = currentAccountId()
      const isSuperAdmin = Boolean(accountId && getAccountPort(ctx)?.store?.isSuperAdmin?.(accountId))
      if (!isSuperAdmin) {
        route.send(403, { error: '仅超级管理员可开关云端宿主插件' })
        return
      }
    }
    const payload = (await route.json()) as { enabled?: boolean }
    try {
      route.send(200, await ctx.hub.setEnabled(route.params.id, Boolean(payload.enabled)))
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })
}
