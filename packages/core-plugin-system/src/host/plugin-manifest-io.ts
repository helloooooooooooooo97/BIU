import { getPluginEnvConfig } from '@biu/host-runtime'
import { hostPluginDevDir, hostPluginDir, hostPluginVersionsDir } from '@biu/host-runtime/env'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { normalizePluginLocaleFileKey, type PluginContributes } from '@biu/host-hub'
import { existsSync, readFileSync, type Dirent } from 'node:fs'
import { access, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CLOUD_HOST_PLUGIN_ERROR,
  FORBIDDEN_SANDBOX_DIRS,
  PACKED_MEDIA,
  PLUGIN_CODE_FILES,
  type StoreListing,
  type StoreManifest,
  type StoreState,
} from './plugin-store-types.ts'

export type StoreManifestContributes = PluginContributes

export type PluginCreateInput = {
  id: string
  name: string
  blurb?: string
  version?: string
  minAppVersion?: string
  repository?: string
  license?: string
  contributes?: StoreManifestContributes
  tags?: string[]
  author?: string
  authorUrl?: string
  builtin?: boolean
  headless?: boolean
  hostJs?: string
  webJs?: string
  files?: Record<string, string>
}

export type StoreManifestFields = {
  id: string
  name: string
  blurb: string
  version?: string
  minAppVersion?: string
  repository?: string
  license?: string
  contributes?: StoreManifestContributes
  tags: string[]
  author: string
  authorUrl: string
  builtin?: boolean
  createdAt: number
  headless?: boolean
}

export function listingCreatedAt(createdAt: unknown) {
  const n = Number(createdAt)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function parseTags(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,，]/)
      : []
  return [...new Set(list.map((item) => String(item).trim()).filter(Boolean))]
}

export function parseContributes(raw: unknown): StoreManifestContributes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const blocks = Array.isArray(rec.blocks) ? [...new Set(rec.blocks.map((x) => String(x ?? '').trim()).filter(Boolean))] : undefined
  const views = Array.isArray(rec.views) ? [...new Set(rec.views.map((x) => String(x ?? '').trim()).filter(Boolean))] : undefined
  const tab =
    typeof rec.tab === 'boolean'
      ? rec.tab
      : typeof rec.window === 'boolean'
        ? rec.window
        : undefined
  const tabTitle = typeof rec.tabTitle === 'string' && rec.tabTitle.trim() ? rec.tabTitle.trim() : undefined
  let titles: Record<string, string> | undefined
  if (rec.titles && typeof rec.titles === 'object' && !Array.isArray(rec.titles)) {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(rec.titles as Record<string, unknown>)) {
      const ck = k.trim()
      const cv = typeof v === 'string' ? v.trim() : ''
      if (ck && cv) out[ck] = cv
    }
    if (Object.keys(out).length > 0) titles = out
  }
  if (!blocks?.length && !views?.length && tab === undefined && !tabTitle && !titles) return undefined
  return {
    ...(blocks?.length ? { blocks } : {}),
    ...(views?.length ? { views } : {}),
    ...(tab !== undefined ? { tab } : {}),
    ...(tabTitle ? { tabTitle } : {}),
    ...(titles ? { titles } : {}),
  }
}

export function buildStoreManifest(
  input: Pick<
    PluginCreateInput,
    'id' | 'name' | 'blurb' | 'version' | 'minAppVersion' | 'repository' | 'license' | 'contributes' | 'tags' | 'author' | 'authorUrl' | 'headless' | 'builtin'
  >,
  existing?: Partial<StoreManifestFields>,
  now = Date.now(),
): StoreManifestFields {
  const createdAt = Number(existing?.createdAt)
  const headless = Boolean(input.headless ?? existing?.headless)
  const version = String(input.version ?? existing?.version ?? '').trim()
  const minAppVersion = String(input.minAppVersion ?? existing?.minAppVersion ?? '').trim()
  const repository = String(input.repository ?? existing?.repository ?? '').trim()
  const license = String(input.license ?? existing?.license ?? '').trim()
  const contributes = parseContributes(input.contributes ?? existing?.contributes)
  return {
    id: String(input.id).trim(),
    name: String(input.name).trim(),
    blurb: String(input.blurb ?? existing?.blurb ?? '').trim() || String(input.name).trim(),
    ...(version ? { version } : {}),
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(repository ? { repository } : {}),
    ...(license ? { license } : {}),
    ...(contributes ? { contributes } : {}),
    tags: input.tags?.length ? parseTags(input.tags) : parseTags(existing?.tags),
    author: String(input.author ?? existing?.author ?? '').trim(),
    authorUrl: String(input.authorUrl ?? existing?.authorUrl ?? '').trim(),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
    ...(input.builtin === true || existing?.builtin === true ? { builtin: true as const } : {}),
    ...(headless ? { headless: true } : {}),
  }
}

export function parseStoreManifest(raw: unknown): StoreManifestFields {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const id = String(data.id ?? '').trim()
  const name = String(data.name ?? '').trim()
  if (!id || !name) throw new Error('invalid plugin manifest')
  const createdAt = Number(data.createdAt)
  return buildStoreManifest(
    {
      id,
      name,
      blurb:
        data.blurb != null
          ? String(data.blurb)
          : data.description != null
            ? String(data.description)
            : undefined,
      version: data.version != null ? String(data.version) : undefined,
      minAppVersion:
        data.minAppVersion != null
          ? String(data.minAppVersion)
          : data.min_app_version != null
            ? String(data.min_app_version)
            : undefined,
      repository: data.repository != null ? String(data.repository) : undefined,
      license: data.license != null ? String(data.license) : undefined,
      contributes: parseContributes(data.contributes),
      tags: parseTags(data.tags),
      author: data.author != null ? String(data.author) : undefined,
      authorUrl: data.authorUrl != null ? String(data.authorUrl) : data.author_url != null ? String(data.author_url) : undefined,
      builtin: data.builtin === true,
      headless: data.headless === true,
    },
    { createdAt },
    listingCreatedAt(createdAt) || Date.now(),
  )
}

/** 缺 createdAt（含 0）时写入 manifest，之后不再用目录 ctime。 */
export async function persistStoreManifestCreatedAt(dir: string, now = Date.now()): Promise<StoreManifestFields> {
  const path = join(dir, 'manifest.json')
  const raw = JSON.parse(await readFile(path, 'utf8')) as unknown
  const data = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
  const stamped = listingCreatedAt(data.createdAt)
  const manifest = parseStoreManifest({ ...data, createdAt: stamped || now })
  if (!stamped) {
    data.createdAt = manifest.createdAt
    await writeFile(path, `${JSON.stringify(data, null, 2)}\n`)
  }
  return manifest
}

export function isNotFound(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT')
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

export function normalizeSandboxRelPath(raw: string): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/')
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.endsWith('/')) {
    throw new Error(`invalid sandbox file path: ${raw}`)
  }
  if (/^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`invalid sandbox file path: ${raw}`)
  }
  const parts = cleaned.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..' || FORBIDDEN_SANDBOX_DIRS.has(p))) {
    throw new Error(`invalid sandbox file path: ${raw}`)
  }
  return parts.join('/')
}

async function verifyPathInsideRealRoot(
  target: string,
  realRoot: string,
  rawRel: string,
  depth = 0,
): Promise<void> {
  if (depth > 16) {
    throw new Error(`invalid sandbox file path: ${rawRel}`)
  }
  let st: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    st = await lstat(target)
  } catch (err) {
    if (!isNotFound(err)) throw new Error(`invalid sandbox file path: ${rawRel}`)
  }
  if (st) {
    if (st.isSymbolicLink()) {
      const linkDest = await readlink(target)
      const parentReal = await realpath(dirname(target))
      const nextTarget = resolve(parentReal, linkDest)
      if (nextTarget !== realRoot && !nextTarget.startsWith(`${realRoot}${sep}`)) {
        throw new Error(`invalid sandbox file path: ${rawRel}`)
      }
      await verifyPathInsideRealRoot(nextTarget, realRoot, rawRel, depth + 1)
      return
    }
    const real = await realpath(target)
    if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`invalid sandbox file path: ${rawRel}`)
    }
    return
  }
  const parent = dirname(target)
  if (parent === target) {
    throw new Error(`invalid sandbox file path: ${rawRel}`)
  }
  await verifyPathInsideRealRoot(parent, realRoot, rawRel, depth + 1)
}

export async function resolveSafeSandboxFileAsync(
  sandboxDir: string,
  rawRel: string,
  opts: { allowHostWrite: boolean; isWrite: boolean },
): Promise<{ rel: string; full: string }> {
  const rel = normalizeSandboxRelPath(rawRel)
  const lower = rel.toLowerCase()
  if (opts.isWrite && !opts.allowHostWrite && (lower === 'host' || lower.startsWith('host/'))) {
    throw new Error(CLOUD_HOST_PLUGIN_ERROR)
  }
  const rootAbs = resolve(sandboxDir)
  const full = resolve(rootAbs, rel)
  if (full !== rootAbs && !full.startsWith(`${rootAbs}${sep}`)) {
    throw new Error(`invalid sandbox file path: ${rawRel}`)
  }
  if (await pathExists(rootAbs)) {
    const realRoot = await realpath(rootAbs)
    const parts = rel.split('/')
    let cur = rootAbs
    for (const part of parts) {
      cur = join(cur, part)
      let existsEntry = false
      try {
        await lstat(cur)
        existsEntry = true
      } catch (err) {
        if (!isNotFound(err)) throw new Error(`invalid sandbox file path: ${rawRel}`)
      }
      if (!existsEntry) break
      await verifyPathInsideRealRoot(cur, realRoot, rawRel)
    }
  }
  return { rel, full }
}

export function validateJsonIfNeeded(
  rel: string,
  content: string,
  manifestGuard?: { pluginId: string; allowBuiltinMutation: boolean },
) {
  const lower = rel.toLowerCase()
  const isLocaleJson = lower.startsWith('locales/') && lower.endsWith('.json')
  if (lower !== 'manifest.json' && lower !== 'package.json' && !isLocaleJson) return
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (err) {
    throw new Error(`${rel} 必须是合法 JSON：${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${rel} 必须是 JSON 对象`)
  }
  if (lower === 'manifest.json' && manifestGuard) {
    const obj = parsed as Record<string, unknown>
    const declaredId = String(obj.id ?? '').trim()
    if (declaredId !== manifestGuard.pluginId) {
      throw new Error(`manifest.json 中的 id 必须与插件 ID 一致：${manifestGuard.pluginId}`)
    }
    if (obj.builtin !== undefined && typeof obj.builtin !== 'boolean') {
      throw new Error('manifest.json 中的 builtin 必须是布尔值')
    }
    if (obj.builtin === true && !manifestGuard.allowBuiltinMutation) {
      throw new Error('只有超级管理员可以更改内置插件')
    }
  }
}

export async function copyPluginLocales(sandbox: string, dest: string) {
  const fromDir = join(sandbox, 'locales')
  if (!(await pathExists(fromDir))) return
  let names: string[]
  try {
    names = await readdir(fromDir)
  } catch (error) {
    if (isNotFound(error)) return
    throw error
  }
  const destDir = join(dest, 'locales')
  let created = false
  for (const name of names.sort()) {
    const localeKey = normalizePluginLocaleFileKey(name)
    if (!localeKey) continue
    const from = join(fromDir, name)
    let st
    try {
      st = await stat(from)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    if (!st.isFile()) continue
    const raw = await readFile(from, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    if (!created) {
      await mkdir(destDir, { recursive: true })
      created = true
    }
    await writeFile(join(destDir, `${localeKey}.json`), raw, 'utf8')
  }
}

export function packedMediaName(name: string) {
  if (!/^[A-Za-z0-9._-]+\.(mp3|wav|ogg|m4a)$/i.test(name)) return ''
  return name.replace(/\.[^.]+$/, (ext) => ext.toLowerCase())
}

export async function copyPackedMedia(sandbox: string, dest: string) {
  const assetsDest = join(dest, 'assets')
  await mkdir(assetsDest, { recursive: true })
  const fromDirs = [sandbox, join(sandbox, 'assets')]
  for (const fromDir of fromDirs) {
    if (!(await pathExists(fromDir))) continue
    const names = await readdir(fromDir)
    for (const name of names) {
      if (!PACKED_MEDIA.test(name)) continue
      const destName = packedMediaName(name)
      if (!destName) continue
      const from = join(fromDir, name)
      if (!(await stat(from)).isFile()) continue
      await writeFile(join(assetsDest, destName), await readFile(from))
    }
  }
}

async function collectAssetFilesForHash(dir: string, prefix = ''): Promise<Array<{ rel: string; full: string }>> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  const out: Array<{ rel: string; full: string }> = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectAssetFilesForHash(full, rel)))
    } else if (entry.isFile()) {
      out.push({ rel, full })
    }
  }
  return out
}

/** 已安装插件内容短版本：host.js / web.js（必选其一）连同 README.md 与 assets/ 一起 SHA-1，取前 12 位。 */
export async function hashInstalledPluginCode(dir: string): Promise<string | undefined> {
  const hash = createHash('sha1')
  let any = false
  for (const name of PLUGIN_CODE_FILES) {
    const file = join(dir, name)
    let buf: Buffer
    try {
      buf = await readFile(file)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    hash.update(name)
    hash.update('\0')
    hash.update(buf)
    any = true
  }
  if (!any) return undefined
  try {
    const readmeBuf = await readFile(join(dir, 'README.md'))
    hash.update('README.md\0')
    hash.update(readmeBuf)
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  const assetFiles = await collectAssetFilesForHash(join(dir, 'assets'), 'assets')
  for (const asset of assetFiles) {
    let buf: Buffer
    try {
      buf = await readFile(asset.full)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    hash.update(`${asset.rel}\0`)
    hash.update(buf)
  }
  const localeFiles = await collectAssetFilesForHash(join(dir, 'locales'), 'locales')
  for (const localeFile of localeFiles) {
    let buf: Buffer
    try {
      buf = await readFile(localeFile.full)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    hash.update(`${localeFile.rel}\0`)
    hash.update(buf)
  }
  return hash.digest('hex').slice(0, 12)
}

export function storeWebUrl(id: string, version?: string | number) {
  const base = `/api/plugin-store/files/${encodeURIComponent(id)}/web.js`
  // 带上整包代码短哈希（host + web），让前端的「挂载键」随每次重打包变化，
  // 从而触发真正的卸载 + 重新 import；否则前端会一直用最早加载的模块实例。
  return version === undefined ? base : `${base}?v=${encodeURIComponent(String(version))}`
}

/** URL 带合法内容哈希时启用私有长期不可变缓存（内容哈希变更即换 URL，且 private 避免共享代理跨租户缓存）；非哈希或无版本号仍 no-store。 */
export function storeFileCacheControl(version?: string | null) {
  const clean = String(version ?? '').trim()
  return /^[0-9a-f]{6,64}$/i.test(clean) ? 'private, max-age=31536000, immutable' : 'no-store'
}

export function defaultPluginDir() {
  return hostPluginDir()
}

export function defaultSandboxDir() {
  return hostPluginDevDir()
}

export function defaultVersionsDir() {
  return hostPluginVersionsDir()
}

export function defaultStatePath() {
  return getPluginEnvConfig().statePath || join(defaultPluginDir(), 'store.json')
}

/** 用分隔符判断，避免 `.plugin` 误匹配 `.plugin-dev`。 */
export function isPathInside(root: string, dir: string) {
  const base = resolve(root)
  const target = resolve(dir)
  return target === base || target.startsWith(`${base}${sep}`)
}

/** 目录在 readdir 之后可能被卸载删掉，ENOENT 当不存在，不要把 host 打崩。 */
export async function isDirectory(path: string) {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

export function importHostModule(code: string) {
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`)
}

export async function importHostFile(hostFile: string) {
  try {
    return await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)
  } catch (error) {
    // data: URL 没有文件目录，无法解析插件自带的原生 node_modules。
    // 原生插件应保留原始 file:// 错误，避免回退后错误地查找宿主依赖。
    if (await pathExists(join(dirname(hostFile), 'node_modules'))) throw error
    return importHostModule(await readFile(hostFile, 'utf8'))
  }
}

export async function pluginDirStats(dir: string): Promise<Pick<StoreListing, 'bytes' | 'updatedAt' | 'hasHost' | 'hasWeb'>> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if (isNotFound(error)) return { bytes: 0, updatedAt: 0, hasHost: false, hasWeb: false }
    throw error
  }
  let bytes = 0
  let updatedAt = 0
  for (const name of names) {
    const file = join(dir, name)
    let st
    try {
      st = await stat(file)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    if (!st.isFile()) continue
    bytes += st.size
    const modified = Math.floor(st.mtimeMs)
    if (modified > updatedAt) updatedAt = modified
  }
  const [hasHost, hasWeb] = await Promise.all([
    pathExists(join(dir, 'host.js')),
    pathExists(join(dir, 'web.js')),
  ])
  return { bytes, updatedAt, hasHost, hasWeb }
}

export async function readManifest(dir: string): Promise<StoreManifest> {
  try {
    return await persistStoreManifestCreatedAt(dir)
  } catch (error) {
    if (isNotFound(error)) throw error
    throw new Error(`invalid plugin manifest in ${dir}`)
  }
}

export async function hasBundleAsync(dir: string | null): Promise<boolean> {
  if (!dir) return false
  try {
    const hostCode = await readFile(join(dir, 'host.js'), 'utf8')
    if (hostCode.trim()) return true
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  return pathExists(join(dir, 'web.js'))
}

/** 将 .plugin/<id> 指向不可变版本仓 releases/<hash>（原子替换软链零窗口，不支持软链时回退拷贝）。 */
export async function linkActiveReleaseAsync(pluginDir: string, id: string, releaseDir: string): Promise<string> {
  const dest = join(pluginDir, id)
  await mkdir(pluginDir, { recursive: true })
  const relTarget = relative(pluginDir, releaseDir)
  const tmpLink = join(pluginDir, `.link-${id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
  try {
    await symlink(relTarget, tmpLink, 'dir')
    try {
      await rename(tmpLink, dest)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException)?.code
      if (code === 'EISDIR' || code === 'ENOTDIR' || code === 'EEXIST' || code === 'ENOTEMPTY') {
        await rm(dest, { recursive: true, force: true })
        await rename(tmpLink, dest)
      } else {
        throw renameErr
      }
    }
  } catch {
    await rm(tmpLink, { recursive: true, force: true })
    await rm(dest, { recursive: true, force: true })
    await cp(releaseDir, dest, { recursive: true })
  }
  return dest
}

export function emptyState(): StoreState {
  return { enabled: [], lastRunAt: {}, pinnedVersions: {} }
}

export function parseState(raw: unknown): StoreState {
  if (!raw || typeof raw !== 'object') return emptyState()
  const enabled = (raw as { enabled?: unknown }).enabled
  const lastRaw = (raw as { lastRunAt?: unknown }).lastRunAt
  const pinnedRaw = (raw as { pinnedVersions?: unknown }).pinnedVersions
  const lastRunAt: Record<string, number> = {}
  if (lastRaw && typeof lastRaw === 'object') {
    for (const [id, ts] of Object.entries(lastRaw as Record<string, unknown>)) {
      const n = Number(ts)
      if (/^[a-z][a-z0-9-]{1,40}$/.test(id) && Number.isFinite(n) && n > 0) lastRunAt[id] = Math.floor(n)
    }
  }
  const pinnedVersions: Record<string, string> = {}
  if (pinnedRaw && typeof pinnedRaw === 'object') {
    for (const [id, hash] of Object.entries(pinnedRaw as Record<string, unknown>)) {
      const clean = String(hash ?? '').trim().toLowerCase()
      if (/^[a-z][a-z0-9-]{1,40}$/.test(id) && /^[0-9a-f]{6,64}$/.test(clean)) pinnedVersions[id] = clean
    }
  }
  if (!Array.isArray(enabled)) return { enabled: [], lastRunAt, pinnedVersions }
  return {
    enabled: [...new Set(enabled.map((id) => String(id)).filter((id) => /^[a-z][a-z0-9-]{1,40}$/.test(id)))].sort(),
    lastRunAt,
    pinnedVersions,
  }
}

export function readStateSync(statePath: string): StoreState {
  if (getRuntimeCapabilities().isCloudMode) return emptyState()
  if (!existsSync(statePath)) return emptyState()
  try {
    return parseState(JSON.parse(readFileSync(statePath, 'utf8')))
  } catch {
    return emptyState()
  }
}

export async function readStateAsync(statePath: string): Promise<StoreState> {
  if (getRuntimeCapabilities().isCloudMode) return emptyState()
  try {
    return parseState(JSON.parse(await readFile(statePath, 'utf8')))
  } catch {
    return emptyState()
  }
}

export async function writeStateAsync(statePath: string, state: StoreState): Promise<void> {
  if (getRuntimeCapabilities().isCloudMode) return
  await mkdir(dirname(statePath), { recursive: true })
  const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`)
  await rename(tmp, statePath)
}
