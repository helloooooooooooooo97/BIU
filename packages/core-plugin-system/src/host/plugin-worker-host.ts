import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MessagePort, ResourceLimits, Worker } from 'node:worker_threads'
import type { Context, Plugin } from 'cordis'
import { createRestrictedStoreContext } from '@biu/host-hub'
import type { RouteContext } from '@biu/types/http'
import type { HostToWorkerMessage, WorkerToHostMessage } from './plugin-worker-runner.ts'
import {
  DEFAULT_LIVENESS_PING_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  MAX_PENDING_INVOCATIONS,
  MAX_TRACKED_HANDLERS,
  resolveWorkerBootTimeoutMs,
  resolveWorkerResourceLimits,
  resolveWorkerRpcTimeoutMs,
  type DisposerFn,
  type InvocationScopeRunner,
  type PendingInvocation,
  type PendingPing,
  type PluginWorkerHostOptions,
  type PluginWorkerStatus,
} from './plugin-worker/config.ts'
import {
  invokeWorkerRoute,
  invokeWorkerTool,
  rejectAllWorkerInvocations,
  resolveAllWorkerPingsFalse,
  type WorkerInvocationDeps,
} from './plugin-worker/invocations.ts'
import {
  bootWorkerThread,
  closeHostPort,
  disposeWorkerThread,
  handleWorkerIncomingMessage,
  handleWorkerThreadFault,
} from './plugin-worker/lifecycle.ts'
import {
  disposeTrackedHostResources,
  handleWorkerRpcCall,
  type WorkerRpcDispatchDeps,
} from './plugin-worker/rpc-dispatch.ts'

export {
  DEFAULT_WORKER_BOOT_TIMEOUT_MS,
  DEFAULT_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_WORKER_RPC_TIMEOUT_MS,
  PLUGIN_WORKER_SERVICE_METHODS,
  PluginWorkerBootTimeoutError,
  PluginWorkerRpcTimeoutError,
  SAFE_WORKER_ENV_KEYS,
  buildScrubbedWorkerEnv,
  parsePluginIsolationSetting,
  resolvePluginIsolationMode,
  resolveWorkerBootTimeoutMs,
  resolveWorkerResourceLimits,
  resolveWorkerRpcTimeoutMs,
  type PluginIsolationMode,
  type PluginWorkerHostOptions,
  type PluginWorkerStatus,
  type ResolvedPluginIsolationMode,
} from './plugin-worker/config.ts'

const HOST_DIR =
  typeof import.meta.dirname === 'string' && import.meta.dirname
    ? import.meta.dirname
    : dirname(fileURLToPath(import.meta.url))

export class PluginWorkerHost {
  readonly pluginId: string
  readonly hostFile: string
  readonly installDir: string
  readonly resourceLimits: ResourceLimits
  readonly bootTimeoutMs: number
  readonly rpcTimeoutMs: number
  private readonly shutdownGraceMs: number
  private readonly livenessPingMs: number
  private readonly maxTrackedHandlers: number
  private readonly maxPendingInvocations: number
  private readonly config: unknown
  private readonly onFault?: (reason: string, error?: Error) => void | Promise<void>
  private readonly restrictedCtx: Context
  private readonly rawCtx: Context

  private worker: Worker | null = null
  private hostPort: MessagePort | null = null
  private _status: PluginWorkerStatus = 'idle'
  private _lastError: string | null = null
  private _terminated = false
  private _pluginName: string
  private _declaredInject: string[] = []

  private nextPingId = 1
  private pendingInvocations = new Map<string, PendingInvocation>()
  private activeInvocationScopes = new Map<string, InvocationScopeRunner>()
  private pendingPings = new Map<number, PendingPing>()
  private routeDisposers = new Map<number, DisposerFn>()
  private toolDisposers = new Map<number, DisposerFn>()
  private annotateDisposers = new Map<number, DisposerFn>()
  private miscDisposers: DisposerFn[] = []

  private bootPromise: Promise<void> | null = null
  private disposePromise: Promise<void> | null = null
  private faultHandled = false

  constructor(ctx: Context, opts: PluginWorkerHostOptions) {
    this.rawCtx = ctx
    this.pluginId = opts.pluginId
    this._pluginName = opts.pluginId
    this.hostFile = opts.hostFile
    this.installDir = opts.installDir ?? dirname(opts.hostFile)
    this.config = opts.config
    this.resourceLimits = resolveWorkerResourceLimits(process.env, opts.resourceLimits)
    this.bootTimeoutMs = resolveWorkerBootTimeoutMs(process.env, opts.bootTimeoutMs)
    this.rpcTimeoutMs = resolveWorkerRpcTimeoutMs(process.env, opts.rpcTimeoutMs)
    this.shutdownGraceMs = opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
    this.livenessPingMs = opts.livenessPingMs ?? DEFAULT_LIVENESS_PING_MS
    this.maxTrackedHandlers =
      typeof opts.maxTrackedHandlers === 'number' && opts.maxTrackedHandlers > 0
        ? Math.floor(opts.maxTrackedHandlers)
        : MAX_TRACKED_HANDLERS
    this.maxPendingInvocations =
      typeof opts.maxPendingInvocations === 'number' && opts.maxPendingInvocations > 0
        ? Math.floor(opts.maxPendingInvocations)
        : MAX_PENDING_INVOCATIONS
    this.onFault = opts.onFault
    this.restrictedCtx = createRestrictedStoreContext(ctx, opts.pluginId)
  }

  get status(): PluginWorkerStatus { return this._status }
  get lastError(): string | null { return this._lastError }
  get terminated(): boolean { return this._terminated }
  get pluginName(): string { return this._pluginName }
  get declaredInject(): readonly string[] { return this._declaredInject }
  get threadId(): number | null { return this.worker ? this.worker.threadId : null }

  private createInvocationDeps(): WorkerInvocationDeps {
    return {
      pluginId: this.pluginId,
      rpcTimeoutMs: this.rpcTimeoutMs,
      livenessPingMs: this.livenessPingMs,
      maxPendingInvocations: this.maxPendingInvocations,
      pendingInvocations: this.pendingInvocations,
      activeInvocationScopes: this.activeInvocationScopes,
      pendingPings: this.pendingPings,
      getStatus: () => this._status,
      hasHostPort: () => Boolean(this.hostPort),
      nextPingId: () => this.nextPingId++,
      postToWorker: (msg) => this.postToWorker(msg),
      onUnresponsiveFault: (op) => this.handleWorkerFault(`worker unresponsive after RPC timeout (${op})`),
    }
  }

  private createRpcDispatchDeps(): WorkerRpcDispatchDeps {
    const invocationDeps = this.createInvocationDeps()
    return {
      pluginId: this.pluginId,
      restrictedCtx: this.restrictedCtx,
      maxTrackedHandlers: this.maxTrackedHandlers,
      routeDisposers: this.routeDisposers,
      toolDisposers: this.toolDisposers,
      annotateDisposers: this.annotateDisposers,
      miscDisposers: this.miscDisposers,
      activeInvocationScopes: this.activeInvocationScopes,
      hasHostPort: () => Boolean(this.hostPort),
      postToWorker: (msg) => this.postToWorker(msg),
      invokeWorkerRoute: (handlerId: number, route: RouteContext) =>
        invokeWorkerRoute(invocationDeps, handlerId, route),
      invokeWorkerTool: (handlerId: number, args: Record<string, unknown>, signal?: AbortSignal) =>
        invokeWorkerTool(invocationDeps, handlerId, args, signal),
    }
  }

  boot(): Promise<void> {
    if (this.bootPromise) return this.bootPromise
    this._status = 'booting'
    this._lastError = null
    this.faultHandled = false

    this.bootPromise = bootWorkerThread({
      pluginId: this.pluginId,
      hostFile: this.hostFile,
      installDir: this.installDir,
      config: this.config,
      rpcTimeoutMs: this.rpcTimeoutMs,
      bootTimeoutMs: this.bootTimeoutMs,
      resourceLimits: this.resourceLimits,
      hostDir: HOST_DIR,
      setHostPort: (port) => { this.hostPort = port },
      setWorker: (worker) => { this.worker = worker },
      getWorker: () => this.worker,
      getStatus: () => this._status,
      setStatus: (status) => { this._status = status },
      setLastError: (message) => { this._lastError = message },
      setTerminated: (terminated) => { this._terminated = terminated },
      setBootMeta: (name, inject) => {
        if (name) this._pluginName = name
        if (inject) this._declaredInject = inject
      },
      cleanupOnBootFailure: (err) => {
        this.disposeHostResources()
        rejectAllWorkerInvocations(this.pendingInvocations, err)
        this.closePort()
      },
      onWorkerMessage: (msg) => this.handleWorkerMessage(msg),
      onWorkerFault: (reason, error) => this.handleWorkerFault(reason, error),
    })

    return this.bootPromise
  }

  private postToWorker(msg: HostToWorkerMessage): void {
    if (!this.hostPort) {
      throw new Error(`plugin "${this.pluginId}" worker channel is closed`)
    }
    this.hostPort.postMessage(msg)
  }

  private handleWorkerMessage(msg: WorkerToHostMessage): void {
    handleWorkerIncomingMessage(
      {
        pluginId: this.pluginId,
        rawCtx: this.rawCtx,
        pendingInvocations: this.pendingInvocations,
        pendingPings: this.pendingPings,
        onRpcCall: (rpcMsg) => this.handleRpcCall(rpcMsg),
      },
      msg,
    )
  }

  private async handleRpcCall(
    msg: Extract<WorkerToHostMessage, { type: 'rpc:call' }>,
  ): Promise<void> {
    await handleWorkerRpcCall(this.createRpcDispatchDeps(), msg)
  }

  private handleWorkerFault(reason: string, error?: Error): void {
    handleWorkerThreadFault({
      pluginId: this.pluginId,
      rawCtx: this.rawCtx,
      reason,
      error,
      isFaultHandled: () => this.faultHandled,
      getStatus: () => this._status,
      markFaulted: (r) => {
        this.faultHandled = true
        this._status = 'failed'
        this._lastError = r
      },
      cleanupOnFault: (err) => {
        this.disposeHostResources()
        rejectAllWorkerInvocations(this.pendingInvocations, err)
        resolveAllWorkerPingsFalse(this.pendingPings)
        this.closePort()
      },
      takeWorker: () => {
        const w = this.worker
        this.worker = null
        return w
      },
      setTerminated: (terminated) => { this._terminated = terminated },
      onFault: this.onFault,
    })
  }

  private disposeHostResources(): void {
    disposeTrackedHostResources({
      routeDisposers: this.routeDisposers,
      toolDisposers: this.toolDisposers,
      annotateDisposers: this.annotateDisposers,
      miscDisposers: this.miscDisposers,
      activeInvocationScopes: this.activeInvocationScopes,
    })
  }

  private closePort(): void {
    const port = this.hostPort
    this.hostPort = null
    closeHostPort(port)
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposePromise = disposeWorkerThread({
      pluginId: this.pluginId,
      shutdownGraceMs: this.shutdownGraceMs,
      pendingInvocations: this.pendingInvocations,
      getStatus: () => this._status,
      setDisposedIfNotFailed: () => {
        if (this._status !== 'failed') this._status = 'disposed'
      },
      hasHostPort: () => Boolean(this.hostPort),
      hasWorker: () => Boolean(this.worker),
      cleanupBeforeShutdown: (err) => {
        this.disposeHostResources()
        rejectAllWorkerInvocations(this.pendingInvocations, err)
        resolveAllWorkerPingsFalse(this.pendingPings)
      },
      postToWorker: (msg) => this.postToWorker(msg),
      closePort: () => this.closePort(),
      takeWorker: () => {
        const w = this.worker
        this.worker = null
        return w
      },
      setTerminated: (terminated) => { this._terminated = terminated },
    })
    return this.disposePromise
  }
}

export interface CreateWorkerBackedPluginOptions extends PluginWorkerHostOptions {
  onHostCreated?: (host: PluginWorkerHost) => void
  onHostDisposed?: (host: PluginWorkerHost) => void
}

/**
 * Creates a Cordis-compatible Plugin whose `host.js` runs inside a dedicated
 * V8 Worker Thread (`PluginWorkerHost`). Disposing the Cordis fiber cleanly
 * unregisters all routes/tools and awaits `worker.terminate()`.
 */
export function createWorkerBackedPlugin(opts: CreateWorkerBackedPluginOptions): Plugin {
  const plugin: Plugin & { name: string } = {
    name: `store:${opts.pluginId}`,
    async apply(ctx: Context, config: unknown) {
      const host = new PluginWorkerHost(ctx, {
        ...opts,
        config: config !== undefined ? config : opts.config,
      })
      opts.onHostCreated?.(host)
      ctx.effect(
        () => () =>
          host.dispose().finally(() => {
            opts.onHostDisposed?.(host)
          }),
        `plugin-worker:${opts.pluginId}`,
      )
      await host.boot()
    },
  }
  return plugin
}
