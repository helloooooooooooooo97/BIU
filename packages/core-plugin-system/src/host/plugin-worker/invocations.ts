import { AsyncLocalStorage } from 'node:async_hooks'
import type { RouteContext } from '@biu/types/http'
import type {
  HostToWorkerMessage,
  SerializedHttpRequest,
  SerializedHttpResponse,
} from '../plugin-worker-runner.ts'
import { nextInvocationToken, sanitizeIncomingHeaders } from './codec.ts'
import {
  MAX_PENDING_PINGS,
  PluginWorkerRpcTimeoutError,
  type InvocationScopeRunner,
  type PendingInvocation,
  type PendingPing,
  type PluginWorkerStatus,
} from './config.ts'

export interface WorkerInvocationDeps {
  readonly pluginId: string
  readonly rpcTimeoutMs: number
  readonly livenessPingMs: number
  readonly maxPendingInvocations: number
  readonly pendingInvocations: Map<string, PendingInvocation>
  readonly activeInvocationScopes: Map<string, InvocationScopeRunner>
  readonly pendingPings: Map<number, PendingPing>
  getStatus: () => PluginWorkerStatus
  hasHostPort: () => boolean
  nextPingId: () => number
  postToWorker: (msg: HostToWorkerMessage) => void
  onUnresponsiveFault: (operation: string) => void
}

export async function invokeWorkerRoute(
  deps: WorkerInvocationDeps,
  handlerId: number,
  route: RouteContext,
): Promise<void> {
  if (deps.getStatus() !== 'active' || !deps.hasHostPort()) {
    route.send(503, { error: `plugin "${deps.pluginId}" is unavailable` })
    return
  }
  const method = String(route.req?.method ?? 'GET').toUpperCase()
  let body: Uint8Array | null = null
  if (method !== 'GET' && method !== 'HEAD' && typeof route.bytes === 'function') {
    const rawBuf = await route.bytes()
    if (rawBuf && rawBuf.length > 0) {
      body = new Uint8Array(rawBuf)
    }
  }
  const serializedReq: SerializedHttpRequest = {
    method,
    url: String(route.req?.url ?? '/'),
    headers: sanitizeIncomingHeaders(route.req?.headers as Record<string, string | string[] | undefined>),
    params: { ...(route.params ?? {}) },
    queryEntries: route.query ? [...route.query.entries()] : [],
    body,
  }
  if (
    deps.pendingInvocations.size >= deps.maxPendingInvocations ||
    deps.activeInvocationScopes.size >= deps.maxPendingInvocations
  ) {
    route.send(503, { error: `plugin "${deps.pluginId}" invocation queue is full` })
    return
  }
  const invokeId = nextInvocationToken()
  deps.activeInvocationScopes.set(invokeId, AsyncLocalStorage.snapshot())
  try {
    const res = (await sendWorkerInvocation(
      deps,
      invokeId,
      `http.route#${handlerId}`,
      { type: 'invoke:route', id: invokeId, handlerId, req: serializedReq },
    )) as SerializedHttpResponse

    if (res.headers && typeof route.res?.setHeader === 'function') {
      for (const [k, v] of Object.entries(res.headers)) {
        if (k.toLowerCase() === 'transfer-encoding' || k.toLowerCase() === 'content-length') continue
        route.res.setHeader(k, v)
      }
    }
    if (res.sent) {
      const payload =
        res.isBinary && res.body instanceof Uint8Array ? Buffer.from(res.body) : res.body
      route.send(res.status, payload)
    }
  } catch (error) {
    if (error instanceof PluginWorkerRpcTimeoutError) {
      route.send(504, { error: error.message })
      return
    }
    route.send(500, { error: error instanceof Error ? error.message : String(error) })
  } finally {
    deps.activeInvocationScopes.delete(invokeId)
  }
}

export async function invokeWorkerTool(
  deps: WorkerInvocationDeps,
  handlerId: number,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (deps.getStatus() !== 'active' || !deps.hasHostPort()) {
    throw new Error(`plugin "${deps.pluginId}" is unavailable`)
  }
  if (
    deps.pendingInvocations.size >= deps.maxPendingInvocations ||
    deps.activeInvocationScopes.size >= deps.maxPendingInvocations
  ) {
    throw new Error(`plugin "${deps.pluginId}" invocation queue is full (max ${deps.maxPendingInvocations})`)
  }
  const invokeId = nextInvocationToken()
  deps.activeInvocationScopes.set(invokeId, AsyncLocalStorage.snapshot())
  const onAbort = () => {
    if (deps.hasHostPort()) {
      try {
        deps.postToWorker({ type: 'invoke:tool-abort', id: invokeId })
      } catch {
        /* ignore */
      }
    }
  }
  if (signal?.aborted) {
    deps.activeInvocationScopes.delete(invokeId)
    throw new Error('aborted')
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await sendWorkerInvocation(
      deps,
      invokeId,
      `tools.execute#${handlerId}`,
      { type: 'invoke:tool', id: invokeId, handlerId, args: args ?? {} },
    )
  } finally {
    signal?.removeEventListener('abort', onAbort)
    deps.activeInvocationScopes.delete(invokeId)
  }
}

export function sendWorkerInvocation(
  deps: WorkerInvocationDeps,
  id: string,
  operation: string,
  message: HostToWorkerMessage,
  timeoutMs = deps.rpcTimeoutMs,
): Promise<unknown> {
  if (deps.pendingInvocations.size >= deps.maxPendingInvocations) {
    return Promise.reject(
      new Error(`plugin "${deps.pluginId}" invocation queue is full (max ${deps.maxPendingInvocations})`),
    )
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      deps.pendingInvocations.delete(id)
      const err = new PluginWorkerRpcTimeoutError(deps.pluginId, operation, timeoutMs)
      reject(err)
      // Probe event-loop liveness: if worker is frozen (e.g. while(true){}), terminate it cleanly.
      void probeWorkerLivenessOrFault(deps, operation).catch(() => undefined)
    }, timeoutMs)
    timer.unref?.()
    deps.pendingInvocations.set(id, { resolve, reject, timer, operation })
    try {
      deps.postToWorker(message)
    } catch (error) {
      deps.pendingInvocations.delete(id)
      clearTimeout(timer)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export async function probeWorkerLivenessOrFault(
  deps: WorkerInvocationDeps,
  operation: string,
): Promise<void> {
  if (deps.getStatus() !== 'active' || !deps.hasHostPort()) return
  if (deps.pendingPings.size >= MAX_PENDING_PINGS) return
  const pingId = deps.nextPingId()
  const alive = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      deps.pendingPings.delete(pingId)
      resolve(false)
    }, deps.livenessPingMs)
    timer.unref?.()
    deps.pendingPings.set(pingId, { resolve, timer })
    try {
      deps.postToWorker({ type: 'ping', id: pingId })
    } catch {
      deps.pendingPings.delete(pingId)
      clearTimeout(timer)
      resolve(false)
    }
  })
  if (!alive && deps.getStatus() === 'active') {
    deps.onUnresponsiveFault(operation)
  }
}

export function rejectAllWorkerInvocations(
  pendingInvocations: Map<string, PendingInvocation>,
  error: Error,
): void {
  for (const [, pending] of [...pendingInvocations.entries()]) {
    clearTimeout(pending.timer)
    pending.reject(error)
  }
  pendingInvocations.clear()
}

export function resolveAllWorkerPingsFalse(pendingPings: Map<number, PendingPing>): void {
  for (const [, pending] of [...pendingPings.entries()]) {
    clearTimeout(pending.timer)
    pending.resolve(false)
  }
  pendingPings.clear()
}
