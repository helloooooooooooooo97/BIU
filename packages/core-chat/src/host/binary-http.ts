import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  COMPRESS_MIN_BYTES,
  compressPayloadAsync,
  isCompressibleContentType,
  matchesIfNoneMatch,
  negotiateEncoding,
  type HttpEncoding,
} from '@biu/host-http/compress'

export const IMMUTABLE_PRIVATE_CACHE_CONTROL = 'private, max-age=31536000, immutable'

export type BinaryEncoding = HttpEncoding

export { isCompressibleContentType, matchesIfNoneMatch, negotiateEncoding }

export interface BinaryResponseInput {
  data: Buffer | Uint8Array
  contentType: string
  cacheControl?: string
  contentDisposition?: string
  etag?: string
  extraHeaders?: Record<string, string>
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
