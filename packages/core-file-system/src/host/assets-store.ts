import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { BoundedMap } from '@biu/web-client/cache'
import { assetsRootPath } from '@biu/host-storage/data-dir'
import {
  contentAddressHash,
  hashedAssetRel,
  isHashedAssetName,
  parseIfMatch,
  readContentAddressed,
  readDocument,
  writeContentAddressed,
  writeDocument,
  AssetConflictError,
} from '@biu/host-storage/cas'
import { dataHome } from '@biu/host-runtime/data-paths'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { collectAssetNames, isAssetFileName } from '../asset-refs.ts'

export { collectAssetNames, isAssetFileName, assetNamesFromMarkdown, assetNamesFromHtml } from '../asset-refs.ts'
export { isHashedAssetName, AssetConflictError, parseIfMatch } from '@biu/host-storage/cas'

const FILE_SYSTEM_ASSET_PREFIX = '/api/db/file/'

export function assetHref(name: string) {
  return `${FILE_SYSTEM_ASSET_PREFIX}${encodeURIComponent(name)}`
}

function assetDownloadName(stored: string, suggested?: string | null) {
  const file = String(suggested ?? '')
    .replace(/^.*[/\\]/, '')
    .replace(/[\r\n"]/g, '')
    .trim()
  return file || stored
}

export function assetContentDisposition(stored: string, suggested?: string | null, inline = false) {
  if (inline) return 'inline'
  const file = assetDownloadName(stored, suggested)
  const ext = file.includes('.') ? file.slice(file.lastIndexOf('.')) : ''
  const ascii = /^[\x20-\x7e]+$/.test(file) ? file : `file${ext}`
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file)}`
}

export function mimeOfAsset(name: string) {
  const ext = name.toLowerCase().slice(name.lastIndexOf('.'))
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.pdf') return 'application/pdf'
  if (ext === '.json' || ext === '.excalidraw' || ext === '.timeline') return 'application/json; charset=utf-8'
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8'
  if (ext === '.txt' || ext === '.md') return 'text/plain; charset=utf-8'
  if (ext === '.js' || ext === '.jsx' || ext === '.ts' || ext === '.tsx') return 'text/javascript; charset=utf-8'
  if (ext === '.mp3') return 'audio/mpeg'
  if (ext === '.mp4') return 'video/mp4'
  return 'application/octet-stream'
}

export type OpenedAsset =
  | {
      kind: 'file'
      filePath: string
      size: number
      type: string
      etag: string
      storage: 'hash' | 'name'
      createStream: (range?: { start: number; end: number }) => NodeJS.ReadableStream
    }
  | {
      kind: 'buffer'
      bytes: Buffer
      size: number
      type: string
      etag: string
      storage: 'hash' | 'name'
    }
  | {
      kind: 'not-modified'
      size: number
      type: string
      etag: string
      storage: 'hash' | 'name'
    }

const MAX_DOC_ETAG_CACHE = 256
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export class FileSystemAssets {
  private docEtagCache = new BoundedMap<string, { size: number; mtimeMs: number; etag: string }>(MAX_DOC_ETAG_CACHE)
  private docWriteLocks = new Map<string, Promise<void>>()

  constructor(
    private dir = assetsRootPath(dataHome()),
    private blob?: BlobStorePort,
  ) {}

  private async serializeDocWrite<T>(key: string, run: () => Promise<T>): Promise<T> {
    const prev = this.docWriteLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate, () => gate)
    this.docWriteLocks.set(key, tail)
    await prev
    try {
      return await run()
    } finally {
      release()
      if (this.docWriteLocks.get(key) === tail) this.docWriteLocks.delete(key)
    }
  }

  setBlobStore(blob?: BlobStorePort) {
    this.blob = blob
  }

  blobStore(): BlobStorePort | undefined {
    return this.blob
  }

  private isS3Blob(): boolean {
    return this.blob?.driver === 's3'
  }

  root() {
    return this.dir
  }

  casRoot() {
    return join(this.dir, 'hash')
  }

  docRoot() {
    return join(this.dir, 'name')
  }

  async write(name: string, content: string | Buffer | Uint8Array) {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/') || !isAssetFileName(file)) throw new Error('invalid asset')
    if (this.blob) {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
      const dot = file.lastIndexOf('.')
      const ext = dot > 0 ? file.slice(dot) : ''
      const stored = await this.blob.putCas(buf, this.isS3Blob() ? { ext } : { ext, rootDir: this.casRoot() })
      return { name: stored.name, href: assetHref(stored.name), etag: stored.name, bytes: stored.size, storage: 'hash' as const }
    }
    const written = await writeContentAddressed(this.casRoot(), file, content)
    return { name: written.name, href: assetHref(written.name), etag: written.etag, bytes: written.bytes.length, storage: 'hash' as const }
  }

  async writeDoc(name: string, content: string | Buffer | Uint8Array, opts?: { etag?: string }) {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/') || !isAssetFileName(file)) throw new Error('invalid asset')
    return this.serializeDocWrite(file, async () => {
      if (this.blob) {
        const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
        const nextEtag = contentAddressHash(buf)
        const expected = parseIfMatch(opts?.etag)
        const scopeOpts = this.isS3Blob() ? undefined : { rootDir: this.dir }
        const existing = await this.blob.get(`name/${file}`, scopeOpts)
        const currentEtag = existing ? contentAddressHash(existing) : ''
        if (currentEtag) {
          if (!expected || expected !== currentEtag) {
            throw new AssetConflictError(currentEtag)
          }
        } else if (expected) {
          throw new AssetConflictError('')
        }
        const meta = await this.blob.put(`name/${file}`, buf, { contentType: mimeOfAsset(file), ...scopeOpts })
        this.docEtagCache.delete(join(this.docRoot(), file))
        return { name: file, href: assetHref(file), etag: nextEtag, bytes: meta.size, storage: 'name' as const }
      }
      const written = await writeDocument(this.docRoot(), file, content, opts)
      this.docEtagCache.delete(join(this.docRoot(), file))
      return { name: written.name, href: assetHref(written.name), etag: written.etag, bytes: written.bytes.length, storage: 'name' as const }
    })
  }

  async read(name: string) {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/')) throw new Error('invalid asset')
    if (this.blob) {
      if (!isHashedAssetName(file)) throw new Error(`not found: ${file}`)
      const bytes = await this.blob.getCas(file, this.isS3Blob() ? undefined : { rootDir: this.casRoot() })
      if (!bytes) throw new Error(`ENOENT: asset not found: ${file}`)
      return { bytes, type: mimeOfAsset(file), etag: file, storage: 'hash' as const }
    }
    const { bytes } = await readContentAddressed(this.casRoot(), file)
    return { bytes, type: mimeOfAsset(file), etag: file, storage: 'hash' as const }
  }

  async readDoc(name: string) {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/')) throw new Error('invalid asset')
    if (this.blob) {
      const scopeOpts = this.isS3Blob() ? undefined : { rootDir: this.dir }
      const bytes = await this.blob.get(`name/${file}`, scopeOpts)
      if (!bytes) throw new Error(`ENOENT: doc asset not found: ${file}`)
      return { bytes, type: mimeOfAsset(file), etag: contentAddressHash(bytes), storage: 'name' as const }
    }
    const { bytes, etag } = await readDocument(this.docRoot(), file)
    return { bytes, type: mimeOfAsset(file), etag, storage: 'name' as const }
  }

  async readAny(name: string) {
    const file = basename(name)
    if (isHashedAssetName(file)) {
      try {
        return await this.read(file)
      } catch {
        /* fall through to doc */
      }
    }
    try {
      return await this.readDoc(file)
    } catch {
      return this.read(file)
    }
  }

  private async openLocalHashed(file: string): Promise<OpenedAsset> {
    const filePath = join(this.casRoot(), hashedAssetRel(file))
    const info = await stat(filePath)
    return {
      kind: 'file',
      filePath,
      size: info.size,
      type: mimeOfAsset(file),
      etag: file,
      storage: 'hash',
      createStream: (range) =>
        range ? createReadStream(filePath, { start: range.start, end: range.end }) : createReadStream(filePath),
    }
  }

  private async openLocalDoc(file: string): Promise<OpenedAsset> {
    const filePath = join(this.docRoot(), file)
    const info = await stat(filePath)
    const cached = this.docEtagCache.get(filePath)
    let etag: string
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      etag = cached.etag
    } else {
      const { etag: computed } = await readDocument(this.docRoot(), file)
      etag = computed
      this.docEtagCache.set(filePath, { size: info.size, mtimeMs: info.mtimeMs, etag })
    }
    return {
      kind: 'file',
      filePath,
      size: info.size,
      type: mimeOfAsset(file),
      etag,
      storage: 'name',
      createStream: (range) =>
        range ? createReadStream(filePath, { start: range.start, end: range.end }) : createReadStream(filePath),
    }
  }

  /**
   * Stream-oriented asset opener supporting zero-copy local-fs streaming, Range (206),
   * and zero-read 304 ETag validation without loading entire files into RAM.
   */
  async openAny(name: string, opts?: { matchesEtag?: (quotedEtag: string) => boolean }): Promise<OpenedAsset> {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/')) throw new Error('invalid asset')
    if (this.blob) {
      if (isHashedAssetName(file) && opts?.matchesEtag?.(`"${file}"`)) {
        // Content-addressed blob's ETag is the filename itself: short-circuit 304 without downloading blob bytes.
        return {
          kind: 'not-modified',
          size: 0,
          type: mimeOfAsset(file),
          etag: file,
          storage: 'hash',
        }
      }
      if (!isHashedAssetName(file) && opts?.matchesEtag && typeof this.blob.head === 'function') {
        try {
          const scopeOpts = this.isS3Blob() ? undefined : { rootDir: this.dir }
          const meta = await this.blob.head(`name/${file}`, scopeOpts)
          if (meta?.etag && SHA256_HEX_RE.test(meta.etag) && opts.matchesEtag(`"${meta.etag.toLowerCase()}"`)) {
            return {
              kind: 'not-modified',
              size: meta.size,
              type: mimeOfAsset(file),
              etag: meta.etag.toLowerCase(),
              storage: 'name',
            }
          }
        } catch {
          /* fall through to readAny */
        }
      }
      const loaded = await this.readAny(file)
      if (opts?.matchesEtag?.(`"${loaded.etag}"`)) {
        return {
          kind: 'not-modified',
          size: loaded.bytes.length,
          type: loaded.type,
          etag: loaded.etag,
          storage: loaded.storage,
        }
      }
      return {
        kind: 'buffer',
        bytes: loaded.bytes,
        size: loaded.bytes.length,
        type: loaded.type,
        etag: loaded.etag,
        storage: loaded.storage,
      }
    }
    if (isHashedAssetName(file)) {
      try {
        return await this.openLocalHashed(file)
      } catch {
        /* fall through to doc */
      }
    }
    try {
      return await this.openLocalDoc(file)
    } catch {
      return await this.openLocalHashed(file)
    }
  }
}
