import { spawn, type ChildProcess } from 'node:child_process'
import type { LookupFunction } from 'node:net'
import { getWebEnvConfig } from '@biu/host-runtime'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { isIP } from 'node:net'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { mkdir, readdir, readFile, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentRequestWorkspaceId, currentTenantScope } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { combineSignals, fetchHeaders, looksLikeImageUrl } from './html.ts'
import { WebError } from './types.ts'

const NATIVE_FETCH = globalThis.fetch

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
export const DEFAULT_MAX_WEB_CONCURRENCY = 16
export const DEFAULT_MAX_TENANT_WEB_CONCURRENCY = 6
export const DEFAULT_MAX_WEB_QUEUE = 128
export const DEFAULT_WEB_QUEUE_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_WEB_RESPONSE_BYTES = 10 * 1024 * 1024
export const DEFAULT_WEB_IMAGE_TTL_MS = 60 * 60 * 1000
export const DEFAULT_WEB_IMAGE_MAX_BYTES = 128 * 1024 * 1024
const WEB_IMAGE_PRUNE_INTERVAL_MS = 30_000
const MAX_CURL_STDERR_BYTES = 8 * 1024
const CURL_KILL_GRACE_MS = 800
const CURL_FILE_WATCH_MS = 250
const PARTIAL_HTML_MIN_BYTES = 8192
const PARTIAL_BINARY_SNIFF_BYTES = 1024

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isInteger(raw) && raw > 0 ? raw : fallback
}

export function maxWebConcurrency(): number {
  return positiveIntEnv('BIU_WEB_MAX_CONCURRENCY', DEFAULT_MAX_WEB_CONCURRENCY)
}

export function maxTenantWebConcurrency(): number {
  const configured = getWebEnvConfig().tenantConcurrency
  if (configured !== null) return configured
  return getRuntimePolicy().enforceTenantQuotas ? DEFAULT_MAX_TENANT_WEB_CONCURRENCY : 0
}

export function maxWebQueue(): number {
  return positiveIntEnv('BIU_WEB_MAX_QUEUE', DEFAULT_MAX_WEB_QUEUE)
}

export function webQueueTimeoutMs(): number {
  return positiveIntEnv('BIU_WEB_QUEUE_TIMEOUT_MS', DEFAULT_WEB_QUEUE_TIMEOUT_MS)
}

export function maxWebResponseBytes(): number {
  return positiveIntEnv('BIU_WEB_MAX_RESPONSE_BYTES', DEFAULT_MAX_WEB_RESPONSE_BYTES)
}

export class WebConcurrencyLimiter {
  private active = 0
  private tenantActive = new Map<string, number>()
  private queue: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
    signal?: AbortSignal
    onAbort?: () => void
    timer?: ReturnType<typeof setTimeout>
    tenantKey?: string
    tenantLimit?: number
  }> = []

  get activeCount() {
    return this.active
  }

  get pendingCount() {
    return this.queue.length
  }

  private canStartTenant(tenantKey?: string, tenantLimit?: number): boolean {
    if (!tenantKey || !tenantLimit || tenantLimit <= 0) return true
    return (this.tenantActive.get(tenantKey) ?? 0) < tenantLimit
  }

  private incrementTenant(tenantKey?: string): void {
    if (!tenantKey) return
    this.tenantActive.set(tenantKey, (this.tenantActive.get(tenantKey) ?? 0) + 1)
  }

  private decrementTenant(tenantKey?: string): void {
    if (!tenantKey) return
    const next = (this.tenantActive.get(tenantKey) ?? 0) - 1
    if (next <= 0) this.tenantActive.delete(tenantKey)
    else this.tenantActive.set(tenantKey, next)
  }

  acquire(
    limit: number,
    signal?: AbortSignal,
    opts?: { maxQueue?: number; queueTimeoutMs?: number; tenantKey?: string; tenantLimit?: number },
  ): Promise<() => void> {
    const tenantKey = opts?.tenantKey?.trim() || undefined
    const tenantLimit =
      typeof opts?.tenantLimit === 'number' && opts.tenantLimit > 0 ? Math.floor(opts.tenantLimit) : 0
    if (limit <= 0 && tenantLimit <= 0) return Promise.resolve(() => {})
    if (signal?.aborted) {
      return Promise.reject(new WebError('WEB_ABORTED', 'aborted while waiting for web request slot'))
    }
    const globalAvailable = limit <= 0 || this.active < limit
    if (globalAvailable && this.canStartTenant(tenantKey, tenantLimit)) {
      this.active += 1
      this.incrementTenant(tenantKey)
      return Promise.resolve(this.makeRelease(limit, tenantKey))
    }
    const maxQueue = opts?.maxQueue ?? maxWebQueue()
    if (maxQueue > 0 && this.queue.length >= maxQueue) {
      return Promise.reject(new WebError('WEB_PROVIDER_ERROR', `web request queue full (max ${maxQueue})`))
    }
    const timeoutMs = opts?.queueTimeoutMs ?? webQueueTimeoutMs()
    return new Promise((resolve, reject) => {
      const entry: (typeof this.queue)[number] = {
        resolve,
        reject,
        signal,
        tenantKey,
        tenantLimit,
      }
      const removeEntry = () => {
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) this.queue.splice(idx, 1)
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
      }
      if (signal) {
        entry.onAbort = () => {
          removeEntry()
          reject(new WebError('WEB_ABORTED', 'aborted while waiting for web request slot'))
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          removeEntry()
          notifyWebTimeout()
          reject(new WebError('WEB_PROVIDER_ERROR', `timed out waiting for web request slot (${timeoutMs}ms)`))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.queue.push(entry)
    })
  }

  private makeRelease(limit: number, tenantKey?: string) {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.decrementTenant(tenantKey)
      for (let i = 0; i < this.queue.length; ) {
        if (limit > 0 && this.active >= limit) break
        const next = this.queue[i]!
        if (next.signal?.aborted) {
          this.queue.splice(i, 1)
          if (next.timer) clearTimeout(next.timer)
          if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
          continue
        }
        if (!this.canStartTenant(next.tenantKey, next.tenantLimit)) {
          i += 1
          continue
        }
        this.queue.splice(i, 1)
        if (next.timer) clearTimeout(next.timer)
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
        this.active += 1
        this.incrementTenant(next.tenantKey)
        next.resolve(this.makeRelease(limit, next.tenantKey))
        break
      }
    }
  }
}

const webHttpLimiter = new WebConcurrencyLimiter()
const webTimeoutListeners = new Set<() => void>()

function notifyWebTimeout() {
  for (const listener of webTimeoutListeners) {
    try {
      listener()
    } catch {
      /* ignore observer error */
    }
  }
}

export function onWebTimeout(listener: () => void): () => void {
  webTimeoutListeners.add(listener)
  return () => {
    webTimeoutListeners.delete(listener)
  }
}

export function getWebHttpGaugeStats(): { active: number; queued: number } {
  return {
    active: webHttpLimiter.activeCount,
    queued: webHttpLimiter.pendingCount,
  }
}

function isWebTimeoutError(error: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false
  if (!error || typeof error !== 'object') return false
  const rec = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (rec.name === 'TimeoutError') return true
  const msg = String(rec.message ?? '')
  if (/timed?\s*out|timeout/i.test(msg)) return true
  if (rec.cause && rec.cause !== error) return isWebTimeoutError(rec.cause, callerSignal)
  return false
}

async function withWebSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const tenantLimit = maxTenantWebConcurrency()
  const release = await webHttpLimiter.acquire(maxWebConcurrency(), signal, {
    ...(tenantLimit > 0 ? { tenantKey: currentTenantScope().key, tenantLimit } : {}),
  })
  try {
    return await fn()
  } finally {
    release()
  }
}

export async function readResponseBytesCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(res.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void res.body?.cancel().catch(() => undefined)
    throw new WebError('WEB_PROVIDER_ERROR', `response too large: ${contentLength} bytes (max ${maxBytes})`)
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new WebError('WEB_PROVIDER_ERROR', `response too large: exceeded ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
      return Buffer.concat(chunks, total)
    } finally {
      reader.releaseLock()
    }
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.byteLength > maxBytes) {
    throw new WebError('WEB_PROVIDER_ERROR', `response too large: ${bytes.byteLength} bytes (max ${maxBytes})`)
  }
  return bytes
}

export function webImageDirForWorkspace(workspaceId: string): string | null {
  const safe = String(workspaceId ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '')
  if (!safe) return null
  return join(tmpdir(), 'biu-web', 'workspaces', safe)
}

export async function removeWorkspaceWebImageDir(workspaceId: string): Promise<void> {
  const dir = webImageDirForWorkspace(workspaceId)
  if (!dir) return
  await rm(dir, { recursive: true, force: true })
}

const lastPrunedAt = new Map<string, number>()

export async function pruneWebImageDir(
  dir: string,
  opts?: { maxAgeMs?: number; maxTotalBytes?: number; now?: number; force?: boolean },
): Promise<{ removed: number; remainingBytes: number }> {
  const now = opts?.now ?? Date.now()
  if (!opts?.force) {
    const prev = lastPrunedAt.get(dir) ?? 0
    if (now - prev < WEB_IMAGE_PRUNE_INTERVAL_MS) {
      return { removed: 0, remainingBytes: 0 }
    }
  }
  lastPrunedAt.set(dir, now)
  if (lastPrunedAt.size > 256) {
    const oldest = lastPrunedAt.keys().next().value
    if (oldest !== undefined) lastPrunedAt.delete(oldest)
  }

  const maxAgeMs = opts?.maxAgeMs ?? positiveIntEnv('BIU_WEB_IMAGE_TTL_MS', DEFAULT_WEB_IMAGE_TTL_MS)
  const maxTotalBytes = opts?.maxTotalBytes ?? positiveIntEnv('BIU_WEB_IMAGE_MAX_BYTES', DEFAULT_WEB_IMAGE_MAX_BYTES)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { removed: 0, remainingBytes: 0 }
  }
  const files: Array<{ path: string; size: number; mtimeMs: number }> = []
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const full = join(dir, entry.name)
    try {
      const info = await stat(full)
      if (maxAgeMs > 0 && now - info.mtimeMs > maxAgeMs) {
        await unlink(full).catch(() => undefined)
        removed += 1
      } else {
        files.push({ path: full, size: info.size, mtimeMs: info.mtimeMs })
      }
    } catch {
      /* file vanished concurrently */
    }
  }
  let totalBytes = files.reduce((acc, item) => acc + item.size, 0)
  if (maxTotalBytes > 0 && totalBytes > maxTotalBytes) {
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const file of files) {
      if (totalBytes <= maxTotalBytes) break
      await unlink(file.path).catch(() => undefined)
      totalBytes = Math.max(0, totalBytes - file.size)
      removed += 1
    }
  }
  return { removed, remainingBytes: totalBytes }
}

export function webImageDir(): string {
  const base = join(tmpdir(), 'biu-web')
  if (!getRuntimePolicy().isolateWorkspaceDirs) return base
  const dir = webImageDirForWorkspace(currentRequestWorkspaceId())
  if (!dir) {
    throw new WebError('WEB_PROVIDER_ERROR', '云端模式缺少工作区上下文，拒绝写入网页临时缓存')
  }
  return dir
}

function curlAvailable() {
  return new Promise<boolean>((resolve) => {
    const child = spawn('curl', ['--version'], { stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('exit', (code) => resolve(code === 0))
  })
}

let curlOk: Promise<boolean> | undefined
function hasCurl() {
  curlOk ??= curlAvailable()
  return curlOk
}

export type RunCurlOptions = {
  maxStdoutBytes?: number
  watchFile?: { path: string; maxBytes: number }
  killGraceMs?: number
  spawnFn?: (cmd: string, args: string[]) => ChildProcess
}

export function runCurl(argv: string[], signal?: AbortSignal, options: RunCurlOptions = {}) {
  return withWebSlot(signal, () => runCurlUnbounded(argv, signal, options))
}

function runCurlUnbounded(argv: string[], signal?: AbortSignal, options: RunCurlOptions = {}) {
  const maxStdoutBytes = options.maxStdoutBytes ?? maxWebResponseBytes()
  const killGraceMs = options.killGraceMs ?? CURL_KILL_GRACE_MS
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WebError('WEB_ABORTED', 'curl aborted'))
      return
    }
    const child = options.spawnFn
      ? options.spawnFn('curl', argv)
      : spawn('curl', argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    const err: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let terminating = false
    let terminateError: Error | null = null
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    let watchTimer: ReturnType<typeof setInterval> | undefined

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer)
      if (forceTimer) clearTimeout(forceTimer)
      if (watchTimer) clearInterval(watchTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }

    const terminate = (reason: Error) => {
      if (terminating || settled) return
      terminating = true
      terminateError = reason
      try {
        child.kill('SIGTERM')
      } catch {
        /* already exited */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already exited */
        }
        child.stdout?.destroy()
        child.stderr?.destroy()
      }, killGraceMs)
      killTimer.unref?.()
      forceTimer = setTimeout(() => {
        settle(() => reject(reason))
      }, killGraceMs + 500)
      forceTimer.unref?.()
    }

    const onAbort = () => {
      terminate(new WebError('WEB_ABORTED', 'curl aborted'))
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (options.watchFile) {
      const { path: watchPath, maxBytes } = options.watchFile
      watchTimer = setInterval(() => {
        if (settled || terminating) return
        void stat(watchPath)
          .then((info) => {
            if (info.size > maxBytes) {
              terminate(new WebError('WEB_PROVIDER_ERROR', `response too large: exceeded ${maxBytes} bytes`))
            }
          })
          .catch(() => undefined)
      }, CURL_FILE_WATCH_MS)
      watchTimer.unref?.()
    }

    child.stdout?.on('data', (chunk) => {
      if (terminating || settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutBytes += buf.byteLength
      if (stdoutBytes > maxStdoutBytes) {
        terminate(new WebError('WEB_PROVIDER_ERROR', `response too large: exceeded ${maxStdoutBytes} bytes`))
        return
      }
      chunks.push(buf)
    })

    child.stderr?.on('data', (chunk) => {
      if (stderrBytes >= MAX_CURL_STDERR_BYTES) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const remaining = MAX_CURL_STDERR_BYTES - stderrBytes
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf
      stderrBytes += slice.byteLength
      err.push(slice)
    })

    child.on('error', (error) => {
      settle(() => reject(terminateError ?? error))
    })

    child.on('close', (code) => {
      if (terminateError) {
        settle(() => reject(terminateError!))
        return
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(err).toString('utf8').slice(0, 200)
        if (code === 28 || /timed?\s*out/i.test(stderrText)) {
          notifyWebTimeout()
        }
        settle(() =>
          reject(new Error(`curl exited ${code}: ${stderrText}`)),
        )
        return
      }
      settle(() => resolve(Buffer.concat(chunks, stdoutBytes).toString('utf8')))
    })
  })
}

const UA = fetchHeaders()['User-Agent']

export type LoadTextOptions = {
  method?: 'GET' | 'POST'
  body?: string
  headers?: Record<string, string>
  signal?: AbortSignal
  maxBytes?: number
  /** Test/internal hook to exercise the curl path deterministically. */
  forceCurl?: boolean
  spawnFn?: RunCurlOptions['spawnFn']
}

async function fetchText(url: string, init: LoadTextOptions) {
  const maxBytes = init.maxBytes ?? maxWebResponseBytes()
  return withWebSlot(init.signal, async () => {
    try {
      const res = await fetch(url, {
        method: init.method ?? 'GET',
        body: init.body,
        headers: fetchHeaders(init.headers),
        signal: combineSignals(init.signal),
        redirect: 'follow',
      })
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined)
        throw new Error(`HTTP ${res.status} ${url}`)
      }
      const bytes = await readResponseBytesCapped(res, maxBytes)
      return bytes.toString('utf8')
    } catch (error) {
      if (isWebTimeoutError(error, init.signal)) notifyWebTimeout()
      throw error
    }
  })
}

export async function loadText(url: string, init: LoadTextOptions = {}) {
  const maxBytes = init.maxBytes ?? maxWebResponseBytes()
  if (isVitestRuntime() && !init.forceCurl) return fetchText(url, { ...init, maxBytes })
  const method = init.method ?? 'GET'
  if (init.forceCurl || (await hasCurl())) {
    const argv = [
      '-sS',
      '--compressed',
      '--proto',
      '=http,https',
      '--proto-redir',
      '=http,https',
      '--max-time',
      '15',
      '--max-filesize',
      String(maxBytes),
      '-A',
      UA,
      '-H',
      'Accept-Language: zh-CN,zh;q=0.9,en;q=0.8',
    ]
    for (const [key, value] of Object.entries(init.headers ?? {})) {
      if (method === 'POST' && key.toLowerCase() === 'content-type') continue
      argv.push('-H', `${key}: ${value}`)
    }
    if (method === 'POST') argv.push('--data', init.body ?? '')
    else argv.push('-L')
    argv.push(url)
    return runCurl(argv, init.signal, {
      maxStdoutBytes: maxBytes,
      ...(init.spawnFn ? { spawnFn: init.spawnFn } : {}),
    })
  }
  return fetchText(url, { ...init, maxBytes })
}

export async function loadJson(url: string, signal?: AbortSignal) {
  const text = await loadText(url, { signal, headers: { Accept: 'application/json' } })
  return JSON.parse(text) as unknown
}

export type ResolvedTarget = {
  hostname: string
  port: number
  address?: string
  family?: 4 | 6
}

export function buildCurlResolveArg(target?: ResolvedTarget): string | null {
  if (!target?.address) return null
  const host = target.hostname.replace(/^\[|\]$/g, '').trim().toLowerCase()
  const ip = target.address.replace(/^\[|\]$/g, '').trim()
  if (!host || !ip || isIP(host) !== 0 || isIP(ip) === 0) return null
  if (/[\s:/\\]/.test(host)) return null
  const port = Number.isInteger(target.port) && target.port > 0 && target.port <= 65535 ? target.port : 80
  const formattedIp = ip.includes(':') ? `[${ip}]` : ip
  return `${host}:${port}:${formattedIp}`
}

export function createPinnedLookup(target: ResolvedTarget): LookupFunction {
  const expectedHost = target.hostname.replace(/^\[|\]$/g, '').trim().toLowerCase()
  const pinnedIp = target.address?.replace(/^\[|\]$/g, '').trim() ?? ''
  const family = target.family ?? (pinnedIp.includes(':') ? 6 : 4)
  return (hostname, options, callback) => {
    const clean = hostname.replace(/^\[|\]$/g, '').trim().toLowerCase()
    const cb = typeof options === 'function' ? options : callback
    const wantAll = typeof options === 'object' && options !== null && Boolean(options.all)
    if (!pinnedIp || clean !== expectedHost) {
      const err = new WebError('WEB_BLOCKED_URL', `refusing unpinned DNS lookup for ${hostname}`)
      if (wantAll) (cb as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(err as NodeJS.ErrnoException, [])
      else (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(err as NodeJS.ErrnoException, '', 4)
      return
    }
    if (wantAll) {
      ;(cb as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(null, [
        { address: pinnedIp, family },
      ])
    } else {
      ;(cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, pinnedIp, family)
    }
  }
}

export type LoadRawOptions = {
  signal?: AbortSignal
  headers?: Record<string, string>
  validateUrl?: (url: string) => Promise<ResolvedTarget | void> | ResolvedTarget | void
  resolvedTarget?: ResolvedTarget
  maxBytes?: number
  /** Test/internal hook to exercise the curl path deterministically. */
  forceCurl?: boolean
  spawnFn?: RunCurlOptions['spawnFn']
}

function resolveRedirectTarget(location: string, currentUrl: string): string {
  try {
    return new URL(location, currentUrl).href
  } catch {
    throw new WebError('WEB_INVALID_URL', `invalid redirect location: ${location}`)
  }
}

export async function fetchPinnedOnce(
  rawUrl: string,
  target: ResolvedTarget,
  opts: { headers?: Record<string, string>; signal?: AbortSignal; maxBytes: number },
): Promise<{ status: number; location: string | null; type: string; bytes: Buffer }> {
  const parsed = new URL(rawUrl)
  const isHttps = parsed.protocol === 'https:'
  const reqFn = isHttps ? httpsRequest : httpRequest
  const lookup = createPinnedLookup(target)
  return new Promise((resolve, reject) => {
    let settled = false
    const settleResolve = (val: { status: number; location: string | null; type: string; bytes: Buffer }) => {
      if (settled) return
      settled = true
      resolve(val)
    }
    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const req = reqFn(
      parsed,
      {
        method: 'GET',
        headers: fetchHeaders(opts.headers),
        signal: opts.signal,
        lookup,
        ...(isHttps ? { servername: parsed.hostname } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 200
        const locationHeader = res.headers.location
        const location = Array.isArray(locationHeader) ? (locationHeader[0] ?? null) : (locationHeader ?? null)
        const typeHeader = res.headers['content-type']
        const type = Array.isArray(typeHeader) ? (typeHeader[0] ?? '') : (typeHeader ?? '')
        if (REDIRECT_STATUSES.has(status) && location) {
          res.resume()
          settleResolve({ status, location, type, bytes: Buffer.alloc(0) })
          return
        }
        const declared = Number(res.headers['content-length'])
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          res.destroy()
          settleReject(new WebError('WEB_PROVIDER_ERROR', `response too large: ${declared} bytes (max ${opts.maxBytes})`))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        let ended = false
        const onData = (chunk: Buffer | string) => {
          if (settled) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.byteLength
          if (total > opts.maxBytes) {
            chunks.length = 0
            res.off('data', onData)
            res.destroy()
            settleReject(new WebError('WEB_PROVIDER_ERROR', `response too large: exceeded ${opts.maxBytes} bytes`))
            return
          }
          chunks.push(buf)
        }
        const onEnd = () => {
          ended = true
          const out = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
          chunks.length = 0
          settleResolve({ status, location, type, bytes: out })
        }
        const onAborted = () => {
          chunks.length = 0
          settleReject(new WebError('WEB_PROVIDER_ERROR', 'upstream response aborted prematurely'))
        }
        const onClose = () => {
          if (!ended && !settled) {
            chunks.length = 0
            settleReject(new WebError('WEB_PROVIDER_ERROR', 'upstream connection closed prematurely'))
          }
        }
        res.on('data', onData)
        res.on('end', onEnd)
        res.on('aborted', onAborted)
        res.on('close', onClose)
        res.on('error', (err) => {
          chunks.length = 0
          settleReject(err)
        })
      },
    )
    req.on('error', settleReject)
    req.end()
  })
}

async function fetchRaw(url: string, init: LoadRawOptions = {}) {
  const maxBytes = init.maxBytes ?? maxWebResponseBytes()
  return withWebSlot(init.signal, async () => {
    try {
      let currentUrl = url
      let currentTarget = init.resolvedTarget
      const usePinnedNodeHttp = Object.is(globalThis.fetch, NATIVE_FETCH)
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const combinedSignal = combineSignals(init.signal)
        if (usePinnedNodeHttp && currentTarget?.address) {
          const res = await fetchPinnedOnce(currentUrl, currentTarget, {
            headers: init.headers,
            signal: combinedSignal,
            maxBytes,
          })
          if (init.validateUrl && REDIRECT_STATUSES.has(res.status) && res.location) {
            if (hop >= MAX_REDIRECTS) {
              throw new WebError('WEB_PROVIDER_ERROR', `too many redirects (max ${MAX_REDIRECTS})`)
            }
            const nextUrl = resolveRedirectTarget(res.location, currentUrl)
            const nextTarget = await init.validateUrl(nextUrl)
            currentUrl = nextUrl
            currentTarget = nextTarget ?? undefined
            continue
          }
          return {
            status: res.status,
            url: currentUrl,
            type: res.type,
            bytes: res.bytes,
          }
        }

        const res = await fetch(currentUrl, {
          headers: fetchHeaders(init.headers),
          signal: combinedSignal,
          redirect: init.validateUrl ? 'manual' : 'follow',
        })
        if (init.validateUrl && REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get('location')
          if (!location) {
            const bytes = await readResponseBytesCapped(res, maxBytes)
            return { status: res.status, url: res.url || currentUrl, type: res.headers.get('content-type') ?? '', bytes }
          }
          void res.body?.cancel().catch(() => undefined)
          if (hop >= MAX_REDIRECTS) {
            throw new WebError('WEB_PROVIDER_ERROR', `too many redirects (max ${MAX_REDIRECTS})`)
          }
          const nextUrl = resolveRedirectTarget(location, currentUrl)
          const nextTarget = await init.validateUrl(nextUrl)
          currentUrl = nextUrl
          currentTarget = nextTarget ?? undefined
          continue
        }
        const bytes = await readResponseBytesCapped(res, maxBytes)
        return {
          status: res.status,
          url: res.url || currentUrl,
          type: res.headers.get('content-type') ?? '',
          bytes,
        }
      }
      throw new WebError('WEB_PROVIDER_ERROR', `too many redirects (max ${MAX_REDIRECTS})`)
    } catch (error) {
      if (isWebTimeoutError(error, init.signal)) notifyWebTimeout()
      throw error
    }
  })
}

export type LoadRawResult = {
  status: number
  url: string
  type: string
  bytes: Buffer
  truncated?: boolean
}

export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  const head = bytes.toString('utf8', 0, Math.min(256, bytes.length)).trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return null
}

function isCurlTimeoutError(error: unknown): boolean {
  return error instanceof Error && /^curl exited 28\b/.test(error.message)
}

async function readPartialHtmlOnTimeout(dest: string, maxBytes: number): Promise<Buffer | null> {
  let fileInfo
  try {
    fileInfo = await stat(dest)
  } catch {
    return null
  }
  if (fileInfo.size < PARTIAL_HTML_MIN_BYTES || fileInfo.size > maxBytes) {
    return null
  }
  let bytes: Buffer
  try {
    bytes = await readFile(dest)
  } catch {
    return null
  }
  if (bytes.byteLength < PARTIAL_HTML_MIN_BYTES || bytes.byteLength > maxBytes) {
    return null
  }
  if (sniffImageMime(bytes)) {
    return null
  }
  const probe = bytes.subarray(0, Math.min(PARTIAL_BINARY_SNIFF_BYTES, bytes.byteLength))
  if (probe.includes(0)) {
    return null
  }
  return bytes
}

export async function loadRaw(url: string, init: LoadRawOptions = {}): Promise<LoadRawResult> {
  const maxBytes = init.maxBytes ?? maxWebResponseBytes()
  if (isVitestRuntime() && !init.forceCurl) return fetchRaw(url, { ...init, maxBytes })
  if (init.forceCurl || (await hasCurl())) {
    const dir = webImageDir()
    await mkdir(dir, { recursive: true })
    let currentUrl = url
    let currentTarget = init.resolvedTarget
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const dest = join(dir, `page-${Date.now()}-${Math.random().toString(16).slice(2)}`)
      try {
        const resolveArg = buildCurlResolveArg(currentTarget)
        const argv = [
          '-sS',
          '--compressed',
          '--proto',
          '=http,https',
          '--proto-redir',
          '=http,https',
          ...(resolveArg ? ['--resolve', resolveArg] : []),
          ...(init.validateUrl ? [] : ['-L']),
          '--max-time',
          '20',
          '--max-filesize',
          String(maxBytes),
          '-A',
          UA,
          '-o',
          dest,
          '-w',
          '%{http_code}\n%{content_type}\n%{url_effective}\n%{redirect_url}',
        ]
        for (const [key, value] of Object.entries(init.headers ?? {})) {
          argv.push('-H', `${key}: ${value}`)
        }
        argv.push(currentUrl)
        let metaText: string
        try {
          metaText = await runCurl(argv, init.signal, {
            maxStdoutBytes: 64 * 1024,
            watchFile: { path: dest, maxBytes },
            ...(init.spawnFn ? { spawnFn: init.spawnFn } : {}),
          })
        } catch (error) {
          if (!init.signal?.aborted && isCurlTimeoutError(error) && !looksLikeImageUrl(currentUrl)) {
            const partial = await readPartialHtmlOnTimeout(dest, maxBytes)
            if (partial) {
              return {
                status: 200,
                url: currentUrl,
                type: 'text/html; charset=utf-8',
                bytes: partial,
                truncated: true,
              }
            }
          }
          throw error
        }
        const meta = metaText.split('\n')
        const status = Number(meta[0]?.trim() || 0) || 200
        const type = (meta[1] || '').trim()
        const finalUrl = (meta[2] || currentUrl).trim() || currentUrl
        const redirectUrl = (meta[3] || '').trim()

        if (init.validateUrl && REDIRECT_STATUSES.has(status) && redirectUrl) {
          if (hop >= MAX_REDIRECTS) {
            throw new WebError('WEB_PROVIDER_ERROR', `too many redirects (max ${MAX_REDIRECTS})`)
          }
          const nextUrl = resolveRedirectTarget(redirectUrl, currentUrl)
          const nextTarget = await init.validateUrl(nextUrl)
          currentUrl = nextUrl
          currentTarget = nextTarget ?? undefined
          continue
        }

        const fileInfo = await stat(dest)
        if (fileInfo.size > maxBytes) {
          throw new WebError('WEB_PROVIDER_ERROR', `response too large: ${fileInfo.size} bytes (max ${maxBytes})`)
        }
        const bytes = await readFile(dest)
        const sniffed = sniffImageMime(bytes)
        return {
          status,
          url: finalUrl,
          type: type || sniffed || '',
          bytes,
        }
      } finally {
        await unlink(dest).catch(() => undefined)
      }
    }
    throw new WebError('WEB_PROVIDER_ERROR', `too many redirects (max ${MAX_REDIRECTS})`)
  }
  return fetchRaw(url, { ...init, maxBytes })
}
