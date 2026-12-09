import type { Context, Fiber, Plugin } from 'cordis'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { clientLog, clientLogErrorText } from '@biu/web-client/event-log'
import {
  getPendingWorkspaceEndpointSync,
  getWorkspaceEndpoint,
  subscribeWorkspaceEndpoint,
} from '@biu/web-client/workspace-transport'
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as ReactJSXRuntime from 'react/jsx-runtime'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { uiPackageLoaders } from 'virtual:cordis-ui-loaders'

let storeGlobalsPromise: Promise<void> | null = null

/**
 * Dynamically load and expose `globalThis.BiuUi`, `globalThis.ReUI`, and `globalThis.BiuI18n`
 * on-demand right before executing a third-party store plugin, keeping the entire `@biu/biu-ui`
 * & `@biu/reui` barrels out of the eager boot chunk.
 */
export async function ensureStorePluginGlobals(): Promise<void> {
  if (typeof globalThis === 'undefined') return
  const g = globalThis as typeof globalThis & {
    BiuUi?: unknown
    ReUI?: unknown
    BiuI18n?: unknown
    BiuHomeWidgets?: unknown
  }
  if (g.BiuUi && g.ReUI && g.BiuI18n && g.BiuHomeWidgets) return
  if (!storeGlobalsPromise) {
    storeGlobalsPromise = Promise.all([
      g.BiuUi ? Promise.resolve(g.BiuUi) : import('@biu/biu-ui'),
      g.ReUI ? Promise.resolve(g.ReUI) : import('@biu/reui'),
      g.BiuI18n
        ? Promise.resolve(g.BiuI18n)
        : Promise.all([import('@biu/public-i18n'), import('@biu/public-i18n/react')]).then(
            ([core, reactHooks]) => ({ ...core, ...reactHooks }),
          ),
      g.BiuHomeWidgets ? Promise.resolve(g.BiuHomeWidgets) : import('../home-widgets.ts'),
    ])
      .then(([biuUi, reUi, biuI18n, biuHomeWidgets]) => {
        g.BiuUi = biuUi
        g.ReUI = reUi
        g.BiuI18n = biuI18n
        g.BiuHomeWidgets = biuHomeWidgets
      })
      .finally(() => {
        storeGlobalsPromise = null
      })
  }
  await storeGlobalsPromise
}

export const name = 'ui-hub'
export const inject = ['slots', 'snapshot']

/** 商店包的 web 入口是已编译 ESM 的 URL，不在 Vite 虚拟表里。 */
export function isRuntimeWebModule(web: string) {
  return web.startsWith('/') || /^https?:\/\//.test(web)
}

/** snapshot 已经带 ?v=codeVersion。没有版本号才补时间戳，避免每次刷新都重新拉 8MB 的 web.js。 */
export function runtimeWebModuleHref(web: string, origin?: string) {
  const base = origin ?? (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1')
  const href = web.startsWith('/') ? new URL(web, base).href : web
  try {
    if (new URL(href).searchParams.has('v')) return href
  } catch {
    if (/[?&]v=/.test(href)) return href
  }
  return href.includes('?') ? `${href}&v=${Date.now()}` : `${href}?v=${Date.now()}`
}

/**
 * 加载商店插件编译好的 ESM 模块：
 * - 桌面壳切到云端空间时（endpoint.mode === 'cloud'），插件包存放在远端云端宿主，
 *   原生 import() 无法携带 Bearer token 与 X-Biu-Workspace-Id，必须走 apiFetch 拉源码再经 Blob URL 加载；
 * - 同源本地或纯云端 Web 直接走原生 import(runtimeWebModuleHref(web))。
 */
export async function importRuntimeWebModule(
  web: string,
  importModule: (href: string) => Promise<Plugin> = (href) => import(/* @vite-ignore */ href),
): Promise<Plugin> {
  await ensureStorePluginGlobals()
  if (web.startsWith('/api/')) {
    const pending = getPendingWorkspaceEndpointSync()
    if (pending) {
      try {
        await pending
      } catch {
        /* fall back to active endpoint */
      }
    }
    const endpoint = getWorkspaceEndpoint()
    if (endpoint.mode === 'cloud' && endpoint.origin) {
      const res = await apiFetch(web)
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} (${res.url || web})`)
      }
      const source = await res.text()
      const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript; charset=utf-8' }))
      try {
        return await importModule(blobUrl)
      } finally {
        URL.revokeObjectURL(blobUrl)
      }
    }
  }
  return await importModule(runtimeWebModuleHref(web))
}

function runtimeWebCacheKey(web?: string) {
  if (!web) return ''
  const ep = getWorkspaceEndpoint()
  if (web.startsWith('/api/') && ep.mode === 'cloud' && ep.origin) {
    return `${ep.mode}:${ep.origin}:${ep.workspaceId}:${web}`
  }
  return web
}

export function isStoreWebPlugin(plugin: { packageName?: string; web?: string }) {
  return Boolean(plugin.packageName?.startsWith('store:') && plugin.web && isRuntimeWebModule(plugin.web))
}

/** 只挂当前页面请求启用的商店包，不把 snapshot 里其余 web.js 一起拉下来。 */
export function storeWebPluginRequested(
  row: { id: string; packageName?: string },
  requested: Iterable<string>,
) {
  const want = new Set([...requested].map((id) => id.trim()).filter(Boolean))
  if (want.has(row.id)) return true
  const pack = String(row.packageName ?? '')
  if (pack.startsWith('store:') && want.has(pack.slice('store:'.length))) return true
  return false
}

/** 动态 import 得到的是模块命名空间；不要只用 default，否则会丢掉 inject / name。 */
export function runtimeWebPlugin(loaded: unknown): Plugin | undefined {
  if (loaded == null) return undefined
  if (typeof loaded === 'function') return loaded as Plugin
  if (typeof loaded !== 'object') return undefined
  const mod = loaded as { default?: unknown; apply?: unknown; inject?: unknown; name?: unknown }
  const def = mod.default
  const hasMeta = typeof mod.apply === 'function' || Array.isArray(mod.inject) || typeof mod.name === 'string'
  if (typeof def === 'function' && hasMeta) {
    return {
      ...(typeof mod.name === 'string' ? { name: mod.name } : {}),
      ...(Array.isArray(mod.inject) ? { inject: mod.inject as string[] } : {}),
      apply: (typeof mod.apply === 'function' ? mod.apply : def) as Plugin['apply']
    } as Plugin
  }
  if (def && typeof def === 'object') return def as Plugin
  if (typeof def === 'function') return def as Plugin
  return loaded as Plugin
}

/** 会话输入框在这两块挂上之后就能画。其余界面（文件库、编辑器）再加载。 */
export const SESSION_UI_FIRST = ['core-pick', 'core-chat', 'core-channels'] as const

export function orderUiPlugins<T extends { id: string }>(rows: T[]): T[] {
  const rank = (id: string) => {
    const first = SESSION_UI_FIRST.indexOf(id as (typeof SESSION_UI_FIRST)[number])
    if (first >= 0) return first
    if (id === 'core-file-system') return SESSION_UI_FIRST.length
    return SESSION_UI_FIRST.length + 1
  }
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row.id) - rank(b.row.id) || a.index - b.index)
    .map((item) => item.row)
}

function isWorkbenchLayoutVisible(): boolean {
  if (typeof window === 'undefined' || !window.location) return true
  const pathname = window.location.pathname || '/'
  if (
    pathname.startsWith('/w/') ||
    pathname.includes('/w/') ||
    pathname.startsWith('/database') ||
    pathname.startsWith('/pages')
  ) {
    return true
  }
  if (typeof document !== 'undefined') {
    if (document.querySelector('.workbench, .shell-inspector, .shell-left, [data-workbench-open="1"]')) {
      return true
    }
  }
  return false
}

export function apply(ctx: Context) {
  if (typeof globalThis !== 'undefined') {
    const g = globalThis as typeof globalThis & {
      React?: typeof React
      ReactDOM?: typeof ReactDOM & { createRoot: typeof createRoot; hydrateRoot: typeof hydrateRoot }
      ReactJSXRuntime?: typeof ReactJSXRuntime
    }
    g.React = React
    g.ReactDOM = { ...ReactDOM, createRoot, hydrateRoot, flushSync }
    g.ReactJSXRuntime = ReactJSXRuntime
  }

  const forks = new Map<string, Fiber>()
  // 记录每个 fork 挂载时用的 web 入口 URL。
  // 打包后 URL 会带上新的版本号（?v=mtime），据此判断是否需要重新加载，
  // 否则插件的 fork 一旦建立就永远不会更新，改代码看不到效果。
  const forkWebs = new Map<string, string>()
  let pending = false
  let running = false
  const storeWebRequested = new Set<string>()

  function shouldLoadStoreWeb() {
    return storeWebRequested.size > 0
  }

  function reportRuntimePluginFailed(id: string) {
    if (typeof window === 'undefined') return
    emitAppEvent('biu:page-block-plugin-phase', { plugin: id, phase: 'failed' })
  }

  async function resolvePlugin(_id: string, web?: string): Promise<Plugin | undefined> {
    if (!web) return undefined
    const loader = uiPackageLoaders[web]
    if (loader) return loader()
    if (isRuntimeWebModule(web)) {
      try {
        return await importRuntimeWebModule(web)
      } catch (error) {
        clientLog('error', 'ui-hub', `${_id} web 加载失败: ${clientLogErrorText(error)}`, web)
        reportRuntimePluginFailed(_id)
        return undefined
      }
    }
    return undefined
  }

  async function mountLoaded(row: { id: string; web?: string }, loaded: Plugin | undefined) {
    if (forks.has(row.id) || !loaded) return
    const plugin = runtimeWebPlugin(loaded)
    if (!plugin) {
      clientLog('error', 'ui-hub', `${row.id} 的 web.js 没有 apply`)
      if (row.web && isRuntimeWebModule(row.web)) reportRuntimePluginFailed(row.id)
      return
    }
    const fiber = ctx.plugin(plugin)
    forks.set(row.id, fiber)
    forkWebs.set(row.id, runtimeWebCacheKey(row.web))
    try {
      await fiber
    } catch (error) {
      clientLog('error', 'ui-hub', `${row.id} 挂载失败: ${clientLogErrorText(error)}`)
      forks.delete(row.id)
      forkWebs.delete(row.id)
      await fiber.dispose().catch(() => undefined)
      if (row.web && isRuntimeWebModule(row.web)) reportRuntimePluginFailed(row.id)
      return
    }
    if (row.web && isRuntimeWebModule(row.web)) clientLog('info', 'ui-hub', `${row.id} 的 web.js 已挂上`)
  }

  async function sync() {
    if (running) {
      pending = true
      return
    }
    running = true
    try {
      const rows = ctx.snapshot.get().plugins
      const enabledRows = rows
        .filter((plugin) => {
          if (!plugin.web) return false
          if (plugin.enabled) return true
          return plugin.state === 'pending' || plugin.state === 'loading' || plugin.state === 'active'
        })
      const orderedRows = orderUiPlugins(enabledRows)
      const enabledIds = new Set(enabledRows.map((plugin) => plugin.id))

      const webOf = new Map(enabledRows.map((plugin) => [plugin.id, runtimeWebCacheKey(plugin.web)]))

      for (const [id, fiber] of [...forks.entries()]) {
        const stillEnabled = enabledIds.has(id)
        // web 入口变了（例如重打包后带上新的 ?v= 版本号）也要重挂。
        const sameWeb = forkWebs.get(id) === webOf.get(id)
        if (stillEnabled && sameWeb) continue
        await fiber.dispose()
        forks.delete(id)
        forkWebs.delete(id)
      }

      const coreRows = orderedRows.filter((row) => !isStoreWebPlugin(row))
      const storeRows = orderedRows.filter((row) => isStoreWebPlugin(row))

      // 首屏聊天组（core-pick / core-chat）与其余核心 UI（文件库、编辑器、页面）并行开始拉取分包，
      // 保持先挂聊天组再挂其余核心组的顺序，彻底移除 250ms 人工空闲延迟。
      const firstCoreRows = coreRows.filter((row) =>
        SESSION_UI_FIRST.includes(row.id as (typeof SESSION_UI_FIRST)[number]),
      )
      const restCoreRows = coreRows.filter(
        (row) => !SESSION_UI_FIRST.includes(row.id as (typeof SESSION_UI_FIRST)[number]),
      )
      const prefetchedRest = prefetchCoreGroup(restCoreRows)
      await mountCoreGroup(firstCoreRows)
      if (firstCoreRows.length > 0 && restCoreRows.length > 0 && !isWorkbenchLayoutVisible()) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      await mountPrefetchedGroup(prefetchedRest)

      if (shouldLoadStoreWeb()) {
        const pendingStore = storeRows.filter((row) => !forks.has(row.id) && storeWebPluginRequested(row, storeWebRequested))
        // import() 必须逐个来：缓存命中时 Promise.all 会把多份 web.js 的求值叠进同一个 long task。
        for (const [index, row] of pendingStore.entries()) {
          await mountRow(row)
          if (index < pendingStore.length - 1) await new Promise((resolve) => setTimeout(resolve, 0))
        }
      }

      const fsUi = rows.some(
        (plugin) =>
          plugin.id === 'core-file-system' &&
          plugin.web &&
          (plugin.enabled || plugin.state === 'pending' || plugin.state === 'loading' || plugin.state === 'active'),
      )
      if (!fsUi) {
        const appModules = ctx.get('appModules') as { markNavReady?: () => void } | undefined
        appModules?.markNavReady?.()
      }
    } finally {
      running = false
      if (pending) {
        pending = false
        await sync()
      }
    }
  }

  async function mountRow(row: { id: string; web?: string }, prefetched?: Promise<Plugin | undefined>) {
    if (forks.has(row.id)) return
    if (row.web && isRuntimeWebModule(row.web)) clientLog('info', 'ui-hub', `加载 ${row.id} 的 web.js`, row.web)
    await mountLoaded(row, await (prefetched ?? resolvePlugin(row.id, row.web)))
  }

  function prefetchCoreGroup(group: Array<{ id: string; web?: string }>) {
    return group.map((row) => {
      if (forks.has(row.id)) return { row, loaded: undefined }
      const loaded = resolvePlugin(row.id, row.web)
      loaded.catch(() => undefined)
      return { row, loaded }
    })
  }

  async function mountPrefetchedGroup(
    pendingLoads: Array<{ row: { id: string; web?: string }; loaded: Promise<Plugin | undefined> | undefined }>,
  ) {
    for (const { row, loaded } of pendingLoads) {
      if (!loaded) continue
      await mountRow(row, loaded)
    }
  }

  async function mountCoreGroup(group: Array<{ id: string; web?: string }>) {
    await mountPrefetchedGroup(prefetchCoreGroup(group))
  }

  const mountKey = () =>
    ctx.snapshot
      .get()
      .plugins.filter((plugin) => plugin.web)
      .map((plugin) => `${plugin.id}\0${plugin.web}\0${plugin.enabled}\0${plugin.state}`)
      .sort()
      .join('|')
  let lastMountKey = mountKey()
  const epKeyOf = () => {
    const ep = getWorkspaceEndpoint()
    return `${ep.mode}|${ep.origin}|${ep.workspaceId}`
  }
  let lastEndpointKey = epKeyOf()
  ctx.effect(() => {
    const offSnap = ctx.snapshot.subscribe(() => {
      const key = mountKey()
      if (key === lastMountKey) return
      lastMountKey = key
      void sync()
    })
    const offEndpoint = subscribeWorkspaceEndpoint(() => {
      const nextKey = epKeyOf()
      if (nextKey !== lastEndpointKey) {
        lastEndpointKey = nextKey
        storeWebRequested.clear()
      }
      void sync()
    })
    const onEnable = (event: Event) => {
      const detail = (event as CustomEvent<{ plugin?: unknown; force?: unknown }>).detail
      const plugin = String(detail?.plugin ?? '').trim()
      if (plugin) storeWebRequested.add(plugin)
      void sync()
    }
    const offEnable = onAppEvent('biu:enable-page-block-plugin', (_detail, event) => onEnable(event))
    return () => {
      offSnap()
      offEndpoint()
      offEnable()
      storeWebRequested.clear()
      for (const fiber of forks.values()) {
        void fiber.dispose().catch(() => undefined)
      }
      forks.clear()
      forkWebs.clear()
    }
  }, 'ui-hub.lifecycle')
  return sync()
}
