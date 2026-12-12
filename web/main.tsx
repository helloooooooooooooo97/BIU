import { Context, type Plugin } from 'cordis'
import './types.ts'
import './style.css'
import { apiFetch } from '@biu/web-client/api-client'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { getWorkspaceEndpoint, installGlobalWorkspaceTransport, syncWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { isChunkLoadError, reloadForChunkError, setRenderBoundaryErrorReporter } from '@biu/biu-ui/render-boundary'
import { installGlobalClientErrorReporter, reportClientError } from '@biu/web-client/event-log'
import { seedBootRouteContext } from '@biu/web-client/obs-bridge'
import { readStorageString } from '@biu/web-client/client-storage'
import { isStorageAvailable, readAccountToken, readActiveWorkspaceId } from '@biu/web-client/storage'
import { applyStoredTheme } from '@biu/web-app-shell/theme'
import { parseSharePath } from '../packages/core-file-system/src/share-snapshot.ts'
import { DEFAULT_PAGE_PREFS, parsePagePrefs } from '../packages/core-file-system/src/shared/page-prefs.ts'
import { seedHomeSessionFetches } from '../packages/web-session-view/src/web/session-seed.ts'
import { seedChannelFetches } from '../packages/core-channels/src/web/channel-seed.ts'
import { webRuntimeLoaders } from 'virtual:cordis-web-runtime'

const SNAPSHOT_SEED_KEY = Symbol.for('biu.snapshotSeed')
const SNAPSHOT_SEED_MAX_AGE_MS = 15_000

export type BootTier = 'critical' | 'deferred'

export interface WebRuntimeLoaderEntry {
  id: string
  load: () => Promise<Plugin>
  config?: unknown
  tier?: BootTier
}

export const CRITICAL_BOOT_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'slots',
  'app-modules',
  'session-view',
  'project-view',
  'snapshot',
  'react-host',
  'shell',
])

const BOOT_PLUGIN_DEPS: Record<string, readonly string[]> = {
  'react-host': ['slots', 'app-modules'],
  shell: ['slots', 'snapshot', 'session-view', 'project-view', 'app-modules'],
  'ui-hub': ['slots', 'snapshot'],
  'core-pick': ['slots'],
  'core-chat': ['slots', 'session-view', 'project-view'],
  'core-channels': ['slots', 'session-view', 'project-view'],
  'core-file-system': ['slots', 'app-modules'],
  'core-notices': ['core-file-system'],
  'core-editor': ['core-file-system'],
  'core-plugin-system': ['slots', 'core-file-system'],
  skills: ['core-file-system'],
  'core-page': ['core-file-system'],
  mcp: ['core-file-system'],
}

type SnapshotSeedEntry = {
  scopeKey: string
  createdAt: number
  promise: Promise<Response | null>
}

registerWorkspaceCache('web-snapshot-boot-seed', () => {
  delete (globalThis as Record<symbol, unknown>)[SNAPSHOT_SEED_KEY]
})

/** 入口在插件图加载前并行预取 /api/snapshot，由 @biu/web-app-shell/snapshot 消费，省去冷启动一整轮 RTT。 */
export function seedSnapshotFetch() {
  if (typeof window === 'undefined') return
  const preview = new URLSearchParams(window.location?.search ?? '').get('landingPreview') === '1'
  const hasToken = !isStorageAvailable('local') || Boolean(readAccountToken())
  if (!hasToken && !preview) return
  const ep = getWorkspaceEndpoint()
  const ws = ep.workspaceId || readActiveWorkspaceId()
  const scopeKey = `${ep.mode}|${ep.origin}|${ws}`
  const bag = globalThis as Record<symbol, SnapshotSeedEntry | undefined>
  const existing = bag[SNAPSHOT_SEED_KEY]
  const now = Date.now()
  if (existing && existing.scopeKey === scopeKey && now - existing.createdAt <= SNAPSHOT_SEED_MAX_AGE_MS) {
    return
  }
  const headers: Record<string, string> = {}
  if (!preview) {
    try {
      if (ws) headers['x-biu-workspace-id'] = ws
      const token = readAccountToken()
      if (token) headers.authorization = `Bearer ${token}`
    } catch {
      /* ignore */
    }
  }
  const promise = apiFetch('/api/snapshot', { headers }).catch(() => null)
  bag[SNAPSHOT_SEED_KEY] = { scopeKey, createdAt: now, promise }
}

/** 根据当前 URL 路由将首屏直接可见的核心业务插件动态提升至 Tier 0，避免 /pages 或 /channels 闪空。 */
export function routePromotedPluginIds(pathname = '/'): string[] {
  const clean = (pathname.split(/[?#]/)[0] || '/').replace(/\/+$/, '') || '/'
  if (clean === '/') return []
  const promoted = new Set<string>()
  if (
    clean === '/pages' ||
    clean.startsWith('/pages/') ||
    clean.includes('/w/pages') ||
    /\/w\/[^/]+\/pages(?:\/|$)/.test(clean)
  ) {
    promoted.add('core-file-system')
    promoted.add('core-page')
  }
  if (clean === '/database' || clean.startsWith('/database/') || clean.startsWith('/w/') || clean.includes('/w/')) {
    promoted.add('core-file-system')
  }
  if (clean === '/channels' || clean.startsWith('/channels/')) {
    promoted.add('core-channels')
  }
  if (clean === '/agents' || clean.startsWith('/agents/')) {
    promoted.add('core-chat')
  }
  return [...promoted]
}

function orderBootLoaders<T extends { id: string }>(loaders: readonly T[]): T[] {
  const byId = new Map<string, T>()
  for (const item of loaders) byId.set(item.id, item)
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: T[] = []

  const visit = (item: T) => {
    if (visited.has(item.id) || visiting.has(item.id)) return
    visiting.add(item.id)
    for (const depId of BOOT_PLUGIN_DEPS[item.id] ?? []) {
      const dep = byId.get(depId)
      if (dep) visit(dep)
    }
    visiting.delete(item.id)
    visited.add(item.id)
    ordered.push(item)
  }

  for (const item of loaders) visit(item)
  return ordered
}

/** 将运行时插件拆分为 Tier 0（首屏壳与当前路由核心）与 Tier 1（延后非阻塞），并保证 Cordis 依赖顺序。 */
export function partitionBootLoaders<T extends Pick<WebRuntimeLoaderEntry, 'id' | 'tier'>>(
  loaders: readonly T[],
  pathname = typeof window !== 'undefined' ? window.location.pathname : '/',
): { critical: T[]; deferred: T[] } {
  const promoted = new Set(routePromotedPluginIds(pathname))
  const criticalIds = new Set<string>()
  const availableIds = new Set(loaders.map((item) => item.id))

  const markCritical = (id: string) => {
    if (!availableIds.has(id) || criticalIds.has(id)) return
    criticalIds.add(id)
    for (const depId of BOOT_PLUGIN_DEPS[id] ?? []) {
      markCritical(depId)
    }
  }

  for (const item of loaders) {
    const isBaseCritical =
      item.tier === 'critical' || (item.tier === undefined && CRITICAL_BOOT_PLUGIN_IDS.has(item.id))
    if (isBaseCritical || promoted.has(item.id)) {
      markCritical(item.id)
    }
  }

  const criticalRaw: T[] = []
  const deferredRaw: T[] = []
  for (const item of loaders) {
    if (criticalIds.has(item.id)) criticalRaw.push(item)
    else deferredRaw.push(item)
  }

  return {
    critical: orderBootLoaders(criticalRaw),
    deferred: orderBootLoaders(deferredRaw),
  }
}

const DEFAULT_CRITICAL_SLICE_BUDGET_MS = 16

function defaultNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function yieldMacrotask(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (typeof sched?.yield === 'function') {
    return sched.yield().catch(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 0)
        }),
    )
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * 让出主线程，避免插件求值与注册堆叠成 >50ms Long Task / LoAF：
 * - `preferAnimationFrame: true`（默认，用于首屏壳就绪后）：先等 rAF 再让出一个宏任务（scheduler.yield / setTimeout），
 *   确保浏览器完成当前帧的真实绘制（Paint）后再启动 Tier 1，不把重型 JS 塞进 rAF 渲染阶段；
 * - `preferAnimationFrame: false`（用于任务间协作切片）：直接走 `scheduler.yield()`（降级 `setTimeout(0)`），
 *   立刻归还主线程响应输入与渲染，不额外引入帧等待。
 */
export function yieldToMain(options?: { preferAnimationFrame?: boolean }): Promise<void> {
  const preferRaf = options?.preferAnimationFrame ?? true
  const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
  if (preferRaf && isVisible && typeof requestAnimationFrame === 'function') {
    return new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void yieldMacrotask().then(resolve)
      }
      const timer = setTimeout(done, 32)
      requestAnimationFrame(done)
    })
  }
  return yieldMacrotask()
}

export interface TwoTierBootOptions {
  ctx: Pick<Context, 'plugin'>
  el: HTMLElement
  loaders: readonly WebRuntimeLoaderEntry[]
  pathname?: string
  yieldFrame?: () => Promise<void>
  yieldSlice?: () => Promise<void>
  criticalSliceBudgetMs?: number
  now?: () => number
  onShellReady?: () => void
  onBootComplete?: () => void
  onChunkError?: (error: unknown) => boolean
}

export async function runTwoTierBoot(options: TwoTierBootOptions): Promise<{
  criticalIds: string[]
  deferredIds: string[]
}> {
  const {
    ctx,
    el,
    loaders,
    pathname = typeof window !== 'undefined' ? window.location.pathname : '/',
    yieldFrame,
    yieldSlice = () => yieldToMain({ preferAnimationFrame: false }),
    criticalSliceBudgetMs = DEFAULT_CRITICAL_SLICE_BUDGET_MS,
    now = defaultNowMs,
    onShellReady,
    onBootComplete,
    onChunkError = (error) => isChunkLoadError(error) && reloadForChunkError(),
  } = options

  const yieldAfterShell = yieldFrame ?? (() => yieldToMain({ preferAnimationFrame: true }))
  const yieldBetweenDeferred = yieldFrame ?? (() => yieldToMain({ preferAnimationFrame: false }))

  const { critical, deferred } = partitionBootLoaders(loaders, pathname)
  const criticalIds = critical.map((item) => item.id)
  const deferredIds = deferred.map((item) => item.id)

  // Tier 0：并行拉取首屏壳与路由关键分包，按依赖顺序注册并立即挂载 #app；
  // 若单次同步注册时间片超过 16ms 预算，主动协作让出主线程避免首屏注册堆叠成 >50ms Long Task。
  const pendingCritical = critical.map((item) => {
    const loaded = item.load()
    loaded.catch(() => undefined)
    return { item, loaded }
  })

  let sliceStart = now()
  for (let i = 0; i < pendingCritical.length; i++) {
    const { item, loaded } = pendingCritical[i]!
    try {
      const mod = await loaded
      const extra = item.id === 'react-host' ? { el } : item.config ?? undefined
      await ctx.plugin(mod, extra)
    } catch (error) {
      if (onChunkError(error)) return { criticalIds, deferredIds }
      throw error
    }
    if (
      i < pendingCritical.length - 1 &&
      criticalSliceBudgetMs > 0 &&
      Number.isFinite(criticalSliceBudgetMs) &&
      now() - sliceStart >= criticalSliceBudgetMs
    ) {
      await yieldSlice()
      sliceStart = now()
    }
  }

  onShellReady?.()

  // Tier 1：等待首屏真正完成一次 Paint 后再启动延后分包拉取，且每次插件注册间让出宏任务避免 LoAF。
  if (deferred.length > 0) {
    await yieldAfterShell()
    const pendingDeferred = deferred.map((item) => {
      const loaded = item.load()
      loaded.catch(() => undefined)
      return { item, loaded }
    })
    for (let i = 0; i < pendingDeferred.length; i++) {
      const { item, loaded } = pendingDeferred[i]!
      try {
        const mod = await loaded
        const extra = item.id === 'react-host' ? { el } : item.config ?? undefined
        await ctx.plugin(mod, extra)
      } catch (error) {
        if (onChunkError(error)) return { criticalIds, deferredIds }
        throw error
      }
      if (i < pendingDeferred.length - 1) {
        await yieldBetweenDeferred()
      }
    }
  }

  onBootComplete?.()
  return { criticalIds, deferredIds }
}

/** 仅在生产构建且支持 Service Worker 时，在 load + idle 后注册 /sw.js，绝不阻塞冷启动。 */
export function registerProductionServiceWorker(options?: {
  isProd?: boolean
  nav?: Pick<Navigator, 'serviceWorker'> | undefined
  win?: Window | undefined
  doc?: Pick<Document, 'readyState'> | undefined
}): void {
  const isProd = options?.isProd ?? Boolean(import.meta.env.PROD)
  const nav = options && 'nav' in options ? options.nav : typeof navigator !== 'undefined' ? navigator : undefined
  const win = options && 'win' in options ? options.win : typeof window !== 'undefined' ? window : undefined
  const doc = options && 'doc' in options ? options.doc : typeof document !== 'undefined' ? document : undefined
  if (!isProd || !win || !nav || !('serviceWorker' in nav) || !nav.serviceWorker) return
  const proto = win.location?.protocol
  if (proto && proto !== 'https:' && proto !== 'http:') return

  const doRegister = () => {
    try {
      void nav.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined)
    } catch {
      /* ignore registration errors in restricted contexts */
    }
  }

  const scheduleIdle = () => {
    const ric = (win as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
      .requestIdleCallback
    if (typeof ric === 'function') {
      ric(doRegister, { timeout: 5_000 })
    } else {
      win.setTimeout(doRegister, 1_000)
    }
  }

  if (doc?.readyState === 'complete') {
    scheduleIdle()
  } else {
    win.addEventListener('load', scheduleIdle, { once: true })
  }
}

function isShareHref(pathname = typeof window !== 'undefined' ? window.location.pathname : '/') {
  return Boolean(parseSharePath(pathname))
}

function applyCachedPagePrefs() {
  if (typeof document === 'undefined') return
  let next = { ...DEFAULT_PAGE_PREFS }
  try {
    const raw = readStorageString('fsdb.pagePrefs', { scope: 'workspace' }) ?? readStorageString('fsdb.pagePrefs')
    if (raw) {
      next = parsePagePrefs(JSON.parse(raw) as unknown)
    } else {
      const legacy = readStorageString('fsdb.pageWidth', { scope: 'workspace' }) ?? readStorageString('fsdb.pageWidth')
      next = { ...DEFAULT_PAGE_PREFS, wide: legacy === 'full' }
    }
  } catch {
    next = { ...DEFAULT_PAGE_PREFS }
  }
  const root = document.documentElement
  root.dataset.widePage = next.wide ? '1' : '0'
  root.dataset.outlineExpand = '1'
  root.dataset.outlinePin = next.outlinePin ? '1' : '0'
  root.dataset.navPin = next.navPin ? '1' : '0'
  root.dataset.bodySize = next.bodySize
  root.dataset.bodyGap = next.bodyGap
}

const el = typeof document !== 'undefined' ? document.querySelector<HTMLElement>('#app') : null
const skipAutoBoot = Boolean(import.meta.env.MODE === 'test') && !el
if (!el && !skipAutoBoot) throw new Error('#app missing')

const bootStartMs = defaultNowMs()
let perfRumLoader: Promise<typeof import('@biu/web-client/perf-rum')> | null = null

/**
 * 延迟拉取完整 RUM 探针（所有 PerformanceObserver 均使用 buffered: true，无任何指标丢失），
 * 将 ~18 kB RUM 代码移出首屏阻塞入口脚本，同时用精确启动时间戳补记 cold-boot-shell / cold-boot。
 */
function loadPerfRum(): Promise<typeof import('@biu/web-client/perf-rum') | null> {
  if (!perfRumLoader) {
    perfRumLoader = import('@biu/web-client/perf-rum').then((mod) => {
      mod.startRouteTracer({ bootStartMs })
      mod.startPerfRum()
      return mod
    })
    perfRumLoader.catch(() => undefined)
  }
  return perfRumLoader.catch(() => null)
}

function recordBootPerfMark(name: 'cold-boot-shell' | 'cold-boot') {
  const durationMs = Math.max(0, defaultNowMs() - bootStartMs)
  void loadPerfRum().then((mod) => {
    mod?.recordPerfSample(name, durationMs)
  })
}

if (!skipAutoBoot) {
  seedBootRouteContext(bootStartMs)
  void loadPerfRum()
  installGlobalClientErrorReporter()
  setRenderBoundaryErrorReporter(({ source, error, componentStack }) => {
    reportClientError({
      source: `render-boundary:${source}`,
      message: error.message || String(error),
      stack: error.stack || componentStack,
    })
  })
  applyStoredTheme()
  applyCachedPagePrefs()
  if (typeof window !== 'undefined') {
    window.addEventListener('vite:preloadError', (event) => {
      event.preventDefault()
      reloadForChunkError()
    })
  }
  if (!isShareHref()) {
    installGlobalWorkspaceTransport()
    void syncWorkspaceEndpoint()
    seedSnapshotFetch()
    seedHomeSessionFetches()
    seedChannelFetches()
  }
  registerProductionServiceWorker()
}

let resolveShellReady: () => void = () => undefined
let rejectShellReady: (error: unknown) => void = () => undefined
let shellReadySettled = false
/** Tier 0（首屏壳与当前路由核心插件）挂载完成时即 resolve。 */
export const webShellReady: Promise<void> = new Promise<void>((resolve, reject) => {
  resolveShellReady = () => {
    if (shellReadySettled) return
    shellReadySettled = true
    resolve()
  }
  rejectShellReady = (error) => {
    if (shellReadySettled) return
    shellReadySettled = true
    reject(error)
  }
})
webShellReady.catch(() => undefined)

/** 不用 top-level await：入口 chunk 还 export 了 cordis Service，
 *  异步分包会再 import 入口；TLA 未结束时 Chrome/Edge 会死锁，Safari 较宽松。 */
export const webBoot = (async () => {
  if (!el) {
    resolveShellReady()
    return
  }
  if (isShareHref()) {
    const { mountShareApp } = await import('./share-mount.tsx')
    mountShareApp(el)
    recordBootPerfMark('cold-boot-shell')
    resolveShellReady()
    recordBootPerfMark('cold-boot')
    return
  }
  const ctx = new Context()
  try {
    await runTwoTierBoot({
      ctx,
      el,
      loaders: webRuntimeLoaders as readonly WebRuntimeLoaderEntry[],
      onShellReady: () => {
        recordBootPerfMark('cold-boot-shell')
        resolveShellReady()
      },
      onBootComplete: () => {
        recordBootPerfMark('cold-boot')
      },
      onChunkError: (error) => {
        if (isChunkLoadError(error) && reloadForChunkError()) {
          resolveShellReady()
          return true
        }
        return false
      },
    })
  } catch (error) {
    rejectShellReady(error)
    throw error
  }
})()
