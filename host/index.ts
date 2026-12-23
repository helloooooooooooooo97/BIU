import cluster from 'node:cluster'
import { availableParallelism, constants as osConstants, setPriority } from 'node:os'
import { Context } from 'cordis'
import { join } from 'node:path'
import { readCordisConfig, findRepoRoot } from '@biu/host-plugin-loader'
import { resolveDeploymentTopology, resolveHostProfile, type HostProfile } from '@biu/host-runtime/runtime'
import { adoptPackedUserData } from '@biu/host-storage/data-dir'
import { isOnlineRuntime } from '@biu/host-runtime/data-paths'
import {
  isCloudDeploymentEnv,
  isPostgresUrl,
  loadBiuEnv,
  resolveDatabaseUrl,
  validateHostEnv,
} from '@biu/host-runtime/env'
import {
  getAgentDispatchPort,
  getBlobPort,
  getObservabilityPort,
  getRealtimePort,
  getSqlDriverPort,
  type RequestTraceContext,
  type SqlDialect,
} from '@biu/host-runtime/ports'
import { lanIPv4, printReadyBanner } from './banner.ts'
import { loadAndRegisterHostPlugins } from './boot-plugins.ts'
import { installDesktopRuntimeDiscovery } from './desktop-runtime.ts'
import './types.ts'

export interface HostLogMessage {
  ts: number
  type: string
  name: string
  args: unknown[]
}

export interface HostLogFormatOptions {
  format?: 'text' | 'json'
  trace?: Pick<RequestTraceContext, 'traceId' | 'workspaceId'> | null
}

function serializeLogArg(item: unknown): string {
  if (typeof item === 'string') return item
  if (item instanceof Error) return item.stack || item.message
  try {
    return JSON.stringify(item)
  } catch {
    return String(item)
  }
}

export type HostLogLevel = 'debug' | 'info' | 'warn' | 'error'

const HOST_LOG_LEVEL_RANK: Record<string, number> = {
  debug: 10,
  info: 20,
  success: 20,
  warn: 30,
  error: 40,
}

const activeLoggerExporters = new WeakMap<Context, number>()

export function resolveHostLogLevel(raw: string | undefined = process.env.BIU_LOG_LEVEL): HostLogLevel {
  const clean = String(raw ?? '').trim().toLowerCase()
  if (clean === 'debug' || clean === 'info' || clean === 'warn' || clean === 'error') return clean
  return 'info'
}

export function shouldEmitHostLog(type: string, minLevel: HostLogLevel = resolveHostLogLevel()): boolean {
  const rank = HOST_LOG_LEVEL_RANK[String(type ?? '').trim().toLowerCase()] ?? HOST_LOG_LEVEL_RANK.info!
  return rank >= HOST_LOG_LEVEL_RANK[minLevel]!
}

export function resolveHostLogFormat(raw: string | undefined = process.env.BIU_LOG_FORMAT): 'text' | 'json' {
  return String(raw ?? '').trim().toLowerCase() === 'json' ? 'json' : 'text'
}

export function formatHostLogLine(message: HostLogMessage, opts: HostLogFormatOptions = {}): string {
  const format = opts.format ?? resolveHostLogFormat()
  const iso = new Date(message.ts).toISOString()
  const text = message.args.map(serializeLogArg).join(' ')
  const traceId = opts.trace?.traceId?.trim() || ''
  const workspaceId = opts.trace?.workspaceId?.trim() || ''

  if (format === 'json') {
    return JSON.stringify({
      ts: iso,
      level: message.type,
      name: message.name,
      traceId: traceId || undefined,
      workspaceId: workspaceId || undefined,
      message: text,
    })
  }

  const time = iso.slice(11, 23)
  const suffixParts: string[] = []
  if (traceId) suffixParts.push(`[trace=${traceId}]`)
  if (workspaceId) suffixParts.push(`ws=${workspaceId}`)
  const suffix = suffixParts.length > 0 ? ` ${suffixParts.join(' ')}` : ''
  return `${time} ${message.type.padEnd(5)} ${message.name} ${text}${suffix}`
}

export function attachHostLoggerExporter(ctx: Context, sink: (line: string) => void = console.log) {
  activeLoggerExporters.set(ctx, (activeLoggerExporters.get(ctx) ?? 0) + 1)
  const dispose = ctx.logger.exporter({
    export(message) {
      const obs = getObservabilityPort(ctx)
      const trace = obs?.currentTrace()
      const level = String(message.type ?? '').trim().toLowerCase()
      if (level === 'warn' || level === 'error') {
        try {
          const text = message.args.map(serializeLogArg).join(' ')
          obs?.recordLogEvent?.({
            ts: message.ts,
            level,
            scope: message.name || 'host',
            message: text,
            ...(trace?.traceId?.trim() ? { traceId: trace.traceId.trim() } : {}),
            ...(trace?.workspaceId?.trim() ? { workspaceId: trace.workspaceId.trim() } : {}),
          })
        } catch {
          /* observability must never break logging */
        }
      }
      if (!shouldEmitHostLog(level)) return
      sink(formatHostLogLine(message, { trace }))
    },
  })
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const next = (activeLoggerExporters.get(ctx) ?? 1) - 1
    if (next <= 0) activeLoggerExporters.delete(ctx)
    else activeLoggerExporters.set(ctx, next)
    dispose()
  }
}

/**
 * Electron packed user-data adoption is desktop-only.
 * Cloud profiles (`cloud-api`, `cloud-worker`) and online `all` runs must never
 * run desktop packed-data migration on boot.
 */
export function shouldAdoptPackedUserData(profile: HostProfile, online: boolean = isOnlineRuntime()): boolean {
  if (profile === 'desktop') return true
  if (profile === 'all') return !online
  return false
}

export {
  desktopRuntimeFilePath,
  installDesktopRuntimeDiscovery,
  removeDesktopRuntimeFile,
  shouldPublishDesktopRuntime,
  writeDesktopRuntimeFile,
} from './desktop-runtime.ts'

export function resolveDrainDelayMs(raw: string | undefined = process.env.BIU_DRAIN_DELAY_MS): number {
  const clean = String(raw ?? '').trim()
  if (!clean) return 0
  const parsed = Number(clean)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0
}

export function installUnhandledRejectionGuard(
  ctx: Context,
  proc: Pick<NodeJS.Process, 'on' | 'off'> = process,
): () => void {
  const onUnhandledRejection = (reason: unknown) => {
    try {
      ctx.logger('boot').error('unhandled promise rejection', reason)
    } catch {
      console.error('[boot] unhandled promise rejection', reason)
    }
    try {
      const obs = getObservabilityPort(ctx)
      obs?.recordProcessEvent?.('unhandledRejection', {
        name: reason instanceof Error ? reason.name : 'UnhandledRejection',
        message: serializeLogArg(reason),
      })
    } catch {
      /* observability must never interfere with rejection guard */
    }
  }
  proc.on('unhandledRejection', onUnhandledRejection)
  return () => {
    proc.off('unhandledRejection', onUnhandledRejection)
  }
}

export function installUncaughtExceptionMonitor(
  ctx: Context,
  proc: Pick<NodeJS.Process, 'on' | 'off'> = process,
): () => void {
  const onUncaughtException = (err: Error, origin: string) => {
    const label = origin || 'uncaughtException'
    let loggedViaExporter = false
    try {
      loggedViaExporter = (activeLoggerExporters.get(ctx) ?? 0) > 0
      ctx.logger('boot').error(`uncaught exception (${label})`, err)
    } catch {
      loggedViaExporter = false
      console.error(`[boot] uncaught exception (${label})`, err)
    }
    try {
      const obs = getObservabilityPort(ctx)
      obs?.recordProcessEvent?.('uncaughtException', {
        name: err?.name || label,
        message: serializeLogArg(err),
      })
    } catch {
      /* observability must never interfere with exception monitor */
    }
    if (!loggedViaExporter) {
      try {
        const obs = getObservabilityPort(ctx)
        const trace = obs?.currentTrace()
        obs?.recordLogEvent?.({
          level: 'error',
          scope: 'boot',
          message: `uncaught exception (${label}) ${serializeLogArg(err)}`,
          ...(trace?.traceId?.trim() ? { traceId: trace.traceId.trim() } : {}),
          ...(trace?.workspaceId?.trim() ? { workspaceId: trace.workspaceId.trim() } : {}),
        })
      } catch {
        /* observability must never interfere with exception monitor */
      }
    }
  }
  proc.on('uncaughtExceptionMonitor', onUncaughtException)
  return () => {
    proc.off('uncaughtExceptionMonitor', onUncaughtException)
  }
}

export function shouldCloseSharedSqliteOnShutdown(
  ctx: Context,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const sqlDriver = getSqlDriverPort(ctx)
  if (sqlDriver) return sqlDriver.dialect === 'sqlite'
  return !isPostgresUrl(resolveDatabaseUrl(env)) && !isCloudDeploymentEnv(env)
}

export function summarizeHostDeployment(ctx: Context, profile: HostProfile = resolveHostProfile()) {
  const sqlDriver = getSqlDriverPort(ctx)
  const realtime = getRealtimePort(ctx)
  const blob = getBlobPort(ctx)
  const agentDispatch = getAgentDispatchPort(ctx)
  const sqlDialect: SqlDialect = sqlDriver?.dialect ?? (isPostgresUrl(resolveDatabaseUrl()) ? 'postgres' : 'sqlite')
  const topology = resolveDeploymentTopology({
    profile,
    sqlDialect,
    sqlDistributed: sqlDriver?.isDistributed,
    realtimeDistributed: realtime?.isDistributed,
    blobDriver: blob?.driver,
    agentDispatchDistributed: agentDispatch?.isDistributed,
  })
  return {
    profile,
    topology,
    sql: sqlDialect,
    realtime: realtime?.driver ?? 'none',
    blob: blob?.driver ?? 'none',
    agentDispatch: agentDispatch?.driver ?? 'none',
  }
}

export function formatHostDeploymentSummary(ctx: Context, profile: HostProfile = resolveHostProfile()): string {
  const info = summarizeHostDeployment(ctx, profile)
  return `topology=${info.topology} profile=${info.profile} sql=${info.sql} realtime=${info.realtime} blob=${info.blob} dispatch=${info.agentDispatch}`
}

function startHost() {
  loadBiuEnv()
  if (
    !process.env.BIU_ONLINE &&
    String(process.env.BIU_PROFILE ?? '').trim().toLowerCase() !== 'desktop' &&
    String(process.env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase() !== 'desktop'
  ) {
    process.env.BIU_ONLINE = '1'
  }
  validateHostEnv()
  // Default libuv threadpool size before any async FS/crypto/zlib/DNS work initializes the pool.
  if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = '16'
  }
  // Best-effort control-plane priority elevation so background build/test/ACP children cannot starve the host.
  if (process.env.BIU_OS_PRIORITY_ISOLATION !== '0') {
    try {
      setPriority(process.pid, osConstants.priority.PRIORITY_ABOVE_NORMAL)
    } catch {
      /* ignore EACCES/EPERM when unprivileged */
    }
  }

  const rootDir = findRepoRoot()
  const dataRoot = process.env.BIU_HOME || rootDir
  const profile = resolveHostProfile()
  if (shouldAdoptPackedUserData(profile)) {
    adoptPackedUserData(rootDir, dataRoot, process.env.CORDIS_WORKSPACE || join(dataRoot, 'workspace'))
  }

  const ctx = new Context()
  attachHostLoggerExporter(ctx)
  installUnhandledRejectionGuard(ctx)
  installUncaughtExceptionMonitor(ctx)
  // Desktop-only: publish ~/.biu/desktop-runtime.json on http/ready so `biu` auto-discovers this host.
  installDesktopRuntimeDiscovery(ctx, { profile })

  let shuttingDown = false
  async function gracefulShutdown(signal: string) {
    if (shuttingDown) {
      process.exit(1)
      return
    }
    shuttingDown = true
    const timeoutMs = Math.max(1_000, Number(process.env.BIU_SHUTDOWN_TIMEOUT_MS) || 10_000)
    const drainDelayMs = resolveDrainDelayMs()
    const forceTimer = setTimeout(() => {
      ctx.logger('boot').warn(`graceful shutdown timed out after ${timeoutMs}ms (${signal}), forcing exit`)
      process.exit(1)
    }, timeoutMs)
    forceTimer.unref()
    ctx.logger('boot').info(`received ${signal}, draining (${profile})...`)
    try {
      const http = ctx.get('http') as { beginDrain?: () => void } | undefined
      http?.beginDrain?.()
      if (drainDelayMs > 0) {
        const boundedDelay = Math.min(drainDelayMs, Math.max(0, timeoutMs - 500))
        if (boundedDelay > 0) {
          ctx.logger('boot').info(`waiting ${boundedDelay}ms drain delay before closing listeners`)
          await new Promise<void>((resolve) => {
            const delayTimer = setTimeout(resolve, boundedDelay)
            delayTimer.unref?.()
          })
        }
      }
      await ctx.fiber.dispose()
    } catch (error) {
      ctx.logger('boot').error('shutdown error', error)
    } finally {
      clearTimeout(forceTimer)
      process.exit(0)
    }
  }

  process.once('SIGTERM', () => void gracefulShutdown('SIGTERM'))
  process.once('SIGINT', () => void gracefulShutdown('SIGINT'))

  let resolveHostReady!: (port: number) => void
  const hostReady = new Promise<number>((resolve) => {
    resolveHostReady = resolve
  })
  ctx.on('http/ready', ({ port: ready }) => {
    resolveHostReady(ready)
    const ui = process.env.SHARE_PROXY_UI || `http://127.0.0.1:${ready}/`
    const api = `http://127.0.0.1:${ready}/`
    const share = `${ui.replace(/\/$/, '')}/share`
    const summary = summarizeHostDeployment(ctx, profile)
    const modeLabel = `${summary.topology} (${summary.profile} · sql:${summary.sql} · bus:${summary.realtime} · blob:${summary.blob})`
    if (process.env.SHARE_PROXY_UI) {
      ctx.logger('boot').info(`${formatHostDeploymentSummary(ctx, profile)}  ·  api ${api}  ·  ui ${ui}  ·  share ${share}`)
      return
    }
    const lan = lanIPv4()
    printReadyBanner({
      ui,
      api,
      share: lan ? `http://${lan}:${ready}/share` : share,
      mode: modeLabel,
    })
  })

  async function boot() {
    const config = readCordisConfig(rootDir, { profile })
    const hasHttp = (config.host ?? []).some((item) => item.id === 'http' && item.enabled !== false)
    await loadAndRegisterHostPlugins(ctx, rootDir, config.host ?? [])
    if (!hasHttp) {
      ctx.logger('boot').info(`worker ready (no HTTP listener) · ${formatHostDeploymentSummary(ctx, profile)}`)
      process.send?.({ type: 'biu:host-ready', port: 0 })
      return
    }
    ctx.logger('boot').info(`host drivers ready · ${formatHostDeploymentSummary(ctx, profile)}`)
    const port = await hostReady
    process.send?.({ type: 'biu:host-ready', port })
  }

  boot().catch((error) => {
    console.error('boot failed', error)
    process.exit(1)
  })
}

/**
 * Resolve opt-in `node:cluster` worker count from `BIU_CLUSTER_WORKERS`.
 * - Unset / `0` / `1` => single-process mode (returns `1`, default).
 * - `auto` => `Math.max(1, Math.min(8, cpuCount))`.
 * - Positive integer => clamped to `1..32`.
 */
export function resolveClusterWorkerCount(
  raw: string | undefined = process.env.BIU_CLUSTER_WORKERS,
  cpuCount: number = typeof availableParallelism === 'function' ? availableParallelism() : 4,
): number {
  const clean = String(raw ?? '')
    .trim()
    .toLowerCase()
  if (!clean || clean === '0' || clean === '1' || clean === 'false' || clean === 'off') return 1
  if (clean === 'auto') {
    return Math.max(1, Math.min(8, Math.floor(cpuCount) || 1))
  }
  const parsed = Number(clean)
  if (!Number.isInteger(parsed) || parsed <= 1) return 1
  return Math.min(32, parsed)
}

function runClusterPrimary(workerCount: number) {
  let shuttingDown = false
  let readyReported = false

  const forkWorker = (index: number) => {
    const worker = cluster.fork({
      ...process.env,
      BIU_CLUSTER_WORKER_INDEX: String(index),
      BIU_CLUSTER_WORKERS: String(workerCount),
    })
    worker.on('message', (msg: unknown) => {
      if (
        !readyReported &&
        msg &&
        typeof msg === 'object' &&
        (msg as { type?: unknown }).type === 'biu:host-ready'
      ) {
        readyReported = true
        process.send?.(msg)
      }
    })
    return worker
  }

  console.log(`[cluster] primary pid=${process.pid} spawning ${workerCount} host workers`)
  for (let i = 0; i < workerCount; i += 1) {
    forkWorker(i)
  }

  cluster.on('exit', (worker, code, signal) => {
    if (shuttingDown) {
      if (Object.keys(cluster.workers ?? {}).length === 0) {
        process.exit(0)
      }
      return
    }
    console.warn(`[cluster] worker pid=${worker.process.pid} exited (code=${code}, signal=${signal}), respawning...`)
    setTimeout(() => {
      if (!shuttingDown) forkWorker(worker.id)
    }, 500).unref?.()
  })

  const shutdownCluster = (signal: NodeJS.Signals) => {
    if (shuttingDown) return
    shuttingDown = true
    const timeoutMs = Math.max(1_000, Number(process.env.BIU_SHUTDOWN_TIMEOUT_MS) || 10_000)
    const forceTimer = setTimeout(() => {
      for (const w of Object.values(cluster.workers ?? {})) {
        try {
          w?.process.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      process.exit(1)
    }, timeoutMs)
    forceTimer.unref()
    const workers = Object.values(cluster.workers ?? {})
    if (workers.length === 0) {
      clearTimeout(forceTimer)
      process.exit(0)
      return
    }
    for (const w of workers) {
      try {
        w?.process.kill(signal)
      } catch {
        /* ignore */
      }
    }
  }

  process.once('SIGTERM', () => shutdownCluster('SIGTERM'))
  process.once('SIGINT', () => shutdownCluster('SIGINT'))
}

if (!process.env.VITEST) {
  loadBiuEnv()
  if (
    !process.env.BIU_ONLINE &&
    String(process.env.BIU_PROFILE ?? '').trim().toLowerCase() !== 'desktop' &&
    String(process.env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase() !== 'desktop'
  ) {
    process.env.BIU_ONLINE = '1'
  }
  validateHostEnv()
  const workers = resolveClusterWorkerCount()
  if (workers > 1 && cluster.isPrimary) {
    runClusterPrimary(workers)
  } else {
    startHost()
  }
}
