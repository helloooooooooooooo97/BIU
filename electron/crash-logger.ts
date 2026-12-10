import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export type CrashLogLevel = 'info' | 'warn' | 'error'

export interface RollingFileLoggerOptions {
  logDir: string
  fileName?: string
  maxBytes?: number
  maxFiles?: number
}

export interface CrashLogRecord {
  ts: string
  level: CrashLogLevel
  event: string
  message: string
  meta?: Record<string, unknown>
}

export interface RollingFileLogger {
  readonly filePath: string
  log(level: CrashLogLevel, event: string, message: string, meta?: Record<string, unknown>): void
  info(event: string, message: string, meta?: Record<string, unknown>): void
  warn(event: string, message: string, meta?: Record<string, unknown>): void
  error(event: string, message: string, meta?: Record<string, unknown>): void
}

export interface RenderProcessGoneDetailsLike {
  reason?: string
  exitCode?: number
}

export interface ChildProcessGoneDetailsLike {
  type?: string
  reason?: string
  exitCode?: number
  serviceName?: string
  name?: string
}

export interface CrashHandlerAppLike {
  on(
    event: 'render-process-gone',
    listener: (event: unknown, webContents: unknown, details: RenderProcessGoneDetailsLike) => void,
  ): unknown
  on(
    event: 'child-process-gone',
    listener: (event: unknown, details: ChildProcessGoneDetailsLike) => void,
  ): unknown
  off?(
    event: 'render-process-gone',
    listener: (event: unknown, webContents: unknown, details: RenderProcessGoneDetailsLike) => void,
  ): unknown
  off?(
    event: 'child-process-gone',
    listener: (event: unknown, details: ChildProcessGoneDetailsLike) => void,
  ): unknown
  removeListener?(event: string, listener: (...args: any[]) => void): unknown
}

export interface CrashHandlerProcessLike {
  on(event: 'uncaughtException', listener: (error: Error, origin?: string) => void): unknown
  on(event: 'unhandledRejection', listener: (reason: unknown, promise?: unknown) => void): unknown
  off?(event: 'uncaughtException', listener: (error: Error, origin?: string) => void): unknown
  off?(event: 'unhandledRejection', listener: (reason: unknown, promise?: unknown) => void): unknown
  removeListener?(event: string, listener: (...args: any[]) => void): unknown
}

export interface InstallElectronCrashHandlersOptions {
  app: CrashHandlerAppLike
  logger: RollingFileLogger
  processRef?: CrashHandlerProcessLike
}

const DEFAULT_FILE_NAME = 'electron.log'
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_FILES = 3
const MAX_STRING_LEN = 16_384

function truncate(text: string, maxLen = MAX_STRING_LEN): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen)}...[truncated]`
}

function serializeError(value: unknown): { name?: string; message: string; stack?: string } {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: truncate(value.message || String(value)),
      ...(value.stack ? { stack: truncate(value.stack) } : {}),
    }
  }
  if (value && typeof value === 'object') {
    const rec = value as { name?: unknown; message?: unknown; stack?: unknown }
    const msg = typeof rec.message === 'string' && rec.message ? rec.message : safeToString(value)
    return {
      ...(typeof rec.name === 'string' && rec.name ? { name: rec.name } : {}),
      message: truncate(msg),
      ...(typeof rec.stack === 'string' && rec.stack ? { stack: truncate(rec.stack) } : {}),
    }
  }
  return { message: truncate(String(value)) }
}

function safeToString(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function safeJsonLine(record: CrashLogRecord): string {
  const seen = new WeakSet<object>()
  try {
    return `${JSON.stringify(record, (_key, val) => {
      if (typeof val === 'bigint') return val.toString()
      if (val instanceof Error) return serializeError(val)
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[Circular]'
        seen.add(val)
      }
      return val
    })}\n`
  } catch {
    return `${JSON.stringify({
      ts: record.ts,
      level: record.level,
      event: record.event,
      message: truncate(String(record.message)),
    })}\n`
  }
}

function readFileSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function rotateLogFiles(filePath: string, maxFiles: number): void {
  if (maxFiles <= 1) {
    rmSync(filePath, { force: true })
    return
  }
  const oldest = `${filePath}.${maxFiles - 1}`
  rmSync(oldest, { force: true })
  for (let i = maxFiles - 2; i >= 1; i -= 1) {
    const src = `${filePath}.${i}`
    const dst = `${filePath}.${i + 1}`
    if (existsSync(src)) {
      renameSync(src, dst)
    }
  }
  if (existsSync(filePath)) {
    renameSync(filePath, `${filePath}.1`)
  }
}

export function createRollingFileLogger(opts: RollingFileLoggerOptions): RollingFileLogger {
  const logDir = opts.logDir
  const fileName = opts.fileName?.trim() || DEFAULT_FILE_NAME
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 1
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_BYTES
  const maxFiles =
    typeof opts.maxFiles === 'number' && Number.isFinite(opts.maxFiles) && opts.maxFiles >= 1
      ? Math.floor(opts.maxFiles)
      : DEFAULT_MAX_FILES
  const filePath = join(logDir, fileName)

  const write = (level: CrashLogLevel, event: string, message: string, meta?: Record<string, unknown>): void => {
    try {
      const record: CrashLogRecord = {
        ts: new Date().toISOString(),
        level,
        event: String(event || 'log'),
        message: truncate(String(message ?? '')),
        ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
      }
      const line = safeJsonLine(record)
      const lineBytes = Buffer.byteLength(line, 'utf8')
      mkdirSync(logDir, { recursive: true })
      const currentSize = readFileSize(filePath)
      if (currentSize > 0 && currentSize + lineBytes > maxBytes) {
        rotateLogFiles(filePath, maxFiles)
      }
      appendFileSync(filePath, line, 'utf8')
    } catch {
      /* Rolling log writes must never throw on I/O failure */
    }
  }

  return {
    filePath,
    log: write,
    info: (event, message, meta) => write('info', event, message, meta),
    warn: (event, message, meta) => write('warn', event, message, meta),
    error: (event, message, meta) => write('error', event, message, meta),
  }
}

function readWebContentsUrl(webContents: unknown): string | undefined {
  if (!webContents || typeof webContents !== 'object') return undefined
  const getURL = (webContents as { getURL?: unknown }).getURL
  if (typeof getURL !== 'function') return undefined
  try {
    const url = (getURL as () => unknown).call(webContents)
    return typeof url === 'string' && url ? url : undefined
  } catch {
    return undefined
  }
}

export function installElectronCrashHandlers(opts: InstallElectronCrashHandlersOptions): () => void {
  const { app, logger } = opts
  const proc: CrashHandlerProcessLike = opts.processRef ?? process

  const onUncaughtException = (error: Error, origin?: string) => {
    const info = serializeError(error)
    logger.error('uncaughtException', info.message, {
      ...(info.name ? { name: info.name } : {}),
      ...(info.stack ? { stack: info.stack } : {}),
      ...(origin ? { origin } : {}),
    })
  }

  const onUnhandledRejection = (reason: unknown) => {
    const info = serializeError(reason)
    logger.error('unhandledRejection', info.message, {
      ...(info.name ? { name: info.name } : {}),
      ...(info.stack ? { stack: info.stack } : {}),
    })
  }

  const onRenderProcessGone = (
    _event: unknown,
    webContents: unknown,
    details: RenderProcessGoneDetailsLike,
  ) => {
    const reason = details?.reason ?? 'unknown'
    const exitCode = details?.exitCode
    const url = readWebContentsUrl(webContents)
    logger.error('render-process-gone', `Renderer process gone: ${reason}`, {
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(url ? { url } : {}),
    })
  }

  const onChildProcessGone = (_event: unknown, details: ChildProcessGoneDetailsLike) => {
    const type = details?.type ?? 'unknown'
    const reason = details?.reason ?? 'unknown'
    const exitCode = details?.exitCode
    logger.error('child-process-gone', `Child process (${type}) gone: ${reason}`, {
      type,
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(details?.serviceName ? { serviceName: details.serviceName } : {}),
      ...(details?.name ? { name: details.name } : {}),
    })
  }

  proc.on('uncaughtException', onUncaughtException)
  proc.on('unhandledRejection', onUnhandledRejection)
  app.on('render-process-gone', onRenderProcessGone)
  app.on('child-process-gone', onChildProcessGone)

  return () => {
    if (proc.off) {
      proc.off('uncaughtException', onUncaughtException)
      proc.off('unhandledRejection', onUnhandledRejection)
    } else if (proc.removeListener) {
      proc.removeListener('uncaughtException', onUncaughtException)
      proc.removeListener('unhandledRejection', onUnhandledRejection)
    }
    if (app.off) {
      app.off('render-process-gone', onRenderProcessGone)
      app.off('child-process-gone', onChildProcessGone)
    } else if (app.removeListener) {
      app.removeListener('render-process-gone', onRenderProcessGone)
      app.removeListener('child-process-gone', onChildProcessGone)
    }
  }
}
