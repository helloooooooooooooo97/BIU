import { createExternalStore } from '@biu/web-client/external-store'
import { t, type TranslateFn } from '@biu/public-i18n'
import { useSyncExternalStore, type ComponentType } from 'react'
import { Service, type Context } from 'cordis'
import './locales/index.ts'

function normalizePath(pathname: string) {
  if (!pathname || pathname === '/') return '/'
  return pathname.replace(/\/+$/, '') || '/'
}

/** 壳只内置 Agent。其它页面由插件 register。 */
export type AppModule = {
  id: string
  label: string
  labelKey?: string
  path: string
  description?: string
  descriptionKey?: string
  order?: number
  Icon?: ComponentType<{ className?: string }>
}

export function resolveAppModuleLabel(
  mod: Pick<AppModule, 'label' | 'labelKey'>,
  translate: TranslateFn = t,
): string {
  if (!mod.labelKey) return mod.label
  return translate(mod.labelKey, undefined, { fallback: mod.label })
}

export function resolveAppModuleDescription(
  mod: Pick<AppModule, 'description' | 'descriptionKey'>,
  translate: TranslateFn = t,
): string | undefined {
  if (!mod.descriptionKey) return mod.description
  return translate(mod.descriptionKey, undefined, { fallback: mod.description ?? mod.descriptionKey })
}

const AGENT: AppModule = {
  id: 'agent',
  label: 'Agent',
  labelKey: 'slots:module.agent.label',
  path: '/',
  description: 'Session chat, tools, and debug event log',
  descriptionKey: 'slots:module.agent.description',
  order: 0,
}

export function matchRegisteredModule(pathname: string, plugins: AppModule[]) {
  const path = normalizePath(pathname)
  return plugins.find((item) => {
    const base = normalizePath(item.path)
    return path === base || path.startsWith(`${base}/`)
  })
}

type AppModulesSnapshot = {
  plugins: AppModule[]
  list: AppModule[]
  navReady: boolean
}

export class AppModulesService extends Service {
  private extras = new Map<string, AppModule>()
  private store = createExternalStore<AppModulesSnapshot>({
    plugins: [],
    list: [AGENT],
    navReady: false,
  })

  constructor(ctx: Context) {
    super(ctx, 'appModules')
  }

  subscribe = (fn: () => void) => this.store.subscribe(fn)

  version = () => this.store.getVersion()

  plugins(): AppModule[] {
    return this.store.getSnapshot().plugins
  }

  list(): AppModule[] {
    return this.store.getSnapshot().list
  }

  isNavReady() {
    return this.store.getSnapshot().navReady
  }

  /** 左侧栏等齐：File System 表入口和其它模块一起亮。 */
  markNavReady() {
    if (this.store.getSnapshot().navReady) return
    this.store.set((prev) => (prev.navReady ? prev : { ...prev, navReady: true }))
  }

  register(mod: AppModule) {
    if (!mod.id || !mod.path || (!mod.label && !mod.labelKey)) {
      throw new Error('appModules.register requires id, path, label')
    }
    const path = normalizePath(mod.path)
    if (path === '/' || path === '/s' || path === '/agents') throw new Error(`reserved module path: ${mod.path}`)
    return this.ctx.effect(() => {
      this.extras.set(mod.id, { ...mod, path })
      this.commitModules()
      return () => {
        this.extras.delete(mod.id)
        this.commitModules()
      }
    }, `appModules.register ${mod.id}`)
  }

  private commitModules() {
    const plugins = [...this.extras.values()].sort(
      (a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id),
    )
    const list = [AGENT, ...plugins]
    this.store.set((prev) => ({ ...prev, plugins, list }))
  }
}

export type BoundAppModulesHook = (() => AppModule[]) & { source?: AppModulesService }
export type BoundAppModulesNavReadyHook = (() => boolean) & { source?: AppModulesService }

export function bindAppModules(source: AppModulesService): BoundAppModulesHook {
  const hook = function useAppModules(): AppModule[] {
    const version = useSyncExternalStore(source.subscribe, source.version, source.version)
    return version >= 0 ? source.list() : []
  } as BoundAppModulesHook
  hook.source = source
  return hook
}

export function bindAppModulesNavReady(source: AppModulesService): BoundAppModulesNavReadyHook {
  const hook = function useAppModulesNavReady(): boolean {
    const version = useSyncExternalStore(source.subscribe, source.version, source.version)
    return version >= 0 ? source.isNavReady() : false
  } as BoundAppModulesNavReadyHook
  hook.source = source
  return hook
}

const NOOP_APP_MODULES_SUBSCRIBE = () => () => {}
const ZERO_APP_MODULES_VERSION = () => 0
const EMPTY_APP_MODULES: AppModule[] = []

export function useAppModulesValue(
  sourceOrHook: AppModulesService | BoundAppModulesHook | null | undefined,
): AppModule[] {
  const source = typeof sourceOrHook === 'function' ? sourceOrHook.source : sourceOrHook
  const version = useSyncExternalStore(
    source ? source.subscribe : NOOP_APP_MODULES_SUBSCRIBE,
    source ? source.version : ZERO_APP_MODULES_VERSION,
    source ? source.version : ZERO_APP_MODULES_VERSION,
  )
  return source && version >= 0 ? source.list() : EMPTY_APP_MODULES
}

export function useAppModulesNavReadyValue(
  sourceOrHook: AppModulesService | BoundAppModulesNavReadyHook | null | undefined,
): boolean {
  const source = typeof sourceOrHook === 'function' ? sourceOrHook.source : sourceOrHook
  const version = useSyncExternalStore(
    source ? source.subscribe : NOOP_APP_MODULES_SUBSCRIBE,
    source ? source.version : ZERO_APP_MODULES_VERSION,
    source ? source.version : ZERO_APP_MODULES_VERSION,
  )
  return source && version >= 0 ? source.isNavReady() : true
}

export function moduleIdFromPath(pathname: string, plugins: AppModule[] = []): string {
  const path = normalizePath(pathname)
  const hit = matchRegisteredModule(path, plugins)
  if (hit) return hit.id
  return 'agent'
}

export const name = 'appModules'
export const inject = [] as const

export function apply(ctx: Context) {
  const svc = new AppModulesService(ctx)
  ctx.effect(() => {
    const timer = setTimeout(() => svc.markNavReady(), 2500)
    return () => clearTimeout(timer)
  }, 'appModules.navReady.timeout')
}
