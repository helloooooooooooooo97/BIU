import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MessageChannel,
  Worker,
  type MessagePort,
  type ResourceLimits,
} from 'node:worker_threads'
import type { Context, Plugin } from 'cordis'
import {
  STORE_ALLOWED_SERVICES,
  STORE_BLOCKED_BROADCAST_TYPES,
  STORE_RESERVED_ROUTE_PREFIXES,
  StoreCapabilityError,
  assertStoreBroadcastAllowed,
  assertStoreRouteAllowed,
  assertStoreServicesAllowed,
  createRestrictedStoreContext,
} from '@biu/host-hub'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { Method, RouteContext, RouteOptions } from '@biu/types/http'
import type {
  HostToWorkerMessage,
  SerializedHttpRequest,
  SerializedHttpResponse,
  SerializedWorkerError,
  WorkerBootData,
  WorkerToHostMessage,
} from './plugin-worker-runner.ts'

export type PluginIsolationMode = 'worker' | 'in-process' | 'auto'
export type ResolvedPluginIsolationMode = 'worker' | 'in-process'
export type PluginWorkerStatus = 'idle' | 'booting' | 'active' | 'failed' | 'disposed'

export const DEFAULT_WORKER_MAX_OLD_GEN_MB = 128
export const DEFAULT_WORKER_MAX_YOUNG_GEN_MB = 32
export const DEFAULT_WORKER_BOOT_TIMEOUT_MS = 10_000
export const DEFAULT_WORKER_RPC_TIMEOUT_MS = 15_000
const DEFAULT_SHUTDOWN_GRACE_MS = 400
const DEFAULT_LIVENESS_PING_MS = 250
const MAX_TRACKED_HANDLERS = 1024
const MAX_PENDING_INVOCATIONS = 2048
const MAX_PENDING_PINGS = 256

/**
 * Minimal allowlist of non-secret environment variables forwarded into plugin workers.
 * Host secrets (OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY,
 * BIU_SUPER_ADMIN_PASSWORD, BIU_METRICS_TOKEN, BIU_REDIS_URL, BIU_DATABASE_URL,
 * BIU_S3_SECRET_ACCESS_KEY, etc.) are NEVER forwarded.
 */
export const SAFE_WORKER_ENV_KEYS = [
  'NODE_ENV',
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM',
  'COLORTERM',
  'FORCE_COLOR',
  'NO_COLOR',
] as const

/** Headers stripped before passing incoming HTTP requests into isolated plugin workers. */
const STRIPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
])

/** Explicit per-service RPC method whitelist (strictly scoped to STORE_ALLOWED_SERVICES). */
export const PLUGIN_WORKER_SERVICE_METHODS: Readonly<Record<string, ReadonlySet<string>>> = {
  http: new Set(['route', 'unroute', 'broadcast', 'broadcastWorkspace']),
  tools: new Set(['register', 'unregister', 'annotate', 'unannotate', 'schemas', 'list', 'originOf']),
  database: new Set([
    'collectionsList',
    'stat',
    'attributeGroups',
    'list',
    'collectTag',
    'read',
    'previewStatus',
    'resolveViewFilter',
    'batchUpdate',
    'update',
    'patchTagSandbox',
    'create',
    'duplicate',
    'remove',
    'restore',
    'listTrash',
    'action',
    'content',
    'writeContent',
    'listContentBlocks',
    'mutateContentBlock',
    'listPageRevisions',
    'getPageRevision',
    'restorePageRevision',
    'contentTitle',
    'editContent',
    'editAsset',
    'editDoc',
  ]),
  notices: new Set(['push', 'markSourceRead', 'markAllRead', 'clear']),
  // Safe read-only chat methods only (never expose resolveLlm / API keys).
  chat: new Set(['publicView', 'resolveEffective', 'contextWindowFor']),
  sandbox: new Set(['wrap']),
  contentTurns: new Set([
    'recordEdit',
    'recordCreate',
    'recordUpdate',
    'recordDelete',
    'summaries',
    'snapshot',
  ]),
}

export class PluginWorkerBootTimeoutError extends Error {
  readonly pluginId: string
  readonly timeoutMs: number

  constructor(pluginId: string, timeoutMs: number) {
    super(`plugin "${pluginId}" worker boot timed out after ${timeoutMs}ms`)
    this.name = 'PluginWorkerBootTimeoutError'
    this.pluginId = pluginId
    this.timeoutMs = timeoutMs
  }
}

export class PluginWorkerRpcTimeoutError extends Error {
  readonly pluginId: string
  readonly operation: string
  readonly timeoutMs: number

  constructor(pluginId: string, operation: string, timeoutMs: number) {
    super(`plugin "${pluginId}" worker RPC "${operation}" timed out after ${timeoutMs}ms`)
    this.name = 'PluginWorkerRpcTimeoutError'
    this.pluginId = pluginId
    this.operation = operation
    this.timeoutMs = timeoutMs
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.max(min, Math.min(max, Math.floor(parsed)))
}

export function parsePluginIsolationSetting(raw = process.env.BIU_PLUGIN_ISOLATION): PluginIsolationMode {
  const norm = String(raw ?? '').trim().toLowerCase()
  if (norm === 'worker') return 'worker'
  if (norm === 'in-process' || norm === 'inprocess') return 'in-process'
  return 'auto'
}

export function resolvePluginIsolationMode(opts?: {
  isBuiltin?: boolean
  env?: NodeJS.ProcessEnv
}): ResolvedPluginIsolationMode {
  if (opts?.isBuiltin) return 'in-process'
  const env = opts?.env ?? process.env
  const setting = parsePluginIsolationSetting(env.BIU_PLUGIN_ISOLATION)
  if (setting === 'worker') return 'worker'
  if (setting === 'in-process') return 'in-process'
  if (env.VITEST) return 'in-process'
  const policy = getRuntimePolicy()
  if (policy.authzMode === 'rbac' || getRuntimeCapabilities().isCloudMode) {
    return 'worker'
  }
  return 'in-process'
}

export function resolveWorkerResourceLimits(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: Partial<ResourceLimits>,
): ResourceLimits {
  const maxOldGenerationSizeMb =
    overrides?.maxOldGenerationSizeMb ??
    parsePositiveInt(env.BIU_PLUGIN_WORKER_MAX_HEAP_MB, DEFAULT_WORKER_MAX_OLD_GEN_MB, 16, 4096)
  const maxYoungGenerationSizeMb =
    overrides?.maxYoungGenerationSizeMb ?? DEFAULT_WORKER_MAX_YOUNG_GEN_MB
  return {
    ...overrides,
    maxOldGenerationSizeMb,
    maxYoungGenerationSizeMb,
  }
}

export function resolveWorkerBootTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  override?: number,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  return parsePositiveInt(env.BIU_PLUGIN_BOOT_TIMEOUT_MS, DEFAULT_WORKER_BOOT_TIMEOUT_MS, 50, 300_000)
}

export function resolveWorkerRpcTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  override?: number,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  return parsePositiveInt(env.BIU_PLUGIN_RPC_TIMEOUT_MS, DEFAULT_WORKER_RPC_TIMEOUT_MS, 50, 300_000)
}

export function buildScrubbedWorkerEnv(
  pluginId: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const key of SAFE_WORKER_ENV_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string') clean[key] = val
  }
  clean.BIU_PLUGIN_ID = pluginId
  clean.BIU_PLUGIN_ISOLATED = '1'
  return clean
}

function serializeHostError(error: unknown): SerializedWorkerError {
  if (error instanceof StoreCapabilityError) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      pluginId: error.pluginId,
      capability: error.capability,
    }
  }
  if (error instanceof Error) {
    const rec = error as Error & { code?: unknown }
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      stack: error.stack,
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

function deserializeWorkerError(err: SerializedWorkerError): Error {
  if (err.name === 'StoreCapabilityError' && err.pluginId && err.capability) {
    const out = new StoreCapabilityError(err.pluginId, err.capability, err.message)
    out.message = err.message
    if (err.stack) out.stack = err.stack
    return out
  }
  const out = new Error(err.message)
  out.name = err.name || 'Error'
  if (err.stack) out.stack = err.stack
  if (err.code) (out as Error & { code?: string }).code = err.code
  return out
}

function resolveRunnerPath(): string {
  const baseDir =
    typeof import.meta.dirname === 'string' && import.meta.dirname
      ? import.meta.dirname
      : dirname(fileURLToPath(import.meta.url))
  const tsPath = join(baseDir, 'plugin-worker-runner.ts')
  if (existsSync(tsPath)) return tsPath
  const jsPath = join(baseDir, 'plugin-worker-runner.js')
  if (existsSync(jsPath)) return jsPath
  throw new Error(`plugin worker runner not found in ${baseDir}`)
}

function sanitizeIncomingHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {}
  if (!headers) return out
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase()
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue
    out[lower] = v
  }
  return out
}

export interface PluginWorkerHostOptions {
  pluginId: string
  hostFile: string
  installDir?: string
  config?: unknown
  bootTimeoutMs?: number
  rpcTimeoutMs?: number
  shutdownGraceMs?: number
  livenessPingMs?: number
  maxTrackedHandlers?: number
  maxPendingInvocations?: number
  resourceLimits?: Partial<ResourceLimits>
  onFault?: (reason: string, error?: Error) => void | Promise<void>
}

interface PendingInvocation {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  operation: string
}

interface PendingPing {
  resolve: (alive: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

type DisposerFn = () => void | Promise<void>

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
  private activeInvocationScopes = new Map<string, <T>(fn: () => T) => T>()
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

  private nextInvocationToken(): string {
    return randomBytes(16).toString('hex')
  }

  get status(): PluginWorkerStatus {
    return this._status
  }

  get lastError(): string | null {
    return this._lastError
  }

  get terminated(): boolean {
    return this._terminated
  }

  get pluginName(): string {
    return this._pluginName
  }

  get declaredInject(): readonly string[] {
    return this._declaredInject
  }

  get threadId(): number | null {
    return this.worker ? this.worker.threadId : null
  }

  boot(): Promise<void> {
    if (this.bootPromise) return this.bootPromise
    this._status = 'booting'
    this._lastError = null
    this.faultHandled = false

    this.bootPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const settleResolve = () => {
        if (settled) return
        settled = true
        clearTimeout(bootTimer)
        this._status = 'active'
        resolve()
      }
      const settleReject = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(bootTimer)
        this._status = 'failed'
        this._lastError = err.message
        this.disposeHostResources()
        this.rejectAllInvocations(err)
        this.closePort()
        const workerToStop = this.worker
        this.worker = null
        if (workerToStop) {
          void workerToStop
            .terminate()
            .catch(() => undefined)
            .finally(() => {
              this._terminated = true
              reject(err)
            })
        } else {
          reject(err)
        }
      }

      const runnerPath = resolveRunnerPath()
      const channel = new MessageChannel()
      this.hostPort = channel.port1
      const workerPort = channel.port2

      const serviceMethods: Record<string, string[]> = {}
      for (const [svc, methods] of Object.entries(PLUGIN_WORKER_SERVICE_METHODS)) {
        serviceMethods[svc] = [...methods]
      }

      const bootData: WorkerBootData = {
        pluginId: this.pluginId,
        hostFile: this.hostFile,
        installDir: this.installDir,
        config: this.config,
        rpcTimeoutMs: this.rpcTimeoutMs,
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
          env: buildScrubbedWorkerEnv(this.pluginId),
          resourceLimits: this.resourceLimits,
          execArgv,
        })
      } catch (error) {
        channel.port1.close()
        channel.port2.close()
        settleReject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      this.worker = worker

      const bootTimer = setTimeout(() => {
        if (settled) return
        settled = true
        const timeoutErr = new PluginWorkerBootTimeoutError(this.pluginId, this.bootTimeoutMs)
        this._status = 'failed'
        this._lastError = timeoutErr.message
        this.disposeHostResources()
        this.rejectAllInvocations(timeoutErr)
        this.closePort()
        const w = this.worker
        this.worker = null
        if (w) {
          void w
            .terminate()
            .catch(() => undefined)
            .finally(() => {
              this._terminated = true
              reject(timeoutErr)
            })
        } else {
          reject(timeoutErr)
        }
      }, this.bootTimeoutMs)
      bootTimer.unref?.()

      this.hostPort.on('message', (msg: WorkerToHostMessage) => {
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'boot:ready') {
          if (msg.name) this._pluginName = msg.name
          if (Array.isArray(msg.inject)) this._declaredInject = msg.inject
          settleResolve()
          return
        }
        if (msg.type === 'boot:error') {
          settleReject(deserializeWorkerError(msg.error))
          return
        }
        this.handleWorkerMessage(msg)
      })

      worker.on('error', (error: Error) => {
        if (!settled) {
          settleReject(error)
          return
        }
        this.handleWorkerFault(`worker uncaught error: ${error.message}`, error)
      })

      worker.on('exit', (code: number) => {
        this._terminated = true
        if (!settled) {
          settleReject(new Error(`plugin "${this.pluginId}" worker exited during boot with code ${code}`))
          return
        }
        if (this._status === 'active') {
          this.handleWorkerFault(`worker exited unexpectedly with code ${code}`)
        }
      })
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
    if (msg.type === 'rpc:call') {
      void this.handleRpcCall(msg)
      return
    }
    if (msg.type === 'invoke:response') {
      const pending = this.pendingInvocations.get(msg.id)
      if (!pending) return
      this.pendingInvocations.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.ok) {
        pending.resolve(msg.result)
      } else {
        pending.reject(deserializeWorkerError(msg.error))
      }
      return
    }
    if (msg.type === 'pong') {
      const pending = this.pendingPings.get(msg.id)
      if (!pending) return
      this.pendingPings.delete(msg.id)
      clearTimeout(pending.timer)
      pending.resolve(true)
      return
    }
    if (msg.type === 'dispose:done') {
      const pending = this.pendingInvocations.get(msg.id)
      if (!pending) return
      this.pendingInvocations.delete(msg.id)
      clearTimeout(pending.timer)
      pending.resolve(undefined)
      return
    }
    if (msg.type === 'log') {
      const logger = this.rawCtx.logger?.(msg.scope || `store:${this.pluginId}`)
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

  private async handleRpcCall(
    msg: Extract<WorkerToHostMessage, { type: 'rpc:call' }>,
  ): Promise<void> {
    let runScoped: (<T>(fn: () => T) => T) | undefined
    if (msg.invocationId !== undefined) {
      runScoped =
        typeof msg.invocationId === 'string' && msg.invocationId.length > 0
          ? this.activeInvocationScopes.get(msg.invocationId)
          : undefined
      if (!runScoped) {
        if (this.hostPort) {
          this.postToWorker({
            type: 'rpc:response',
            id: msg.id,
            ok: false,
            error: serializeHostError(
              new StoreCapabilityError(
                this.pluginId,
                'rpc:invocation',
                'invalid or expired invocation token',
              ),
            ),
          })
        }
        return
      }
    }

    const exec = async () => this.dispatchAllowedRpc(msg.service, msg.method, msg.args)

    try {
      const result = runScoped ? await runScoped(exec) : await exec()
      if (this.hostPort) {
        this.postToWorker({ type: 'rpc:response', id: msg.id, ok: true, result })
      }
    } catch (error) {
      if (this.hostPort) {
        this.postToWorker({
          type: 'rpc:response',
          id: msg.id,
          ok: false,
          error: serializeHostError(error),
        })
      }
    }
  }

  private async dispatchAllowedRpc(service: string, method: string, args: unknown[]): Promise<unknown> {
    assertStoreServicesAllowed(this.pluginId, [service])
    const allowedMethods = PLUGIN_WORKER_SERVICE_METHODS[service]
    if (!allowedMethods || !allowedMethods.has(method)) {
      throw new StoreCapabilityError(
        this.pluginId,
        `${service}.${method}`,
        `method "${service}.${method}" is not permitted for isolated store plugins`,
      )
    }

    if (service === 'http') {
      return this.dispatchHttpRpc(method, args)
    }
    if (service === 'tools') {
      return this.dispatchToolsRpc(method, args)
    }

    const svc = this.restrictedCtx.get(service as never) as Record<string, unknown> | undefined
    if (!svc) {
      throw new Error(`service "${service}" is not available`)
    }
    const fn = svc[method]
    if (typeof fn !== 'function') {
      throw new Error(`service "${service}" does not expose method "${method}"`)
    }
    return await (fn as (...a: unknown[]) => unknown).apply(svc, args)
  }

  private dispatchHttpRpc(method: string, args: unknown[]): unknown {
    const http = this.restrictedCtx.get('http') as
      | {
          route: (m: Method, pattern: string, handler: (ctx: RouteContext) => Promise<void>, opts?: RouteOptions) => DisposerFn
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
      assertStoreRouteAllowed(this.pluginId, rawPattern)
      const handlerId = Number(rawHandlerId)
      if (!this.routeDisposers.has(handlerId) && this.routeDisposers.size >= this.maxTrackedHandlers) {
        throw new StoreCapabilityError(
          this.pluginId,
          'http.route:limit',
          `route handler limit exceeded (max ${this.maxTrackedHandlers})`,
        )
      }
      const disposer = http.route(
        rawMethod,
        rawPattern,
        async (route: RouteContext) => {
          await this.invokeWorkerRoute(handlerId, route)
        },
        rawOpts ?? undefined,
      )
      if (typeof disposer === 'function') {
        const prev = this.routeDisposers.get(handlerId)
        if (prev) {
          try {
            prev()
          } catch {
            /* ignore */
          }
        }
        this.routeDisposers.set(handlerId, disposer)
      }
      return { ok: true, handlerId }
    }

    if (method === 'unroute') {
      const handlerId = Number(args[0])
      const disposer = this.routeDisposers.get(handlerId)
      if (disposer) {
        this.routeDisposers.delete(handlerId)
        disposer()
      }
      return { ok: true }
    }

    if (method === 'broadcast') {
      const [type, payload, workspaceId, accountId] = args as [string, unknown, string?, string?]
      assertStoreBroadcastAllowed(this.pluginId, type)
      http.broadcast?.(type, payload, workspaceId, accountId)
      return { ok: true }
    }

    if (method === 'broadcastWorkspace') {
      const [workspaceId, type, payload] = args as [string, string, unknown]
      assertStoreBroadcastAllowed(this.pluginId, type)
      if (typeof http.broadcastWorkspace === 'function') {
        http.broadcastWorkspace(workspaceId, type, payload)
      } else {
        http.broadcast?.(type, payload, workspaceId, '')
      }
      return { ok: true }
    }

    throw new StoreCapabilityError(this.pluginId, `http.${method}`, 'unsupported http RPC method')
  }

  private dispatchToolsRpc(method: string, args: unknown[]): unknown {
    const tools = this.restrictedCtx.get('tools') as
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
      if (!this.toolDisposers.has(handlerId) && this.toolDisposers.size >= this.maxTrackedHandlers) {
        throw new StoreCapabilityError(
          this.pluginId,
          'tools.register:limit',
          `tool handler limit exceeded (max ${this.maxTrackedHandlers})`,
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
          this.invokeWorkerTool(handlerId, toolArgs, signal),
      })
      if (typeof disposer === 'function') {
        const prev = this.toolDisposers.get(handlerId)
        if (prev) {
          try {
            prev()
          } catch {
            /* ignore */
          }
        }
        this.toolDisposers.set(handlerId, disposer)
      }
      return { ok: true, handlerId }
    }

    if (method === 'unregister') {
      const handlerId = Number(args[0])
      const disposer = this.toolDisposers.get(handlerId)
      if (disposer) {
        this.toolDisposers.delete(handlerId)
        disposer()
      }
      return { ok: true }
    }

    if (method === 'annotate') {
      const [name, note, rawHandlerId] = args as [string, string, number?]
      const hasHandlerId = rawHandlerId !== undefined && Number.isFinite(Number(rawHandlerId))
      const handlerId = hasHandlerId ? Number(rawHandlerId) : -1
      const trackedCount = this.annotateDisposers.size + this.miscDisposers.length
      if (!(hasHandlerId && this.annotateDisposers.has(handlerId)) && trackedCount >= this.maxTrackedHandlers) {
        throw new StoreCapabilityError(
          this.pluginId,
          'tools.annotate:limit',
          `tool annotation limit exceeded (max ${this.maxTrackedHandlers})`,
        )
      }
      const disposer = tools.annotate?.(name, note)
      if (typeof disposer === 'function') {
        if (hasHandlerId) {
          const prev = this.annotateDisposers.get(handlerId)
          if (prev) {
            try {
              prev()
            } catch {
              /* ignore */
            }
          }
          this.annotateDisposers.set(handlerId, disposer)
        } else {
          this.miscDisposers.push(disposer)
        }
      }
      return { ok: true, ...(hasHandlerId ? { handlerId } : {}) }
    }

    if (method === 'unannotate') {
      const handlerId = Number(args[0])
      const disposer = this.annotateDisposers.get(handlerId)
      if (disposer) {
        this.annotateDisposers.delete(handlerId)
        disposer()
      }
      return { ok: true }
    }

    if (method === 'schemas') return tools.schemas?.() ?? []
    if (method === 'list') return tools.names?.() ?? tools.list?.() ?? []
    if (method === 'originOf') return tools.originOf?.(String(args[0] ?? ''))

    throw new StoreCapabilityError(this.pluginId, `tools.${method}`, 'unsupported tools RPC method')
  }

  private async invokeWorkerRoute(handlerId: number, route: RouteContext): Promise<void> {
    if (this._status !== 'active' || !this.hostPort) {
      route.send(503, { error: `plugin "${this.pluginId}" is unavailable` })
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
      this.pendingInvocations.size >= this.maxPendingInvocations ||
      this.activeInvocationScopes.size >= this.maxPendingInvocations
    ) {
      route.send(503, { error: `plugin "${this.pluginId}" invocation queue is full` })
      return
    }
    const invokeId = this.nextInvocationToken()
    this.activeInvocationScopes.set(invokeId, AsyncLocalStorage.snapshot())
    try {
      const res = (await this.sendInvocation(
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
      this.activeInvocationScopes.delete(invokeId)
    }
  }

  private async invokeWorkerTool(
    handlerId: number,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this._status !== 'active' || !this.hostPort) {
      throw new Error(`plugin "${this.pluginId}" is unavailable`)
    }
    if (
      this.pendingInvocations.size >= this.maxPendingInvocations ||
      this.activeInvocationScopes.size >= this.maxPendingInvocations
    ) {
      throw new Error(`plugin "${this.pluginId}" invocation queue is full (max ${this.maxPendingInvocations})`)
    }
    const invokeId = this.nextInvocationToken()
    this.activeInvocationScopes.set(invokeId, AsyncLocalStorage.snapshot())
    const onAbort = () => {
      if (this.hostPort) {
        try {
          this.postToWorker({ type: 'invoke:tool-abort', id: invokeId })
        } catch {
          /* ignore */
        }
      }
    }
    if (signal?.aborted) {
      this.activeInvocationScopes.delete(invokeId)
      throw new Error('aborted')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await this.sendInvocation(
        invokeId,
        `tools.execute#${handlerId}`,
        { type: 'invoke:tool', id: invokeId, handlerId, args: args ?? {} },
      )
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.activeInvocationScopes.delete(invokeId)
    }
  }

  private sendInvocation(
    id: string,
    operation: string,
    message: HostToWorkerMessage,
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<unknown> {
    if (this.pendingInvocations.size >= this.maxPendingInvocations) {
      return Promise.reject(
        new Error(`plugin "${this.pluginId}" invocation queue is full (max ${this.maxPendingInvocations})`),
      )
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInvocations.delete(id)
        const err = new PluginWorkerRpcTimeoutError(this.pluginId, operation, timeoutMs)
        reject(err)
        // Probe event-loop liveness: if worker is frozen (e.g. while(true){}), terminate it cleanly.
        void this.probeLivenessOrFault(operation)
      }, timeoutMs)
      timer.unref?.()
      this.pendingInvocations.set(id, { resolve, reject, timer, operation })
      try {
        this.postToWorker(message)
      } catch (error) {
        this.pendingInvocations.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async probeLivenessOrFault(operation: string): Promise<void> {
    if (this._status !== 'active' || !this.hostPort) return
    if (this.pendingPings.size >= MAX_PENDING_PINGS) return
    const pingId = this.nextPingId++
    const alive = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(pingId)
        resolve(false)
      }, this.livenessPingMs)
      timer.unref?.()
      this.pendingPings.set(pingId, { resolve, timer })
      try {
        this.postToWorker({ type: 'ping', id: pingId })
      } catch {
        this.pendingPings.delete(pingId)
        clearTimeout(timer)
        resolve(false)
      }
    })
    if (!alive && this._status === 'active') {
      this.handleWorkerFault(`worker unresponsive after RPC timeout (${operation})`)
    }
  }

  private handleWorkerFault(reason: string, error?: Error): void {
    if (this.faultHandled || this._status === 'disposed') return
    this.faultHandled = true
    this._status = 'failed'
    this._lastError = reason

    this.disposeHostResources()
    this.rejectAllInvocations(error ?? new Error(reason))
    this.resolveAllPingsFalse()
    this.closePort()

    const w = this.worker
    this.worker = null
    if (w) {
      void w
        .terminate()
        .catch(() => undefined)
        .finally(() => {
          this._terminated = true
        })
    }

    try {
      this.rawCtx.logger?.('plugin-worker')?.warn?.(`[${this.pluginId}] ${reason}`)
    } catch {
      /* ignore */
    }
    if (this.onFault) {
      void Promise.resolve(this.onFault(reason, error)).catch(() => undefined)
    }
  }

  private disposeHostResources(): void {
    for (const [, fn] of [...this.routeDisposers.entries()]) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    this.routeDisposers.clear()

    for (const [, fn] of [...this.toolDisposers.entries()]) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    this.toolDisposers.clear()

    for (const [, fn] of [...this.annotateDisposers.entries()]) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    this.annotateDisposers.clear()

    const misc = [...this.miscDisposers]
    this.miscDisposers.length = 0
    for (const fn of misc) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    this.activeInvocationScopes.clear()
  }

  private rejectAllInvocations(error: Error): void {
    for (const [, pending] of [...this.pendingInvocations.entries()]) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pendingInvocations.clear()
  }

  private resolveAllPingsFalse(): void {
    for (const [, pending] of [...this.pendingPings.entries()]) {
      clearTimeout(pending.timer)
      pending.resolve(false)
    }
    this.pendingPings.clear()
  }

  private closePort(): void {
    const port = this.hostPort
    this.hostPort = null
    if (port) {
      try {
        port.removeAllListeners()
        port.close()
      } catch {
        /* ignore */
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposePromise = (async () => {
      const wasActive = this._status === 'active'
      if (this._status !== 'failed') {
        this._status = 'disposed'
      }

      this.disposeHostResources()
      this.rejectAllInvocations(new Error(`plugin "${this.pluginId}" worker disposed`))
      this.resolveAllPingsFalse()

      // Give the worker a short grace period to run ctx.effect cleanup callbacks before terminating.
      if (wasActive && this.hostPort && this.worker) {
        const shutdownId = this.nextInvocationToken()
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.pendingInvocations.delete(shutdownId)
            resolve()
          }, this.shutdownGraceMs)
          timer.unref?.()
          this.pendingInvocations.set(shutdownId, {
            resolve: () => resolve(),
            reject: () => resolve(),
            timer,
            operation: 'shutdown',
          })
          try {
            this.postToWorker({ type: 'shutdown', id: shutdownId })
          } catch {
            clearTimeout(timer)
            this.pendingInvocations.delete(shutdownId)
            resolve()
          }
        })
      }

      this.closePort()

      const w = this.worker
      this.worker = null
      if (w) {
        try {
          await w.terminate()
        } catch {
          /* ignore */
        } finally {
          this._terminated = true
        }
      }
    })()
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
