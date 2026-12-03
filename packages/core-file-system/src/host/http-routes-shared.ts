import { AsyncLocalStorage } from 'node:async_hooks'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import type { Context } from 'cordis'
import type { FileSystemAssets } from './assets-store.ts'
import type { DatabaseService } from './index.ts'
import type { SavedViewsStore } from './saved-views.ts'
import type { SharesStore } from './shares-store.ts'
import type { TagStore } from './tags-store.ts'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const originClientIdStorage = new AsyncLocalStorage<string>()

export function currentOriginClientId(): string {
  return originClientIdStorage.getStore() ?? ''
}

export function extractOriginClientId(headers?: Record<string, string | string[] | undefined>): string {
  if (!headers) return ''
  const raw = headers['x-biu-client-id']
  const value = (Array.isArray(raw) ? raw[0] : String(raw ?? '')).trim()
  return value.length > 0 && value.length <= 128 ? value : ''
}

export function runWithOriginClientId<T>(clientId: string, fn: () => T): T {
  const trimmed = String(clientId ?? '').trim()
  if (!trimmed) return fn()
  return originClientIdStorage.run(trimmed, fn)
}

export type AssetHttpEncoding = 'br' | 'gzip'

export const ASSET_COMPRESS_MIN_BYTES = 1024
const MAX_ASSET_COMPRESS_CACHE = 96
const assetCompressCache = new Map<string, Buffer>()

export function negotiateAssetEncoding(header: string | string[] | undefined): AssetHttpEncoding | null {
  const raw = Array.isArray(header) ? header.join(',') : String(header ?? '')
  if (!raw) return null
  let brQ = 0
  let gzipQ = 0
  for (const part of raw.split(',')) {
    const [rawToken, ...params] = part.trim().toLowerCase().split(';')
    const token = rawToken?.trim()
    if (token !== 'br' && token !== 'gzip') continue
    let q = 1
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim())
      if (m) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    if (token === 'br' && q > brQ) brQ = q
    if (token === 'gzip' && q > gzipQ) gzipQ = q
  }
  if (brQ > 0 && brQ >= gzipQ) return 'br'
  if (gzipQ > 0) return 'gzip'
  if (brQ > 0) return 'br'
  return null
}

export function isCompressibleAssetType(contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!mime || mime === 'text/event-stream') return false
  if (mime.startsWith('text/')) return true
  return (
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    mime === 'image/svg+xml'
  )
}

export function mergeVaryHeader(existing: string | undefined, value: string): string {
  if (!existing) return value
  const parts = existing
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.some((p) => p.toLowerCase() === value.toLowerCase())) return parts.join(', ')
  parts.push(value)
  return parts.join(', ')
}

export async function encodeAssetPayloadAsync(
  data: Buffer,
  contentType: string,
  acceptEncoding: string | string[] | undefined,
  opts: { cacheKey?: string; quality?: number } = {},
): Promise<{ body: Buffer; encoding: AssetHttpEncoding | null }> {
  if (data.length < ASSET_COMPRESS_MIN_BYTES || !isCompressibleAssetType(contentType)) {
    return { body: data, encoding: null }
  }
  const encoding = negotiateAssetEncoding(acceptEncoding)
  if (!encoding) return { body: data, encoding: null }
  const fullKey = opts.cacheKey ? `${opts.cacheKey}\0${encoding}` : undefined
  if (fullKey) {
    const cached = assetCompressCache.get(fullKey)
    if (cached) {
      assetCompressCache.delete(fullKey)
      assetCompressCache.set(fullKey, cached)
      return cached.length < data.length ? { body: cached, encoding } : { body: data, encoding: null }
    }
  }
  const compressed =
    encoding === 'br'
      ? await brotliCompressAsync(data, {
          params: {
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_QUALITY]: opts.quality ?? 3,
          },
        })
      : await gzipAsync(data, { level: 5 })
  if (fullKey) {
    if (assetCompressCache.size >= MAX_ASSET_COMPRESS_CACHE) {
      const oldest = assetCompressCache.keys().next().value
      if (oldest !== undefined) assetCompressCache.delete(oldest)
    }
    assetCompressCache.set(fullKey, compressed)
  }
  if (compressed.length >= data.length) {
    return { body: data, encoding: null }
  }
  return { body: compressed, encoding }
}

export type DatabaseHttpRouteContext = {
  ctx: Context
  db: DatabaseService
  savedViews: SavedViewsStore
  shares: SharesStore
  tags: TagStore
  assets: FileSystemAssets
  activeDataLocation: () => 'device' | 'cloud'
  ensureSeedsForPath: (rawPath: string) => void
  requireSavedViewsPath: (normalized: string) => Promise<void>
}

export function databaseHttpFailure(error: unknown) {
  if (error instanceof Error && typeof (error as Error & { status?: unknown }).status === 'number') {
    const status = (error as Error & { status: number }).status
    const code = status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'
    return { status, body: { error: error.message || String(error), code } } as const
  }
  const message = String(error)
  if (/\bunknown (?:record|collection)\b/.test(message)) {
    return { status: 404, body: { error: 'not found', code: 'NOT_FOUND' } } as const
  }
  if (/\bpermission denied\b/.test(message)) {
    return { status: 403, body: { error: 'permission denied', code: 'FORBIDDEN' } } as const
  }
  return { status: 400, body: { error: message, code: 'BAD_REQUEST' } } as const
}

export function splitPath(path: string): string[] {
  return String(path ?? '').split('/').filter(Boolean)
}

export function matchesHttpEtag(header: string | string[] | undefined, etag: string): boolean {
  const raw = (Array.isArray(header) ? header.join(',') : String(header ?? '')).trim()
  if (!raw || !etag) return false
  if (raw === '*') return true
  const stripWeak = (token: string) => token.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1')
  const target = stripWeak(etag)
  if (!target) return false
  return raw.split(',').some((part) => {
    const t = part.trim()
    return t === '*' || stripWeak(t) === target
  })
}

export async function sendDatabaseRoute(
  route: { query: URLSearchParams; send: (status: number, body: unknown) => void },
  op: () => unknown,
) {
  try {
    route.send(200, await op())
  } catch (error) {
    const failure = databaseHttpFailure(error)
    route.send(failure.status, failure.body)
  }
}
