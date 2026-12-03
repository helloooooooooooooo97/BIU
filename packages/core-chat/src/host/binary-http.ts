import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const COMPRESS_MIN_BYTES = 1024

export const IMMUTABLE_PRIVATE_CACHE_CONTROL = 'private, max-age=31536000, immutable'

export type BinaryEncoding = 'br' | 'gzip'

export interface BinaryResponseInput {
  data: Buffer | Uint8Array
  contentType: string
  cacheControl?: string
  contentDisposition?: string
  etag?: string
  extraHeaders?: Record<string, string>
}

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

export function negotiateEncoding(header: string | string[] | undefined): BinaryEncoding | null {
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

export function parseByteRange(
  rangeHeader: string | string[] | undefined,
  totalSize: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const raw = (Array.isArray(rangeHeader) ? rangeHeader[0] : String(rangeHeader ?? '')).trim()
  if (!raw || !raw.toLowerCase().startsWith('bytes=')) return null
  const spec = raw.slice('bytes='.length).split(',')[0]?.trim() ?? ''
  if (!spec || !spec.includes('-')) return null
  const [rawStart, rawEnd] = spec.split('-', 2)
  if (totalSize <= 0) return 'unsatisfiable'
  let start: number
  let end: number
  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd)
    if (!Number.isInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Number(rawEnd) : totalSize - 1
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return 'unsatisfiable'
    }
    end = Math.min(end, totalSize - 1)
  }
  return { start, end }
}

function formatQuotedEtag(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed
  if (/^W\/".*"$/i.test(trimmed)) return trimmed
  return `"${trimmed.replace(/"/g, '')}"`
}

async function compressPayloadAsync(data: Buffer, encoding: BinaryEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return await brotliCompressAsync(data, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 3,
      },
    })
  }
  return await gzipAsync(data, { level: 5 })
}

/**
 * Serves immutable/binary media & artifact payloads with:
 * - Strong content-hash `ETag` + CORS-safe `304 Not Modified`
 * - `Accept-Ranges: bytes` + `206 Partial Content` / `416 Range Not Satisfiable`
 * - Cross-origin headers (`Access-Control-Allow-Origin: *`, `Cross-Origin-Resource-Policy: cross-origin`)
 * - Non-blocking `br`/`gzip` compression for compressible text/JSON/SVG/Markdown payloads on non-Range requests
 */
export async function sendBinaryResponse(
  route: { req: Pick<IncomingMessage, 'headers'>; res: ServerResponse },
  input: BinaryResponseInput,
): Promise<void> {
  if (route.res.headersSent) return
  const buf = Buffer.isBuffer(input.data)
    ? input.data
    : Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength)
  const quotedEtag = input.etag
    ? formatQuotedEtag(input.etag)
    : `"${createHash('sha256').update(buf).digest('hex').slice(0, 32)}"`
  const compressible = isCompressibleContentType(input.contentType)

  const baseHeaders: Record<string, string> = {
    'cache-control': input.cacheControl ?? IMMUTABLE_PRIVATE_CACHE_CONTROL,
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Expose-Headers': 'ETag, Content-Disposition, Accept-Ranges, Content-Range',
    ...(input.contentDisposition ? { 'content-disposition': input.contentDisposition } : {}),
    ...(input.extraHeaders ?? {}),
  }

  if (matchesIfNoneMatch(route.req?.headers?.['if-none-match'], quotedEtag)) {
    route.res.writeHead(304, {
      ...baseHeaders,
      ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      etag: quotedEtag,
    })
    route.res.end()
    return
  }

  const range = parseByteRange(route.req?.headers?.range, buf.byteLength)
  if (range === 'unsatisfiable') {
    route.res.writeHead(416, {
      ...baseHeaders,
      'content-range': `bytes */${buf.byteLength}`,
      'accept-ranges': 'bytes',
      etag: quotedEtag,
    })
    route.res.end()
    return
  }

  if (range !== null) {
    const slice = buf.subarray(range.start, range.end + 1)
    route.res.writeHead(206, {
      ...baseHeaders,
      'content-type': input.contentType,
      'content-length': String(slice.byteLength),
      'content-range': `bytes ${range.start}-${range.end}/${buf.byteLength}`,
      'accept-ranges': 'bytes',
      etag: quotedEtag,
    })
    route.res.end(slice)
    return
  }

  let outBuf = buf
  let encoding: BinaryEncoding | null = null
  if (compressible && buf.byteLength >= COMPRESS_MIN_BYTES) {
    const negotiated = negotiateEncoding(route.req?.headers?.['accept-encoding'])
    if (negotiated) {
      try {
        const compressed = await compressPayloadAsync(buf, negotiated)
        if (compressed.byteLength < buf.byteLength) {
          outBuf = compressed
          encoding = negotiated
        }
      } catch {
        /* fall back to uncompressed bytes */
      }
    }
  }

  if (route.res.headersSent) return
  route.res.writeHead(200, {
    ...baseHeaders,
    'content-type': input.contentType,
    'content-length': String(outBuf.byteLength),
    'accept-ranges': 'bytes',
    etag: quotedEtag,
    ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
    ...(encoding ? { 'content-encoding': encoding } : {}),
  })
  route.res.end(outBuf)
}
