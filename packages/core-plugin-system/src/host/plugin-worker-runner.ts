import { AsyncLocalStorage } from 'node:async_hooks'
import { access, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { workerData, type MessagePort } from 'node:worker_threads'

export interface SerializedWorkerError {
  name: string
  message: string
  stack?: string
  code?: string
  pluginId?: string
  capability?: string
}

export interface SerializedHttpRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  params: Record<string, string>
  queryEntries: Array<[string, string]>
  body: Uint8Array | null
}

export interface SerializedHttpResponse {
  sent: boolean
  status: number
  headers: Record<string, string>
  body: unknown
  isBinary: boolean
}

export interface WorkerBootData {
  pluginId: string
  hostFile: string
  installDir: string
  config: unknown
  rpcTimeoutMs: number
  allowedServices: string[]
  blockedBroadcastTypes: string[]
  reservedRoutePrefixes: string[]
  serviceMethods: Record<string, string[]>
  port: MessagePort
}

export type HostToWorkerMessage =
  | { type: 'rpc:response'; id: number; ok: true; result: unknown }
  | { type: 'rpc:response'; id: number; ok: false; error: SerializedWorkerError }
  | { type: 'invoke:route'; id: string; handlerId: number; req: SerializedHttpRequest }
  | { type: 'invoke:tool'; id: string; handlerId: number; args: Record<string, unknown> }
  | { type: 'invoke:tool-abort'; id: string }
  | { type: 'ping'; id: number }
  | { type: 'shutdown'; id: string }

export type WorkerToHostMessage =
  | { type: 'boot:ready'; name?: string; inject?: string[] }
  | { type: 'boot:error'; error: SerializedWorkerError }
  | {
      type: 'rpc:call'
      id: number
      service: string
      method: string
      args: unknown[]
      invocationId?: string
    }
  | { type: 'invoke:response'; id: string; ok: true; result: unknown }
  | { type: 'invoke:response'; id: string; ok: false; error: SerializedWorkerError }
  | { type: 'pong'; id: number }
  | { type: 'dispose:done'; id: string }
  | { type: 'log'; level: 'info' | 'warn' | 'error' | 'debug'; scope: string; args: string[] }

class WorkerCapabilityError extends Error {
  readonly pluginId: string
  readonly capability: string

  constructor(pluginId: string, capability: string, detail: string) {
    super(`store plugin "${pluginId}" denied capability "${capability}": ${detail}`)
    this.name = 'StoreCapabilityError'
    this.pluginId = pluginId
    this.capability = capability
  }
}

function serializeError(error: unknown): SerializedWorkerError {
  if (error instanceof Error) {
    const rec = error as Error & { code?: unknown; pluginId?: unknown; capability?: unknown }
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      stack: error.stack,
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
      ...(typeof rec.pluginId === 'string' ? { pluginId: rec.pluginId } : {}),
      ...(typeof rec.capability === 'string' ? { capability: rec.capability } : {}),
    }
  }
  return {
    name: 'Error',
    message: String(error),
  }
}

function deserializeError(err: SerializedWorkerError): Error {
  if (err.name === 'StoreCapabilityError' && err.pluginId && err.capability) {
    const out = new WorkerCapabilityError(err.pluginId, err.capability, err.message)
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

function normalizePath(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return '/'
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const collapsed = withLeading.replace(/\/{2,}/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
}

function extractInjectNames(injectSpec: unknown): string[] {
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

function isClassConstructor(fn: unknown): fn is new (ctx: unknown, config: unknown) => unknown {
  if (typeof fn !== 'function') return false
  return /^\s*class\b/.test(Function.prototype.toString.call(fn))
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

async function loadPluginModule(hostFile: string): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(hostFile).href)) as Record<string, unknown>
  } catch (error) {
    if (await pathExists(join(dirname(hostFile), 'node_modules'))) throw error
    const code = await readFile(hostFile, 'utf8')
    return (await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`)) as Record<
      string,
      unknown
    >
  }
}

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const data = workerData as WorkerBootData | undefined

if (data && data.port) {
  const {
    pluginId,
    hostFile,
    installDir,
    config,
    rpcTimeoutMs,
    allowedServices: allowedList,
    blockedBroadcastTypes: blockedBroadcastList,
    reservedRoutePrefixes,
    serviceMethods,
    port,
  } = data

  const allowedServices = new Set(allowedList)
  const blockedBroadcastTypes = new Set(blockedBroadcastList)
  const invocationIdStorage = new AsyncLocalStorage<string>()

  let nextRpcId = 1
  let nextHandlerId = 1
  let isBooting = true
  const pendingBootOps: Array<Promise<unknown>> = []

  const pendingRpcs = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const routeHandlers = new Map<number, (route: unknown) => unknown | Promise<unknown>>()
  const toolHandlers = new Map<number, (args: Record<string, unknown>, signal: AbortSignal) => unknown | Promise<unknown>>()
  const activeToolAborts = new Map<string, AbortController>()
  const localEffects: Array<() => unknown | Promise<unknown>> = []

  const post = (msg: WorkerToHostMessage) => {
    port.postMessage(msg)
  }

  const rpcCall = (service: string, method: string, args: unknown[]): Promise<unknown> => {
    const id = nextRpcId++
    const invocationId = invocationIdStorage.getStore()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(id)
        reject(new Error(`RPC call ${service}.${method} timed out after ${rpcTimeoutMs}ms`))
      }, rpcTimeoutMs)
      timer.unref?.()
      pendingRpcs.set(id, { resolve, reject, timer })
      post({
        type: 'rpc:call',
        id,
        service,
        method,
        args,
        ...(invocationId !== undefined ? { invocationId } : {}),
      })
    })
  }

  const assertRouteAllowed = (pattern: string) => {
    const normalized = normalizePath(pattern)
    if (normalized === '/' || normalized === '/*') {
      throw new WorkerCapabilityError(pluginId, `http.route:${pattern}`, 'cannot hijack root route')
    }
    for (const prefix of reservedRoutePrefixes) {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        throw new WorkerCapabilityError(
          pluginId,
          `http.route:${pattern}`,
          `route prefix "${prefix}" is reserved for kernel services`,
        )
      }
    }
  }

  const assertBroadcastAllowed = (eventType: string) => {
    const normalized = String(eventType ?? '').trim()
    if (!normalized) {
      throw new WorkerCapabilityError(pluginId, 'http.broadcast:', 'broadcast event type must be non-empty')
    }
    if (blockedBroadcastTypes.has(normalized)) {
      throw new WorkerCapabilityError(
        pluginId,
        `http.broadcast:${normalized}`,
        `broadcast event "${normalized}" is reserved for kernel services`,
      )
    }
  }

  const assertServicesAllowed = (names: Iterable<string>) => {
    for (const svc of names) {
      if (!allowedServices.has(svc)) {
        throw new WorkerCapabilityError(
          pluginId,
          `service:${svc}`,
          `service "${svc}" is not permitted for store plugins`,
        )
      }
    }
  }

  const trackOp = <T>(promise: Promise<T>): Promise<T> => {
    if (isBooting) {
      pendingBootOps.push(promise)
      // Mark handled to avoid premature unhandledRejection before Promise.all(pendingBootOps) runs.
      promise.catch(() => undefined)
    }
    return promise
  }

  const createGenericServiceProxy = (serviceName: string) => {
    const allowedMethods = new Set(serviceMethods[serviceName] ?? [])
    return new Proxy<Record<string, unknown>>(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== 'string') return undefined
          if (!allowedMethods.has(prop)) {
            return () => {
              throw new WorkerCapabilityError(
                pluginId,
                `${serviceName}.${prop}`,
                `method "${serviceName}.${prop}" is not permitted for isolated store plugins`,
              )
            }
          }
          return (...args: unknown[]) => rpcCall(serviceName, prop, args)
        },
      },
    )
  }

  const httpProxy = new Proxy<Record<string, unknown>>(
    {
      route(
        method: string,
        pattern: string,
        handler: (route: unknown) => unknown | Promise<unknown>,
        options?: unknown,
      ) {
        assertRouteAllowed(pattern)
        if (typeof handler !== 'function') {
          throw new TypeError('http.route handler must be a function')
        }
        const handlerId = nextHandlerId++
        routeHandlers.set(handlerId, handler)
        void trackOp(rpcCall('http', 'route', [method, pattern, handlerId, options ?? null])).catch(() => undefined)
        return () => {
          routeHandlers.delete(handlerId)
          void rpcCall('http', 'unroute', [handlerId]).catch(() => undefined)
        }
      },
      broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
        assertBroadcastAllowed(type)
        return rpcCall('http', 'broadcast', [type, payload, workspaceId, accountId])
      },
      broadcastWorkspace(workspaceId: string, type: string, payload: unknown) {
        assertBroadcastAllowed(type)
        return rpcCall('http', 'broadcastWorkspace', [workspaceId, type, payload])
      },
    },
    {
      get(target, prop) {
        if (typeof prop === 'string' && prop in target) {
          return target[prop]
        }
        if (typeof prop === 'string') {
          return () => {
            throw new WorkerCapabilityError(
              pluginId,
              `http.${prop}`,
              `privileged http method "${prop}" is not permitted for store plugins`,
            )
          }
        }
        return undefined
      },
    },
  )

  const toolsProxy = new Proxy<Record<string, unknown>>(
    {
      register(spec: {
        name: string
        description: string
        parameters: Record<string, unknown>
        execution?: unknown
        annotations?: unknown
        execute: (args: Record<string, unknown>, signal: AbortSignal) => unknown | Promise<unknown>
      }) {
        if (!spec || typeof spec.name !== 'string' || typeof spec.execute !== 'function') {
          throw new TypeError('tools.register requires { name, description, parameters, execute }')
        }
        const handlerId = nextHandlerId++
        toolHandlers.set(handlerId, spec.execute)
        const meta = {
          name: spec.name,
          description: String(spec.description ?? ''),
          parameters: spec.parameters ?? { type: 'object', properties: {} },
          ...(typeof spec.execution === 'string' ? { execution: spec.execution } : {}),
          ...(spec.annotations && typeof spec.annotations === 'object' ? { annotations: spec.annotations } : {}),
        }
        void trackOp(rpcCall('tools', 'register', [meta, handlerId])).catch(() => undefined)
        return () => {
          toolHandlers.delete(handlerId)
          void rpcCall('tools', 'unregister', [handlerId]).catch(() => undefined)
        }
      },
      annotate(name: string, note: string) {
        const handlerId = nextHandlerId++
        void trackOp(rpcCall('tools', 'annotate', [name, note, handlerId])).catch(() => undefined)
        return () => {
          void rpcCall('tools', 'unannotate', [handlerId]).catch(() => undefined)
        }
      },
      schemas() {
        return rpcCall('tools', 'schemas', [])
      },
      list() {
        return rpcCall('tools', 'list', [])
      },
      originOf(name: string) {
        return rpcCall('tools', 'originOf', [name])
      },
    },
    {
      get(target, prop) {
        if (typeof prop === 'string' && prop in target) {
          return target[prop]
        }
        if (typeof prop === 'string') {
          return () => {
            throw new WorkerCapabilityError(
              pluginId,
              `tools.${prop}`,
              `method "tools.${prop}" is not permitted for isolated store plugins`,
            )
          }
        }
        return undefined
      },
    },
  )

  const serviceProxies: Record<string, Record<string, unknown>> = {
    http: httpProxy,
    tools: toolsProxy,
    database: createGenericServiceProxy('database'),
    notices: createGenericServiceProxy('notices'),
    chat: createGenericServiceProxy('chat'),
    sandbox: createGenericServiceProxy('sandbox'),
    contentTurns: createGenericServiceProxy('contentTurns'),
  }

  const createLogger = (scope = pluginId) => {
    const emit = (level: 'info' | 'warn' | 'error' | 'debug') => (...args: unknown[]) => {
      post({ type: 'log', level, scope, args: args.map(formatLogArg) })
    }
    return {
      info: emit('info'),
      warn: emit('warn'),
      error: emit('error'),
      debug: emit('debug'),
    }
  }

  const invokePluginLike = (pluginLike: unknown, ctxObj: unknown, pluginConfig?: unknown): unknown => {
    const rec = pluginLike as
      | (Record<string, unknown> & { inject?: unknown; apply?: (c: unknown, cfg: unknown) => unknown })
      | ((c: unknown, cfg: unknown) => unknown)
    if (rec && (typeof rec === 'object' || typeof rec === 'function')) {
      assertServicesAllowed(extractInjectNames((rec as { inject?: unknown }).inject))
    }
    if (typeof rec === 'function') {
      if (isClassConstructor(rec)) {
        return new rec(ctxObj, pluginConfig)
      }
      return rec(ctxObj, pluginConfig)
    }
    if (rec && typeof rec.apply === 'function') {
      return rec.apply(ctxObj, pluginConfig)
    }
    return undefined
  }

  const baseCtx: Record<string, unknown> = {
    get(serviceName: string) {
      const key = String(serviceName)
      assertServicesAllowed([key])
      return serviceProxies[key]
    },
    inject(deps: unknown, callback: unknown) {
      assertServicesAllowed(extractInjectNames(deps))
      if (typeof callback === 'function') {
        const res = (callback as (c: unknown) => unknown)(workerCtx)
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          void trackOp(res as Promise<unknown>).catch(() => undefined)
        } else if (typeof res === 'function') {
          localEffects.push(res as () => unknown)
        }
        return () => undefined
      }
      if (callback && typeof callback === 'object') {
        const res = invokePluginLike(callback, workerCtx)
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          void trackOp(res as Promise<unknown>).catch(() => undefined)
        }
        return () => undefined
      }
      return () => undefined
    },
    plugin(child: unknown, childConfig?: unknown) {
      const res = invokePluginLike(child, workerCtx, childConfig)
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        void trackOp(res as Promise<unknown>).catch(() => undefined)
      }
      return () => undefined
    },
    effect(callback: (c: unknown) => unknown) {
      const disposer = callback(workerCtx)
      if (typeof disposer === 'function') {
        localEffects.push(disposer as () => unknown)
        return () => {
          const idx = localEffects.indexOf(disposer as () => unknown)
          if (idx >= 0) localEffects.splice(idx, 1)
          return (disposer as () => unknown)()
        }
      }
      return () => undefined
    },
    on(eventName: string) {
      throw new WorkerCapabilityError(
        pluginId,
        `on:${String(eventName)}`,
        `subscribing to host event "${String(eventName)}" is not permitted from isolated store plugins`,
      )
    },
    emit(eventName: string) {
      throw new WorkerCapabilityError(
        pluginId,
        `emit:${String(eventName)}`,
        `emitting host event "${String(eventName)}" is not permitted from isolated store plugins`,
      )
    },
    provide(serviceName: string) {
      throw new WorkerCapabilityError(
        pluginId,
        `provide:${String(serviceName)}`,
        `store plugins cannot provide or override service "${String(serviceName)}"`,
      )
    },
    set(serviceName: string) {
      throw new WorkerCapabilityError(
        pluginId,
        `provide:${String(serviceName)}`,
        `store plugins cannot set or override service "${String(serviceName)}"`,
      )
    },
    logger: createLogger,
  }

  const workerCtx: Record<string, unknown> = new Proxy(baseCtx, {
    get(target, prop) {
      if (prop === 'root' || prop === 'parent') return workerCtx
      if (typeof prop === 'string') {
        if (prop in target) return target[prop]
        if (allowedServices.has(prop)) return serviceProxies[prop]
        if (prop === 'then' || prop === 'toJSON') return undefined
        throw new WorkerCapabilityError(
          pluginId,
          `service:${prop}`,
          `service "${prop}" is not permitted for store plugins`,
        )
      }
      return undefined
    },
  })

  async function handleRouteInvoke(id: string, handlerId: number, req: SerializedHttpRequest) {
    const handler = routeHandlers.get(handlerId)
    if (!handler) {
      post({
        type: 'invoke:response',
        id,
        ok: false,
        error: { name: 'Error', message: `route handler ${handlerId} not found` },
      })
      return
    }
    const headersOut: Record<string, string> = {}
    let responseSent = false
    let responseStatus = 200
    let responseBody: unknown = undefined
    let isBinary = false

    const bodyBuf = req.body ? Buffer.from(req.body) : Buffer.alloc(0)
    const query = new URLSearchParams(req.queryEntries)
    const parsedUrl = new URL(req.url || '/', 'http://localhost')

    const routeCtx = {
      req: {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
      },
      res: {
        get statusCode() {
          return responseStatus
        },
        set statusCode(code: number) {
          responseStatus = code
        },
        setHeader(name: string, value: string | number | readonly string[]) {
          headersOut[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
        },
        getHeader(name: string) {
          return headersOut[name.toLowerCase()]
        },
        writeHead(status: number, extraHeaders?: Record<string, string | number>) {
          responseStatus = status
          if (extraHeaders) {
            for (const [k, v] of Object.entries(extraHeaders)) {
              headersOut[k.toLowerCase()] = String(v)
            }
          }
        },
        end(chunk?: unknown) {
          if (responseSent) return
          responseSent = true
          if (chunk !== undefined) {
            if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
              responseBody = new Uint8Array(chunk)
              isBinary = true
            } else {
              responseBody = chunk
            }
          }
        },
      },
      params: { ...req.params },
      query,
      url: parsedUrl,
      async bytes() {
        return bodyBuf
      },
      async json<T = unknown>(): Promise<T> {
        if (!bodyBuf.length) return null as T
        try {
          return JSON.parse(bodyBuf.toString('utf8')) as T
        } catch {
          throw new Error('invalid json')
        }
      },
      send(status: number, body: unknown) {
        responseSent = true
        responseStatus = status
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
          responseBody = new Uint8Array(body)
          isBinary = true
        } else {
          responseBody = body
        }
      },
    }

    try {
      await invocationIdStorage.run(id, () => handler(routeCtx))
      const result: SerializedHttpResponse = {
        sent: responseSent,
        status: responseStatus,
        headers: headersOut,
        body: responseBody,
        isBinary,
      }
      post({ type: 'invoke:response', id, ok: true, result })
    } catch (error) {
      post({ type: 'invoke:response', id, ok: false, error: serializeError(error) })
    }
  }

  async function handleToolInvoke(id: string, handlerId: number, args: Record<string, unknown>) {
    const execute = toolHandlers.get(handlerId)
    if (!execute) {
      post({
        type: 'invoke:response',
        id,
        ok: false,
        error: { name: 'Error', message: `tool handler ${handlerId} not found` },
      })
      return
    }
    const ac = new AbortController()
    activeToolAborts.set(id, ac)
    try {
      const result = await invocationIdStorage.run(id, () => execute(args, ac.signal))
      post({ type: 'invoke:response', id, ok: true, result })
    } catch (error) {
      post({ type: 'invoke:response', id, ok: false, error: serializeError(error) })
    } finally {
      activeToolAborts.delete(id)
    }
  }

  async function handleShutdown(id: string) {
    for (const ac of activeToolAborts.values()) {
      ac.abort()
    }
    activeToolAborts.clear()
    for (const pending of pendingRpcs.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('worker shutting down'))
    }
    pendingRpcs.clear()
    const effects = [...localEffects].reverse()
    localEffects.length = 0
    for (const fn of effects) {
      try {
        await fn()
      } catch {
        /* ignore cleanup errors during shutdown */
      }
    }
    post({ type: 'dispose:done', id })
  }

  port.on('message', (msg: HostToWorkerMessage) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'ping') {
      post({ type: 'pong', id: msg.id })
      return
    }
    if (msg.type === 'rpc:response') {
      const pending = pendingRpcs.get(msg.id)
      if (!pending) return
      pendingRpcs.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.ok) {
        pending.resolve(msg.result)
      } else {
        pending.reject(deserializeError(msg.error))
      }
      return
    }
    if (msg.type === 'invoke:route') {
      void handleRouteInvoke(msg.id, msg.handlerId, msg.req).catch(() => undefined)
      return
    }
    if (msg.type === 'invoke:tool') {
      void handleToolInvoke(msg.id, msg.handlerId, msg.args).catch(() => undefined)
      return
    }
    if (msg.type === 'invoke:tool-abort') {
      activeToolAborts.get(msg.id)?.abort()
      return
    }
    if (msg.type === 'shutdown') {
      void handleShutdown(msg.id).catch(() => undefined)
    }
  })

  ;(async () => {
    try {
      const rawMod = await loadPluginModule(hostFile)
      const mod =
        rawMod.default &&
        (typeof rawMod.default === 'function' ||
          (typeof rawMod.default === 'object' &&
            typeof (rawMod.default as { apply?: unknown }).apply === 'function'))
          ? (rawMod.default as Record<string, unknown> & {
              name?: string
              inject?: unknown
              setInstallDir?: (dir: string) => void
            })
          : (rawMod as Record<string, unknown> & {
              name?: string
              inject?: unknown
              setInstallDir?: (dir: string) => void
            })

      const declaredInject = extractInjectNames(mod.inject ?? rawMod.inject)
      assertServicesAllowed(declaredInject)

      if (typeof rawMod.setInstallDir === 'function') {
        rawMod.setInstallDir(installDir)
      } else if (typeof mod.setInstallDir === 'function') {
        mod.setInstallDir(installDir)
      }

      await invokePluginLike(mod, workerCtx, config)
      await Promise.all(pendingBootOps)
      pendingBootOps.length = 0
      isBooting = false

      const pluginName =
        typeof mod.name === 'string'
          ? mod.name
          : typeof rawMod.name === 'string'
            ? rawMod.name
            : pluginId
      post({ type: 'boot:ready', name: pluginName, inject: declaredInject })
    } catch (error) {
      isBooting = false
      post({ type: 'boot:error', error: serializeError(error) })
      port.close()
    }
  })()
}
