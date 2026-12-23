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
export const DYNAMIC_COMPRESS_MIN_BYTES = 4096
export const DYNAMIC_COMPRESS_MID_MAX_BYTES = 64 * 1024
export const LIBUV_LOAD_SHED_QUEUE_MS = 30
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
let activeDynamicCompressCount = 0
let dynamicCompressShedCount = 0
let libuvQueueMsProvider: (() => number) | null = null

export function getActiveDynamicCompressCount(): number {
  return activeDynamicCompressCount
}

export function getDynamicCompressMaxConcurrency(): number {
  const uvSize = Math.max(1, Number(process.env.UV_THREADPOOL_SIZE) || 4)
  return Math.max(2, Math.floor(uvSize / 2))
}

export function setLibuvQueueMsProvider(provider: (() => number) | null): void {
  libuvQueueMsProvider = provider
}

export function getDynamicCompressStats(): {
  active: number
  maxConcurrency: number
  shedCount: number
} {
  return {
    active: activeDynamicCompressCount,
    maxConcurrency: getDynamicCompressMaxConcurrency(),
    shedCount: dynamicCompressShedCount,
  }
}

export function resetDynamicCompressStatsForTest(): void {
  activeDynamicCompressCount = 0
  dynamicCompressShedCount = 0
  libuvQueueMsProvider = null
}

export function shouldShedDynamicCompress(libuvQueueMs?: number): boolean {
  if (activeDynamicCompressCount >= getDynamicCompressMaxConcurrency()) return true
  const latestQueueMs =
    typeof libuvQueueMs === 'number' && Number.isFinite(libuvQueueMs)
      ? libuvQueueMs
      : libuvQueueMsProvider
        ? libuvQueueMsProvider()
        : 0
  return Number.isFinite(latestQueueMs) && latestQueueMs > LIBUV_LOAD_SHED_QUEUE_MS
}

export function shouldCompressLoopbackHttp(): boolean {
  return process.env.BIU_HTTP_COMPRESS_LOOPBACK === '1'
}

function parseAcceptEncodingQuality(header: string | string[] | undefined): { brQ: number; gzipQ: number } {
  const raw = Array.isArray(header) ? header.join(',') : String(header ?? '')
  if (!raw) return { brQ: 0, gzipQ: 0 }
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
  return { brQ, gzipQ }
}

/** 解析 Accept-Encoding，优先 br，其次 gzip；显式 q=0 的编码跳过。 */
export function negotiateEncoding(header: string | string[] | undefined): HttpEncoding | null {
  const { brQ, gzipQ } = parseAcceptEncodingQuality(header)
  if (brQ > 0 && brQ >= gzipQ) return 'br'
  if (gzipQ > 0) return 'gzip'
  if (brQ > 0) return 'br'
  return null
}

/**
 * Tiered encoding selection for dynamic remote responses:
 * - 4KB–64KB: prefer fast gzip level 1 (fall back to br quality 2 only if gzip not accepted)
 * - >64KB: br quality 2 (when preferred) or gzip level 3
 */
export function negotiateDynamicCompression(
  header: string | string[] | undefined,
  byteLength: number,
): { encoding: HttpEncoding; quality?: number; gzipLevel?: number } | null {
  const { brQ, gzipQ } = parseAcceptEncodingQuality(header)
  if (brQ <= 0 && gzipQ <= 0) return null
  if (byteLength <= DYNAMIC_COMPRESS_MID_MAX_BYTES) {
    if (gzipQ > 0) return { encoding: 'gzip', gzipLevel: 1 }
    if (brQ > 0) return { encoding: 'br', quality: 2 }
    return null
  }
  if (brQ > 0 && brQ >= gzipQ) return { encoding: 'br', quality: 2 }
  if (gzipQ > 0) return { encoding: 'gzip', gzipLevel: 3 }
  return { encoding: 'br', quality: 2 }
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
  opts: { cacheKey?: string; quality?: number; gzipLevel?: number; skipMissCount?: boolean; dynamic?: boolean } = {},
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
    const isDynamic = Boolean(opts.dynamic && !cacheKey)
    if (isDynamic) activeDynamicCompressCount += 1
    try {
      const compressed =
        encoding === 'br'
          ? await brotliCompressAsync(data, {
              params: {
                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                [zlibConstants.BROTLI_PARAM_QUALITY]: opts.quality ?? (cacheKey ? 4 : 2),
              },
            })
          : await gzipAsync(data, { level: opts.gzipLevel ?? (cacheKey ? 5 : 3) })
      if (cacheKey && compressed.length < data.length && compressed.byteLength <= MAX_STATIC_COMPRESS_BYTES) {
        staticCompressCache.set(cacheKey, compressed)
      }
      return compressed
    } finally {
      if (isDynamic && activeDynamicCompressCount > 0) {
        activeDynamicCompressCount -= 1
      }
    }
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
  opts: {
    cacheKey?: string
    staticQuality?: number
    skipMissCount?: boolean
    dynamic?: boolean
    libuvQueueMs?: number
    minBytes?: number
  } = {},
): Promise<{ body: Buffer; encoding: HttpEncoding | null; shed?: boolean }> {
  const isDynamic = Boolean(opts.dynamic && !opts.cacheKey)
  const minBytes = opts.minBytes ?? (isDynamic ? DYNAMIC_COMPRESS_MIN_BYTES : COMPRESS_MIN_BYTES)
  if (data.length < minBytes || !isCompressibleContentType(contentType)) {
    return { body: data, encoding: null }
  }
  if (isDynamic) {
    if (shouldShedDynamicCompress(opts.libuvQueueMs)) {
      dynamicCompressShedCount += 1
      return { body: data, encoding: null, shed: true }
    }
    const tier = negotiateDynamicCompression(acceptEncoding, data.length)
    if (!tier) return { body: data, encoding: null }
    const compressed = await compressPayloadAsync(data, tier.encoding, {
      quality: tier.quality,
      gzipLevel: tier.gzipLevel,
      dynamic: true,
    })
    if (compressed.length >= data.length) {
      return { body: data, encoding: null }
    }
    return { body: compressed, encoding: tier.encoding }
  }
  const encoding = negotiateEncoding(acceptEncoding)
  if (!encoding) return { body: data, encoding: null }
  const compressed = await compressPayloadAsync(data, encoding, {
    cacheKey: opts.cacheKey ? `${opts.cacheKey}\0${encoding}` : undefined,
    quality: opts.staticQuality ?? 4,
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
