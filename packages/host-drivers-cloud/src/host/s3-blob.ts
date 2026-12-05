import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3'
import aws4 from 'aws4'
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
  const path = canonicalQuery ? `${target.canonicalUri}?${canonicalQuery}` : target.canonicalUri

  const reqHeaders: Record<string, string> = {}
  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      if (v !== undefined) reqHeaders[k] = v
    }
  }
  if (input.now) {
    reqHeaders['X-Amz-Date'] = input.now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  }

  const signed = aws4.sign(
    {
      service: 's3',
      region: config.region,
      host: target.host,
      path,
      method: method.toUpperCase(),
      headers: reqHeaders,
      ...(input.body && input.body.length > 0 ? { body: input.body } : {}),
    },
    {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
    },
  )

  const outHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(signed.headers ?? {})) {
    const lower = k.toLowerCase()
    if (lower === 'host' || v === undefined) continue
    outHeaders[lower] = String(v)
  }

  return {
    url: `${target.origin}${signed.path ?? path}`,
    headers: outHeaders,
  }
}

/**
 * Generates an AWS Signature V4 presigned GET URL for an S3 object key via `aws4`.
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
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const signed = aws4.sign(
    {
      service: 's3',
      region: cfg.region,
      host: target.host,
      path: `${target.canonicalUri}?X-Amz-Expires=${expires}&X-Amz-Date=${amzDate}`,
      method: 'GET',
      signQuery: true,
    },
    {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
    },
  )
  return `${target.origin}${signed.path}`
}

function cleanEtag(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().replace(/^W\//, '').replace(/^"+|"+$/g, '')
  return trimmed || undefined
}

function getHttpStatus(error: unknown): number | undefined {
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
  return typeof status === 'number' ? status : undefined
}

function isNotFoundError(error: unknown): boolean {
  if (getHttpStatus(error) === 404) return true
  const err = error as { name?: string; Code?: string } | undefined
  return err?.name === 'NoSuchKey' || err?.name === 'NotFound' || err?.Code === 'NoSuchKey' || err?.Code === 'NotFound'
}

function formatS3Error(method: string, objectKey: string, error: unknown): Error {
  const status = getHttpStatus(error)
  const msg = error instanceof Error ? error.message : String(error)
  if (status !== undefined) {
    return new Error(`S3 ${method} ${objectKey || '/'} failed with HTTP ${status}${msg ? `: ${msg}` : ''}`, {
      cause: error,
    })
  }
  return error instanceof Error ? error : new Error(msg)
}

interface SmithyHttpRequest {
  protocol: string
  hostname: string
  port?: number
  path: string
  query?: Record<string, string | string[] | null>
  method: string
  headers: Record<string, string>
  body?: unknown
}

function createFetchRequestHandler(fetchImpl: typeof fetch): NonNullable<S3ClientConfig['requestHandler']> {
  return {
    async handle(request: SmithyHttpRequest, options?: { abortSignal?: AbortSignal }) {
      const portPart = request.port ? `:${request.port}` : ''
      const queryEntries: string[] = []
      if (request.query) {
        for (const [k, v] of Object.entries(request.query)) {
          if (v === null || v === undefined) continue
          if (Array.isArray(v)) {
            for (const item of v) queryEntries.push(`${encodeRfc3986(k)}=${encodeRfc3986(item)}`)
          } else {
            queryEntries.push(`${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
          }
        }
      }
      const qs = queryEntries.length > 0 ? `?${queryEntries.join('&')}` : ''
      const url = `${request.protocol}//${request.hostname}${portPart}${request.path}${qs}`

      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(request.headers ?? {})) {
        if (k.toLowerCase() === 'host') continue
        headers[k] = v
      }

      const method = request.method.toUpperCase()
      const hasBody = method !== 'GET' && method !== 'HEAD' && request.body !== undefined
      const body: BodyInit | undefined = hasBody
        ? Buffer.isBuffer(request.body) || request.body instanceof Uint8Array
          ? new Uint8Array(request.body)
          : String(request.body)
        : undefined

      const res = await fetchImpl(url, {
        method,
        headers,
        body,
        signal: options?.abortSignal,
      })

      const resHeaders: Record<string, string> = {}
      res.headers.forEach((value, key) => {
        resHeaders[key.toLowerCase()] = value
      })

      const resBuf = Buffer.from(await res.arrayBuffer())
      return {
        response: {
          statusCode: res.status,
          reason: res.statusText,
          headers: resHeaders,
          body: Readable.from([resBuf]),
        },
      }
    },
  } as NonNullable<S3ClientConfig['requestHandler']>
}

export class S3BlobDriver extends Service implements BlobStorePort {
  readonly driver = 's3'
  private readonly cfg: ResolvedS3Config
  private readonly s3: S3Client
  private fallbackProcessSecret: Buffer | null = null

  constructor(ctx: Context, config?: S3BlobConfig) {
    super(ctx, 'blob')
    this.cfg = resolveS3Config(config)
    this.s3 = new S3Client({
      region: this.cfg.region,
      ...(this.cfg.endpoint ? { endpoint: this.cfg.endpoint } : {}),
      forcePathStyle: this.cfg.forcePathStyle,
      ...(this.cfg.accessKeyId || this.cfg.secretAccessKey
        ? {
            credentials: {
              accessKeyId: this.cfg.accessKeyId,
              secretAccessKey: this.cfg.secretAccessKey,
              ...(this.cfg.sessionToken ? { sessionToken: this.cfg.sessionToken } : {}),
            },
          }
        : {}),
      maxAttempts: this.cfg.maxRetries + 1,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(this.cfg.fetchImpl !== globalThis.fetch
        ? { requestHandler: createFetchRequestHandler(this.cfg.fetchImpl) }
        : {}),
    })

    ctx.effect(() => {
      return () => {
        this.s3.destroy()
      }
    }, 'driver-blob-s3.dispose')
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

  private sendOptions() {
    return { abortSignal: AbortSignal.timeout(this.cfg.requestTimeoutMs) }
  }

  async put(
    key: string,
    data: Buffer | Uint8Array | string,
    opts?: { contentType?: string; rootDir?: string },
  ): Promise<BlobObjectMeta> {
    const relKey = normalizeBlobKey(key)
    const buf = toBufferView(data)
    const fullKey = this.toFullKey(relKey)
    const contentType = opts?.contentType || 'application/octet-stream'
    try {
      const res = await this.s3.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: fullKey,
          Body: buf,
          ContentType: contentType,
        }),
        this.sendOptions(),
      )
      return {
        key: relKey,
        size: buf.length,
        contentType: opts?.contentType,
        etag: cleanEtag(res.ETag) || contentAddressHash(buf),
        updatedAt: Date.now(),
      }
    } catch (error) {
      throw formatS3Error('PUT', fullKey, error)
    }
  }

  async get(key: string): Promise<Buffer | null> {
    const relKey = normalizeBlobKey(key)
    const fullKey = this.toFullKey(relKey)
    try {
      const res = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.cfg.bucket,
          Key: fullKey,
        }),
        this.sendOptions(),
      )
      if (!res.Body) return Buffer.alloc(0)
      const bytes = await res.Body.transformToByteArray()
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    } catch (error) {
      if (isNotFoundError(error)) return null
      throw formatS3Error('GET', fullKey, error)
    }
  }

  async head(key: string): Promise<BlobObjectMeta | null> {
    const relKey = normalizeBlobKey(key)
    const fullKey = this.toFullKey(relKey)
    try {
      const res = await this.s3.send(
        new HeadObjectCommand({
          Bucket: this.cfg.bucket,
          Key: fullKey,
        }),
        this.sendOptions(),
      )
      return {
        key: relKey,
        size: typeof res.ContentLength === 'number' && Number.isFinite(res.ContentLength) ? res.ContentLength : 0,
        contentType: res.ContentType || undefined,
        etag: cleanEtag(res.ETag),
        updatedAt: res.LastModified ? res.LastModified.getTime() : undefined,
      }
    } catch (error) {
      if (isNotFoundError(error)) return null
      throw formatS3Error('HEAD', fullKey, error)
    }
  }

  async delete(key: string): Promise<boolean> {
    const relKey = normalizeBlobKey(key)
    const fullKey = this.toFullKey(relKey)
    try {
      await this.s3.send(
        new DeleteObjectCommand({
          Bucket: this.cfg.bucket,
          Key: fullKey,
        }),
        this.sendOptions(),
      )
      return true
    } catch (error) {
      if (isNotFoundError(error)) return false
      throw formatS3Error('DELETE', fullKey, error)
    }
  }

  async list(prefix = ''): Promise<string[]> {
    const normalized = normalizeListPrefix(prefix)
    const fullPrefix = `${this.cfg.prefix}${normalized}`
    const results: string[] = []
    let continuationToken: string | undefined

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      try {
        const res = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: this.cfg.bucket,
            MaxKeys: 1000,
            ...(fullPrefix ? { Prefix: fullPrefix } : {}),
            ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
          }),
          this.sendOptions(),
        )
        for (const obj of res.Contents ?? []) {
          if (!obj.Key) continue
          const rel = this.stripPrefix(obj.Key)
          if (rel) results.push(rel)
        }
        if (!res.IsTruncated || !res.NextContinuationToken) {
          break
        }
        continuationToken = res.NextContinuationToken
      } catch (error) {
        throw formatS3Error('GET', '', error)
      }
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
