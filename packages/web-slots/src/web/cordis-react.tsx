import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { Context } from 'cordis'

const CordisReactContext = createContext<Context | null>(null)

export function CordisProvider({ ctx, children }: { ctx?: Context | null; children: ReactNode }) {
  return <CordisReactContext.Provider value={ctx ?? null}>{children}</CordisReactContext.Provider>
}

export function useOptionalCordisContext(): Context | null {
  return useContext(CordisReactContext)
}

export function useCordisContext(): Context {
  const ctx = useContext(CordisReactContext)
  if (!ctx) {
    throw new Error('useCordisContext must be used inside <CordisProvider>')
  }
  return ctx
}

const NOOP_SUBSCRIBE = () => () => undefined

/**
 * Cordis 4 的 `ctx.get(name)` 每次调用都会生成新的 caller Proxy。
 * 用按 Context 隔离的 WeakMap 缓存当前服务快照引用，仅在收到 `internal/service` 时失效重取，
 * 既满足 `useSyncExternalStore` 的引用稳定性要求，又保持多 Context 完全隔离与自动 GC。
 */
const serviceCache = new WeakMap<Context, Map<string, unknown>>()

function readCachedService<T>(ctx: Context, name: string): T | undefined {
  let map = serviceCache.get(ctx)
  if (!map) {
    map = new Map()
    serviceCache.set(ctx, map)
  }
  if (!map.has(name)) {
    map.set(name, ctx.get(name))
  }
  return map.get(name) as T | undefined
}

function invalidateCachedService(ctx: Context, name: string) {
  serviceCache.get(ctx)?.delete(name)
}

/**
 * 从当前 React 树所属的 Cordis Context 响应式读取服务实例。
 * 订阅 Cordis 内部 `internal/service` 事件，服务延迟挂载、热重载或卸载时自动刷新，
 * 避免 React 组件依赖模块级全局单例导致多 Context 串台。
 */
export function useCordisService<T = unknown>(name: string): T | undefined {
  const ctx = useContext(CordisReactContext)
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!ctx) return NOOP_SUBSCRIBE()
      const off = (
        ctx as unknown as {
          on: (event: string, listener: (serviceName?: string) => void) => () => void
        }
      ).on('internal/service', (serviceName) => {
        if (!serviceName || serviceName === name) {
          invalidateCachedService(ctx, name)
          onStoreChange()
        }
      })
      return () => {
        off()
      }
    },
    [ctx, name],
  )
  const getSnapshot = useCallback(
    () => (ctx ? readCachedService<T>(ctx, name) : undefined),
    [ctx, name],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 在 React 组件内订阅当前 Cordis Context 上的事件，随组件卸载或 Context 切换自动退订，
 * 并通过 ref 保持最新回调引用，避免内联 handler 引起反复解绑/重订阅。
 */
export function useCordisEvent<TArgs extends unknown[] = unknown[]>(
  event: string,
  handler: (...args: TArgs) => void,
) {
  const ctx = useContext(CordisReactContext)
  const handlerRef = useRef(handler)
  useEffect(() => {
    handlerRef.current = handler
  }, [handler])

  useEffect(() => {
    if (!ctx) return
    const off = (
      ctx as unknown as {
        on: (name: string, listener: (...args: TArgs) => void) => () => void
      }
    ).on(event, (...args: TArgs) => {
      handlerRef.current(...args)
    })
    return () => {
      off()
    }
  }, [ctx, event])
}
