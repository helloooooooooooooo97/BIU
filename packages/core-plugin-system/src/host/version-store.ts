import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { BoundedMap } from '@biu/web-client/cache'
import type { StoreManifestFields } from './plugin-create.ts'
import { pathExists } from './plugin-manifest-io.ts'
import { buildZipArchiveAsync, type ZipEntry } from './zip.ts'

const SKIP_DIRS = new Set(['node_modules', '.git', '.DS_Store'])
const SKIP_RELEASE_NAMES = new Set(['.git', '.DS_Store'])

export type SourceSnapshotEntry = {
  seq: number
  label: string
  sourceHash: string
  createdAt: number
  actorId?: string
  fileCount: number
  bytes: number
  files: string[]
  note?: string
}

export type ReleaseSnapshotEntry = {
  seq: number
  label: string
  codeHash: string
  sourceHash?: string
  createdAt: number
  actorId?: string
  hasWeb: boolean
  hasHost: boolean
  bytes: number
  manifest: StoreManifestFields
  note?: string
}

export type TakedownRecord = {
  active: boolean
  reason: string
  by: string
  at: number
}

export type PluginVersionIndex = {
  pluginId: string
  nextSourceSeq: number
  nextReleaseSeq: number
  sources: SourceSnapshotEntry[]
  releases: ReleaseSnapshotEntry[]
  publicReleases?: string[]
  takedown?: TakedownRecord
}

function emptyIndex(pluginId: string): PluginVersionIndex {
  return {
    pluginId,
    nextSourceSeq: 1,
    nextReleaseSeq: 1,
    sources: [],
    releases: [],
  }
}

function isSafePluginId(id: string) {
  return /^[a-z][a-z0-9-]{1,40}$/.test(id)
}

function isSafeHash(hash: string) {
  return /^[0-9a-f]{6,64}$/.test(hash)
}

async function collectFiles(
  rootDir: string,
  skipNames: Set<string>,
): Promise<Array<{ rel: string; full: string; bytes: number }>> {
  if (!(await pathExists(rootDir))) return []
  const out: Array<{ rel: string; full: string; bytes: number }> = []
  const walk = async (dir: string, prefix: string) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (skipNames.has(entry.name)) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        const info = await stat(full)
        out.push({ rel, full, bytes: info.size })
      }
    }
  }
  await walk(rootDir, '')
  return out
}

export async function computeSourceTreeHash(sandboxDir: string): Promise<{
  sourceHash: string
  files: Array<{ rel: string; full: string; bytes: number }>
  totalBytes: number
}> {
  const files = await collectFiles(sandboxDir, SKIP_DIRS)
  const buffers = await Promise.all(files.map((item) => readFile(item.full)))
  const hash = createHash('sha256')
  let totalBytes = 0
  for (let i = 0; i < files.length; i++) {
    const item = files[i]!
    hash.update(item.rel)
    hash.update('\0')
    hash.update(buffers[i]!)
    hash.update('\0')
    totalBytes += item.bytes
  }
  return {
    sourceHash: hash.digest('hex').slice(0, 16),
    files,
    totalBytes,
  }
}

const MAX_INDEX_CACHE_ENTRIES = 2048
const MAX_VERIFIED_RELEASE_DIRS = 4096

/**
 * 不可变内容寻址插件版本仓（.plugin-versions/<pluginId>/）：
 * - sources/<sourceHash>/ : 每次源码内容哈希变化自动去重归档（s1, s2, ...），支持源码回溯
 * - releases/<codeHash>/  : 每次打包产物哈希变化自动去重归档（v1, v2, ...），供用户按版本安装、锁定运行与下载
 * - index.json            : 该插件的源码快照索引、发布版本索引、合规强制下架状态
 */
type CachedIndexEntry = {
  index: PluginVersionIndex
  mtimeMs: number
  size: number
}

export interface PluginVersionStoreOptions {
  /** Distributed/object BlobStorePort used in cloud mode so multiple pods share plugin releases without a shared PVC. */
  blob?: BlobStorePort | (() => BlobStorePort | undefined)
  /** Explicit override to force or disable blob-backed release storage. */
  useBlob?: boolean
}

export class PluginVersionStore {
  private readonly indexCache = new BoundedMap<string, CachedIndexEntry>(MAX_INDEX_CACHE_ENTRIES)
  private readonly verifiedReleaseDirs = new Set<string>()
  private readonly pluginLocks = new Map<string, Promise<void>>()
  private dirWatcher: FSWatcher | null = null
  private watcherAttempted = false

  constructor(
    readonly versionsDir: string,
    private readonly options?: PluginVersionStoreOptions,
  ) {}

  private resolveBlobStore(): BlobStorePort | null {
    const raw = typeof this.options?.blob === 'function' ? this.options.blob() : this.options?.blob
    if (!raw) return null
    if (this.options?.useBlob !== undefined) return this.options.useBlob ? raw : null
    if (getRuntimeCapabilities().isCloudMode || raw.isDistributed === true) return raw
    return null
  }

  isBlobBacked(): boolean {
    return this.resolveBlobStore() !== null
  }

  private blobIndexKey(pluginId: string): string {
    if (!isSafePluginId(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`)
    return `plugins/${pluginId}/index.json`
  }

  private blobReleasePrefix(pluginId: string, codeHash: string): string {
    if (!isSafePluginId(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`)
    if (!isSafeHash(codeHash)) throw new Error(`invalid release hash: ${codeHash}`)
    return `plugins/${pluginId}/releases/${codeHash}/`
  }

  private blobSourcePrefix(pluginId: string, sourceHash: string): string {
    if (!isSafePluginId(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`)
    if (!isSafeHash(sourceHash)) throw new Error(`invalid source hash: ${sourceHash}`)
    return `plugins/${pluginId}/sources/${sourceHash}/`
  }

  private normalizeSafeRelPath(rel: string): string | null {
    const normalized = posix.normalize(String(rel ?? '').replace(/\\/g, '/')).replace(/^\/+/, '')
    if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) {
      return null
    }
    return normalized
  }

  private withPluginLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pluginLocks.get(pluginId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.pluginLocks.set(pluginId, tail)
    void tail
      .finally(() => {
        if (this.pluginLocks.get(pluginId) === tail) this.pluginLocks.delete(pluginId)
      })
      .catch(() => undefined)
    return next
  }

  private ensureWatcher() {
    if (this.dirWatcher || this.watcherAttempted) return
    if (!existsSync(this.versionsDir)) return
    this.watcherAttempted = true
    try {
      const watcher = watch(this.versionsDir, { recursive: true }, (_event, filename) => {
        const rel = typeof filename === 'string' ? filename : ''
        if (!rel) {
          this.indexCache.clear()
          return
        }
        const firstSeg = rel.replace(/\\/g, '/').replace(/^\/+/, '').split('/')[0] ?? ''
        if (!firstSeg || !isSafePluginId(firstSeg)) return
        const cached = this.indexCache.get(firstSeg)
        if (!cached) return
        // Compare stat to avoid invalidating on our own just-written index.json
        try {
          const st = statSync(this.indexPath(firstSeg))
          if (st.mtimeMs === cached.mtimeMs && st.size === cached.size) return
        } catch {
          // File removed or unreadable -> fall through to invalidate
        }
        this.indexCache.delete(firstSeg)
      })
      watcher.on('error', () => {
        try {
          watcher.close()
        } catch {
          /* ignore */
        }
        if (this.dirWatcher === watcher) {
          this.dirWatcher = null
          this.watcherAttempted = false
        }
      })
      watcher.unref?.()
      this.dirWatcher = watcher
    } catch {
      this.dirWatcher = null
    }
  }

  dispose() {
    if (this.dirWatcher) {
      try {
        this.dirWatcher.close()
      } catch {
        /* ignore */
      }
      this.dirWatcher = null
    }
    this.watcherAttempted = false
  }

  private cacheIndex(pluginId: string, index: PluginVersionIndex, mtimeMs = -1, size = -1) {
    this.indexCache.set(pluginId, { index, mtimeMs, size })
  }

  private rememberReleaseDir(dir: string) {
    if (this.verifiedReleaseDirs.has(dir)) return
    if (this.verifiedReleaseDirs.size >= MAX_VERIFIED_RELEASE_DIRS) {
      const oldest = this.verifiedReleaseDirs.values().next().value
      if (oldest !== undefined) this.verifiedReleaseDirs.delete(oldest)
    }
    this.verifiedReleaseDirs.add(dir)
  }

  /** 清除指定插件或全部插件的 index.json 与 release 目录缓存。 */
  invalidateIndex(pluginId?: string) {
    if (!pluginId) {
      this.indexCache.clear()
      this.verifiedReleaseDirs.clear()
      return
    }
    this.indexCache.delete(pluginId)
    const prefix = `${join(this.versionsDir, pluginId, 'releases')}${sep}`
    for (const dir of this.verifiedReleaseDirs) {
      if (dir.startsWith(prefix)) this.verifiedReleaseDirs.delete(dir)
    }
  }

  pluginRoot(pluginId: string) {
    if (!isSafePluginId(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`)
    return join(this.versionsDir, pluginId)
  }

  indexPath(pluginId: string) {
    return join(this.pluginRoot(pluginId), 'index.json')
  }

  sourceDir(pluginId: string, sourceHash: string) {
    if (!isSafeHash(sourceHash)) throw new Error(`invalid source hash: ${sourceHash}`)
    return join(this.pluginRoot(pluginId), 'sources', sourceHash)
  }

  releaseDir(pluginId: string, codeHash: string) {
    if (!isSafeHash(codeHash)) throw new Error(`invalid release hash: ${codeHash}`)
    return join(this.pluginRoot(pluginId), 'releases', codeHash)
  }

  private parseIndexRaw(pluginId: string, rawText: string): PluginVersionIndex {
    const raw = JSON.parse(rawText) as Partial<PluginVersionIndex>
    const sources = Array.isArray(raw.sources) ? raw.sources : []
    const releases = Array.isArray(raw.releases) ? raw.releases : []
    const maxSourceSeq = sources.reduce((m, s) => Math.max(m, Number(s.seq) || 0), 0)
    const maxReleaseSeq = releases.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0)
    return {
      pluginId,
      nextSourceSeq: Math.max(Number(raw.nextSourceSeq) || 1, maxSourceSeq + 1),
      nextReleaseSeq: Math.max(Number(raw.nextReleaseSeq) || 1, maxReleaseSeq + 1),
      sources,
      releases,
      ...(Array.isArray(raw.publicReleases)
        ? { publicReleases: raw.publicReleases.map(String).filter((h) => isSafeHash(h)) }
        : {}),
      ...(raw.takedown && typeof raw.takedown === 'object' ? { takedown: raw.takedown } : {}),
    }
  }

  readIndex(pluginId: string): PluginVersionIndex {
    if (!isSafePluginId(pluginId)) return emptyIndex(pluginId)
    const cached = this.indexCache.get(pluginId)
    if (cached) return cached.index
    this.ensureWatcher()
    const file = this.indexPath(pluginId)
    let parsed: PluginVersionIndex
    let mtimeMs = -1
    let size = -1
    try {
      const st = statSync(file)
      mtimeMs = st.mtimeMs
      size = st.size
      parsed = this.parseIndexRaw(pluginId, readFileSync(file, 'utf8'))
    } catch {
      parsed = emptyIndex(pluginId)
    }
    this.cacheIndex(pluginId, parsed, mtimeMs, size)
    return parsed
  }

  async readIndexAsync(pluginId: string): Promise<PluginVersionIndex> {
    if (!isSafePluginId(pluginId)) return emptyIndex(pluginId)
    const blob = this.resolveBlobStore()
    if (blob) {
      let parsed: PluginVersionIndex
      try {
        const buf = await blob.get(this.blobIndexKey(pluginId))
        parsed = buf ? this.parseIndexRaw(pluginId, buf.toString('utf8')) : emptyIndex(pluginId)
      } catch {
        parsed = emptyIndex(pluginId)
      }
      this.cacheIndex(pluginId, parsed, -1, -1)
      return parsed
    }
    const cached = this.indexCache.get(pluginId)
    if (cached) return cached.index
    this.ensureWatcher()
    const file = this.indexPath(pluginId)
    let parsed: PluginVersionIndex
    let mtimeMs = -1
    let size = -1
    try {
      const [st, raw] = await Promise.all([stat(file), readFile(file, 'utf8')])
      mtimeMs = st.mtimeMs
      size = st.size
      parsed = this.parseIndexRaw(pluginId, raw)
    } catch {
      parsed = emptyIndex(pluginId)
    }
    this.cacheIndex(pluginId, parsed, mtimeMs, size)
    return parsed
  }

  private writeIndex(index: PluginVersionIndex) {
    const file = this.indexPath(index.pluginId)
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`)
    renameSync(tmp, file)
    let mtimeMs = -1
    let size = -1
    try {
      const st = statSync(file)
      mtimeMs = st.mtimeMs
      size = st.size
    } catch {
      /* ignore */
    }
    this.cacheIndex(index.pluginId, structuredClone(index), mtimeMs, size)
    this.ensureWatcher()
  }

  private async writeIndexAsync(index: PluginVersionIndex) {
    const blob = this.resolveBlobStore()
    if (blob) {
      await blob.put(this.blobIndexKey(index.pluginId), `${JSON.stringify(index, null, 2)}\n`, {
        contentType: 'application/json; charset=utf-8',
      })
      this.cacheIndex(index.pluginId, structuredClone(index), -1, -1)
      return
    }
    const file = this.indexPath(index.pluginId)
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    await writeFile(tmp, `${JSON.stringify(index, null, 2)}\n`)
    await rename(tmp, file)
    let mtimeMs = -1
    let size = -1
    try {
      const st = await stat(file)
      mtimeMs = st.mtimeMs
      size = st.size
    } catch {
      /* ignore */
    }
    this.cacheIndex(index.pluginId, structuredClone(index), mtimeMs, size)
    this.ensureWatcher()
  }

  /** 按源码内容哈希检测变更：哈希未变则直接复用已有快照，不产生重复记录。 */
  async captureSourceSnapshot(
    pluginId: string,
    sandboxDir: string,
    opts?: { actorId?: string; note?: string; now?: number },
  ): Promise<{ created: boolean; entry: SourceSnapshotEntry } | null> {
    if (!isSafePluginId(pluginId) || !(await pathExists(sandboxDir))) return null
    return this.withPluginLock(pluginId, async () => {
      if (!(await pathExists(sandboxDir))) return null
      const { sourceHash, files, totalBytes } = await computeSourceTreeHash(sandboxDir)
      if (files.length === 0) return null
      const index = structuredClone(await this.readIndexAsync(pluginId))
      const existing = index.sources.find((item) => item.sourceHash === sourceHash)
      const blob = this.resolveBlobStore()
      if (blob) {
        const prefix = this.blobSourcePrefix(pluginId, sourceHash)
        const existingKeys = await blob.list(prefix)
        if (existing && existingKeys.length > 0) {
          return { created: false, entry: existing }
        }
        if (existingKeys.length === 0) {
          for (const item of files) {
            const safeRel = this.normalizeSafeRelPath(item.rel)
            if (!safeRel) continue
            await blob.put(`${prefix}${safeRel}`, await readFile(item.full))
          }
        }
        if (existing) {
          return { created: false, entry: existing }
        }
        const seq = index.nextSourceSeq
        const entry: SourceSnapshotEntry = {
          seq,
          label: `s${seq}`,
          sourceHash,
          createdAt: opts?.now ?? Date.now(),
          ...(opts?.actorId ? { actorId: opts.actorId } : {}),
          fileCount: files.length,
          bytes: totalBytes,
          files: files.map((f) => f.rel),
          ...(opts?.note ? { note: opts.note } : {}),
        }
        index.nextSourceSeq = seq + 1
        index.sources.push(entry)
        await this.writeIndexAsync(index)
        return { created: true, entry }
      }
      const dest = this.sourceDir(pluginId, sourceHash)
      const destExists = await pathExists(dest)
      if (existing && destExists) {
        return { created: false, entry: existing }
      }
      if (!destExists) {
        const staging = `${dest}.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
        await mkdir(staging, { recursive: true })
        try {
          for (const item of files) {
            const target = join(staging, item.rel)
            await mkdir(dirname(target), { recursive: true })
            await cp(item.full, target)
          }
          await mkdir(dirname(dest), { recursive: true })
          await rm(dest, { recursive: true, force: true })
          await cp(staging, dest, { recursive: true })
        } finally {
          await rm(staging, { recursive: true, force: true })
        }
      }
      if (existing) {
        return { created: false, entry: existing }
      }
      const seq = index.nextSourceSeq
      const entry: SourceSnapshotEntry = {
        seq,
        label: `s${seq}`,
        sourceHash,
        createdAt: opts?.now ?? Date.now(),
        ...(opts?.actorId ? { actorId: opts.actorId } : {}),
        fileCount: files.length,
        bytes: totalBytes,
        files: files.map((f) => f.rel),
        ...(opts?.note ? { note: opts.note } : {}),
      }
      index.nextSourceSeq = seq + 1
      index.sources.push(entry)
      await this.writeIndexAsync(index)
      return { created: true, entry }
    })
  }

  /** 按打包产物哈希归档不可变发布版本：相同 codeHash 幂等复用，不刷重复版本号。 */
  async captureReleaseSnapshot(
    pluginId: string,
    packedDir: string,
    codeHash: string,
    opts: {
      manifest: StoreManifestFields
      sourceHash?: string
      actorId?: string
      note?: string
      now?: number
      /** true 时直接将 staging 目录原子移入版本仓（零冗余拷贝），复用已有快照时自动清理 staging。 */
      moveSource?: boolean
    },
  ): Promise<{ created: boolean; entry: ReleaseSnapshotEntry; dir: string }> {
    if (!isSafePluginId(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`)
    if (!isSafeHash(codeHash)) throw new Error(`invalid release hash: ${codeHash}`)
    if (!(await pathExists(packedDir))) throw new Error(`packed dir not found: ${packedDir}`)

    return this.withPluginLock(pluginId, async () => {
      if (!(await pathExists(packedDir))) throw new Error(`packed dir not found: ${packedDir}`)
      const index = structuredClone(await this.readIndexAsync(pluginId))
      const dest = this.releaseDir(pluginId, codeHash)
      const existing = index.releases.find((item) => item.codeHash === codeHash)
      const blob = this.resolveBlobStore()

      if (blob) {
        const prefix = this.blobReleasePrefix(pluginId, codeHash)
        const files = await collectFiles(packedDir, SKIP_DIRS)
        const filteredFiles = files.filter((f) => !SKIP_RELEASE_NAMES.has(f.rel.split('/')[0] ?? ''))
        const hasManifestBlob = Boolean(await blob.head(`${prefix}manifest.json`))
        const hasEntryBlob = Boolean(
          (await blob.head(`${prefix}web.js`)) || (await blob.head(`${prefix}host.js`)),
        )
        if (!hasManifestBlob || !hasEntryBlob) {
          for (const item of filteredFiles) {
            const safeRel = this.normalizeSafeRelPath(item.rel)
            if (!safeRel) continue
            await blob.put(`${prefix}${safeRel}`, await readFile(item.full))
          }
        }
        const hasWeb = filteredFiles.some((f) => f.rel === 'web.js')
        const hasHost = filteredFiles.some((f) => f.rel === 'host.js')
        const bytes = filteredFiles.reduce((sum, f) => sum + f.bytes, 0)
        if (opts.moveSource && resolve(packedDir) !== resolve(dest)) {
          await rm(packedDir, { recursive: true, force: true })
        }
        if (existing) {
          return { created: false, entry: existing, dir: dest }
        }
        const seq = index.nextReleaseSeq
        const entry: ReleaseSnapshotEntry = {
          seq,
          label: `v${seq}`,
          codeHash,
          ...(opts.sourceHash ? { sourceHash: opts.sourceHash } : {}),
          createdAt: opts.now ?? Date.now(),
          ...(opts.actorId ? { actorId: opts.actorId } : {}),
          hasWeb,
          hasHost,
          bytes,
          manifest: opts.manifest,
          ...(opts.note ? { note: opts.note } : {}),
        }
        index.nextReleaseSeq = seq + 1
        index.releases.push(entry)
        await this.writeIndexAsync(index)
        return { created: true, entry, dir: dest }
      }

      const destHealthy =
        (await pathExists(dest)) &&
        (await pathExists(join(dest, 'manifest.json'))) &&
        ((await pathExists(join(dest, 'web.js'))) || (await pathExists(join(dest, 'host.js'))))

      if (!destHealthy) {
        await mkdir(dirname(dest), { recursive: true })
        await rm(dest, { recursive: true, force: true })
        if (opts.moveSource) {
          try {
            await rename(packedDir, dest)
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
            await cp(packedDir, dest, { recursive: true })
            await rm(packedDir, { recursive: true, force: true })
          }
        } else {
          const staging = `${dest}.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
          await mkdir(staging, { recursive: true })
          try {
            for (const name of await readdir(packedDir)) {
              if (SKIP_RELEASE_NAMES.has(name)) continue
              await cp(join(packedDir, name), join(staging, name), { recursive: true })
            }
            await rename(staging, dest)
          } catch (error) {
            await rm(staging, { recursive: true, force: true })
            throw error
          }
        }
      } else if (opts.moveSource && resolve(packedDir) !== resolve(dest)) {
        await rm(packedDir, { recursive: true, force: true })
      }
      if (existing) {
        this.rememberReleaseDir(dest)
        return { created: false, entry: existing, dir: dest }
      }
      const [files, hasWeb, hasHost] = await Promise.all([
        collectFiles(dest, SKIP_DIRS),
        pathExists(join(dest, 'web.js')),
        pathExists(join(dest, 'host.js')),
      ])
      const bytes = files.reduce((sum, f) => sum + f.bytes, 0)
      const seq = index.nextReleaseSeq
      const entry: ReleaseSnapshotEntry = {
        seq,
        label: `v${seq}`,
        codeHash,
        ...(opts.sourceHash ? { sourceHash: opts.sourceHash } : {}),
        createdAt: opts.now ?? Date.now(),
        ...(opts.actorId ? { actorId: opts.actorId } : {}),
        hasWeb,
        hasHost,
        bytes,
        manifest: opts.manifest,
        ...(opts.note ? { note: opts.note } : {}),
      }
      index.nextReleaseSeq = seq + 1
      index.releases.push(entry)
      await this.writeIndexAsync(index)
      this.rememberReleaseDir(dest)
      return { created: true, entry, dir: dest }
    })
  }

  private pickReleaseEntry(index: PluginVersionIndex, versionOrHash?: string): ReleaseSnapshotEntry | undefined {
    if (index.releases.length === 0) return undefined
    const raw = String(versionOrHash ?? '').trim()
    if (!raw || raw === 'latest') return index.releases[index.releases.length - 1]
    const lower = raw.toLowerCase()
    return (
      index.releases.find((r) => r.codeHash === lower) ??
      index.releases.find((r) => r.label.toLowerCase() === lower) ??
      index.releases.find((r) => r.codeHash.startsWith(lower))
    )
  }

  /** 按版本号（如 "v1"）或内容哈希（如 "a1b2c3d4e5f6"）或 "latest" 解析不可变发布版本。 */
  resolveRelease(pluginId: string, versionOrHash?: string): { entry: ReleaseSnapshotEntry; dir: string } | null {
    const hit = this.pickReleaseEntry(this.readIndex(pluginId), versionOrHash)
    if (!hit) return null
    const dir = this.releaseDir(pluginId, hit.codeHash)
    if (!this.verifiedReleaseDirs.has(dir)) {
      if (!existsSync(dir)) return null
      this.rememberReleaseDir(dir)
    }
    return { entry: hit, dir }
  }

  async resolveReleaseAsync(
    pluginId: string,
    versionOrHash?: string,
  ): Promise<{ entry: ReleaseSnapshotEntry; dir: string } | null> {
    const hit = this.pickReleaseEntry(await this.readIndexAsync(pluginId), versionOrHash)
    if (!hit) return null
    const dir = this.releaseDir(pluginId, hit.codeHash)
    const blob = this.resolveBlobStore()
    if (blob) {
      const prefix = this.blobReleasePrefix(pluginId, hit.codeHash)
      const existsInBlob = Boolean(await blob.head(`${prefix}manifest.json`))
      if (!existsInBlob && !(await pathExists(dir))) return null
      return { entry: hit, dir }
    }
    if (!this.verifiedReleaseDirs.has(dir)) {
      if (!(await pathExists(dir))) return null
      this.rememberReleaseDir(dir)
    }
    return { entry: hit, dir }
  }

  /**
   * Hydrates an immutable content-addressed release from BlobStorePort into the local cache dir
   * when a pod needs a filesystem directory (e.g. to mount/execute a plugin worker).
   */
  async materializeReleaseDirAsync(pluginId: string, codeHash: string): Promise<string | null> {
    if (!isSafePluginId(pluginId) || !isSafeHash(codeHash)) return null
    const dest = this.releaseDir(pluginId, codeHash)
    const blob = this.resolveBlobStore()
    if (!blob) {
      return (await pathExists(dest)) ? dest : null
    }
    if (
      (await pathExists(join(dest, 'manifest.json'))) &&
      ((await pathExists(join(dest, 'web.js'))) || (await pathExists(join(dest, 'host.js'))))
    ) {
      return dest
    }
    const prefix = this.blobReleasePrefix(pluginId, codeHash)
    const keys = await blob.list(prefix)
    if (keys.length === 0) return null
    const staging = `${dest}.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    await mkdir(staging, { recursive: true })
    try {
      for (const rawKey of keys) {
        const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
        if (!key.startsWith(prefix)) continue
        const rel = this.normalizeSafeRelPath(key.slice(prefix.length))
        if (!rel) continue
        const data = await blob.get(key)
        if (!data) continue
        const target = join(staging, ...rel.split('/'))
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, data)
      }
      await mkdir(dirname(dest), { recursive: true })
      await rm(dest, { recursive: true, force: true })
      await rename(staging, dest)
      this.rememberReleaseDir(dest)
      return dest
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  private pickSourceEntry(
    index: PluginVersionIndex,
    ref: string,
    fallbackReleaseSourceHash?: string,
  ): SourceSnapshotEntry | undefined {
    const raw = String(ref ?? '').trim()
    if (!raw) return undefined
    const lower = raw.toLowerCase()
    const direct =
      index.sources.find((s) => s.sourceHash === lower) ??
      index.sources.find((s) => s.label.toLowerCase() === lower) ??
      index.sources.find((s) => s.sourceHash.startsWith(lower))
    if (direct) return direct
    if (fallbackReleaseSourceHash) {
      return index.sources.find((s) => s.sourceHash === fallbackReleaseSourceHash)
    }
    return undefined
  }

  /** 按源码快照标签（"s1"）、源码哈希或发布版本号（"v1"）解析不可变源码快照。 */
  resolveSource(pluginId: string, ref: string): { entry: SourceSnapshotEntry; dir: string } | null {
    const index = this.readIndex(pluginId)
    let hit = this.pickSourceEntry(index, ref)
    if (!hit) {
      const rel = this.resolveRelease(pluginId, ref)
      hit = this.pickSourceEntry(index, ref, rel?.entry.sourceHash)
    }
    if (!hit) return null
    const dir = this.sourceDir(pluginId, hit.sourceHash)
    if (!existsSync(dir)) return null
    return { entry: hit, dir }
  }

  async resolveSourceAsync(pluginId: string, ref: string): Promise<{ entry: SourceSnapshotEntry; dir: string } | null> {
    const index = await this.readIndexAsync(pluginId)
    let hit = this.pickSourceEntry(index, ref)
    if (!hit) {
      const rel = await this.resolveReleaseAsync(pluginId, ref)
      hit = this.pickSourceEntry(index, ref, rel?.entry.sourceHash)
    }
    if (!hit) return null
    const dir = this.sourceDir(pluginId, hit.sourceHash)
    const blob = this.resolveBlobStore()
    if (blob) {
      const keys = await blob.list(this.blobSourcePrefix(pluginId, hit.sourceHash))
      if (keys.length === 0 && !(await pathExists(dir))) return null
      return { entry: hit, dir }
    }
    if (!(await pathExists(dir))) return null
    return { entry: hit, dir }
  }

  /** 将沙箱源码还原到指定不可变源码快照（保留沙箱内 node_modules，防止误删依赖）。 */
  async restoreSourceToSandbox(pluginId: string, ref: string, sandboxDir: string): Promise<SourceSnapshotEntry> {
    const resolved = await this.resolveSourceAsync(pluginId, ref)
    if (!resolved) throw new Error(`未找到源码快照：${ref}`)
    await mkdir(sandboxDir, { recursive: true })
    // 清理沙箱内旧源码（保留 node_modules 与 .git）
    for (const entry of await readdir(sandboxDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      await rm(join(sandboxDir, entry.name), { recursive: true, force: true })
    }
    const blob = this.resolveBlobStore()
    if (blob) {
      const prefix = this.blobSourcePrefix(pluginId, resolved.entry.sourceHash)
      const keys = await blob.list(prefix)
      for (const rawKey of keys) {
        const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
        if (!key.startsWith(prefix)) continue
        const rel = this.normalizeSafeRelPath(key.slice(prefix.length))
        if (!rel) continue
        const data = await blob.get(key)
        if (!data) continue
        const target = join(sandboxDir, ...rel.split('/'))
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, data)
      }
      return resolved.entry
    }
    const files = await collectFiles(resolved.dir, SKIP_DIRS)
    for (const item of files) {
      const target = join(sandboxDir, item.rel)
      await mkdir(dirname(target), { recursive: true })
      await cp(item.full, target)
    }
    return resolved.entry
  }

  /** 把指定不可变发布版本打包成标准可下载 .zip。 */
  async buildReleaseZip(
    pluginId: string,
    versionOrHash?: string,
    opts?: { includeSource?: boolean; includeHost?: boolean },
  ): Promise<{
    filename: string
    entry: ReleaseSnapshotEntry
    buffer: Buffer
    sha256: string
  }> {
    const resolved = await this.resolveReleaseAsync(pluginId, versionOrHash)
    if (!resolved) throw new Error(`未找到可下载的插件版本：${versionOrHash || 'latest'}`)
    const rootName = `${pluginId}-${resolved.entry.label}-${resolved.entry.codeHash}`
    const zipEntries: ZipEntry[] = []
    const blob = this.resolveBlobStore()
    if (blob) {
      const relPrefix = this.blobReleasePrefix(pluginId, resolved.entry.codeHash)
      const relKeys = (await blob.list(relPrefix)).sort()
      for (const rawKey of relKeys) {
        const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
        if (!key.startsWith(relPrefix)) continue
        const rel = this.normalizeSafeRelPath(key.slice(relPrefix.length))
        if (!rel) continue
        if (opts?.includeHost === false && rel.toLowerCase() === 'host.js') continue
        const data = await blob.get(key)
        if (!data) continue
        zipEntries.push({ path: `${rootName}/${rel}`, data })
      }
      if (opts?.includeSource && resolved.entry.sourceHash) {
        const srcPrefix = this.blobSourcePrefix(pluginId, resolved.entry.sourceHash)
        const srcKeys = (await blob.list(srcPrefix)).sort()
        for (const rawKey of srcKeys) {
          const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
          if (!key.startsWith(srcPrefix)) continue
          const rel = this.normalizeSafeRelPath(key.slice(srcPrefix.length))
          if (!rel) continue
          const data = await blob.get(key)
          if (!data) continue
          zipEntries.push({ path: `${rootName}/source/${rel}`, data })
        }
      }
    } else {
      const files = await collectFiles(resolved.dir, SKIP_DIRS)
      for (const item of files) {
        if (opts?.includeHost === false && item.rel.toLowerCase() === 'host.js') continue
        zipEntries.push({
          path: `${rootName}/${item.rel}`,
          data: await readFile(item.full),
        })
      }
      // 作者/超管下载且关联了不可变源码快照时，一并附带 source/ 目录便于离线查看与二次开发
      if (opts?.includeSource && resolved.entry.sourceHash) {
        const srcDir = this.sourceDir(pluginId, resolved.entry.sourceHash)
        if (await pathExists(srcDir)) {
          const srcFiles = await collectFiles(srcDir, SKIP_DIRS)
          for (const item of srcFiles) {
            zipEntries.push({
              path: `${rootName}/source/${item.rel}`,
              data: await readFile(item.full),
            })
          }
        }
      }
    }
    const buffer = await buildZipArchiveAsync(zipEntries)
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    return {
      filename: `${rootName}.zip`,
      entry: resolved.entry,
      buffer,
      sha256,
    }
  }

  /** 读取指定发布版本内的单个允许文件（manifest.json / web.js / host.js）。 */
  async readReleaseFile(pluginId: string, codeHash: string, file: string): Promise<string | null> {
    if (!isSafePluginId(pluginId) || !isSafeHash(codeHash)) return null
    const safeRel = this.normalizeSafeRelPath(file)
    if (!safeRel) return null
    const blob = this.resolveBlobStore()
    if (blob) {
      const data = await blob.get(`${this.blobReleasePrefix(pluginId, codeHash)}${safeRel}`)
      return data ? data.toString('utf8') : null
    }
    const dir = this.releaseDir(pluginId, codeHash)
    const rootAbs = resolve(dir)
    const full = resolve(rootAbs, file)
    if (full !== rootAbs && !full.startsWith(`${rootAbs}${sep}`)) return null
    try {
      const info = await stat(full)
      if (!info.isFile()) return null
      return await readFile(full, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.verifiedReleaseDirs.delete(dir)
        return null
      }
      throw error
    }
  }

  getTakedown(pluginId: string): TakedownRecord | null {
    const td = this.readIndex(pluginId).takedown
    return td?.active ? td : null
  }

  async getTakedownAsync(pluginId: string): Promise<TakedownRecord | null> {
    const td = (await this.readIndexAsync(pluginId)).takedown
    return td?.active ? td : null
  }

  setTakedown(pluginId: string, active: boolean, opts?: { reason?: string; by?: string; now?: number }): TakedownRecord {
    const index = structuredClone(this.readIndex(pluginId))
    const record: TakedownRecord = {
      active,
      reason: String(opts?.reason ?? '').trim(),
      by: String(opts?.by ?? '').trim(),
      at: opts?.now ?? Date.now(),
    }
    index.takedown = record
    this.writeIndex(index)
    return record
  }

  async setTakedownAsync(
    pluginId: string,
    active: boolean,
    opts?: { reason?: string; by?: string; now?: number },
  ): Promise<TakedownRecord> {
    return this.withPluginLock(pluginId, async () => {
      const index = structuredClone(await this.readIndexAsync(pluginId))
      const record: TakedownRecord = {
        active,
        reason: String(opts?.reason ?? '').trim(),
        by: String(opts?.by ?? '').trim(),
        at: opts?.now ?? Date.now(),
      }
      index.takedown = record
      await this.writeIndexAsync(index)
      return record
    })
  }

  setPublicRelease(pluginId: string, codeHash: string, approved: boolean) {
    const index = structuredClone(this.readIndex(pluginId))
    const set = new Set(index.publicReleases ?? [])
    const clean = codeHash.trim().toLowerCase()
    if (approved) {
      if (isSafeHash(clean)) set.add(clean)
    } else if (clean) {
      set.delete(clean)
    } else {
      set.clear()
    }
    index.publicReleases = [...set]
    this.writeIndex(index)
  }

  async setPublicReleaseAsync(pluginId: string, codeHash: string, approved: boolean) {
    return this.withPluginLock(pluginId, async () => {
      const index = structuredClone(await this.readIndexAsync(pluginId))
      const set = new Set(index.publicReleases ?? [])
      const clean = codeHash.trim().toLowerCase()
      if (approved) {
        if (isSafeHash(clean)) set.add(clean)
      } else if (clean) {
        set.delete(clean)
      } else {
        set.clear()
      }
      index.publicReleases = [...set]
      await this.writeIndexAsync(index)
    })
  }

  getPublicReleaseHashes(pluginId: string): string[] {
    return this.readIndex(pluginId).publicReleases ?? []
  }

  async getPublicReleaseHashesAsync(pluginId: string): Promise<string[]> {
    return (await this.readIndexAsync(pluginId)).publicReleases ?? []
  }

  /** 将指定发布版本（可选）标记为 builtin（供超管审批时显式升级为官方内置插件）。 */
  markReleaseBuiltin(pluginId: string, codeHash: string) {
    const index = structuredClone(this.readIndex(pluginId))
    const hit = index.releases.find((r) => r.codeHash === codeHash)
    if (hit) {
      hit.manifest = { ...hit.manifest, builtin: true }
      this.writeIndex(index)
    }
    const manifestFile = join(this.releaseDir(pluginId, codeHash), 'manifest.json')
    try {
      const raw = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, unknown>
      raw.builtin = true
      writeFileSync(manifestFile, `${JSON.stringify(raw, null, 2)}\n`)
    } catch {
      /* ignore */
    }
  }

  async markReleaseBuiltinAsync(pluginId: string, codeHash: string) {
    return this.withPluginLock(pluginId, async () => {
      const index = structuredClone(await this.readIndexAsync(pluginId))
      const hit = index.releases.find((r) => r.codeHash === codeHash)
      if (hit) {
        hit.manifest = { ...hit.manifest, builtin: true }
        await this.writeIndexAsync(index)
      }
      const blob = this.resolveBlobStore()
      if (blob) {
        const key = `${this.blobReleasePrefix(pluginId, codeHash)}manifest.json`
        try {
          const buf = await blob.get(key)
          if (buf) {
            const raw = JSON.parse(buf.toString('utf8')) as Record<string, unknown>
            raw.builtin = true
            await blob.put(key, `${JSON.stringify(raw, null, 2)}\n`, {
              contentType: 'application/json; charset=utf-8',
            })
          }
        } catch {
          /* ignore */
        }
        return
      }
      const manifestFile = join(this.releaseDir(pluginId, codeHash), 'manifest.json')
      try {
        const raw = JSON.parse(await readFile(manifestFile, 'utf8')) as Record<string, unknown>
        raw.builtin = true
        await writeFile(manifestFile, `${JSON.stringify(raw, null, 2)}\n`)
      } catch {
        /* ignore */
      }
    })
  }

  listPluginIdsWithReleases(): string[] {
    let entries: string[]
    try {
      entries = readdirSync(this.versionsDir).sort()
    } catch {
      return []
    }
    const out: string[] = []
    for (const name of entries) {
      if (!isSafePluginId(name)) continue
      const idx = this.readIndex(name)
      if (idx.releases.length > 0 || idx.takedown?.active) out.push(name)
    }
    return out
  }

  async listPluginIdsWithReleasesAsync(): Promise<string[]> {
    const blob = this.resolveBlobStore()
    if (blob) {
      const keys = await blob.list('plugins/')
      const ids = new Set<string>()
      for (const rawKey of keys) {
        const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
        if (!key.startsWith('plugins/')) continue
        const seg = key.slice('plugins/'.length).split('/')[0] ?? ''
        if (isSafePluginId(seg)) ids.add(seg)
      }
      const checked = await Promise.all(
        [...ids].sort().map(async (name) => {
          const idx = await this.readIndexAsync(name)
          return idx.releases.length > 0 || idx.takedown?.active ? name : null
        }),
      )
      return checked.filter((name): name is string => name !== null)
    }
    let entries: string[]
    try {
      entries = (await readdir(this.versionsDir)).sort()
    } catch {
      return []
    }
    const safeNames = entries.filter((name) => isSafePluginId(name))
    const checked = await Promise.all(
      safeNames.map(async (name) => {
        const idx = await this.readIndexAsync(name)
        return idx.releases.length > 0 || idx.takedown?.active ? name : null
      }),
    )
    return checked.filter((name): name is string => name !== null)
  }
}
