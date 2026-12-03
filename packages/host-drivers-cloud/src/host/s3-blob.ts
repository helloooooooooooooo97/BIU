import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { basename } from 'node:path'
import { Service, type Context } from 'cordis'
import {
  contentAddressHash,
  hashedAssetRel,
  isHashedAssetName,
} from '@biu/host-plugin-loader'
import type { BlobObjectMeta, BlobSignedTicket, BlobStorePort } from '@biu/host-plugin-loader/ports'

const DEFAULT_ASSET_TICKET_TTL_MS = 15 * 60 * 1000
const MAX_ASSET_TICKET_TTL_MS = 60 * 60 * 1000
const DEFAULT_PRESIGN_TTL_SEC = 300
const MAX_PRESIGN_TTL_SEC = 7 * 24 * 60 * 60
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_MS = 150
const MAX_LIST_PAGES = 1000
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export interface S3BlobConfig {
  bucket?: string
  endpoint?: string
  region?: string
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  prefix?: string
  forcePathStyle?: boolean
  presignTtlSec?: number
  presignRedirect?: boolean
  publicUrl?: string
  requestTimeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  fetchImpl?: typeof fetch
}

export interface ResolvedS3Config {
  bucket: string
  endpoint?: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  prefix: string
  forcePathStyle: boolean
  presignTtlSec: number
  presignRedirect: boolean
  publicUrl?: string
  requestTimeoutMs: number
  maxRetries: number
  retryBaseDelayMs: number
  fetchImpl: typeof fetch
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (!v) return undefined
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

function normalizePrefix(raw: string | undefined): string {
  const cleaned = String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!cleaned) return ''
  if (cleaned.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`invalid S3 prefix: ${raw}`)
  }
  return `${cleaned}/`
}

export function resolveS3Config(
  config?: S3BlobConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedS3Config {
  const bucket = (config?.bucket ?? env.BIU_S3_BUCKET ?? '').trim()
  if (!bucket) {
    throw new Error('BIU_S3_BUCKET is required to initialize S3BlobDriver')
  }
  const endpointRaw = (config?.endpoint ?? env.BIU_S3_ENDPOINT ?? '').trim()
  const endpoint = endpointRaw ? (endpointRaw.includes('://') ? endpointRaw : `https://${endpointRaw}`) : undefined
  const region = (config?.region ?? env.BIU_S3_REGION ?? 'us-east-1').trim() || 'us-east-1'
  const accessKeyId = (config?.accessKeyId ?? env.BIU_S3_ACCESS_KEY_ID ?? '').trim()
  const secretAccessKey = (config?.secretAccessKey ?? env.BIU_S3_SECRET_ACCESS_KEY ?? '').trim()
  const sessionToken = (config?.sessionToken ?? env.BIU_S3_SESSION_TOKEN ?? '').trim() || undefined
  const prefixRaw = config?.prefix !== undefined ? config.prefix : (env.BIU_S3_PREFIX ?? 'biu/')
  const prefix = normalizePrefix(prefixRaw)

  const envPathStyle = parseBoolEnv(env.BIU_S3_FORCE_PATH_STYLE)
  const forcePathStyle = config?.forcePathStyle ?? envPathStyle ?? Boolean(endpoint)

  const rawTtl = config?.presignTtlSec ?? parsePositiveInt(env.BIU_S3_PRESIGN_TTL_SEC, DEFAULT_PRESIGN_TTL_SEC)
  const presignTtlSec = Math.max(1, Math.min(Math.floor(rawTtl), MAX_PRESIGN_TTL_SEC))

  const presignRedirect = config?.presignRedirect ?? parseBoolEnv(env.BIU_S3_PRESIGN_REDIRECT) ?? false
  const publicUrlRaw = (config?.publicUrl ?? env.BIU_S3_PUBLIC_URL ?? '').trim()
  const publicUrl = publicUrlRaw ? publicUrlRaw.replace(/\/+$/, '') : undefined

  const requestTimeoutMs = Math.max(
    500,
    config?.requestTimeoutMs ?? parsePositiveInt(env.BIU_S3_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
  )
  const maxRetries = Math.max(0, Math.min(5, config?.maxRetries ?? DEFAULT_MAX_RETRIES))
  const retryBaseDelayMs = Math.max(1, config?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS)

  return {
    bucket,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    prefix,
    forcePathStyle,
    presignTtlSec,
    presignRedirect,
    publicUrl,
    requestTimeoutMs,
    maxRetries,
    retryBaseDelayMs,
    fetchImpl: config?.fetchImpl ?? globalThis.fetch,
  }
}

function toBufferView(data: Buffer | Uint8Array | string): Buffer {
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  if (Buffer.isBuffer(data)) return data
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

function casAssetExtension(hint: string): string {
  const file = basename(hint.replace(/\\/g, '/'))
  const dot = file.lastIndexOf('.')
  if (dot <= 0) return ''
  const ext = file.slice(dot).toLowerCase()
  if (!/^\.[a-z0-9]{1,12}$/.test(ext)) throw new Error('invalid asset')
  return ext
}

export function normalizeBlobKey(key: string): string {
  const cleaned = String(key ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`invalid blob key: ${key}`)
  }
  return cleaned
}

function normalizeListPrefix(prefix: string): string {
  const cleaned = String(prefix ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned) return ''
  if (cleaned.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`invalid blob prefix: ${prefix}`)
  }
  return cleaned
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function encodeKeyPath(key: string): string {
  if (!key) return ''
  return key.split('/').map((seg) => encodeRfc3986(seg)).join('/')
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  }
}

function buildS3Target(
  cfg: Pick<ResolvedS3Config, 'bucket' | 'endpoint' | 'region' | 'forcePathStyle'>,
  objectKey: string,
): { origin: string; host: string; canonicalUri: string } {
  const encodedKey = encodeKeyPath(objectKey)
  if (cfg.endpoint) {
    const parsed = new URL(cfg.endpoint)
    const basePath = parsed.pathname.replace(/\/+$/, '')
    if (cfg.forcePathStyle) {
      const bucketSeg = encodeRfc3986(cfg.bucket)
      const canonicalUri = encodedKey
        ? `${basePath}/${bucketSeg}/${encodedKey}`
        : `${basePath}/${bucketSeg}`
      return {
        origin: parsed.origin,
        host: parsed.host,
        canonicalUri,
      }
    }
    const virtualHost = `${cfg.bucket}.${parsed.host}`
    const origin = `${parsed.protocol}//${virtualHost}`
    const canonicalUri = encodedKey ? `${basePath}/${encodedKey}` : (basePath || '/')
    return {
      origin,
      host: virtualHost,
      canonicalUri,
    }
  }

  if (cfg.forcePathStyle) {
    const host = `s3.${cfg.region}.amazonaws.com`
    const bucketSeg = encodeRfc3986(cfg.bucket)
    return {
      origin: `https://${host}`,
      host,
      canonicalUri: encodedKey ? `/${bucketSeg}/${encodedKey}` : `/${bucketSeg}`,
    }
  }

  const host = `${cfg.bucket}.s3.${cfg.region}.amazonaws.com`
  return {
    origin: `https://${host}`,
    host,
    canonicalUri: encodedKey ? `/${encodedKey}` : '/',
  }
}

function buildCanonicalQueryString(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string, service = 's3'): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, service)
  return hmacSha256(kService, 'aws4_request')
}

export interface SignedS3Request {
  url: string
  headers: Record<string, string>
}

export function signAwsV4Request(input: {
  config: Pick<
    ResolvedS3Config,
    'bucket' | 'endpoint' | 'region' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken' | 'forcePathStyle'
  >
  method: string
  objectKey: string
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: Buffer
  now?: Date
}): SignedS3Request {
  const { config, method, objectKey } = input
  const target = buildS3Target(config, objectKey)
  const canonicalQuery = input.query ? buildCanonicalQueryString(input.query) : ''
  const url = canonicalQuery
    ? `${target.origin}${target.canonicalUri}?${canonicalQuery}`
    : `${target.origin}${target.canonicalUri}`

  const payloadHash = input.body && input.body.length > 0 ? sha256Hex(input.body) : EMPTY_SHA256
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date())

  const headerMap = new Map<string, string>()
  headerMap.set('host', target.host)
  headerMap.set('x-amz-content-sha256', payloadHash)
  headerMap.set('x-amz-date', amzDate)
  if (config.sessionToken) {
    headerMap.set('x-amz-security-token', config.sessionToken)
  }
  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      if (v === undefined) continue
      headerMap.set(k.toLowerCase(), v.trim().replace(/\s+/g, ' '))
    }
  }

  const sortedKeys = [...headerMap.keys()].sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap.get(k)!}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const canonicalRequest = [
    method.toUpperCase(),
    target.canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(config.secretAccessKey, dateStamp, config.region, 's3')
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  const outHeaders: Record<string, string> = {}
  for (const [k, v] of headerMap) {
    if (k === 'host') continue
    outHeaders[k] = v
  }
  outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  return { url, headers: outHeaders }
}

/**
 * Generates an AWS Signature V4 presigned GET URL for an S3 object key.
 * Compatible with AWS S3, MinIO, Aliyun OSS, Tencent COS, and Cloudflare R2.
 */
export function createPresignedGetUrl(
  key: string,
  ttlSec?: number,
  config?: S3BlobConfig,
  now: Date = new Date(),
): string {
  const cfg = resolveS3Config(config)
  const relKey = normalizeBlobKey(key)
  const fullKey = `${cfg.prefix}${relKey}`
  return buildPresignedGetUrlForFullKey(cfg, fullKey, ttlSec ?? cfg.presignTtlSec, now)
}

function buildPresignedGetUrlForFullKey(
  cfg: Pick<
    ResolvedS3Config,
    'bucket' | 'endpoint' | 'region' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken' | 'forcePathStyle'
  >,
  fullKey: string,
  ttlSec: number,
  now: Date = new Date(),
): string {
  const expires = Math.max(1, Math.min(Math.floor(ttlSec), MAX_PRESIGN_TTL_SEC))
  const target = buildS3Target(cfg, fullKey)
  const { amzDate, dateStamp } = formatAmzDate(now)
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`

  const queryParams: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  }
  if (cfg.sessionToken) {
    queryParams['X-Amz-Security-Token'] = cfg.sessionToken
  }

  const canonicalQuery = buildCanonicalQueryString(queryParams)
  const canonicalHeaders = `host:${target.host}\n`
  const canonicalRequest = [
    'GET',
    target.canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, 's3')
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  return `${target.origin}${target.canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: {
        if (entity.startsWith('#x')) {
          const code = Number.parseInt(entity.slice(2), 16)
          return Number.isFinite(code) ? String.fromCodePoint(code) : full
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10)
          return Number.isFinite(code) ? String.fromCodePoint(code) : full
        }
        return full
      }
    }
  })
}

export function parseListObjectsV2Xml(xml: string): {
  keys: string[]
  isTruncated: boolean
  nextContinuationToken?: string
} {
  const keys: string[] = []
  const contentsRe = /<Contents\b[^>]*>([\s\S]*?)<\/Contents>/g
  let contentMatch: RegExpExecArray | null
  while ((contentMatch = contentsRe.exec(xml)) !== null) {
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(contentMatch[1]!)
    if (keyMatch?.[1] !== undefined) {
      keys.push(decodeXmlEntities(keyMatch[1]))
    }
  }
  const truncatedMatch = /<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/i.exec(xml)
  const isTruncated = truncatedMatch ? truncatedMatch[1]!.toLowerCase() === 'true' : false
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)
  const nextContinuationToken = tokenMatch?.[1] ? decodeXmlEntities(tokenMatch[1].trim()) : undefined

  return { keys, isTruncated, nextContinuationToken }
}

function cleanEtag(raw: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().replace(/^W\//, '').replace(/^"+|"+$/g, '')
  return trimmed || undefined
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

function computeRetryDelayMs(baseMs: number, attempt: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const sec = Number(retryAfterHeader.trim())
    if (Number.isFinite(sec) && sec > 0 && sec <= 30) {
      return Math.floor(sec * 1000)
    }
  }
  const exp = baseMs * 2 ** attempt
  const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(exp * 0.5)))
  return exp + jitter
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export class S3BlobDriver extends Service implements BlobStorePort {
  readonly driver = 's3'
  private readonly cfg: ResolvedS3Config
  private fallbackProcessSecret: Buffer | null = null

  constructor(ctx: Context, config?: S3BlobConfig) {
    super(ctx, 'blob')
    this.cfg = resolveS3Config(config)
  }

  private toFullKey(relKey: string): string {
    return `${this.cfg.prefix}${relKey}`
  }

  private stripPrefix(fullKey: string): string {
    if (this.cfg.prefix && fullKey.startsWith(this.cfg.prefix)) {
      return fullKey.slice(this.cfg.prefix.length)
    }
    return fullKey
  }

  private signingSecret(): Buffer {
    const configured = String(process.env.BIU_ASSET_SIGN_SECRET ?? '').trim()
    if (configured) return Buffer.from(configured, 'utf8')
    if (!this.fallbackProcessSecret) this.fallbackProcessSecret = randomBytes(32)
    return this.fallbackProcessSecret
  }

  private computeSignature(uid: string, ws: string, exp: number): string {
    return createHmac('sha256', this.signingSecret())
      .update(`biu-asset-v1\n${uid}\n${ws}\n${exp}`)
      .digest('base64url')
  }

  private async sendRequest(input: {
    method: string
    objectKey: string
    query?: Record<string, string>
    headers?: Record<string, string>
    body?: Buffer
    allowNotFound?: boolean
  }): Promise<Response> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.cfg.maxRetries; attempt += 1) {
      const signed = signAwsV4Request({
        config: this.cfg,
        method: input.method,
        objectKey: input.objectKey,
        query: input.query,
        headers: input.headers,
        body: input.body,
      })

      try {
        const res = await this.cfg.fetchImpl(signed.url, {
          method: input.method,
          headers: signed.headers,
          body: input.body ? new Uint8Array(input.body) : undefined,
          signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
        })

        if (res.ok || (input.allowNotFound && res.status === 404)) {
          return res
        }

        if (isRetryableStatus(res.status) && attempt < this.cfg.maxRetries) {
          // Drain body to allow keep-alive socket reuse
          await res.arrayBuffer().catch(() => undefined)
          const delay = computeRetryDelayMs(this.cfg.retryBaseDelayMs, attempt, res.headers.get('retry-after'))
          await sleep(delay)
          continue
        }

        const errText = await res.text().catch(() => '')
        const snippet = errText.replace(/\s+/g, ' ').trim().slice(0, 240)
        throw new Error(
          `S3 ${input.method} ${input.objectKey || '/'} failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
        )
      } catch (error) {
        lastError = error
        const isHttpFailure = error instanceof Error && error.message.startsWith('S3 ')
        if (isHttpFailure || attempt >= this.cfg.maxRetries) {
          throw error
        }
        const delay = computeRetryDelayMs(this.cfg.retryBaseDelayMs, attempt, null)
        await sleep(delay)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  async put(
    key: string,
    data: Buffer | Uint8Array | string,
    opts?: { contentType?: string; rootDir?: string },
  ): Promise<BlobObjectMeta> {
    const relKey = normalizeBlobKey(key)
    const buf = toBufferView(data)
    const contentType = opts?.contentType || 'application/octet-stream'
    const res = await this.sendRequest({
      method: 'PUT',
      objectKey: this.toFullKey(relKey),
      headers: {
        'content-type': contentType,
      },
      body: buf,
    })
    await res.arrayBuffer().catch(() => undefined)
    return {
      key: relKey,
      size: buf.length,
      contentType: opts?.contentType,
      etag: cleanEtag(res.headers.get('etag')) || contentAddressHash(buf),
      updatedAt: Date.now(),
    }
  }

  async get(key: string): Promise<Buffer | null> {
    const relKey = normalizeBlobKey(key)
    const res = await this.sendRequest({
      method: 'GET',
      objectKey: this.toFullKey(relKey),
      allowNotFound: true,
    })
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined)
      return null
    }
    return Buffer.from(await res.arrayBuffer())
  }

  async head(key: string): Promise<BlobObjectMeta | null> {
    const relKey = normalizeBlobKey(key)
    const res = await this.sendRequest({
      method: 'HEAD',
      objectKey: this.toFullKey(relKey),
      allowNotFound: true,
    })
    if (res.status === 404) return null
    const sizeRaw = Number(res.headers.get('content-length') ?? 0)
    const lastModRaw = res.headers.get('last-modified')
    const parsedTime = lastModRaw ? Date.parse(lastModRaw) : Number.NaN
    return {
      key: relKey,
      size: Number.isFinite(sizeRaw) ? sizeRaw : 0,
      contentType: res.headers.get('content-type') || undefined,
      etag: cleanEtag(res.headers.get('etag')),
      updatedAt: Number.isFinite(parsedTime) ? parsedTime : undefined,
    }
  }

  async delete(key: string): Promise<boolean> {
    const relKey = normalizeBlobKey(key)
    const res = await this.sendRequest({
      method: 'DELETE',
      objectKey: this.toFullKey(relKey),
      allowNotFound: true,
    })
    await res.arrayBuffer().catch(() => undefined)
    return res.status !== 404
  }

  async list(prefix = ''): Promise<string[]> {
    const normalized = normalizeListPrefix(prefix)
    const fullPrefix = `${this.cfg.prefix}${normalized}`
    const results: string[] = []
    let continuationToken: string | undefined

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query: Record<string, string> = {
        'list-type': '2',
        'max-keys': '1000',
      }
      if (fullPrefix) query.prefix = fullPrefix
      if (continuationToken) query['continuation-token'] = continuationToken

      const res = await this.sendRequest({
        method: 'GET',
        objectKey: '',
        query,
      })
      const xml = await res.text()
      const parsed = parseListObjectsV2Xml(xml)
      for (const fullKey of parsed.keys) {
        const rel = this.stripPrefix(fullKey)
        if (rel) results.push(rel)
      }
      if (!parsed.isTruncated || !parsed.nextContinuationToken) {
        break
      }
      continuationToken = parsed.nextContinuationToken
    }

    results.sort()
    return results
  }

  async putCas(
    data: Buffer | Uint8Array,
    opts?: { ext?: string; hint?: string; rootDir?: string },
  ): Promise<{ hash: string; name: string; size: number }> {
    const buf = toBufferView(data)
    const hash = contentAddressHash(buf)
    let hint: string
    if (opts?.hint) {
      hint = opts.hint
    } else if (opts?.ext) {
      const trimmed = opts.ext.trim()
      hint = trimmed ? `blob${trimmed.startsWith('.') ? trimmed : `.${trimmed}`}` : 'blob'
    } else {
      hint = 'blob'
    }
    const name = `${hash}${casAssetExtension(hint)}`
    const relKey = hashedAssetRel(name).replace(/\\/g, '/')
    const existing = await this.head(relKey)
    if (!existing) {
      await this.put(relKey, buf)
    }
    return { hash, name, size: buf.length }
  }

  async getCas(name: string): Promise<Buffer | null> {
    const normalized = String(name ?? '').replace(/\\/g, '/')
    const file = basename(normalized)
    if (!file || file !== normalized || !isHashedAssetName(file)) return null
    const relKey = hashedAssetRel(file).replace(/\\/g, '/')
    const sharded = await this.get(relKey)
    if (sharded !== null) return sharded
    return this.get(file)
  }

  signAssetTicket(input: {
    accountId: string
    workspaceId: string
    ttlMs?: number
    now?: number
  }): BlobSignedTicket {
    const uid = input.accountId.trim()
    const ws = input.workspaceId.trim()
    if (!uid || !ws) throw new Error('accountId and workspaceId are required to sign asset ticket')
    const now = input.now ?? Date.now()
    const ttl = Math.max(1_000, Math.min(input.ttlMs ?? DEFAULT_ASSET_TICKET_TTL_MS, MAX_ASSET_TICKET_TTL_MS))
    const exp = now + ttl
    const sig = this.computeSignature(uid, ws, exp)
    return { uid, ws, exp, sig }
  }

  verifyAssetTicket(
    query: URLSearchParams,
    now = Date.now(),
  ): { accountId: string; workspaceId: string } | null {
    const uid = String(query.get('uid') ?? '').trim()
    const ws = String(query.get('ws') ?? '').trim()
    const expRaw = String(query.get('exp') ?? '').trim()
    const sig = String(query.get('sig') ?? '').trim()
    if (!uid || !ws || !expRaw || !sig) return null
    const exp = Number(expRaw)
    if (!Number.isFinite(exp) || exp <= now) return null
    const expected = this.computeSignature(uid, ws, exp)
    const a = Buffer.from(sig, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    return { accountId: uid, workspaceId: ws }
  }

  createPresignedGetUrl(key: string, ttlSec?: number, now: Date = new Date()): string {
    const relKey = normalizeBlobKey(key)
    return buildPresignedGetUrlForFullKey(this.cfg, this.toFullKey(relKey), ttlSec ?? this.cfg.presignTtlSec, now)
  }

  resolveDownloadUrl(name: string, ticket?: BlobSignedTicket): string {
    if (this.cfg.presignRedirect) {
      const normalized = String(name ?? '').replace(/\\/g, '/')
      const file = basename(normalized)
      const relKey = file === normalized && isHashedAssetName(file)
        ? hashedAssetRel(file).replace(/\\/g, '/')
        : normalizeBlobKey(name)
      return this.createPresignedGetUrl(relKey, this.cfg.presignTtlSec)
    }

    if (this.cfg.publicUrl) {
      const normalized = String(name ?? '').replace(/\\/g, '/')
      const file = basename(normalized)
      const relKey = file === normalized && isHashedAssetName(file)
        ? hashedAssetRel(file).replace(/\\/g, '/')
        : normalizeBlobKey(name)
      return `${this.cfg.publicUrl}/${encodeKeyPath(this.toFullKey(relKey))}`
    }

    const safeName = encodeURIComponent(name)
    const base = `/api/db/file/${safeName}`
    if (!ticket) return base
    const qs = new URLSearchParams({
      uid: ticket.uid,
      ws: ticket.ws,
      exp: String(ticket.exp),
      sig: ticket.sig,
    })
    return `${base}?${qs.toString()}`
  }
}

export const name = 'driver-blob-s3'
export const inject = [] as const

export function apply(ctx: Context, config?: S3BlobConfig) {
  new S3BlobDriver(ctx, config)
}
