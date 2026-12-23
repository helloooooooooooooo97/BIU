import { createElement, useCallback, useSyncExternalStore, type ComponentType, type ReactNode, type RefObject } from 'react'
import { Service, type Context } from 'cordis'
import { apiFetch } from '@biu/web-client/api-client'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import type { CollectionActionInfo, CollectionSchemaPack, DbRecord } from '@biu/type-file-system'
import type { BiuImportResponse } from '@biu/types/archive'
import { useCordisService } from '@biu/web-slots'

/**
 * Dependency-inversion service so L2 `web-app-shell` never statically imports
 * L3 business plugins like `@biu/core-file-system`.
 *
 * `web-app-shell` provides `ShellDataService` on Cordis `ctx.shellData`, and
 * `core-file-system` registers its implementations via `ctx.inject(['shellData'], ...)`
 * so registrations are scoped to the Context and automatically cleaned up on Fiber dispose.
 */
export interface ShellWorkspaceProfile {
  theme?: string
  accent?: string
  [key: string]: unknown
}

export interface ShellPagePrefs {
  pageWidth?: string
  fontSize?: string
  [key: string]: unknown
}

export interface ShellDatabaseUi {
  chrome: (collectionPath: string) => {
    actions?: Array<{ id: string; label: string; icon?: string; [key: string]: unknown }>
    Actions?: ComponentType<{
      actions: CollectionActionInfo[]
      record: DbRecord
      busy: boolean
      place: 'row' | 'detail'
      run: (action: CollectionActionInfo) => void
    }>
    [key: string]: unknown
  } | undefined
  [key: string]: unknown
}

export interface ShellShareTarget {
  kind: 'record'
  collection: string
  recordId: string
  title: string
}

export interface ShellShareButtonProps {
  target: ShellShareTarget | null
  buttonClassName?: string
  localOnly?: boolean
  open?: boolean
  onOpenChange?: (next: boolean) => void
  hideTrigger?: boolean
}

export interface ShellBiuImportTriggerProps {
  targetCollection?: '/pages' | '/agents'
  variant?: 'toolbar' | 'sidebar'
  className?: string
  testId?: string
  hideTrigger?: boolean
  triggerRef?: RefObject<(() => void) | null>
  onImported?: (result: BiuImportResponse) => void
  onError?: (message: string) => void
}

export interface ShellInspectorCatalogItem {
  id: string
  label: string
  path: string
  group: string
  description: string
  icon?: string
}

export interface ShellInspectorCatalogProps {
  items: ShellInspectorCatalogItem[]
  onPick: (id: string, opts?: { newTab?: boolean; split?: 'right' }) => void
}

export interface ShellDataBridge {
  hydratePagePrefs: () => Promise<unknown>
  getPagePrefs: () => ShellPagePrefs
  subscribePageWidth: (fn: () => void) => () => void
  getWorkspaceProfile: () => Promise<ShellWorkspaceProfile | null>
  resetWorkspaceProfileGet: () => void
  overlayDataRoute: () => string
  getDatabaseUi: () => ShellDatabaseUi | null
  loadTags: (collectionPath?: string) => CollectionSchemaPack[]
  LayoutPrefsMenu: ComponentType<Record<string, unknown>>
  ShareButton: ComponentType<ShellShareButtonProps>
  BiuImportTrigger: ComponentType<ShellBiuImportTriggerProps>
  InspectorHomeCatalog: ComponentType<ShellInspectorCatalogProps> | null
  getInspectorDbPath: (paneId?: string) => string | undefined
  isInspectorPaneAbandoned: (paneId: string) => boolean
  restoreInspectorDbPaths: (paths?: Record<string, string>) => void
  reuseInspectorOfferPane: (tabId: string, opened: string[]) => string | null
  snapshotInspectorDbPaths: () => Record<string, string>
  subscribeInspectorDbPath: (fn: () => void) => () => void
  bindInspectorPaneMenuDismiss: (fn: () => void) => () => void
  getInspectorPaneMenu: (id: string) => ReactNode
  getInspectorPaneMenuVersion: () => number
  subscribeInspectorPaneMenu: (fn: () => void) => () => void
}

let defaultProfileInflight: Promise<ShellWorkspaceProfile | null> | null = null

async function defaultGetWorkspaceProfile(): Promise<ShellWorkspaceProfile | null> {
  if (defaultProfileInflight) return defaultProfileInflight
  const req = (async () => {
    try {
      const res = await apiFetch('/api/profile')
      if (!res.ok) return null
      return (await res.json()) as ShellWorkspaceProfile
    } catch {
      return null
    }
  })()
  defaultProfileInflight = req
  const result = await req
  if (result == null && defaultProfileInflight === req) {
    defaultProfileInflight = null
  }
  return result
}

function defaultResetWorkspaceProfileGet() {
  defaultProfileInflight = null
}

registerWorkspaceCache('shell-data-bridge-profile', defaultResetWorkspaceProfileGet)

const EmptyComponent: ComponentType<Record<string, unknown>> = () => null
const EmptyShareButton: ComponentType<ShellShareButtonProps> = () => null
const EmptyBiuImportTrigger: ComponentType<ShellBiuImportTriggerProps> = () => null
const DEFAULT_PAGE_PREFS: ShellPagePrefs = {}
const EMPTY_TAGS: CollectionSchemaPack[] = []
const EMPTY_PATHS: Record<string, string> = {}

function createDefaultBridge(): ShellDataBridge {
  return {
    hydratePagePrefs: async () => undefined,
    getPagePrefs: () => DEFAULT_PAGE_PREFS,
    subscribePageWidth: () => () => {},
    getWorkspaceProfile: defaultGetWorkspaceProfile,
    resetWorkspaceProfileGet: defaultResetWorkspaceProfileGet,
    overlayDataRoute: () => '/database',
    getDatabaseUi: () => null,
    loadTags: () => EMPTY_TAGS,
    LayoutPrefsMenu: EmptyComponent,
    ShareButton: EmptyShareButton,
    BiuImportTrigger: EmptyBiuImportTrigger,
    InspectorHomeCatalog: null,
    getInspectorDbPath: () => undefined,
    isInspectorPaneAbandoned: () => false,
    restoreInspectorDbPaths: () => undefined,
    reuseInspectorOfferPane: () => null,
    snapshotInspectorDbPaths: () => EMPTY_PATHS,
    subscribeInspectorDbPath: () => () => {},
    bindInspectorPaneMenuDismiss: () => () => {},
    getInspectorPaneMenu: () => null,
    getInspectorPaneMenuVersion: () => 0,
    subscribeInspectorPaneMenu: () => () => {},
  }
}

/**
 * Per-Context state container backing `ShellDataService` (and the default module fallback).
 * Supports reversible `register(partial)` so plugin hot-reload or Fiber disposal restores prior handlers.
 */
export class ShellDataStore {
  private readonly defaults: ShellDataBridge = createDefaultBridge()
  readonly current: ShellDataBridge = { ...this.defaults }

  private inspectorDbPathsBound = false
  private pendingInspectorDbPaths: Record<string, string> | null = null
  private readonly dbPathSubs = new Map<() => void, (() => void) | null>()
  private readonly paneMenuSubs = new Map<() => void, (() => void) | null>()
  private readonly pageWidthSubs = new Map<() => void, (() => void) | null>()
  private dbPathSubBound = false
  private paneMenuSubBound = false
  private pageWidthSubBound = false
  private snapshot: ShellDataBridge = { ...this.current }
  private version = 0
  private readonly bridgeSubs = new Set<() => void>()

  readonly subscribeBridge = (fn: () => void) => {
    this.bridgeSubs.add(fn)
    return () => {
      this.bridgeSubs.delete(fn)
    }
  }

  readonly getBridgeVersion = () => this.version

  readonly getBridgeSnapshot = () => this.snapshot

  private emitBridgeChange() {
    this.snapshot = { ...this.current }
    this.version += 1
    for (const fn of this.bridgeSubs) fn()
  }

  private rebindSubscribers(
    subs: Map<() => void, (() => void) | null>,
    subscribeImpl: (fn: () => void) => () => void,
    bound: boolean,
  ) {
    for (const [fn, stop] of subs) {
      stop?.()
      subs.set(fn, bound ? subscribeImpl(fn) : null)
    }
  }

  register(partial: Partial<ShellDataBridge>): () => void {
    const keys = Object.keys(partial) as Array<keyof ShellDataBridge>
    const previous = new Map<keyof ShellDataBridge, ShellDataBridge[keyof ShellDataBridge]>()
    for (const key of keys) {
      if (partial[key] === undefined) continue
      previous.set(key, this.current[key])
      ;(this.current as unknown as Record<string, unknown>)[key] = partial[key]
    }
    this.emitBridgeChange()

    if (partial.restoreInspectorDbPaths) {
      this.inspectorDbPathsBound = true
      if (this.pendingInspectorDbPaths !== null) {
        const queued = this.pendingInspectorDbPaths
        this.pendingInspectorDbPaths = null
        this.current.restoreInspectorDbPaths(queued)
      }
    }
    if (partial.subscribeInspectorDbPath) {
      this.dbPathSubBound = true
      this.rebindSubscribers(this.dbPathSubs, this.current.subscribeInspectorDbPath, true)
    }
    if (partial.subscribeInspectorPaneMenu) {
      this.paneMenuSubBound = true
      this.rebindSubscribers(this.paneMenuSubs, this.current.subscribeInspectorPaneMenu, true)
    }
    if (partial.subscribePageWidth) {
      this.pageWidthSubBound = true
      this.rebindSubscribers(this.pageWidthSubs, this.current.subscribePageWidth, true)
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      let changed = false
      for (const [key, prev] of previous) {
        if (this.current[key] === partial[key]) {
          ;(this.current as unknown as Record<string, unknown>)[key] = prev
          changed = true
        }
      }
      if (partial.restoreInspectorDbPaths && this.current.restoreInspectorDbPaths === this.defaults.restoreInspectorDbPaths) {
        this.inspectorDbPathsBound = false
      }
      if (partial.subscribeInspectorDbPath) {
        const bound = this.current.subscribeInspectorDbPath !== this.defaults.subscribeInspectorDbPath
        this.dbPathSubBound = bound
        this.rebindSubscribers(this.dbPathSubs, this.current.subscribeInspectorDbPath, bound)
      }
      if (partial.subscribeInspectorPaneMenu) {
        const bound = this.current.subscribeInspectorPaneMenu !== this.defaults.subscribeInspectorPaneMenu
        this.paneMenuSubBound = bound
        this.rebindSubscribers(this.paneMenuSubs, this.current.subscribeInspectorPaneMenu, bound)
      }
      if (partial.subscribePageWidth) {
        const bound = this.current.subscribePageWidth !== this.defaults.subscribePageWidth
        this.pageWidthSubBound = bound
        this.rebindSubscribers(this.pageWidthSubs, this.current.subscribePageWidth, bound)
      }
      if (changed) this.emitBridgeChange()
    }
  }

  hydratePagePrefs() {
    return this.current.hydratePagePrefs()
  }

  getPagePrefs() {
    return this.current.getPagePrefs()
  }

  subscribePageWidth(fn: () => void) {
    const stop = this.pageWidthSubBound ? this.current.subscribePageWidth(fn) : null
    this.pageWidthSubs.set(fn, stop)
    return () => {
      const cur = this.pageWidthSubs.get(fn)
      this.pageWidthSubs.delete(fn)
      cur?.()
    }
  }

  getWorkspaceProfile() {
    return this.current.getWorkspaceProfile()
  }

  resetWorkspaceProfileGet() {
    this.current.resetWorkspaceProfileGet()
  }

  overlayDataRoute() {
    return this.current.overlayDataRoute()
  }

  getDatabaseUi() {
    return this.current.getDatabaseUi()
  }

  loadTags(collectionPath?: string) {
    return this.current.loadTags(collectionPath)
  }

  getInspectorDbPath(paneId?: string) {
    return !this.inspectorDbPathsBound && this.pendingInspectorDbPaths
      ? this.pendingInspectorDbPaths[paneId ?? '']
      : this.current.getInspectorDbPath(paneId)
  }

  isInspectorPaneAbandoned(paneId: string) {
    return this.current.isInspectorPaneAbandoned(paneId)
  }

  restoreInspectorDbPaths(paths?: Record<string, string>) {
    if (!this.inspectorDbPathsBound) {
      this.pendingInspectorDbPaths = paths ? { ...paths } : {}
      return
    }
    this.current.restoreInspectorDbPaths(paths)
  }

  reuseInspectorOfferPane(tabId: string, opened: string[]) {
    return this.current.reuseInspectorOfferPane(tabId, opened)
  }

  snapshotInspectorDbPaths() {
    return !this.inspectorDbPathsBound && this.pendingInspectorDbPaths
      ? { ...this.pendingInspectorDbPaths }
      : this.current.snapshotInspectorDbPaths()
  }

  subscribeInspectorDbPath(fn: () => void) {
    const stop = this.dbPathSubBound ? this.current.subscribeInspectorDbPath(fn) : null
    this.dbPathSubs.set(fn, stop)
    return () => {
      const cur = this.dbPathSubs.get(fn)
      this.dbPathSubs.delete(fn)
      cur?.()
    }
  }

  bindInspectorPaneMenuDismiss(fn: () => void) {
    return this.current.bindInspectorPaneMenuDismiss(fn)
  }

  getInspectorPaneMenu(id: string) {
    return this.current.getInspectorPaneMenu(id)
  }

  getInspectorPaneMenuVersion() {
    return this.current.getInspectorPaneMenuVersion()
  }

  subscribeInspectorPaneMenu(fn: () => void) {
    const stop = this.paneMenuSubBound ? this.current.subscribeInspectorPaneMenu(fn) : null
    this.paneMenuSubs.set(fn, stop)
    return () => {
      const cur = this.paneMenuSubs.get(fn)
      this.paneMenuSubs.delete(fn)
      cur?.()
    }
  }
}

const fallbackStore = new ShellDataStore()
let activeShellData: ShellDataService | null = null

/** Cordis service encapsulating `ShellDataBridge` per Context with automatic Fiber cleanup. */
export class ShellDataService extends Service {
  readonly store = new ShellDataStore()

  constructor(ctx: Context) {
    super(ctx, 'shellData')
    ctx.effect(() => {
      activeShellData = this
      return () => {
        if (activeShellData === this) activeShellData = null
      }
    }, 'shellData.active')
  }

  get current(): ShellDataBridge {
    return this.store.current
  }

  register(partial: Partial<ShellDataBridge>, ownerCtx?: Context): () => void {
    const targetCtx = ownerCtx ?? this.ctx
    return targetCtx.effect(() => this.store.register(partial), 'shellData.register')
  }
}

declare module 'cordis' {
  interface Context {
    shellData: ShellDataService
  }
}

function activeStore(): ShellDataStore {
  return activeShellData?.store ?? fallbackStore
}

/**
 * 优先从当前 `<CordisProvider>` 读取所属 Context 的 `ShellDataService`，
 * 仅在独立渲染/单测等无 Provider 场景下回退至默认 store。
 */
export function useShellDataStore(): ShellDataStore {
  const service = useCordisService<ShellDataService>('shellData')
  return service?.store ?? activeStore()
}

function useSubscribedBridge(): ShellDataBridge {
  const store = useShellDataStore()
  const subscribe = useCallback((fn: () => void) => store.subscribeBridge(fn), [store])
  const getSnapshot = useCallback(() => store.getBridgeSnapshot(), [store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 注册壳层数据桥接实现。
 * 传入 Cordis `ctx` 时会通过 `ctx.inject(['shellData'])` 响应式挂载，并在插件 Fiber 销毁时自动回滚；
 * 未传 `ctx` 时兼容旧调用方写入当前活动 store，并返回手动反注册函数。
 */
export function registerShellDataBridge(partial: Partial<ShellDataBridge>, ctx?: Context): () => void {
  if (ctx) {
    let cleanup: (() => void) | undefined
    const fiber = ctx.inject(['shellData'], (inner) => {
      cleanup = inner.shellData.register(partial, inner)
      return () => {
        cleanup?.()
        cleanup = undefined
      }
    })
    return () => {
      cleanup?.()
      cleanup = undefined
      void fiber.dispose()
    }
  }
  return activeStore().register(partial)
}

export const hydratePagePrefs: ShellDataBridge['hydratePagePrefs'] = () => activeStore().hydratePagePrefs()
export const getPagePrefs: ShellDataBridge['getPagePrefs'] = () => activeStore().getPagePrefs()
export const subscribePageWidth: ShellDataBridge['subscribePageWidth'] = (fn) => activeStore().subscribePageWidth(fn)
export const getWorkspaceProfile: ShellDataBridge['getWorkspaceProfile'] = () => activeStore().getWorkspaceProfile()
export const resetWorkspaceProfileGet: ShellDataBridge['resetWorkspaceProfileGet'] = () =>
  activeStore().resetWorkspaceProfileGet()
export const overlayDataRoute: ShellDataBridge['overlayDataRoute'] = () => activeStore().overlayDataRoute()
export const getDatabaseUi: ShellDataBridge['getDatabaseUi'] = () => activeStore().getDatabaseUi()
export const loadTags: ShellDataBridge['loadTags'] = (collectionPath) => activeStore().loadTags(collectionPath)
export function LayoutPrefsMenu(props: Record<string, unknown>) {
  const current = useSubscribedBridge()
  return createElement(current.LayoutPrefsMenu, props)
}
export function ShareButton(props: ShellShareButtonProps) {
  const current = useSubscribedBridge()
  return createElement(current.ShareButton, props)
}
export function BiuImportTrigger(props: ShellBiuImportTriggerProps) {
  const current = useSubscribedBridge()
  return createElement(current.BiuImportTrigger, props)
}
export function InspectorHomeCatalog(props: ShellInspectorCatalogProps & { fallback?: ReactNode }) {
  const current = useSubscribedBridge()
  if (!current.InspectorHomeCatalog) return props.fallback ?? null
  return createElement(current.InspectorHomeCatalog, { items: props.items, onPick: props.onPick })
}
export const getInspectorDbPath: ShellDataBridge['getInspectorDbPath'] = (paneId) =>
  activeStore().getInspectorDbPath(paneId)
export const isInspectorPaneAbandoned: ShellDataBridge['isInspectorPaneAbandoned'] = (paneId) =>
  activeStore().isInspectorPaneAbandoned(paneId)
export const restoreInspectorDbPaths: ShellDataBridge['restoreInspectorDbPaths'] = (paths) =>
  activeStore().restoreInspectorDbPaths(paths)
export const reuseInspectorOfferPane: ShellDataBridge['reuseInspectorOfferPane'] = (tabId, opened) =>
  activeStore().reuseInspectorOfferPane(tabId, opened)
export const snapshotInspectorDbPaths: ShellDataBridge['snapshotInspectorDbPaths'] = () =>
  activeStore().snapshotInspectorDbPaths()
export const subscribeInspectorDbPath: ShellDataBridge['subscribeInspectorDbPath'] = (fn) =>
  activeStore().subscribeInspectorDbPath(fn)
export const bindInspectorPaneMenuDismiss: ShellDataBridge['bindInspectorPaneMenuDismiss'] = (fn) =>
  activeStore().bindInspectorPaneMenuDismiss(fn)
export const getInspectorPaneMenu: ShellDataBridge['getInspectorPaneMenu'] = (id) =>
  activeStore().getInspectorPaneMenu(id)
export const getInspectorPaneMenuVersion: ShellDataBridge['getInspectorPaneMenuVersion'] = () =>
  activeStore().getInspectorPaneMenuVersion()
export const subscribeInspectorPaneMenu: ShellDataBridge['subscribeInspectorPaneMenu'] = (fn) =>
  activeStore().subscribeInspectorPaneMenu(fn)
