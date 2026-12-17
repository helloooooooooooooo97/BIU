import {
  MessageChannel,
  Worker,
  type MessagePort,
  type ResourceLimits,
} from 'node:worker_threads'
import type { Context } from 'cordis'
import {
  STORE_ALLOWED_SERVICES,
  STORE_BLOCKED_BROADCAST_TYPES,
  STORE_RESERVED_ROUTE_PREFIXES,
} from '@biu/host-hub'
import type {
  HostToWorkerMessage,
  WorkerBootData,
  WorkerToHostMessage,
} from '../plugin-worker-runner.ts'
import { deserializeWorkerError, nextInvocationToken, resolveRunnerPath } from './codec.ts'
import {
  PLUGIN_WORKER_SERVICE_METHODS,
  PluginWorkerBootTimeoutError,
  buildScrubbedWorkerEnv,
  type PendingInvocation,
  type PendingPing,
  type PluginWorkerStatus,
} from './config.ts'

export interface WorkerBootDeps {
  readonly pluginId: string
  readonly hostFile: string
  readonly installDir: string
  readonly config: unknown
  readonly rpcTimeoutMs: number
  readonly bootTimeoutMs: number
  readonly resourceLimits: ResourceLimits
  readonly hostDir?: string
  setHostPort: (port: MessagePort | null) => void
  setWorker: (worker: Worker | null) => void
  getWorker: () => Worker | null
  getStatus: () => PluginWorkerStatus
  setStatus: (status: PluginWorkerStatus) => void
  setLastError: (message: string | null) => void
  setTerminated: (terminated: boolean) => void
  setBootMeta: (name?: string, inject?: string[]) => void
  cleanupOnBootFailure: (err: Error) => void
  onWorkerMessage: (msg: WorkerToHostMessage) => void
  onWorkerFault: (reason: string, error?: Error) => void
}

export function bootWorkerThread(deps: WorkerBootDeps): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const settleResolve = () => {
      if (settled) return
      settled = true
      clearTimeout(bootTimer)
      deps.setStatus('active')
      resolve()
    }
    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(bootTimer)
      deps.setStatus('failed')
      deps.setLastError(err.message)
      deps.cleanupOnBootFailure(err)
      const workerToStop = deps.getWorker()
      deps.setWorker(null)
      if (workerToStop) {
        void workerToStop
          .terminate()
          .catch(() => undefined)
          .finally(() => {
            deps.setTerminated(true)
            reject(err)
          })
      } else {
        reject(err)
      }
    }

    const runnerPath = resolveRunnerPath(deps.hostDir)
    const channel = new MessageChannel()
    deps.setHostPort(channel.port1)
    const workerPort = channel.port2

    const serviceMethods: Record<string, string[]> = {}
    for (const [svc, methods] of Object.entries(PLUGIN_WORKER_SERVICE_METHODS)) {
      serviceMethods[svc] = [...methods]
    }

    const bootData: WorkerBootData = {
      pluginId: deps.pluginId,
      hostFile: deps.hostFile,
      installDir: deps.installDir,
      config: deps.config,
      rpcTimeoutMs: deps.rpcTimeoutMs,
      allowedServices: [...STORE_ALLOWED_SERVICES],
      blockedBroadcastTypes: [...STORE_BLOCKED_BROADCAST_TYPES],
      reservedRoutePrefixes: [...STORE_RESERVED_ROUTE_PREFIXES],
      serviceMethods,
      port: workerPort,
    }

    const execArgv = runnerPath.endsWith('.ts') ? ['--experimental-strip-types'] : []
    let worker: Worker
    try {
      worker = new Worker(runnerPath, {
        workerData: bootData,
        transferList: [workerPort],
        env: buildScrubbedWorkerEnv(deps.pluginId),
        resourceLimits: deps.resourceLimits,
        execArgv,
      })
    } catch (error) {
      channel.port1.close()
      channel.port2.close()
      settleReject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    deps.setWorker(worker)

    const bootTimer = setTimeout(() => {
      if (settled) return
      settled = true
      const timeoutErr = new PluginWorkerBootTimeoutError(deps.pluginId, deps.bootTimeoutMs)
      deps.setStatus('failed')
      deps.setLastError(timeoutErr.message)
      deps.cleanupOnBootFailure(timeoutErr)
      const w = deps.getWorker()
      deps.setWorker(null)
      if (w) {
        void w
          .terminate()
          .catch(() => undefined)
          .finally(() => {
            deps.setTerminated(true)
            reject(timeoutErr)
          })
      } else {
        reject(timeoutErr)
      }
    }, deps.bootTimeoutMs)
    bootTimer.unref?.()

    channel.port1.on('message', (msg: WorkerToHostMessage) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'boot:ready') {
        deps.setBootMeta(msg.name, Array.isArray(msg.inject) ? msg.inject : undefined)
        settleResolve()
        return
      }
      if (msg.type === 'boot:error') {
        settleReject(deserializeWorkerError(msg.error))
        return
      }
      deps.onWorkerMessage(msg)
    })

    worker.on('error', (error: Error) => {
      if (!settled) {
        settleReject(error)
        return
      }
      deps.onWorkerFault(`worker uncaught error: ${error.message}`, error)
    })

    worker.on('exit', (code: number) => {
      deps.setTerminated(true)
      if (!settled) {
        settleReject(new Error(`plugin "${deps.pluginId}" worker exited during boot with code ${code}`))
        return
      }
      if (deps.getStatus() === 'active') {
        deps.onWorkerFault(`worker exited unexpectedly with code ${code}`)
      }
    })
  })
}

export function handleWorkerIncomingMessage(
  deps: {
    pluginId: string
    rawCtx: Context
    pendingInvocations: Map<string, PendingInvocation>
    pendingPings: Map<number, PendingPing>
    onRpcCall: (msg: Extract<WorkerToHostMessage, { type: 'rpc:call' }>) => Promise<void>
  },
  msg: WorkerToHostMessage,
): void {
  if (msg.type === 'rpc:call') {
    void deps.onRpcCall(msg).catch(() => undefined)
    return
  }
  if (msg.type === 'invoke:response') {
    const pending = deps.pendingInvocations.get(msg.id)
    if (!pending) return
    deps.pendingInvocations.delete(msg.id)
    clearTimeout(pending.timer)
    if (msg.ok) {
      pending.resolve(msg.result)
    } else {
      pending.reject(deserializeWorkerError(msg.error))
    }
    return
  }
  if (msg.type === 'pong') {
    const pending = deps.pendingPings.get(msg.id)
    if (!pending) return
    deps.pendingPings.delete(msg.id)
    clearTimeout(pending.timer)
    pending.resolve(true)
    return
  }
  if (msg.type === 'dispose:done') {
    const pending = deps.pendingInvocations.get(msg.id)
    if (!pending) return
    deps.pendingInvocations.delete(msg.id)
    clearTimeout(pending.timer)
    pending.resolve(undefined)
    return
  }
  if (msg.type === 'log') {
    const logger = deps.rawCtx.logger?.(msg.scope || `store:${deps.pluginId}`)
    const fn = logger?.[msg.level] ?? logger?.info
    if (typeof fn === 'function') {
      try {
        fn.call(logger, msg.args.join(' '))
      } catch {
        /* ignore logger failures */
      }
    }
  }
}

export function closeHostPort(port: MessagePort | null): void {
  if (!port) return
  try {
    port.removeAllListeners()
    port.close()
  } catch {
    /* ignore */
  }
}

export async function runGracefulWorkerShutdown(deps: {
  shutdownGraceMs: number
  pendingInvocations: Map<string, PendingInvocation>
  postToWorker: (msg: HostToWorkerMessage) => void
}): Promise<void> {
  const shutdownId = nextInvocationToken()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      deps.pendingInvocations.delete(shutdownId)
      resolve()
    }, deps.shutdownGraceMs)
    timer.unref?.()
    deps.pendingInvocations.set(shutdownId, {
      resolve: () => resolve(),
      reject: () => resolve(),
      timer,
      operation: 'shutdown',
    })
    try {
      deps.postToWorker({ type: 'shutdown', id: shutdownId })
    } catch {
      clearTimeout(timer)
      deps.pendingInvocations.delete(shutdownId)
      resolve()
    }
  })
}

export function handleWorkerThreadFault(deps: {
  pluginId: string
  rawCtx: Context
  reason: string
  error?: Error
  isFaultHandled: () => boolean
  getStatus: () => PluginWorkerStatus
  markFaulted: (reason: string) => void
  cleanupOnFault: (err: Error) => void
  takeWorker: () => Worker | null
  setTerminated: (terminated: boolean) => void
  onFault?: (reason: string, error?: Error) => void | Promise<void>
}): void {
  if (deps.isFaultHandled() || deps.getStatus() === 'disposed') return
  deps.markFaulted(deps.reason)
  deps.cleanupOnFault(deps.error ?? new Error(deps.reason))

  const w = deps.takeWorker()
  if (w) {
    void w
      .terminate()
      .catch(() => undefined)
      .finally(() => {
        deps.setTerminated(true)
      })
  }

  try {
    deps.rawCtx.logger?.('plugin-worker')?.warn?.(`[${deps.pluginId}] ${deps.reason}`)
  } catch {
    /* ignore */
  }
  if (deps.onFault) {
    void Promise.resolve(deps.onFault(deps.reason, deps.error)).catch(() => undefined)
  }
}

export async function disposeWorkerThread(deps: {
  pluginId: string
  shutdownGraceMs: number
  pendingInvocations: Map<string, PendingInvocation>
  getStatus: () => PluginWorkerStatus
  setDisposedIfNotFailed: () => void
  hasHostPort: () => boolean
  hasWorker: () => boolean
  cleanupBeforeShutdown: (err: Error) => void
  postToWorker: (msg: HostToWorkerMessage) => void
  closePort: () => void
  takeWorker: () => Worker | null
  setTerminated: (terminated: boolean) => void
}): Promise<void> {
  const wasActive = deps.getStatus() === 'active'
  deps.setDisposedIfNotFailed()
  deps.cleanupBeforeShutdown(new Error(`plugin "${deps.pluginId}" worker disposed`))

  // Give the worker a short grace period to run ctx.effect cleanup callbacks before terminating.
  if (wasActive && deps.hasHostPort() && deps.hasWorker()) {
    await runGracefulWorkerShutdown({
      shutdownGraceMs: deps.shutdownGraceMs,
      pendingInvocations: deps.pendingInvocations,
      postToWorker: deps.postToWorker,
    })
  }

  deps.closePort()

  const w = deps.takeWorker()
  if (w) {
    try {
      await w.terminate()
    } catch {
      /* ignore */
    } finally {
      deps.setTerminated(true)
    }
  }
}
