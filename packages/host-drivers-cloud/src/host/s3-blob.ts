import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { basename } from 'node:path'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import aws4 from 'aws4'
import { Service, type Context } from 'cordis'
import { contentAddressHash, hashedAssetRel, isHashedAssetName } from '@biu/host-storage/cas'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  getObservabilityPort,
  type BlobObjectMeta,
  type BlobSignedTicket,
  type BlobStorePort,
  type ObservabilityPort,
} from '@biu/host-runtime/ports'

const MAX_PRESIGN_TTL_SEC = 7 * 24 * 60 * 60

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
  client?: S3Client
}

const parseBool = (raw?: string) =>
  raw && /^(1|true|yes|on)$/i.test(raw.trim()) ? true : raw && /^(0|false|no|off)$/i.test(raw.trim()) ? false : undefined

const parsePosInt = (raw: string | undefined, fallback: number) => {
  const n = Number(raw?.trim())
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const encodeKeyPath = (key: string) =>
  key.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')

export function normalizeBlobKey(key: string): string {
  const cleaned = String(key ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`invalid blob key: ${key}`)
  }
  return cleaned
}

export function deriveS3RootPrefix(rootDir?: string): string {
  const raw = String(rootDir ?? '').trim()
  if (!raw) return ''
  const normalized = raw.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`invalid blob rootDir: ${rootDir}`)
  }
  const isAbsolute = normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)
  if (!isAbsolute) {
    const safe = segments.filter((seg) => seg !== '.').join('/')
    return safe ? `${safe}/` : ''
  }
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16)
  const tail = segments
    .slice(-2)
    .map((seg) => seg.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '') || '_')
    .join('/')
  return `roots/${hash}/${tail}/`
}

function isTestRuntimeEnv(env: Record<string, string | undefined>): boolean {
  return Boolean(env.VITEST) || env.NODE_ENV === 'test'
}

export function assertS3AssetSignSecretConfigured(
  env: Record<string, string | undefined> = process.env,
  opts?: { hostMode?: 'cloud' | 'desktop' },
): string | null {
  const configured = String(env.BIU_ASSET_SIGN_SECRET ?? '').trim()
  if (configured) return configured
  const hostMode = opts?.hostMode ?? getRuntimePolicy().hostMode
  if (hostMode === 'cloud' && !isTestRuntimeEnv(env)) {
    throw new Error('BIU_ASSET_SIGN_SECRET is required in cloud mode')
  }
  return null
}

export function resolveS3Config(config?: S3BlobConfig, env: Record<string, string | undefined> = process.env) {
  const bucket = (config?.bucket ?? env.BIU_S3_BUCKET ?? '').trim()
  if (!bucket) throw new Error('BIU_S3_BUCKET is required to initialize S3BlobDriver')
  assertS3AssetSignSecretConfigured(env)

  const endpointRaw = (config?.endpoint ?? env.BIU_S3_ENDPOINT ?? '').trim()
  const endpoint = endpointRaw ? (endpointRaw.includes('://') ? endpointRaw : `https://${endpointRaw}`) : undefined
  const prefixRaw = String(config?.prefix !== undefined ? config.prefix : (env.BIU_S3_PREFIX ?? 'biu/'))
    .replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (prefixRaw && prefixRaw.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`invalid S3 prefix: ${config?.prefix ?? env.BIU_S3_PREFIX}`)
  }

  return {
    bucket,
    endpoint,
    region: (config?.region ?? env.BIU_S3_REGION ?? 'us-east-1').trim() || 'us-east-1',
    accessKeyId: (config?.accessKeyId ?? env.BIU_S3_ACCESS_KEY_ID ?? '').trim(),
    secretAccessKey: (config?.secretAccessKey ?? env.BIU_S3_SECRET_ACCESS_KEY ?? '').trim(),
    sessionToken: (config?.sessionToken ?? env.BIU_S3_SESSION_TOKEN ?? '').trim() || undefined,
    prefix: prefixRaw ? `${prefixRaw}/` : '',
    forcePathStyle: config?.forcePathStyle ?? parseBool(env.BIU_S3_FORCE_PATH_STYLE) ?? Boolean(endpoint),
    presignTtlSec: Math.max(1, Math.min(Math.floor(config?.presignTtlSec ?? parsePosInt(env.BIU_S3_PRESIGN_TTL_SEC, 300)), MAX_PRESIGN_TTL_SEC)),
    presignRedirect: config?.presignRedirect ?? parseBool(env.BIU_S3_PRESIGN_REDIRECT) ?? false,
    publicUrl: (config?.publicUrl ?? env.BIU_S3_PUBLIC_URL ?? '').trim().replace(/\/+$/, '') || undefined,
    requestTimeoutMs: Math.max(500, config?.requestTimeoutMs ?? parsePosInt(env.BIU_S3_TIMEOUT_MS, 30_000)),
    maxRetries: Math.max(0, Math.min(5, config?.maxRetries ?? 2)),
  }
}

export type ResolvedS3Config = ReturnType<typeof resolveS3Config>

const toBuffer = (data: Buffer | Uint8Array | string): Buffer =>
  typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)

const cleanEtag = (raw?: string | null) => raw?.trim().replace(/^W\//, '').replace(/^"+|"+$/g, '') || undefined

const httpStatus = (err: unknown): number | undefined => {
  const code = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
  return typeof code === 'number' ? code : undefined
}

const isNotFound = (err: unknown): boolean => {
  const e = err as { name?: string; Code?: string } | undefined
  return httpStatus(err) === 404 || e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.Code === 'NoSuchKey' || e?.Code === 'NotFound'
}

function presignGetUrl(cfg: ResolvedS3Config, fullKey: string, ttlSec: number, now: Date): string {
  const expires = Math.max(1, Math.min(Math.floor(ttlSec), MAX_PRESIGN_TTL_SEC))
  const parsed = cfg.endpoint ? new URL(cfg.endpoint) : null
  const basePath = parsed ? parsed.pathname.replace(/\/+$/, '') : ''
  const host = parsed
    ? (cfg.forcePathStyle ? parsed.host : `${cfg.bucket}.${parsed.host}`)
    : (cfg.forcePathStyle ? `s3.${cfg.region}.amazonaws.com` : `${cfg.bucket}.s3.${cfg.region}.amazonaws.com`)
  const origin = parsed ? (cfg.forcePathStyle ? parsed.origin : `${parsed.protocol}//${host}`) : `https://${host}`
  const uri = cfg.forcePathStyle
    ? `${basePath}/${encodeKeyPath(cfg.bucket)}/${encodeKeyPath(fullKey)}`
    : `${basePath}/${encodeKeyPath(fullKey)}`
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const signed = aws4.sign(
    { service: 's3', region: cfg.region, host, path: `${uri}?X-Amz-Expires=${expires}&X-Amz-Date=${amzDate}`, method: 'GET', signQuery: true },
    { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}) },
  )
  return `${origin}${signed.path}`
}

export class S3BlobDriver extends Service implements BlobStorePort {
  readonly driver = 's3'
  private readonly cfg: ResolvedS3Config
  private readonly s3: S3Client
  private fallbackSecret: Buffer | null = null
  private getsCount = 0
  private putsCount = 0
  private deletesCount = 0
  private errorsCount = 0
  private presignsCount = 0

  constructor(ctx: Context, config?: S3BlobConfig) {
    super(ctx, 'blob')
    this.cfg = resolveS3Config(config)
    const ownsClient = !config?.client
    this.s3 =
      config?.client ??
      new S3Client({
        region: this.cfg.region,
        ...(this.cfg.endpoint ? { endpoint: this.cfg.endpoint } : {}),
        forcePathStyle: this.cfg.forcePathStyle,
        ...(this.cfg.accessKeyId || this.cfg.secretAccessKey
          ? { credentials: { accessKeyId: this.cfg.accessKeyId, secretAccessKey: this.cfg.secretAccessKey, ...(this.cfg.sessionToken ? { sessionToken: this.cfg.sessionToken } : {}) } }
          : {}),
        maxAttempts: this.cfg.maxRetries + 1,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      })
    ctx.effect(() => () => { if (ownsClient) this.s3.destroy() }, 'driver-blob-s3.dispose')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('s3Blob', () => this.getGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'driver-blob-s3.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  getGaugeStats(): {
    gets: number
    puts: number
    deletes: number
    errors: number
    presigns: number
  } {
    return {
      gets: this.getsCount,
      puts: this.putsCount,
      deletes: this.deletesCount,
      errors: this.errorsCount,
      presigns: this.presignsCount,
    }
  }

  private fullKey = (rel: string, rootDir?: string) => `${this.cfg.prefix}${deriveS3RootPrefix(rootDir)}${rel}`

  private async exec<T>(
    method: string,
    key: string,
    fn: (opts: { abortSignal: AbortSignal }) => Promise<T>,
    allowNotFound = false,
  ): Promise<T | null> {
    try {
      return await fn({ abortSignal: AbortSignal.timeout(this.cfg.requestTimeoutMs) })
    } catch (error) {
      if (allowNotFound && isNotFound(error)) return null
      this.errorsCount += 1
      const status = httpStatus(error)
      const msg = error instanceof Error ? error.message : String(error)
      throw status !== undefined
        ? new Error(`S3 ${method} ${key || '/'} failed with HTTP ${status}${msg ? `: ${msg}` : ''}`, { cause: error })
        : (error instanceof Error ? error : new Error(msg))
    }
  }

  private resolveObjectRelKey(name: string): string {
    const normalized = String(name ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    const file = basename(normalized)
    if (file === normalized) {
      return isHashedAssetName(file)
        ? `hash/${hashedAssetRel(file).replace(/\\/g, '/')}`
        : `name/${normalizeBlobKey(file)}`
    }
    return normalizeBlobKey(normalized)
  }

  private computeSignature(uid: string, ws: string, exp: number): string {
    const envSecret = assertS3AssetSignSecretConfigured(process.env)
    const secret = envSecret ? Buffer.from(envSecret, 'utf8') : (this.fallbackSecret ??= randomBytes(32))
    return createHmac('sha256', secret).update(`biu-asset-v1\n${uid}\n${ws}\n${exp}`).digest('base64url')
  }

  async put(key: string, data: Buffer | Uint8Array | string, opts?: { contentType?: string; rootDir?: string }): Promise<BlobObjectMeta> {
    const relKey = normalizeBlobKey(key)
    const buf = toBuffer(data)
    const sha256 = contentAddressHash(buf)
    const fk = this.fullKey(relKey, opts?.rootDir)
    this.putsCount += 1
    await this.exec('PUT', fk, (o) =>
      this.s3.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: fk,
          Body: buf,
          ContentType: opts?.contentType || 'application/octet-stream',
          Metadata: { sha256 },
        }),
        o,
      ),
    )
    return { key: relKey, size: buf.length, contentType: opts?.contentType, etag: sha256, updatedAt: Date.now() }
  }

  async get(key: string, opts?: { rootDir?: string }): Promise<Buffer | null> {
    const fk = this.fullKey(normalizeBlobKey(key), opts?.rootDir)
    this.getsCount += 1
    return this.exec(
      'GET',
      fk,
      async (o) => {
        const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: fk }), o)
        if (!res.Body) return Buffer.alloc(0)
        const signal = o.abortSignal
        if (signal.aborted) {
          throw signal.reason ?? new Error('S3 GET aborted by timeout')
        }
        const bytes = await new Promise<Uint8Array>((resolve, reject) => {
          const onAbort = () => {
            try {
              ;(res.Body as unknown as { destroy?: () => void })?.destroy?.()
            } catch {
              /* ignore */
            }
            reject(signal.reason ?? new Error(`S3 GET ${fk} body read timed out after ${this.cfg.requestTimeoutMs}ms`))
          }
          signal.addEventListener('abort', onAbort, { once: true })
          res.Body!.transformToByteArray().then(
            (data) => {
              signal.removeEventListener('abort', onAbort)
              resolve(data)
            },
            (err) => {
              signal.removeEventListener('abort', onAbort)
              reject(err)
            },
          )
        })
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      },
      true,
    )
  }

  async head(key: string, opts?: { rootDir?: string }): Promise<BlobObjectMeta | null> {
    const relKey = normalizeBlobKey(key)
    const fk = this.fullKey(relKey, opts?.rootDir)
    const res = await this.exec('HEAD', fk, (o) => this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: fk }), o), true)
    if (!res) return null
    const metaSha = String(res.Metadata?.sha256 ?? '').trim().toLowerCase()
    const etag = /^[a-f0-9]{64}$/.test(metaSha) ? metaSha : cleanEtag(res.ETag)
    return {
      key: relKey,
      size: typeof res.ContentLength === 'number' && Number.isFinite(res.ContentLength) ? res.ContentLength : 0,
      contentType: res.ContentType || undefined,
      etag,
      updatedAt: res.LastModified?.getTime(),
    }
  }

  async delete(key: string, opts?: { rootDir?: string }): Promise<boolean> {
    const fk = this.fullKey(normalizeBlobKey(key), opts?.rootDir)
    this.deletesCount += 1
    return (await this.exec('DELETE', fk, (o) => this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: fk }), o), true)) !== null
  }

  async list(prefix = '', opts?: { rootDir?: string }): Promise<string[]> {
    const cleaned = String(prefix ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (cleaned && cleaned.split('/').some((seg) => seg === '.' || seg === '..')) throw new Error(`invalid blob prefix: ${prefix}`)
    const basePrefix = `${this.cfg.prefix}${deriveS3RootPrefix(opts?.rootDir)}`
    const fullPrefix = `${basePrefix}${cleaned}`
    const results: string[] = []
    let token: string | undefined

    for (let page = 0; page < 1000; page += 1) {
      const res = await this.exec('GET', '', (o) =>
        this.s3.send(new ListObjectsV2Command({ Bucket: this.cfg.bucket, MaxKeys: 1000, ...(fullPrefix ? { Prefix: fullPrefix } : {}), ...(token ? { ContinuationToken: token } : {}) }), o),
      )
      for (const obj of res?.Contents ?? []) {
        if (!obj.Key) continue
        const rel = basePrefix && obj.Key.startsWith(basePrefix) ? obj.Key.slice(basePrefix.length) : obj.Key
        if (rel) results.push(rel)
      }
      if (!res?.IsTruncated || !res.NextContinuationToken) break
      token = res.NextContinuationToken
    }
    return results.sort()
  }

  async putCas(data: Buffer | Uint8Array, opts?: { ext?: string; hint?: string; rootDir?: string }): Promise<{ hash: string; name: string; size: number }> {
    const buf = toBuffer(data)
    const hash = contentAddressHash(buf)
    const hint = opts?.hint ?? (opts?.ext?.trim() ? `blob${opts.ext.trim().startsWith('.') ? opts.ext.trim() : `.${opts.ext.trim()}`}` : 'blob')
    const file = basename(hint.replace(/\\/g, '/'))
    const dot = file.lastIndexOf('.')
    const ext = dot > 0 ? file.slice(dot).toLowerCase() : ''
    if (ext && !/^\.[a-z0-9]{1,12}$/.test(ext)) throw new Error('invalid asset')
    const name = `${hash}${ext}`
    const relKey = `hash/${hashedAssetRel(name).replace(/\\/g, '/')}`
    const scopeOpts = opts?.rootDir ? { rootDir: opts.rootDir } : undefined
    if (!(await this.head(relKey, scopeOpts))) await this.put(relKey, buf, scopeOpts)
    return { hash, name, size: buf.length }
  }

  async getCas(name: string, opts?: { rootDir?: string }): Promise<Buffer | null> {
    const normalized = String(name ?? '').replace(/\\/g, '/')
    const file = basename(normalized)
    if (!file || file !== normalized || !isHashedAssetName(file)) return null
    const scopeOpts = opts?.rootDir ? { rootDir: opts.rootDir } : undefined
    const sharded = hashedAssetRel(file).replace(/\\/g, '/')
    return (
      (await this.get(`hash/${sharded}`, scopeOpts)) ??
      (await this.get(sharded, scopeOpts)) ??
      this.get(file, scopeOpts)
    )
  }

  signAssetTicket(input: { accountId: string; workspaceId: string; ttlMs?: number; now?: number }): BlobSignedTicket {
    const uid = input.accountId.trim()
    const ws = input.workspaceId.trim()
    if (!uid || !ws) throw new Error('accountId and workspaceId are required to sign asset ticket')
    const ttl = Math.max(1_000, Math.min(input.ttlMs ?? 15 * 60_000, 60 * 60_000))
    const exp = (input.now ?? Date.now()) + ttl
    return { uid, ws, exp, sig: this.computeSignature(uid, ws, exp) }
  }

  verifyAssetTicket(query: URLSearchParams, now = Date.now()): { accountId: string; workspaceId: string } | null {
    const uid = String(query.get('uid') ?? '').trim()
    const ws = String(query.get('ws') ?? '').trim()
    const exp = Number(String(query.get('exp') ?? '').trim())
    const sig = String(query.get('sig') ?? '').trim()
    if (!uid || !ws || !sig || !Number.isFinite(exp) || exp <= now) return null
    const a = Buffer.from(sig, 'utf8')
    const b = Buffer.from(this.computeSignature(uid, ws, exp), 'utf8')
    return a.length === b.length && timingSafeEqual(a, b) ? { accountId: uid, workspaceId: ws } : null
  }

  createPresignedGetUrl(key: string, ttlSec?: number, now = new Date()): string {
    const fk = this.fullKey(normalizeBlobKey(key))
    this.presignsCount += 1
    return presignGetUrl(this.cfg, fk, ttlSec ?? this.cfg.presignTtlSec, now)
  }

  resolveDownloadUrl(name: string, ticket?: BlobSignedTicket): string {
    if (this.cfg.presignRedirect) return this.createPresignedGetUrl(this.resolveObjectRelKey(name), this.cfg.presignTtlSec)
    if (this.cfg.publicUrl) return `${this.cfg.publicUrl}/${encodeKeyPath(this.fullKey(this.resolveObjectRelKey(name)))}`
    const base = `/api/db/file/${encodeURIComponent(name)}`
    if (!ticket) return base
    return `${base}?${new URLSearchParams({ uid: ticket.uid, ws: ticket.ws, exp: String(ticket.exp), sig: ticket.sig })}`
  }
}

export const name = 'driver-blob-s3'
export const inject = [] as const
export function apply(ctx: Context, config?: S3BlobConfig) {
  new S3BlobDriver(ctx, config)
}
