import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, readFile, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentRequestWorkspaceId } from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { combineSignals, fetchHeaders } from './html.ts'
import { WebError } from './types.ts'

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
export const DEFAULT_MAX_WEB_CONCURRENCY = 16
export const DEFAULT_MAX_WEB_QUEUE = 128
export const DEFAULT_WEB_QUEUE_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_WEB_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_CURL_STDERR_BYTES = 8 * 1024
const CURL_KILL_GRACE_MS = 800
const CURL_FILE_WATCH_MS = 250

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isInteger(raw) && raw > 0 ? raw : fallback
}

export function maxWebConcurrency(): number {
  return positiveIntEnv('BIU_WEB_MAX_CONCURRENCY', DEFAULT_MAX_WEB_CONCURRENCY)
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
  private queue: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
    signal?: AbortSignal
    onAbort?: () => void
    timer?: ReturnType<typeof setTimeout>
  }> = []

  get activeCount() {
    return this.active
  }

  get pendingCount() {
    return this.queue.length
  }

  acquire(
    limit: number,
    signal?: AbortSignal,
    opts?: { maxQueue?: number; queueTimeoutMs?: number },
  ): Promise<() => void> {
    if (limit <= 0) return Promise.resolve(() => {})
    if (signal?.aborted) {
      return Promise.reject(new WebError('WEB_ABORTED', 'aborted while waiting for web request slot'))
    }
    if (this.active < limit) {
      this.active += 1
      return Promise.resolve(this.makeRelease(limit))
    }
    const maxQueue = opts?.maxQueue ?? maxWebQueue()
    if (maxQueue > 0 && this.queue.length >= maxQueue) {
      return Promise.reject(new WebError('WEB_PROVIDER_ERROR', `web request queue full (max ${maxQueue})`))
    }
    const timeoutMs = opts?.queueTimeoutMs ?? webQueueTimeoutMs()
    return new Promise((resolve, reject) => {
      const entry: (typeof this.queue)[number] = { resolve, reject, signal }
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

  private makeRelease(limit: number) {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      while (this.active < limit && this.queue.length > 0) {
        const next = this.queue.shift()!
        if (next.timer) clearTimeout(next.timer)
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
        if (next.signal?.aborted) continue
        this.active += 1
        next.resolve(this.makeRelease(limit))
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
  const release = await webHttpLimiter.acquire(maxWebConcurrency(), signal)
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

export function webImageDir(): string {
  const base = join(tmpdir(), 'biu-web')
  if (!getRuntimePolicy().isolateWorkspaceDirs) return base
  const workspaceId = currentRequestWorkspaceId().trim().replace(/[^a-zA-Z0-9_-]/g, '')
  if (!workspaceId) {
    throw new WebError('WEB_PROVIDER_ERROR', '云端模式缺少工作区上下文，拒绝写入网页临时缓存')
  }
  return join(base, 'workspaces', workspaceId)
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
  if (process.env.VITEST === 'true') return fetchText(url, { ...init, maxBytes })
  const method = init.method ?? 'GET'
  if (await hasCurl()) {
    const argv = [
      '-sS',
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
    return runCurl(argv, init.signal, { maxStdoutBytes: maxBytes })
  }
  return fetchText(url, { ...init, maxBytes })
}

export async function loadJson(url: string, signal?: AbortSignal) {
  const text = await loadText(url, { signal, headers: { Accept: 'application/json' } })
  return JSON.parse(text) as unknown
}

export type LoadRawOptions = {
  signal?: AbortSignal
  headers?: Record<string, string>
  validateUrl?: (url: string) => Promise<void> | void
  maxBytes?: number
}

async function fetchRaw(url: string, init: LoadRawOptions = {}) {
  const maxBytes = init.maxBytes ?? maxWebResponseBytes()
  return withWebSlot(init.signal, async () => {
    try {
      let currentUrl = url
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await fetch(currentUrl, {
          headers: fetchHeaders(init.headers),
          signal: combineSignals(init.signal),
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
          const nextUrl = new URL(location, currentUrl).href
          await init.validateUrl(nextUrl)
          currentUrl = nextUrl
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

function sniffImageType(bytes: Buffer, url: string) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif'
  if (bytes.toString('ascii', 0, 16).includes('WEBP')) return 'image/webp'
  if (bytes.toString('utf8', 0, 200).includes('<svg')) return 'image/svg+xml'
  return url
}

export async function loadRaw(url: string, init: LoadRawOptions = {}) {
  const maxBytes = init.maxBytes ?? maxWebResponseBytes()
  if (process.env.VITEST === 'true') return fetchRaw(url, { ...init, maxBytes })
  if (await hasCurl()) {
    const dir = webImageDir()
    await mkdir(dir, { recursive: true })
    let currentUrl = url
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const dest = join(dir, `page-${Date.now()}-${Math.random().toString(16).slice(2)}`)
      try {
        const argv = [
          '-sS',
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
        const meta = (
          await runCurl(argv, init.signal, {
            maxStdoutBytes: 64 * 1024,
            watchFile: { path: dest, maxBytes },
          })
        ).split('\n')
        const status = Number(meta[0]?.trim() || 0) || 200
        const type = (meta[1] || '').trim()
        const finalUrl = (meta[2] || currentUrl).trim() || currentUrl
        const redirectUrl = (meta[3] || '').trim()

        if (init.validateUrl && REDIRECT_STATUSES.has(status) && redirectUrl) {
          if (hop >= MAX_REDIRECTS) {
            throw new WebError('WEB_PROVIDER_ERROR', `too many redirects (max ${MAX_REDIRECTS})`)
          }
          const nextUrl = new URL(redirectUrl, currentUrl).href
          await init.validateUrl(nextUrl)
          currentUrl = nextUrl
          continue
        }

        const fileInfo = await stat(dest)
        if (fileInfo.size > maxBytes) {
          throw new WebError('WEB_PROVIDER_ERROR', `response too large: ${fileInfo.size} bytes (max ${maxBytes})`)
        }
        const bytes = await readFile(dest)
        const sniffed = sniffImageType(bytes, '')
        return {
          status,
          url: finalUrl,
          type: type || (sniffed.startsWith('image/') ? sniffed : ''),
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
