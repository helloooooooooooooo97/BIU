import { promisify } from 'node:util'
import {
  brotliCompress,
  brotliCompressSync,
  brotliDecompress,
  constants as zlibConstants,
  gunzip,
  gzip,
  gzipSync,
} from 'node:zlib'
import { LRUCache } from 'lru-cache'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)
const brotliDecompressAsync = promisify(brotliDecompress)
const gunzipAsync = promisify(gunzip)

export type HttpEncoding = 'br' | 'gzip'

export const COMPRESS_MIN_BYTES = 1024
export const MAX_STATIC_COMPRESS_CACHE = 512
export const MAX_STATIC_COMPRESS_BYTES = 64 * 1024 * 1024

const staticCompressCache = new LRUCache<string, Buffer>({
  max: MAX_STATIC_COMPRESS_CACHE,
  maxSize: MAX_STATIC_COMPRESS_BYTES,
  sizeCalculation: (buf) => Math.max(1, buf.byteLength),
})
const inFlightCompress = new Map<string, Promise<Buffer>>()
let staticCompressHits = 0
let staticCompressMisses = 0

/** 解析 Accept-Encoding，优先 br，其次 gzip；显式 q=0 的编码跳过。 */
export function negotiateEncoding(header: string | string[] | undefined): HttpEncoding | null {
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

/** 仅压缩文本 / JS / CSS / JSON / SVG，排除 SSE 流与已压缩图片/字体。 */
export function isCompressibleContentType(contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!mime || mime === 'text/event-stream') return false
  if (mime.startsWith('text/')) return true
  return (
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    mime === 'application/xhtml+xml' ||
    mime === 'image/svg+xml'
  )
}

export function mergeVaryHeader(
  existing: string | string[] | number | undefined,
  ...values: Array<string | string[] | number | undefined>
): string {
  const parts: string[] = []
  const seen = new Set<string>()
  const addRaw = (raw: string | string[] | number | undefined) => {
    if (raw === undefined || raw === null) return
    const items = Array.isArray(raw) ? raw : [String(raw)]
    for (const item of items) {
      for (const token of String(item).split(',')) {
        const clean = token.trim()
        if (!clean) continue
        const key = clean.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        parts.push(clean)
      }
    }
  }
  addRaw(existing)
  for (const val of values) addRaw(val)
  return parts.join(', ')
}

export function getCachedCompressedPayload(cacheKey: string, encoding: HttpEncoding): Buffer | undefined {
  const fullKey = `${cacheKey}\0${encoding}`
  const cached = staticCompressCache.get(fullKey)
  if (cached) {
    staticCompressHits += 1
    return cached
  }
  staticCompressMisses += 1
  return undefined
}

export function clearStaticCompressCacheForTest() {
  staticCompressCache.clear()
  inFlightCompress.clear()
  staticCompressHits = 0
  staticCompressMisses = 0
}

export function getStaticCompressCacheStats(): {
  size: number
  maxSize: number
  bytes: number
  maxBytes: number
  hits: number
  misses: number
} {
  return {
    size: staticCompressCache.size,
    maxSize: MAX_STATIC_COMPRESS_CACHE,
    bytes: staticCompressCache.calculatedSize,
    maxBytes: MAX_STATIC_COMPRESS_BYTES,
    hits: staticCompressHits,
    misses: staticCompressMisses,
  }
}

export function compressPayload(
  data: Buffer,
  encoding: HttpEncoding,
  opts: { cacheKey?: string; quality?: number } = {},
): Buffer {
  if (opts.cacheKey) {
    const cached = staticCompressCache.get(opts.cacheKey)
    if (cached) {
      staticCompressHits += 1
      return cached
    }
    staticCompressMisses += 1
  }
  const compressed =
    encoding === 'br'
      ? brotliCompressSync(data, {
          params: {
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_QUALITY]: opts.quality ?? 4,
          },
        })
      : gzipSync(data, { level: 6 })
  if (opts.cacheKey && compressed.length < data.length && compressed.byteLength <= MAX_STATIC_COMPRESS_BYTES) {
    staticCompressCache.set(opts.cacheKey, compressed)
  }
  return compressed
}

export function encodeHttpPayload(
  data: Buffer,
  contentType: string,
  acceptEncoding: string | string[] | undefined,
  opts: { cacheKey?: string; staticQuality?: number } = {},
): { body: Buffer; encoding: HttpEncoding | null } {
  if (data.length < COMPRESS_MIN_BYTES || !isCompressibleContentType(contentType)) {
    return { body: data, encoding: null }
  }
  const encoding = negotiateEncoding(acceptEncoding)
  if (!encoding) return { body: data, encoding: null }
  const compressed = compressPayload(data, encoding, {
    cacheKey: opts.cacheKey ? `${opts.cacheKey}\0${encoding}` : undefined,
    quality: opts.staticQuality ?? 4,
  })
  if (compressed.length >= data.length) {
    return { body: data, encoding: null }
  }
  return { body: compressed, encoding }
}

/**
 * Non-blocking compression on Node's libuv worker pool so large dynamic API JSON
 * responses never stall the single-threaded event loop or WebSocket delivery.
 * When `cacheKey` is supplied, concurrent cold-start requests coalesce onto a
 * single in-flight Promise (singleflight) so libuv's 4-thread pool is not saturated.
 */
export async function compressPayloadAsync(
  data: Buffer,
  encoding: HttpEncoding,
  opts: { cacheKey?: string; quality?: number; skipMissCount?: boolean } = {},
): Promise<Buffer> {
  const cacheKey = opts.cacheKey
  if (cacheKey) {
    const cached = staticCompressCache.get(cacheKey)
    if (cached) {
      staticCompressHits += 1
      return cached
    }
    if (!opts.skipMissCount) {
      staticCompressMisses += 1
    }
    const existing = inFlightCompress.get(cacheKey)
    if (existing) return existing
  }
  const runCompress = async (): Promise<Buffer> => {
    const compressed =
      encoding === 'br'
        ? await brotliCompressAsync(data, {
            params: {
              [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
              [zlibConstants.BROTLI_PARAM_QUALITY]: opts.quality ?? 3,
            },
          })
        : await gzipAsync(data, { level: 5 })
    if (cacheKey && compressed.length < data.length && compressed.byteLength <= MAX_STATIC_COMPRESS_BYTES) {
      staticCompressCache.set(cacheKey, compressed)
    }
    return compressed
  }
  if (!cacheKey) return runCompress()
  let job!: Promise<Buffer>
  job = (async () => {
    try {
      return await runCompress()
    } finally {
      if (inFlightCompress.get(cacheKey) === job) {
        inFlightCompress.delete(cacheKey)
      }
    }
  })()
  inFlightCompress.set(cacheKey, job)
  return job
}

export async function encodeHttpPayloadAsync(
  data: Buffer,
  contentType: string,
  acceptEncoding: string | string[] | undefined,
  opts: { cacheKey?: string; staticQuality?: number; skipMissCount?: boolean } = {},
): Promise<{ body: Buffer; encoding: HttpEncoding | null }> {
  if (data.length < COMPRESS_MIN_BYTES || !isCompressibleContentType(contentType)) {
    return { body: data, encoding: null }
  }
  const encoding = negotiateEncoding(acceptEncoding)
  if (!encoding) return { body: data, encoding: null }
  const compressed = await compressPayloadAsync(data, encoding, {
    cacheKey: opts.cacheKey ? `${opts.cacheKey}\0${encoding}` : undefined,
    quality: opts.staticQuality ?? 3,
    skipMissCount: opts.skipMissCount,
  })
  if (compressed.length >= data.length) {
    return { body: data, encoding: null }
  }
  return { body: compressed, encoding }
}

/**
 * Safely decompress incoming `Content-Encoding: gzip` or `br` request bodies
 * with strict `maxOutputLength` cap to prevent zip bombs.
 */
export async function decompressHttpBody(
  data: Buffer,
  contentEncoding: string | string[] | undefined,
  maxBytes: number,
): Promise<Buffer> {
  if (!data.length) return data
  const raw = (Array.isArray(contentEncoding) ? contentEncoding.join(',') : String(contentEncoding ?? ''))
    .trim()
    .toLowerCase()
  if (!raw || raw === 'identity') return data
  const opts = maxBytes > 0 ? { maxOutputLength: maxBytes } : {}
  if (raw === 'gzip' || raw === 'x-gzip') {
    return await gunzipAsync(data, opts)
  }
  if (raw === 'br') {
    return await brotliDecompressAsync(data, opts)
  }
  return data
}

/**
 * RFC 7232 weak ETag comparison against an `If-None-Match` header.
 */
export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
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
