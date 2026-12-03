import { readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { hostShareProxyUi } from '@biu/host-plugin-loader/env'
import { profilePath } from '@biu/host-plugin-loader/data-dir'
import {
  COMPRESS_MIN_BYTES,
  type HttpEncoding,
  encodeHttpPayloadAsync,
  getCachedCompressedPayload,
  isCompressibleContentType,
  negotiateEncoding,
} from './compress.ts'

const inFlightHashedAssets = new Map<string, Promise<{ body: Buffer; encoding: HttpEncoding | null }>>()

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

function documentTheme(): 'light' | 'dark' {
  try {
    const file = profilePath()
    const now = Date.now()
    if (cachedDocTheme && cachedDocTheme.file === file && now - cachedDocTheme.checkedAt < 1000) {
      return cachedDocTheme.theme
    }
    let mtimeMs = -1
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      mtimeMs = -1
    }
    if (cachedDocTheme && cachedDocTheme.file === file && cachedDocTheme.mtimeMs === mtimeMs) {
      cachedDocTheme.checkedAt = now
      return cachedDocTheme.theme
    }
    const raw = mtimeMs >= 0 ? (JSON.parse(readFileSync(file, 'utf8')) as { theme?: unknown }) : {}
    const theme: 'light' | 'dark' = raw.theme === 'dark' ? 'dark' : 'light'
    cachedDocTheme = { file, mtimeMs, checkedAt: now, theme }
    return theme
  } catch {
    /* default light */
  }
  return 'light'
}

export function paintDocumentTheme(html: string, theme = documentTheme()) {
  return html
    .replace(/\bclass="(?:light|dark)"/, `class="${theme}"`)
    .replace('data-theme-source="static"', 'data-theme-source="server"')
    .replace(/content="(?:light|dark)"/, `content="${theme}"`)
}

function asHtml(data: Buffer) {
  return Buffer.from(paintDocumentTheme(data.toString('utf8')))
}

export async function proxyShareUi(pathname: string, res: ServerResponse) {
  if (pathname.startsWith('/api/')) return false
  const base = hostShareProxyUi()
  if (!base) return false
  try {
    const upstream = await fetch(`${base}${pathname}`)
    const type = upstream.headers.get('content-type') ?? MIME[extname(pathname)] ?? 'application/octet-stream'
    if (isHashedAssetPath(pathname) && (upstream.status === 404 || type.includes('text/html'))) return false
    let buf = Buffer.from(await upstream.arrayBuffer())
    if (type.includes('text/html')) {
      const html = buf
        .toString('utf8')
        .replace(/<script\b[^>]*\bsrc=["']\/@vite\/client["'][^>]*><\/script>\s*/gi, '')
      buf = asHtml(Buffer.from(html))
    }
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
  const relative = (pathname === '/' ? '/index.html' : pathname).replace(/\.\./g, '')
  const acceptEncoding = req.headers['accept-encoding']
  try {
    const fullPath = join(publicDir, relative)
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
      if (isHtml) data = asHtml(data)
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
        ? { 'cache-control': 'no-store' }
        : hashed
          ? { 'cache-control': 'public, max-age=31536000, immutable' }
          : {}),
    }
    if (encoding) {
      headers['content-encoding'] = encoding
      headers.vary = 'Accept-Encoding'
    }
    res.writeHead(200, headers)
    res.end(outBuf)
  } catch {
    if (isHashedAssetPath(pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    if (shareOnly && !pathname.startsWith('/share')) {
      res.writeHead(404).end('not found')
      return
    }
    // SPA fallback：前端 History 路由（/login、/register、/agents/:id… 或 /share/:token）回落到 index.html
    try {
      const data = asHtml(await readFile(join(publicDir, 'index.html')))
      const type = 'text/html; charset=utf-8'
      const { body: outBuf, encoding } = await encodeHttpPayloadAsync(data, type, acceptEncoding)
      const headers: Record<string, string> = {
        'content-type': type,
        'cache-control': 'no-store',
        'content-length': String(outBuf.length),
      }
      if (encoding) {
        headers['content-encoding'] = encoding
        headers.vary = 'Accept-Encoding'
      }
      res.writeHead(200, headers)
      res.end(outBuf)
    } catch {
      res.writeHead(404).end('not found')
    }
  }
}
