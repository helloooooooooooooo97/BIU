import type { Context, Plugin } from 'cordis'
import { currentAccountId, currentRequestWorkspaceId, runWithPlugin } from '@biu/host-runtime/data-paths'
import { runWithToolOrigin } from '@biu/host-tools'

/**
 * 商店插件（`store:*`）允许注入/访问的宿主服务白名单。
 * 保持与现有 `.plugin-dev/` 合法插件（http/tools/sandbox/database/notices/chat/contentTurns）100% 兼容，
 * 同时将所有敏感内核服务拒之门外。
 */
export const STORE_ALLOWED_SERVICES = new Set<string>([
  'http',
  'tools',
  'database',
  'sandbox',
  'notices',
  'chat',
  'contentTurns',
])

/** 明确禁止商店插件接触或覆写的敏感内核服务集合。 */
export const STORE_BLOCKED_SERVICES = new Set<string>([
  'account',
  'subprocess',
  'shell',
  'jobs',
  'fs',
  'sessions',
  'sessionStore',
  'agents',
  'agentLoop',
  'llm',
  'terminals',
  'lsp',
  'mcp',
  'skills',
  'web',
  'subagents',
  'approvals',
  'systemPrompt',
  'hub',
  'pluginStore',
  'realtime',
  'blob',
  'taskDispatch',
  'storage',
  'observability',
])

/** 禁止商店插件抢占或劫持的核心 HTTP 路由前缀。 */
export const STORE_RESERVED_ROUTE_PREFIXES = [
  '/api/account',
  '/api/plugins',
  '/api/plugin-store',
  '/api/activations',
  '/api/agents',
  '/api/db',
  '/api/snapshot',
  '/api/runtime',
  '/api/approvals',
  '/api/mcp',
  '/api/skills',
  '/api/profile',
  '/api/sessions',
  '/api/chat',
  '/api/channels',
  '/api/notices',
  '/api/share',
  '/api/ops',
  '/api/ws-ticket',
  '/api/asset-ticket',
  '/api/page',
  '/api/doc',
  '/api/content-turns',
  '/metrics',
  '/healthz',
  '/readyz',
] as const

/** 禁止商店插件劫持的核心 WebSocket 路径。 */
export const STORE_RESERVED_WS_EXACT = new Set<string>(['/ws', '/ws/share', '/ws/account', '/ws/yjs'])

/** 禁止商店插件广播的内核保留事件类型（防止伪造全站刷新或权限事件）。 */
export const STORE_BLOCKED_BROADCAST_TYPES = new Set<string>([
  'plugins/changed',
  'tenant/revoked',
  'workspace/deleted',
  'account/logout',
  'account/changed',
])

/** 商店插件单实例广播限流窗口与阈值（防御广播风暴）。 */
export const STORE_BROADCAST_WINDOW_MS = 10_000
export const STORE_BROADCAST_MAX_PER_WINDOW = 60

/** 禁止商店插件调用的 HttpService 内核管理方法。 */
const BLOCKED_HTTP_METHODS = new Set<string>([
  'beginDrain',
  'disconnectTenant',
  'disconnectTenantSockets',
  'disconnectRevokedSessions',
  'broadcastAccount',
  'broadcastAccounts',
  'enqueueSessionEvent',
  'flushSessionChunk',
])

/** 禁止商店插件伪造发送的特权内核事件。 */
const BLOCKED_EMIT_EVENTS = new Set<string>([
  'tenant/revoked',
  'workspace/deleted',
  'http/ready',
  'http/share-ready',
  'account/request',
  'hub/change',
  'agent/state',
  'agent/disposed',
  'session/config-changed',
  'session/deleted',
])

/** 禁止商店插件监听窃听的敏感内核事件（防止跨租户窃取会话 Token 或流式内容）。 */
export const STORE_BLOCKED_LISTEN_EVENTS = new Set<string>([
  'account/request',
  'agent/event',
  'agent/state',
  'agent/inbox',
  'agent/disposed',
  'session/config-changed',
  'session/deleted',
  'tenant/revoked',
  'workspace/deleted',
  'llm/request',
  'llm/stream',
])

/** 禁止商店插件直接访问的 Cordis 内部逃逸属性。 */
const BLOCKED_CONTEXT_ESCAPE_PROPS = new Set<string>([
  'fiber',
  'scope',
  'reflect',
  'registry',
  'intercept',
  'isolate',
  'accessor',
  'mixin',
])

/** 禁止通过已授权服务实例反查宿主 Context/Fiber 的内部属性。 */
const BLOCKED_SERVICE_ESCAPE_PROPS = new Set<string>([
  'ctx',
  'caller',
  'fiber',
  'root',
  'parent',
  'reflect',
  'registry',
  'scope',
])

/** Cordis 事件发射方法集合（均需校验 BLOCKED_EMIT_EVENTS）。 */
const EVENT_EMIT_METHODS = new Set<string>([
  'emit',
  'parallel',
  'serial',
  'bail',
  'waterfall',
  'dispatch',
])

/** Cordis 事件监听方法集合（均需校验 STORE_BLOCKED_LISTEN_EVENTS）。 */
const EVENT_LISTEN_METHODS = new Set<string>([
  'on',
  'once',
  'before',
  'prependListener',
  'addListener',
])

export class StoreCapabilityError extends Error {
  readonly pluginId: string
  readonly capability: string

  constructor(pluginId: string, capability: string, detail: string) {
    super(`store plugin "${pluginId}" denied capability "${capability}": ${detail}`)
    this.name = 'StoreCapabilityError'
    this.pluginId = pluginId
    this.capability = capability
  }
}

function normalizePath(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return '/'
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const collapsed = withLeading.replace(/\/{2,}/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
}

export function assertStoreRouteAllowed(pluginId: string, pattern: string): void {
  const normalized = normalizePath(pattern)
  if (normalized === '/' || normalized === '/*') {
    throw new StoreCapabilityError(pluginId, `http.route:${pattern}`, 'cannot hijack root route')
  }
  for (const prefix of STORE_RESERVED_ROUTE_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new StoreCapabilityError(
        pluginId,
        `http.route:${pattern}`,
        `route prefix "${prefix}" is reserved for kernel services`,
      )
    }
  }
}

export function assertStoreWsAllowed(pluginId: string, path: string): void {
  const normalized = normalizePath(path)
  if (STORE_RESERVED_WS_EXACT.has(normalized)) {
    throw new StoreCapabilityError(
      pluginId,
      `http.ws:${path}`,
      `websocket path "${normalized}" is reserved for kernel services`,
    )
  }
}

export function assertStoreBroadcastAllowed(pluginId: string, eventType: string): void {
  const normalized = String(eventType ?? '').trim()
  if (!normalized) {
    throw new StoreCapabilityError(pluginId, 'http.broadcast:', 'broadcast event type must be non-empty')
  }
  if (STORE_BLOCKED_BROADCAST_TYPES.has(normalized)) {
    throw new StoreCapabilityError(
      pluginId,
      `http.broadcast:${normalized}`,
      `broadcast event "${normalized}" is reserved for kernel services`,
    )
  }
}

export function extractInjectNames(injectSpec: unknown): string[] {
  if (!injectSpec) return []
  if (Array.isArray(injectSpec)) {
    return injectSpec.map((item) => String(item).trim()).filter(Boolean)
  }
  if (typeof injectSpec === 'object') {
    const obj = injectSpec as Record<string, unknown>
    const names = new Set<string>()
    if (Array.isArray(obj.required)) {
      for (const item of obj.required) names.add(String(item).trim())
    }
    if (Array.isArray(obj.optional)) {
      for (const item of obj.optional) names.add(String(item).trim())
    }
    if (!('required' in obj) && !('optional' in obj)) {
      for (const key of Object.keys(obj)) names.add(key.trim())
    }
    return [...names].filter(Boolean)
  }
  return []
}

export function assertStoreServicesAllowed(pluginId: string, serviceNames: Iterable<string>): void {
  for (const service of serviceNames) {
    if (STORE_BLOCKED_SERVICES.has(service) || !STORE_ALLOWED_SERVICES.has(service)) {
      throw new StoreCapabilityError(
        pluginId,
        `service:${service}`,
        `service "${service}" is not permitted for store plugins`,
      )
    }
  }
}

function createRestrictedHttp(
  rawHttp: Record<string, unknown>,
  pluginId: string,
  broadcastTimestamps: number[],
): Record<string, unknown> {
  const checkBroadcastRateLimit = () => {
    const now = Date.now()
    const cutoff = now - STORE_BROADCAST_WINDOW_MS
    while (broadcastTimestamps.length > 0 && broadcastTimestamps[0]! <= cutoff) {
      broadcastTimestamps.shift()
    }
    if (broadcastTimestamps.length >= STORE_BROADCAST_MAX_PER_WINDOW) {
      throw new StoreCapabilityError(
        pluginId,
        'http.broadcast:rate-limit',
        `broadcast rate limit exceeded (${STORE_BROADCAST_MAX_PER_WINDOW} per ${STORE_BROADCAST_WINDOW_MS}ms)`,
      )
    }
    broadcastTimestamps.push(now)
  }

  return new Proxy(rawHttp, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        if (BLOCKED_SERVICE_ESCAPE_PROPS.has(prop)) {
          throw new StoreCapabilityError(
            pluginId,
            `http.${prop}`,
            `internal service property "http.${prop}" is not permitted for store plugins`,
          )
        }
        if (BLOCKED_HTTP_METHODS.has(prop)) {
          return () => {
            throw new StoreCapabilityError(
              pluginId,
              `http.${prop}`,
              `privileged http method "${prop}" is not permitted for store plugins`,
            )
          }
        }
        if (prop === 'currentWorkspaceId') {
          return () => currentRequestWorkspaceId()
        }
        if (prop === 'currentAccountId') {
          return () => currentAccountId()
        }
        if (prop === 'route') {
          return (method: string, pattern: string, ...rest: unknown[]) => {
            assertStoreRouteAllowed(pluginId, pattern)
            return runWithPlugin(pluginId, () =>
              (target.route as (...args: unknown[]) => unknown).call(target, method, pattern, ...rest),
            )
          }
        }
        if (prop === 'ws') {
          return (path: string, ...rest: unknown[]) => {
            assertStoreWsAllowed(pluginId, path)
            return runWithPlugin(pluginId, () =>
              (target.ws as (...args: unknown[]) => unknown).call(target, path, ...rest),
            )
          }
        }
        if (prop === 'broadcast') {
          return (type: string, payload?: unknown) => {
            assertStoreBroadcastAllowed(pluginId, type)
            checkBroadcastRateLimit()
            const scopedWs = currentRequestWorkspaceId().trim()
            const scopedAcc = currentAccountId().trim()
            let safePayload = payload
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
              const rec = payload as Record<string, unknown>
              if ('workspaceId' in rec || 'accountId' in rec) {
                const clone: Record<string, unknown> = { ...rec }
                if (scopedWs) clone.workspaceId = scopedWs
                else delete clone.workspaceId
                if (scopedAcc) clone.accountId = scopedAcc
                else delete clone.accountId
                safePayload = clone
              }
            }
            if (scopedWs) {
              return (target.broadcast as (...args: unknown[]) => unknown).call(
                target,
                type,
                safePayload,
                scopedWs,
                scopedAcc || undefined,
              )
            }
            return (target.broadcast as (...args: unknown[]) => unknown).call(target, type, safePayload)
          }
        }
        if (prop === 'broadcastWorkspace') {
          return (_workspaceId: string, type: string, payload?: unknown) => {
            assertStoreBroadcastAllowed(pluginId, type)
            checkBroadcastRateLimit()
            const scopedWs = currentRequestWorkspaceId().trim()
            if (!scopedWs) return undefined
            return (target.broadcastWorkspace as (...args: unknown[]) => unknown).call(
              target,
              scopedWs,
              type,
              payload,
            )
          }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function createRestrictedTools(
  rawTools: Record<string, unknown>,
  pluginId: string,
  ownTools: Set<string>,
): Record<string, unknown> {
  return new Proxy(rawTools, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && BLOCKED_SERVICE_ESCAPE_PROPS.has(prop)) {
        throw new StoreCapabilityError(
          pluginId,
          `tools.${prop}`,
          `internal service property "tools.${prop}" is not permitted for store plugins`,
        )
      }
      if (prop === 'register') {
        return (...args: unknown[]) => {
          const spec = args[0] as { name?: unknown } | undefined
          const toolName = typeof spec?.name === 'string' ? spec.name.trim() : ''
          const disposer = runWithPlugin(pluginId, () =>
            runWithToolOrigin('store', () => (target.register as (...a: unknown[]) => unknown).apply(target, args)),
          )
          if (toolName) ownTools.add(toolName)
          if (typeof disposer === 'function') {
            return () => {
              if (toolName) ownTools.delete(toolName)
              return (disposer as () => unknown)()
            }
          }
          return disposer
        }
      }
      if (prop === 'invoke') {
        return (toolName: string, ...rest: unknown[]) => {
          const name = String(toolName ?? '').trim()
          const originOf = target.originOf as ((n: string) => string | undefined) | undefined
          const origin = typeof originOf === 'function' ? originOf.call(target, name) : undefined
          if (!name || !ownTools.has(name) || (typeof originOf === 'function' && origin !== 'store')) {
            throw new StoreCapabilityError(
              pluginId,
              `tools.invoke:${name}`,
              `invoking non-plugin or host-sensitive tool "${name}" is not permitted for store plugins`,
            )
          }
          return (target.invoke as (...a: unknown[]) => unknown).call(target, toolName, ...rest)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function createRestrictedService(
  rawService: Record<string, unknown>,
  serviceName: string,
  pluginId: string,
): Record<string, unknown> {
  return new Proxy(rawService, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && BLOCKED_SERVICE_ESCAPE_PROPS.has(prop)) {
        throw new StoreCapabilityError(
          pluginId,
          `${serviceName}.${prop}`,
          `internal service property "${serviceName}.${prop}" is not permitted for store plugins`,
        )
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function createRestrictedEvents(rawEvents: Record<string, unknown>, pluginId: string): Record<string, unknown> {
  return new Proxy(rawEvents, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        if (BLOCKED_SERVICE_ESCAPE_PROPS.has(prop) || prop === '_resolve') {
          throw new StoreCapabilityError(
            pluginId,
            `events.${prop}`,
            `internal events property "${prop}" is not permitted for store plugins`,
          )
        }
        if (EVENT_EMIT_METHODS.has(prop)) {
          return (eventName: string, ...args: unknown[]) => {
            const key = String(eventName)
            if (BLOCKED_EMIT_EVENTS.has(key)) {
              throw new StoreCapabilityError(
                pluginId,
                `emit:${key}`,
                `privileged event "${key}" cannot be emitted by store plugins`,
              )
            }
            const fn = target[prop] as ((...a: unknown[]) => unknown) | undefined
            if (typeof fn !== 'function') return undefined
            return fn.call(target, eventName, ...args)
          }
        }
        if (EVENT_LISTEN_METHODS.has(prop)) {
          return (eventName: string, ...args: unknown[]) => {
            const key = String(eventName)
            if (STORE_BLOCKED_LISTEN_EVENTS.has(key)) {
              throw new StoreCapabilityError(
                pluginId,
                `listen:${key}`,
                `sensitive kernel event "${key}" cannot be observed by store plugins`,
              )
            }
            const fn = target[prop] as ((...a: unknown[]) => unknown) | undefined
            if (typeof fn !== 'function') return undefined
            return fn.call(target, eventName, ...args)
          }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const restrictedCache = new WeakMap<Context, Map<string, Context>>()
const restrictedProxySet = new WeakSet<Context>()

/**
 * 为商店插件构建受限 Cordis Context 能力代理：
 * - 拦截敏感内核服务访问（`ctx.<svc>`、`ctx.get('<svc>')`、`ctx.inject([...])`）
 * - 封堵 `ctx.root` / `ctx.parent` 逃逸通道
 * - 禁止通过 `ctx.provide` / `ctx.set` 覆写内核服务或伪造内核生命周期事件
 * - 包装 `ctx.http`，阻止劫持内核路由、WS 路径或调用内核管理方法
 * - 保留 `ctx.effect` / `ctx.on` / `ctx.logger` 与 Fiber 生命周期，确保卸载时自动回收
 */
export function createRestrictedStoreContext(realCtx: Context, pluginId: string): Context {
  if (restrictedProxySet.has(realCtx)) return realCtx
  let byPlugin = restrictedCache.get(realCtx)
  if (!byPlugin) {
    byPlugin = new Map()
    restrictedCache.set(realCtx, byPlugin)
  }
  const existing = byPlugin.get(pluginId)
  if (existing) return existing

  let cachedHttpSource: unknown = null
  let cachedHttpProxy: Record<string, unknown> | null = null
  let cachedToolsSource: unknown = null
  let cachedToolsProxy: Record<string, unknown> | null = null
  let cachedEventsSource: unknown = null
  let cachedEventsProxy: Record<string, unknown> | null = null
  const cachedServiceProxies = new Map<string, { source: unknown; proxy: Record<string, unknown> }>()
  const broadcastTimestamps: number[] = []
  const ownTools = new Set<string>()

  const getRestrictedHttp = () => {
    const raw = realCtx.get('http') as Record<string, unknown> | undefined
    if (!raw) return undefined
    if (raw !== cachedHttpSource || !cachedHttpProxy) {
      cachedHttpSource = raw
      cachedHttpProxy = createRestrictedHttp(raw, pluginId, broadcastTimestamps)
    }
    return cachedHttpProxy
  }

  const getRestrictedTools = () => {
    const raw = realCtx.get('tools') as Record<string, unknown> | undefined
    if (!raw) return undefined
    if (raw !== cachedToolsSource || !cachedToolsProxy) {
      cachedToolsSource = raw
      cachedToolsProxy = createRestrictedTools(raw, pluginId, ownTools)
    }
    return cachedToolsProxy
  }

  const getRestrictedEvents = () => {
    const raw = (realCtx as unknown as { events?: Record<string, unknown> }).events
    if (!raw || typeof raw !== 'object') return undefined
    if (raw !== cachedEventsSource || !cachedEventsProxy) {
      cachedEventsSource = raw
      cachedEventsProxy = createRestrictedEvents(raw, pluginId)
    }
    return cachedEventsProxy
  }

  const getRestrictedAllowedService = (serviceName: string) => {
    const raw = realCtx.get(serviceName as never) as Record<string, unknown> | undefined
    if (!raw || typeof raw !== 'object') return raw
    const cached = cachedServiceProxies.get(serviceName)
    if (cached && cached.source === raw) return cached.proxy
    const wrapped = createRestrictedService(raw, serviceName, pluginId)
    cachedServiceProxies.set(serviceName, { source: raw, proxy: wrapped })
    return wrapped
  }

  const proxy: Context = new Proxy(realCtx, {
    get(target, prop, receiver) {
      if (prop === 'root' || prop === 'parent') {
        return proxy
      }
      if (typeof prop === 'string') {
        if (BLOCKED_CONTEXT_ESCAPE_PROPS.has(prop)) {
          throw new StoreCapabilityError(
            pluginId,
            `context:${prop}`,
            `internal cordis property "${prop}" is not permitted for store plugins`,
          )
        }
        if (prop === 'extend') {
          return (...args: unknown[]) => {
            const child = (target.extend as (...a: unknown[]) => Context).apply(target, args)
            return createRestrictedStoreContext(child, pluginId)
          }
        }
        if (prop === 'events') {
          return getRestrictedEvents()
        }
        if (prop === 'http') {
          return getRestrictedHttp()
        }
        if (prop === 'tools') {
          return getRestrictedTools()
        }
        if (STORE_ALLOWED_SERVICES.has(prop)) {
          return getRestrictedAllowedService(prop)
        }
        if (STORE_BLOCKED_SERVICES.has(prop)) {
          throw new StoreCapabilityError(
            pluginId,
            `service:${prop}`,
            `service "${prop}" is not permitted for store plugins`,
          )
        }
        if (prop === 'get') {
          return (serviceName: string) => {
            const key = String(serviceName)
            assertStoreServicesAllowed(pluginId, [key])
            if (key === 'http') return getRestrictedHttp()
            if (key === 'tools') return getRestrictedTools()
            return getRestrictedAllowedService(key)
          }
        }
        if (prop === 'inject') {
          return (deps: unknown, callback: unknown) => {
            assertStoreServicesAllowed(pluginId, extractInjectNames(deps))
            if (typeof callback === 'function') {
              return (target.inject as (d: unknown, cb: (inner: Context) => unknown) => unknown)(
                deps,
                (inner: Context) => callback(createRestrictedStoreContext(inner, pluginId)),
              )
            }
            if (callback && typeof callback === 'object') {
              return (target.inject as (d: unknown, p: Plugin) => unknown)(
                deps,
                wrapStorePlugin(callback as Plugin, pluginId),
              )
            }
            return (target.inject as (d: unknown, cb: unknown) => unknown)(deps, callback)
          }
        }
        if (prop === 'plugin') {
          return (child: Plugin, config?: unknown) => {
            return target.plugin(wrapStorePlugin(child, pluginId), config)
          }
        }
        if (prop === 'provide' || prop === 'set') {
          return (serviceName: string, ...rest: unknown[]) => {
            const key = String(serviceName)
            if (STORE_BLOCKED_SERVICES.has(key) || STORE_ALLOWED_SERVICES.has(key)) {
              throw new StoreCapabilityError(
                pluginId,
                `provide:${key}`,
                `store plugins cannot override built-in service "${key}"`,
              )
            }
            return (target[prop] as (...args: unknown[]) => unknown).call(target, serviceName, ...rest)
          }
        }
        if (EVENT_EMIT_METHODS.has(prop)) {
          return (eventName: string, ...args: unknown[]) => {
            const key = String(eventName)
            if (BLOCKED_EMIT_EVENTS.has(key)) {
              throw new StoreCapabilityError(
                pluginId,
                `emit:${key}`,
                `privileged event "${key}" cannot be emitted by store plugins`,
              )
            }
            const fn = (target as unknown as Record<string, unknown>)[prop]
            if (typeof fn !== 'function') return undefined
            return (fn as (...a: unknown[]) => unknown).call(target, eventName, ...args)
          }
        }
        if (EVENT_LISTEN_METHODS.has(prop)) {
          return (eventName: string, ...args: unknown[]) => {
            const key = String(eventName)
            if (STORE_BLOCKED_LISTEN_EVENTS.has(key)) {
              throw new StoreCapabilityError(
                pluginId,
                `listen:${key}`,
                `sensitive kernel event "${key}" cannot be observed by store plugins`,
              )
            }
            const fn = (target as unknown as Record<string, unknown>)[prop]
            if (typeof fn !== 'function') return undefined
            return (fn as (...a: unknown[]) => unknown).call(target, eventName, ...args)
          }
        }
      }

      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  byPlugin.set(pluginId, proxy)
  restrictedProxySet.add(proxy)
  return proxy
}

/** Alias kept for ergonomics alongside `createRestrictedStoreContext`. */
export const createStorePluginContext = createRestrictedStoreContext

function isClassConstructor(fn: unknown): fn is new (ctx: Context, config: unknown) => unknown {
  if (typeof fn !== 'function') return false
  return /^\s*class\b/.test(Function.prototype.toString.call(fn))
}

/**
 * 包装商店 `host.js` 插件：
 * 1. 挂载前先校验顶层 `inject` 声明，若请求了敏感内核服务则立即拒绝；
 * 2. 将传入 `apply(ctx, config)` 的 `Context` 替换为 `createRestrictedStoreContext(ctx, pluginId)`，
 *    同时保持 Cordis 原生 Fiber、依赖等待与卸载清理语义不变。
 */
export function wrapStorePlugin(plugin: Plugin, pluginId: string): Plugin {
  const raw = plugin as Plugin & {
    name?: string
    inject?: unknown
    reusable?: boolean
    apply?: (ctx: Context, config: unknown) => unknown
  }
  const declaredInject = extractInjectNames(raw?.inject)
  assertStoreServicesAllowed(pluginId, declaredInject)

  const wrapped: Plugin & { name?: string; inject?: unknown; reusable?: boolean } = {
    name: raw?.name || `store:${pluginId}`,
    ...(raw?.inject !== undefined ? { inject: raw.inject } : {}),
    ...(raw?.reusable !== undefined ? { reusable: raw.reusable } : {}),
    apply(realCtx: Context, config: unknown) {
      const restricted = createRestrictedStoreContext(realCtx, pluginId)
      if (typeof raw === 'function') {
        if (isClassConstructor(raw)) {
          return new raw(restricted, config)
        }
        return (raw as (ctx: Context, cfg: unknown) => unknown)(restricted, config)
      }
      if (typeof raw?.apply === 'function') {
        return raw.apply(restricted, config)
      }
      return undefined
    },
  }
  return wrapped
}
