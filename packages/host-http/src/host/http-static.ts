import { watch, type FSWatcher } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { LRUCache } from 'lru-cache'
import { hostShareProxyUi } from '@biu/host-runtime/env'
import { profilePath } from '@biu/host-storage/data-dir'
import {
  COMPRESS_MIN_BYTES,
  type HttpEncoding,
  encodeHttpPayloadAsync,
  getCachedCompressedPayload,
  isCompressibleContentType,
  matchesIfNoneMatch,
  negotiateEncoding,
} from './compress.ts'

const inFlightHashedAssets = new Map<string, Promise<{ body: Buffer; encoding: HttpEncoding | null }>>()

interface IndexHtmlVariant {
  etag: string
  raw: Buffer
  br?: Buffer | null
  gzip?: Buffer | null
}

interface CachedIndexHtml {
  filePath: string
  rawHtml: string
  mtimeMs: number
  size: number
  checkedAt: number
  dirty: boolean
  watcher: FSWatcher | null
  variants: Map<'light' | 'dark', IndexHtmlVariant>
}

const INDEX_STAT_REVALIDATE_MS = 1_000
const INDEX_HTML_CACHE_MAX_ENTRIES = 16
const PROXY_SHARE_UI_TIMEOUT_MS = 10_000
const indexHtmlCache = new LRUCache<string, CachedIndexHtml>({
  max: INDEX_HTML_CACHE_MAX_ENTRIES,
  dispose: (entry) => {
    try {
      entry.watcher?.close()
    } catch {
      /* ignore watcher close errors */
    }
    entry.watcher = null
  },
})
const inFlightIndexHtml = new Map<string, Promise<CachedIndexHtml>>()

export function getIndexHtmlCacheStats(): { size: number; maxSize: number } {
  return {
    size: indexHtmlCache.size,
    maxSize: INDEX_HTML_CACHE_MAX_ENTRIES,
  }
}

function canWriteResponse(res: ServerResponse): boolean {
  return !res.headersSent && !res.writableEnded && !res.destroyed
}

export function clearIndexHtmlCacheForTest() {
  indexHtmlCache.clear()
  inFlightIndexHtml.clear()
  cachedDocTheme = null
  inFlightDocTheme.clear()
}

function attachIndexWatcher(entry: CachedIndexHtml) {
  if (entry.watcher) return
  try {
    const watcher = watch(entry.filePath, (eventType) => {
      entry.dirty = true
      entry.variants.clear()
      if (eventType === 'rename') {
        try {
          watcher.close()
        } catch {
          /* ignore */
        }
        if (entry.watcher === watcher) entry.watcher = null
      }
    })
    watcher.on('error', () => {
      entry.dirty = true
      try {
        watcher.close()
      } catch {
        /* ignore */
      }
      if (entry.watcher === watcher) entry.watcher = null
    })
    watcher.unref?.()
    entry.watcher = watcher
  } catch {
    entry.watcher = null
  }
}

async function loadIndexHtmlEntry(publicDir: string): Promise<CachedIndexHtml> {
  const filePath = join(publicDir, 'index.html')
  const now = Date.now()
  const existing = indexHtmlCache.get(filePath)
  if (existing && !existing.dirty && existing.watcher && now - existing.checkedAt < INDEX_STAT_REVALIDATE_MS) {
    return existing
  }
  const pending = inFlightIndexHtml.get(filePath)
  if (pending) return pending

  let job!: Promise<CachedIndexHtml>
  job = (async () => {
    try {
      const st = await stat(filePath)
      if (!st.isFile()) throw new Error('index.html is not a file')
      const current = indexHtmlCache.get(filePath)
      if (current && current.mtimeMs === st.mtimeMs && current.size === st.size) {
        current.checkedAt = Date.now()
        current.dirty = false
        attachIndexWatcher(current)
        return current
      }
      const rawHtml = await readFile(filePath, 'utf8')
      if (current) {
        current.rawHtml = rawHtml
        current.mtimeMs = st.mtimeMs
        current.size = st.size
        current.checkedAt = Date.now()
        current.dirty = false
        current.variants.clear()
        attachIndexWatcher(current)
        return current
      }
      const fresh: CachedIndexHtml = {
        filePath,
        rawHtml,
        mtimeMs: st.mtimeMs,
        size: st.size,
        checkedAt: Date.now(),
        dirty: false,
        watcher: null,
        variants: new Map(),
      }
      attachIndexWatcher(fresh)
      indexHtmlCache.set(filePath, fresh)
      return fresh
    } finally {
      if (inFlightIndexHtml.get(filePath) === job) {
        inFlightIndexHtml.delete(filePath)
      }
    }
  })()
  inFlightIndexHtml.set(filePath, job)
  return job
}

async function serveCachedIndexHtml(
  publicDir: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const entry = await loadIndexHtmlEntry(publicDir)
  const theme = await documentThemeAsync()
  let variant = entry.variants.get(theme)
  if (!variant) {
    const raw = Buffer.from(paintDocumentTheme(entry.rawHtml, theme), 'utf8')
    const etag = `W/"idx-${Math.trunc(entry.mtimeMs).toString(36)}-${entry.size.toString(36)}-${theme}"`
    variant = { etag, raw }
    entry.variants.set(theme, variant)
  }
  if (matchesIfNoneMatch(req.headers['if-none-match'], variant.etag)) {
    if (!canWriteResponse(res)) return
    res.writeHead(304, {
      etag: variant.etag,
      'cache-control': 'no-cache',
      vary: 'Accept-Encoding',
    })
    res.end()
    return
  }
  const type = 'text/html; charset=utf-8'
  const acceptEncoding = req.headers['accept-encoding']
  const preferred = variant.raw.length >= COMPRESS_MIN_BYTES ? negotiateEncoding(acceptEncoding) : null
  let outBuf: Buffer = variant.raw
  let encoding: HttpEncoding | null = null
  if (preferred === 'br') {
    if (variant.br === undefined) {
      const encoded = await encodeHttpPayloadAsync(variant.raw, type, 'br', { staticQuality: 4 })
      variant.br = encoded.encoding === 'br' ? encoded.body : null
    }
    if (variant.br) {
      outBuf = variant.br
      encoding = 'br'
    }
  } else if (preferred === 'gzip') {
    if (variant.gzip === undefined) {
      const encoded = await encodeHttpPayloadAsync(variant.raw, type, 'gzip', { staticQuality: 4 })
      variant.gzip = encoded.encoding === 'gzip' ? encoded.body : null
    }
    if (variant.gzip) {
      outBuf = variant.gzip
      encoding = 'gzip'
    }
  }
  const headers: Record<string, string> = {
    'content-type': type,
    'cache-control': 'no-cache',
    etag: variant.etag,
    'content-length': String(outBuf.length),
    vary: 'Accept-Encoding',
  }
  if (encoding) {
    headers['content-encoding'] = encoding
  }
  if (!canWriteResponse(res)) return
  res.writeHead(200, headers)
  res.end(outBuf)
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

function isHashedAssetPath(pathname: string) {
  return /^\/assets\/[^/]+$/.test(pathname) && Boolean(MIME[extname(pathname)])
}

let cachedDocTheme: { file: string; mtimeMs: number; checkedAt: number; theme: 'light' | 'dark' } | null = null
const inFlightDocTheme = new Map<string, Promise<'light' | 'dark'>>()

function cachedDocumentTheme(): 'light' | 'dark' {
  try {
    const file = profilePath()
    if (cachedDocTheme && cachedDocTheme.file === file) {
      return cachedDocTheme.theme
    }
  } catch {
    /* default light */
  }
  return 'light'
}

async function documentThemeAsync(): Promise<'light' | 'dark'> {
  let file: string
  try {
    file = profilePath()
  } catch {
    return 'light'
  }
  const now = Date.now()
  if (cachedDocTheme && cachedDocTheme.file === file && now - cachedDocTheme.checkedAt < 1000) {
    return cachedDocTheme.theme
  }
  const pending = inFlightDocTheme.get(file)
  if (pending) return pending

  let job!: Promise<'light' | 'dark'>
  job = (async (): Promise<'light' | 'dark'> => {
    try {
      let mtimeMs = -1
      try {
        mtimeMs = (await stat(file)).mtimeMs
      } catch {
        mtimeMs = -1
      }
      const checkedAt = Date.now()
      if (cachedDocTheme && cachedDocTheme.file === file && cachedDocTheme.mtimeMs === mtimeMs) {
        cachedDocTheme.checkedAt = checkedAt
        return cachedDocTheme.theme
      }
      const raw = mtimeMs >= 0 ? (JSON.parse(await readFile(file, 'utf8')) as { theme?: unknown }) : {}
      const theme: 'light' | 'dark' = raw.theme === 'dark' ? 'dark' : 'light'
      cachedDocTheme = { file, mtimeMs, checkedAt, theme }
      return theme
    } catch {
      /* default light */
      return 'light'
    } finally {
      if (inFlightDocTheme.get(file) === job) {
        inFlightDocTheme.delete(file)
      }
    }
  })()
  inFlightDocTheme.set(file, job)
  return job
}

export function paintDocumentTheme(html: string, theme: 'light' | 'dark' = cachedDocumentTheme()) {
  return html
    .replace(/\bclass="(?:light|dark)"/, `class="${theme}"`)
    .replace('data-theme-source="static"', 'data-theme-source="server"')
    .replace(/content="(?:light|dark)"/, `content="${theme}"`)
}

async function asHtmlAsync(data: Buffer) {
  const theme = await documentThemeAsync()
  return Buffer.from(paintDocumentTheme(data.toString('utf8'), theme))
}

export async function proxyShareUi(pathname: string, res: ServerResponse) {
  if (pathname.startsWith('/api/')) return false
  const base = hostShareProxyUi()
  if (!base) return false
  try {
    const upstream = await fetch(`${base}${pathname}`, {
      signal: AbortSignal.timeout(PROXY_SHARE_UI_TIMEOUT_MS),
    })
    const type = upstream.headers.get('content-type') ?? MIME[extname(pathname)] ?? 'application/octet-stream'
    if (isHashedAssetPath(pathname) && (upstream.status === 404 || type.includes('text/html'))) return false
    let buf = Buffer.from(await upstream.arrayBuffer())
    if (type.includes('text/html')) {
      const html = buf
        .toString('utf8')
        .replace(/<script\b[^>]*\bsrc=["']\/@vite\/client["'][^>]*><\/script>\s*/gi, '')
      buf = await asHtmlAsync(Buffer.from(html))
    }
    if (!canWriteResponse(res)) return true
    res.writeHead(upstream.status, {
      'content-type': type,
      ...(type.includes('text/html') ? { 'cache-control': 'no-store' } : {}),
    })
    res.end(buf)
    return true
  } catch {
    return false
  }
}

export async function serveStatic(
  publicDir: string,
  req: IncomingMessage,
  pathname: string,
  res: ServerResponse,
  shareOnly = false,
) {
  if (pathname.includes('\0')) {
    if (canWriteResponse(res)) res.writeHead(400).end('bad request')
    return
  }
  const relative = (pathname === '/' ? '/index.html' : pathname).replace(/\\/g, '/').replace(/\.\./g, '')
  const acceptEncoding = req.headers['accept-encoding']
  if (relative === '/index.html') {
    try {
      await serveCachedIndexHtml(publicDir, req, res)
      return
    } catch {
      if (canWriteResponse(res)) res.writeHead(404).end('not found')
      return
    }
  }
  try {
    const resolvedRoot = resolve(publicDir)
    const fullPath = resolve(resolvedRoot, '.' + (relative.startsWith('/') ? relative : '/' + relative))
    if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + sep)) {
      if (canWriteResponse(res)) res.writeHead(403).end('forbidden')
      return
    }
    const type = MIME[extname(relative)] ?? 'application/octet-stream'
    const isHtml = type.includes('text/html')
    const hashed = !isHtml && isHashedAssetPath(pathname)
    let outBuf: Buffer
    let encoding: 'br' | 'gzip' | null = null
    if (hashed) {
      const st = await stat(fullPath)
      if (!st.isFile()) throw new Error('not a file')
      const cacheKey = `${publicDir}:${pathname}:${st.mtimeMs}:${st.size}`
      const preferred =
        st.size >= COMPRESS_MIN_BYTES && isCompressibleContentType(type) ? negotiateEncoding(acceptEncoding) : null
      const cached = preferred ? getCachedCompressedPayload(cacheKey, preferred) : undefined
      if (cached && preferred) {
        outBuf = cached
        encoding = preferred
      } else {
        const flightKey = `${cacheKey}\0${preferred ?? 'raw'}`
        let pending = inFlightHashedAssets.get(flightKey)
        if (!pending) {
          let job!: Promise<{ body: Buffer; encoding: HttpEncoding | null }>
          job = (async () => {
            try {
              const data = await readFile(fullPath)
              return await encodeHttpPayloadAsync(data, type, acceptEncoding, {
                cacheKey,
                staticQuality: 6,
                skipMissCount: Boolean(preferred),
              })
            } finally {
              if (inFlightHashedAssets.get(flightKey) === job) {
                inFlightHashedAssets.delete(flightKey)
              }
            }
          })()
          inFlightHashedAssets.set(flightKey, job)
          pending = job
        }
        const encoded = await pending
        outBuf = encoded.body
        encoding = encoded.encoding
      }
    } else {
      let data = await readFile(fullPath)
      if (isHtml) data = await asHtmlAsync(data)
      const encoded = await encodeHttpPayloadAsync(data, type, acceptEncoding, {
        staticQuality: 3,
      })
      outBuf = encoded.body
      encoding = encoded.encoding
    }
    const headers: Record<string, string> = {
      'content-type': type,
      'content-length': String(outBuf.length),
      ...(isHtml
        ? { 'cache-control': 'no-cache' }
        : hashed
          ? { 'cache-control': 'public, max-age=31536000, immutable' }
          : {}),
    }
    if (encoding) {
      headers['content-encoding'] = encoding
      headers.vary = 'Accept-Encoding'
    }
    if (!canWriteResponse(res)) return
    res.writeHead(200, headers)
    res.end(outBuf)
  } catch {
    if (isHashedAssetPath(pathname)) {
      if (canWriteResponse(res)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
      }
      return
    }
    if (shareOnly && !pathname.startsWith('/share')) {
      if (canWriteResponse(res)) res.writeHead(404).end('not found')
      return
    }
    // SPA fallback：前端 History 路由（/login、/register、/agents/:id… 或 /share/:token）回落到内存缓存的 index.html
    try {
      await serveCachedIndexHtml(publicDir, req, res)
    } catch {
      if (canWriteResponse(res)) res.writeHead(404).end('not found')
    }
  }
}
