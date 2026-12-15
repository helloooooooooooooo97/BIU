import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { Service, type Context } from 'cordis'
import { dataHome } from '@biu/host-runtime/data-paths'
import { assetsRootPath, dataPath } from '@biu/host-storage/data-dir'
import { contentAddressHash, hashedAssetRel, isHashedAssetName } from '@biu/host-storage/cas'
import type { BlobObjectMeta, BlobScopeOptions, BlobSignedTicket, BlobStorePort } from '@biu/host-runtime/ports'

const DEFAULT_ASSET_TICKET_TTL_MS = 15 * 60 * 1000
const MAX_ASSET_TICKET_TTL_MS = 60 * 60 * 1000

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

function normalizeRelKey(key: string): string {
  const cleaned = String(key ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.includes('\0') || cleaned.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`invalid blob key: ${key}`)
  }
  return cleaned
}

function normalizeBlobNamespace(namespace?: string): string {
  const raw = String(namespace ?? '').trim()
  if (!raw) return ''
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.includes('\0')) {
    throw new Error(`invalid blob namespace: ${namespace}`)
  }
  const trimmed = normalized.replace(/\/+$/, '')
  if (!trimmed || trimmed === 'assets') return ''
  const segments = trimmed.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`invalid blob namespace: ${namespace}`)
  }
  return trimmed
}

function resolveInsideRoot(rootDir: string, key: string): string {
  const base = resolve(rootDir)
  const target = resolve(base, normalizeRelKey(key))
  const rel = relative(base, target)
  if (!rel || rel.startsWith('..')) {
    throw new Error(`blob key escapes root: ${key}`)
  }
  return target
}

export class LocalFsBlobDriver extends Service implements BlobStorePort {
  readonly driver = 'local-fs'
  readonly isDistributed = false
  private fallbackProcessSecret: Buffer | null = null
  private readonly defaultRootDir?: string

  constructor(ctx: Context, config?: { rootDir?: string }) {
    super(ctx, 'blob')
    this.defaultRootDir = config?.rootDir
  }

  private root(opts?: BlobScopeOptions): string {
    const ns = normalizeBlobNamespace(opts?.namespace)
    if (opts?.rootDir) return opts.rootDir
    if (this.defaultRootDir) {
      return ns ? resolveInsideRoot(this.defaultRootDir, ns) : this.defaultRootDir
    }
    if (!ns) return assetsRootPath()
    return dataPath(dataHome(), ...ns.split('/'))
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

  private async writeAtomic(target: string, buf: Buffer): Promise<void> {
    await mkdir(dirname(target), { recursive: true })
    const tmp = `${target}.biu-tmp-${process.pid}-${randomBytes(6).toString('hex')}`
    try {
      await writeFile(tmp, buf)
      await rename(tmp, target)
    } catch (error) {
      await unlink(tmp).catch(() => undefined)
      throw error
    }
  }

  async put(
    key: string,
    data: Buffer | Uint8Array | string,
    opts?: BlobScopeOptions & { contentType?: string },
  ): Promise<BlobObjectMeta> {
    const target = resolveInsideRoot(this.root(opts), key)
    const buf = toBufferView(data)
    await this.writeAtomic(target, buf)
    return {
      key: normalizeRelKey(key),
      size: buf.length,
      contentType: opts?.contentType,
      etag: contentAddressHash(buf),
      updatedAt: Date.now(),
    }
  }

  async get(key: string, opts?: BlobScopeOptions): Promise<Buffer | null> {
    const target = resolveInsideRoot(this.root(opts), key)
    try {
      return await readFile(target)
    } catch (error: any) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async head(key: string, opts?: BlobScopeOptions): Promise<BlobObjectMeta | null> {
    const target = resolveInsideRoot(this.root(opts), key)
    try {
      const info = await stat(target)
      if (!info.isFile()) return null
      return {
        key: normalizeRelKey(key),
        size: info.size,
        updatedAt: Math.floor(info.mtimeMs),
      }
    } catch (error: any) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async delete(key: string, opts?: BlobScopeOptions): Promise<boolean> {
    const target = resolveInsideRoot(this.root(opts), key)
    try {
      await unlink(target)
      return true
    } catch (error: any) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }

  async list(prefix = '', opts?: BlobScopeOptions): Promise<string[]> {
    const base = resolve(this.root(opts))
    const normalizedPrefix = prefix.replace(/\\/g, '/').replace(/^\/+/, '')
    const results: string[] = []
    const walk = async (dir: string) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error: any) {
        if (error?.code === 'ENOENT') return
        throw error
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (normalizedPrefix) {
            const relDir = `${relative(base, full).replace(/\\/g, '/')}/`
            if (!relDir.startsWith(normalizedPrefix) && !normalizedPrefix.startsWith(relDir)) {
              continue
            }
          }
          await walk(full)
        } else if (entry.isFile()) {
          if (entry.name.includes('.biu-tmp-')) continue
          const rel = relative(base, full).replace(/\\/g, '/')
          if (!normalizedPrefix || rel.startsWith(normalizedPrefix)) {
            results.push(rel)
          }
        }
      }
    }
    await walk(base)
    results.sort()
    return results
  }

  async putCas(
    data: Buffer | Uint8Array,
    opts?: BlobScopeOptions & { ext?: string; hint?: string },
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
    const sharded = hashedAssetRel(name).replace(/\\/g, '/')
    const useHashPrefix = Boolean(opts?.namespace) || !opts?.rootDir
    const relKey = useHashPrefix ? `hash/${sharded}` : sharded
    const scopeOpts: BlobScopeOptions | undefined =
      opts?.namespace || opts?.rootDir
        ? { ...(opts?.namespace ? { namespace: opts.namespace } : {}), ...(opts?.rootDir ? { rootDir: opts.rootDir } : {}) }
        : undefined
    const existing = await this.head(relKey, scopeOpts)
    if (!existing) {
      const target = resolveInsideRoot(this.root(scopeOpts), relKey)
      await this.writeAtomic(target, buf)
    }
    return { hash, name, size: buf.length }
  }

  async getCas(name: string, opts?: BlobScopeOptions): Promise<Buffer | null> {
    const normalized = String(name ?? '').replace(/\\/g, '/')
    const file = basename(normalized)
    if (!file || file !== normalized || !isHashedAssetName(file)) return null
    const sharded = hashedAssetRel(file).replace(/\\/g, '/')
    const scopeOpts: BlobScopeOptions | undefined =
      opts?.namespace || opts?.rootDir
        ? { ...(opts?.namespace ? { namespace: opts.namespace } : {}), ...(opts?.rootDir ? { rootDir: opts.rootDir } : {}) }
        : undefined
    return (
      (await this.get(`hash/${sharded}`, scopeOpts)) ??
      (await this.get(sharded, scopeOpts)) ??
      this.get(file, scopeOpts)
    )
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

  resolveDownloadUrl(name: string, ticket?: BlobSignedTicket): string {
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

export const name = 'driver-blob-fs'
export const inject = [] as const

export function apply(ctx: Context, config?: { rootDir?: string }) {
  new LocalFsBlobDriver(ctx, config)
}
