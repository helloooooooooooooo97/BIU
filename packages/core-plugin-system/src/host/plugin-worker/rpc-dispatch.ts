import type { Context } from 'cordis'
import {
  StoreCapabilityError,
  assertStoreBroadcastAllowed,
  assertStoreRouteAllowed,
  assertStoreServicesAllowed,
} from '@biu/host-hub'
import type { Method, RouteContext, RouteOptions } from '@biu/types/http'
import type { HostToWorkerMessage, WorkerToHostMessage } from '../plugin-worker-runner.ts'
import { serializeHostError } from './codec.ts'
import {
  PLUGIN_WORKER_SERVICE_METHODS,
  type DisposerFn,
  type InvocationScopeRunner,
} from './config.ts'

export interface WorkerRpcDispatchDeps {
  readonly pluginId: string
  readonly restrictedCtx: Context
  readonly maxTrackedHandlers: number
  readonly routeDisposers: Map<number, DisposerFn>
  readonly toolDisposers: Map<number, DisposerFn>
  readonly annotateDisposers: Map<number, DisposerFn>
  readonly miscDisposers: DisposerFn[]
  readonly activeInvocationScopes: Map<string, InvocationScopeRunner>
  hasHostPort: () => boolean
  postToWorker: (msg: HostToWorkerMessage) => void
  invokeWorkerRoute: (handlerId: number, route: RouteContext) => Promise<void>
  invokeWorkerTool: (handlerId: number, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
}

export async function handleWorkerRpcCall(
  deps: WorkerRpcDispatchDeps,
  msg: Extract<WorkerToHostMessage, { type: 'rpc:call' }>,
): Promise<void> {
  let runScoped: InvocationScopeRunner | undefined
  if (msg.invocationId !== undefined) {
    runScoped =
      typeof msg.invocationId === 'string' && msg.invocationId.length > 0
        ? deps.activeInvocationScopes.get(msg.invocationId)
        : undefined
    if (!runScoped) {
      if (deps.hasHostPort()) {
        deps.postToWorker({
          type: 'rpc:response',
          id: msg.id,
          ok: false,
          error: serializeHostError(
            new StoreCapabilityError(
              deps.pluginId,
              'rpc:invocation',
              'invalid or expired invocation token',
            ),
          ),
        })
      }
      return
    }
  }

  const exec = async () => dispatchAllowedRpc(deps, msg.service, msg.method, msg.args)

  try {
    const result = runScoped ? await runScoped(exec) : await exec()
    if (deps.hasHostPort()) {
      deps.postToWorker({ type: 'rpc:response', id: msg.id, ok: true, result })
    }
  } catch (error) {
    if (deps.hasHostPort()) {
      deps.postToWorker({
        type: 'rpc:response',
        id: msg.id,
        ok: false,
        error: serializeHostError(error),
      })
    }
  }
}

export async function dispatchAllowedRpc(
  deps: WorkerRpcDispatchDeps,
  service: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  assertStoreServicesAllowed(deps.pluginId, [service])
  const allowedMethods = PLUGIN_WORKER_SERVICE_METHODS[service]
  if (!allowedMethods || !allowedMethods.has(method)) {
    throw new StoreCapabilityError(
      deps.pluginId,
      `${service}.${method}`,
      `method "${service}.${method}" is not permitted for isolated store plugins`,
    )
  }

  if (service === 'http') {
    return dispatchHttpRpc(deps, method, args)
  }
  if (service === 'tools') {
    return dispatchToolsRpc(deps, method, args)
  }

  const svc = deps.restrictedCtx.get(service as never) as Record<string, unknown> | undefined
  if (!svc) {
    throw new Error(`service "${service}" is not available`)
  }
  const fn = svc[method]
  if (typeof fn !== 'function') {
    throw new Error(`service "${service}" does not expose method "${method}"`)
  }
  return await (fn as (...a: unknown[]) => unknown).apply(svc, args)
}

function dispatchHttpRpc(deps: WorkerRpcDispatchDeps, method: string, args: unknown[]): unknown {
  const http = deps.restrictedCtx.get('http') as
    | {
        route: (
          m: Method,
          pattern: string,
          handler: (ctx: RouteContext) => Promise<void>,
          opts?: RouteOptions,
        ) => DisposerFn
        broadcast?: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void
        broadcastWorkspace?: (workspaceId: string, type: string, payload: unknown) => void
      }
    | undefined
  if (!http) throw new Error('service "http" is not available')

  if (method === 'route') {
    const [rawMethod, rawPattern, rawHandlerId, rawOpts] = args as [
      Method,
      string,
      number,
      RouteOptions | null | undefined,
    ]
    assertStoreRouteAllowed(deps.pluginId, rawPattern)
    const handlerId = Number(rawHandlerId)
    if (!deps.routeDisposers.has(handlerId) && deps.routeDisposers.size >= deps.maxTrackedHandlers) {
      throw new StoreCapabilityError(
        deps.pluginId,
        'http.route:limit',
        `route handler limit exceeded (max ${deps.maxTrackedHandlers})`,
      )
    }
    const disposer = http.route(
      rawMethod,
      rawPattern,
      async (route: RouteContext) => {
        await deps.invokeWorkerRoute(handlerId, route)
      },
      rawOpts ?? undefined,
    )
    if (typeof disposer === 'function') {
      const prev = deps.routeDisposers.get(handlerId)
      if (prev) {
        try {
          prev()
        } catch {
          /* ignore */
        }
      }
      deps.routeDisposers.set(handlerId, disposer)
    }
    return { ok: true, handlerId }
  }

  if (method === 'unroute') {
    const handlerId = Number(args[0])
    const disposer = deps.routeDisposers.get(handlerId)
    if (disposer) {
      deps.routeDisposers.delete(handlerId)
      disposer()
    }
    return { ok: true }
  }

  if (method === 'broadcast') {
    const [type, payload, workspaceId, accountId] = args as [string, unknown, string?, string?]
    assertStoreBroadcastAllowed(deps.pluginId, type)
    http.broadcast?.(type, payload, workspaceId, accountId)
    return { ok: true }
  }

  if (method === 'broadcastWorkspace') {
    const [workspaceId, type, payload] = args as [string, string, unknown]
    assertStoreBroadcastAllowed(deps.pluginId, type)
    if (typeof http.broadcastWorkspace === 'function') {
      http.broadcastWorkspace(workspaceId, type, payload)
    } else {
      http.broadcast?.(type, payload, workspaceId, '')
    }
    return { ok: true }
  }

  throw new StoreCapabilityError(deps.pluginId, `http.${method}`, 'unsupported http RPC method')
}

function dispatchToolsRpc(deps: WorkerRpcDispatchDeps, method: string, args: unknown[]): unknown {
  const tools = deps.restrictedCtx.get('tools') as
    | {
        register: (spec: {
          name: string
          description: string
          parameters: Record<string, unknown>
          execution?: 'parallel' | 'exclusive'
          annotations?: Record<string, unknown>
          execute: (toolArgs: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
        }) => DisposerFn
        annotate?: (name: string, note: string) => DisposerFn
        schemas?: () => unknown
        names?: () => string[]
        list?: () => unknown
        originOf?: (name: string) => unknown
        invoke?: (name: string, toolArgs: Record<string, unknown>) => unknown
      }
    | undefined
  if (!tools) throw new Error('service "tools" is not available')

  if (method === 'register') {
    const [meta, rawHandlerId] = args as [
      {
        name: string
        description: string
        parameters: Record<string, unknown>
        execution?: 'parallel' | 'exclusive'
        annotations?: Record<string, unknown>
      },
      number,
    ]
    const handlerId = Number(rawHandlerId)
    if (!deps.toolDisposers.has(handlerId) && deps.toolDisposers.size >= deps.maxTrackedHandlers) {
      throw new StoreCapabilityError(
        deps.pluginId,
        'tools.register:limit',
        `tool handler limit exceeded (max ${deps.maxTrackedHandlers})`,
      )
    }
    const disposer = tools.register({
      name: String(meta.name),
      description: String(meta.description ?? ''),
      parameters: meta.parameters ?? { type: 'object', properties: {} },
      ...(meta.execution === 'parallel' || meta.execution === 'exclusive'
        ? { execution: meta.execution }
        : {}),
      ...(meta.annotations && typeof meta.annotations === 'object'
        ? { annotations: meta.annotations }
        : {}),
      execute: (toolArgs: Record<string, unknown>, signal: AbortSignal) =>
        deps.invokeWorkerTool(handlerId, toolArgs, signal),
    })
    if (typeof disposer === 'function') {
      const prev = deps.toolDisposers.get(handlerId)
      if (prev) {
        try {
          prev()
        } catch {
          /* ignore */
        }
      }
      deps.toolDisposers.set(handlerId, disposer)
    }
    return { ok: true, handlerId }
  }

  if (method === 'unregister') {
    const handlerId = Number(args[0])
    const disposer = deps.toolDisposers.get(handlerId)
    if (disposer) {
      deps.toolDisposers.delete(handlerId)
      disposer()
    }
    return { ok: true }
  }

  if (method === 'annotate') {
    const [name, note, rawHandlerId] = args as [string, string, number?]
    const hasHandlerId = rawHandlerId !== undefined && Number.isFinite(Number(rawHandlerId))
    const handlerId = hasHandlerId ? Number(rawHandlerId) : -1
    const trackedCount = deps.annotateDisposers.size + deps.miscDisposers.length
    if (!(hasHandlerId && deps.annotateDisposers.has(handlerId)) && trackedCount >= deps.maxTrackedHandlers) {
      throw new StoreCapabilityError(
        deps.pluginId,
        'tools.annotate:limit',
        `tool annotation limit exceeded (max ${deps.maxTrackedHandlers})`,
      )
    }
    const disposer = tools.annotate?.(name, note)
    if (typeof disposer === 'function') {
      if (hasHandlerId) {
        const prev = deps.annotateDisposers.get(handlerId)
        if (prev) {
          try {
            prev()
          } catch {
            /* ignore */
          }
        }
        deps.annotateDisposers.set(handlerId, disposer)
      } else {
        deps.miscDisposers.push(disposer)
      }
    }
    return { ok: true, ...(hasHandlerId ? { handlerId } : {}) }
  }

  if (method === 'unannotate') {
    const handlerId = Number(args[0])
    const disposer = deps.annotateDisposers.get(handlerId)
    if (disposer) {
      deps.annotateDisposers.delete(handlerId)
      disposer()
    }
    return { ok: true }
  }

  if (method === 'schemas') return tools.schemas?.() ?? []
  if (method === 'list') return tools.names?.() ?? tools.list?.() ?? []
  if (method === 'originOf') return tools.originOf?.(String(args[0] ?? ''))

  throw new StoreCapabilityError(deps.pluginId, `tools.${method}`, 'unsupported tools RPC method')
}

export function disposeTrackedHostResources(deps: {
  routeDisposers: Map<number, DisposerFn>
  toolDisposers: Map<number, DisposerFn>
  annotateDisposers: Map<number, DisposerFn>
  miscDisposers: DisposerFn[]
  activeInvocationScopes: Map<string, InvocationScopeRunner>
}): void {
  for (const [, fn] of [...deps.routeDisposers.entries()]) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  deps.routeDisposers.clear()

  for (const [, fn] of [...deps.toolDisposers.entries()]) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  deps.toolDisposers.clear()

  for (const [, fn] of [...deps.annotateDisposers.entries()]) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  deps.annotateDisposers.clear()

  const misc = [...deps.miscDisposers]
  deps.miscDisposers.length = 0
  for (const fn of misc) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  deps.activeInvocationScopes.clear()
}
