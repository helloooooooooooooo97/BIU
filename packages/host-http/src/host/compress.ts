import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'

export type HttpEncoding = 'br' | 'gzip'

export const COMPRESS_MIN_BYTES = 1024
const MAX_STATIC_COMPRESS_CACHE = 96

const staticCompressCache = new Map<string, Buffer>()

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

export function compressPayload(
  data: Buffer,
  encoding: HttpEncoding,
  opts: { cacheKey?: string; quality?: number } = {},
): Buffer {
  if (opts.cacheKey) {
    const cached = staticCompressCache.get(opts.cacheKey)
    if (cached) {
      staticCompressCache.delete(opts.cacheKey)
      staticCompressCache.set(opts.cacheKey, cached)
      return cached
    }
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
  if (opts.cacheKey) {
    if (staticCompressCache.size >= MAX_STATIC_COMPRESS_CACHE) {
      const oldest = staticCompressCache.keys().next().value
      if (oldest !== undefined) staticCompressCache.delete(oldest)
    }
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
