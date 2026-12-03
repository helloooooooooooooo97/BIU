import { Context } from 'cordis'
import { join } from 'node:path'
import {
  readCordisConfig,
  resolveHostProfile,
  findRepoRoot,
  closeAllSharedBiuConnections,
  type HostProfile,
} from '@biu/host-plugin-loader'
import { adoptPackedUserData, isOnlineRuntime, loadBiuEnv } from '@biu/host-plugin-loader/data-dir'
import { getObservabilityPort, type RequestTraceContext } from '@biu/host-plugin-loader/ports'
import { lanIPv4, printReadyBanner } from './banner.ts'
import { loadAndRegisterHostPlugins } from './boot-plugins.ts'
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
  return ctx.logger.exporter({
    export(message) {
      const trace = getObservabilityPort(ctx)?.currentTrace()
      sink(formatHostLogLine(message, { trace }))
    },
  })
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

function startHost() {
  loadBiuEnv()
  // Default libuv threadpool size before any async FS/crypto/zlib/DNS work initializes the pool.
  if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = '16'
  }
  process.env.BIU_ONLINE = process.env.BIU_ONLINE || '1'

  const rootDir = findRepoRoot()
  const dataRoot = process.env.BIU_HOME || rootDir
  const profile = resolveHostProfile()
  if (shouldAdoptPackedUserData(profile)) {
    adoptPackedUserData(rootDir, dataRoot, process.env.CORDIS_WORKSPACE || join(dataRoot, 'workspace'))
  }

  const ctx = new Context()
  attachHostLoggerExporter(ctx)

  let shuttingDown = false
  async function gracefulShutdown(signal: string) {
    if (shuttingDown) {
      process.exit(1)
      return
    }
    shuttingDown = true
    const timeoutMs = Math.max(1_000, Number(process.env.BIU_SHUTDOWN_TIMEOUT_MS) || 10_000)
    const forceTimer = setTimeout(() => {
      ctx.logger('boot').warn(`graceful shutdown timed out after ${timeoutMs}ms (${signal}), forcing exit`)
      process.exit(1)
    }, timeoutMs)
    forceTimer.unref()
    ctx.logger('boot').info(`received ${signal}, draining (${profile})...`)
    try {
      const http = ctx.get('http') as { beginDrain?: () => void } | undefined
      http?.beginDrain?.()
      await ctx.fiber.dispose()
      closeAllSharedBiuConnections()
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
    if (process.env.SHARE_PROXY_UI) {
      ctx.logger('boot').info(`profile=${profile}  ·  api ${api}  ·  ui ${ui}  ·  share ${share}`)
      return
    }
    const lan = lanIPv4()
    printReadyBanner({
      ui,
      api,
      share: lan ? `http://${lan}:${ready}/share` : share,
    })
  })

  async function boot() {
    const config = readCordisConfig(rootDir, { profile })
    const hasHttp = (config.host ?? []).some((item) => item.id === 'http' && item.enabled !== false)
    await loadAndRegisterHostPlugins(ctx, rootDir, config.host ?? [])
    if (!hasHttp) {
      ctx.logger('boot').info(`worker profile=${profile} ready (no HTTP listener)`)
      process.send?.({ type: 'biu:host-ready', port: 0 })
      return
    }
    const port = await hostReady
    process.send?.({ type: 'biu:host-ready', port })
  }

  boot().catch((error) => {
    console.error('boot failed', error)
    process.exit(1)
  })
}

if (!process.env.VITEST) {
  startHost()
}
