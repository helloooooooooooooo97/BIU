import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { isSharePluginId } from '../share-resources.ts'
import { zipByteFiles } from '../shared/zip.ts'

export { zipByteFiles }

const SKIP = new Set(['node_modules', '.git', '.DS_Store'])
const SHARE_PLUGIN_CACHE_TTL_MS = 15_000
const SHARE_PLUGIN_CACHE_MAX = 32
const sharePluginZipCache = new Map<string, { data: Uint8Array; expiresAt: number }>()
const sharePluginWebJsCache = new Map<string, { body: string; expiresAt: number }>()

export type SharePluginPackOptions = {
  pluginDir?: string
  sandboxDir?: string
  versionsDir?: string
  includeHost?: boolean
}

function resolveRoots(cwd: string, opts?: SharePluginPackOptions) {
  const pluginDir = resolve(opts?.pluginDir || join(cwd, '.plugin'))
  const sandboxDir = resolve(opts?.sandboxDir || join(cwd, '.plugin-dev'))
  const versionsDir = resolve(opts?.versionsDir || join(cwd, '.plugin-versions'))
  return { pluginDir, sandboxDir, versionsDir }
}

function readVersionIndex(versionsDir: string, id: string): {
  takedown?: { active?: boolean }
  releases?: Array<{ codeHash?: string }>
} | null {
  const indexFile = resolve(join(versionsDir, id, 'index.json'))
  if (!indexFile.startsWith(versionsDir + sep) && indexFile !== versionsDir) return null
  if (!existsSync(indexFile)) return null
  try {
    return JSON.parse(readFileSync(indexFile, 'utf8')) as {
      takedown?: { active?: boolean }
      releases?: Array<{ codeHash?: string }>
    }
  } catch {
    return null
  }
}

function latestReleaseDir(versionsDir: string, id: string): string {
  const idx = readVersionIndex(versionsDir, id)
  if (!idx || idx.takedown?.active) return ''
  const releases = Array.isArray(idx.releases) ? idx.releases : []
  for (let i = releases.length - 1; i >= 0; i--) {
    const hash = String(releases[i]?.codeHash ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{6,64}$/.test(hash)) continue
    const dir = resolve(join(versionsDir, id, 'releases', hash))
    if (!dir.startsWith(versionsDir + sep)) continue
    if (existsSync(dir)) return dir
  }
  return ''
}

function isVersionTakenDown(versionsDir: string, id: string): boolean {
  return Boolean(readVersionIndex(versionsDir, id)?.takedown?.active)
}

function pluginRoot(cwd: string, id: string, opts?: SharePluginPackOptions) {
  const { pluginDir, sandboxDir, versionsDir } = resolveRoots(cwd, opts)
  if (isVersionTakenDown(versionsDir, id)) return ''
  const sandbox = resolve(join(sandboxDir, id))
  const installed = resolve(join(pluginDir, id))
  if (sandbox.startsWith(sandboxDir + sep) && existsSync(sandbox)) return sandbox
  if (installed.startsWith(pluginDir + sep) && existsSync(installed)) return installed
  return latestReleaseDir(versionsDir, id)
}

function walkFiles(
  root: string,
  dir: string,
  out: Array<{ name: string; data: Uint8Array }>,
  includeHost: boolean,
) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const full = join(dir, name)
    const rel = relative(root, full).split(sep).join('/')
    if (!rel || rel.startsWith('..')) continue
    const lower = rel.toLowerCase()
    if (!includeHost && (lower === 'host' || lower.startsWith('host/') || lower === 'host.js')) {
      continue
    }
    const st = statSync(full)
    if (st.isDirectory()) {
      walkFiles(root, full, out, includeHost)
      continue
    }
    out.push({ name: rel, data: new Uint8Array(readFileSync(full)) })
  }
}

export function readSharePluginWebJs(cwd: string, id: string, opts?: SharePluginPackOptions): string | null {
  if (!isSharePluginId(id)) return null
  const { pluginDir, sandboxDir, versionsDir } = resolveRoots(cwd, opts)
  if (isVersionTakenDown(versionsDir, id)) return null
  const candidates: Array<{ root: string; file: string }> = [
    { root: pluginDir, file: resolve(join(pluginDir, id, 'web.js')) },
    { root: sandboxDir, file: resolve(join(sandboxDir, id, 'web.js')) },
  ]
  const relDir = latestReleaseDir(versionsDir, id)
  if (relDir) {
    candidates.push({ root: versionsDir, file: resolve(join(relDir, 'web.js')) })
  }
  for (const { root, file } of candidates) {
    if (!file.startsWith(root + sep) && file !== root) continue
    if (!existsSync(file)) continue
    return readFileSync(file, 'utf8')
  }
  return null
}

export function zipSharePluginSource(cwd: string, id: string, opts?: SharePluginPackOptions): Uint8Array | null {
  if (!isSharePluginId(id)) return null
  const root = pluginRoot(cwd, id, opts)
  if (!root) return null
  const includeHost = opts?.includeHost !== false
  const files: Array<{ name: string; data: Uint8Array }> = []
  walkFiles(root, root, files, includeHost)
  if (!files.length) return null
  return zipByteFiles(files.map((file) => ({ name: `${id}/${file.name}`, data: file.data })))
}

async function walkFilesAsync(
  root: string,
  dir: string,
  out: Array<{ name: string; data: Uint8Array }>,
  includeHost: boolean,
) {
  const entries = await readdir(dir)
  for (const name of entries) {
    if (SKIP.has(name)) continue
    const full = join(dir, name)
    const rel = relative(root, full).split(sep).join('/')
    if (!rel || rel.startsWith('..')) continue
    const lower = rel.toLowerCase()
    if (!includeHost && (lower === 'host' || lower.startsWith('host/') || lower === 'host.js')) {
      continue
    }
    const st = await stat(full)
    if (st.isDirectory()) {
      await walkFilesAsync(root, full, out, includeHost)
      continue
    }
    out.push({ name: rel, data: new Uint8Array(await readFile(full)) })
  }
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function readVersionIndexAsync(versionsDir: string, id: string): Promise<{
  takedown?: { active?: boolean }
  releases?: Array<{ codeHash?: string }>
} | null> {
  const indexFile = resolve(join(versionsDir, id, 'index.json'))
  if (!indexFile.startsWith(versionsDir + sep) && indexFile !== versionsDir) return null
  try {
    return JSON.parse(await readFile(indexFile, 'utf8')) as {
      takedown?: { active?: boolean }
      releases?: Array<{ codeHash?: string }>
    }
  } catch {
    return null
  }
}

async function latestReleaseDirAsync(versionsDir: string, id: string): Promise<string> {
  const idx = await readVersionIndexAsync(versionsDir, id)
  if (!idx || idx.takedown?.active) return ''
  const releases = Array.isArray(idx.releases) ? idx.releases : []
  for (let i = releases.length - 1; i >= 0; i--) {
    const hash = String(releases[i]?.codeHash ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{6,64}$/.test(hash)) continue
    const dir = resolve(join(versionsDir, id, 'releases', hash))
    if (!dir.startsWith(versionsDir + sep)) continue
    if (await pathExistsAsync(dir)) return dir
  }
  return ''
}

async function isVersionTakenDownAsync(versionsDir: string, id: string): Promise<boolean> {
  return Boolean((await readVersionIndexAsync(versionsDir, id))?.takedown?.active)
}

async function pluginRootAsync(cwd: string, id: string, opts?: SharePluginPackOptions): Promise<string> {
  const { pluginDir, sandboxDir, versionsDir } = resolveRoots(cwd, opts)
  if (await isVersionTakenDownAsync(versionsDir, id)) return ''
  const sandbox = resolve(join(sandboxDir, id))
  const installed = resolve(join(pluginDir, id))
  if (sandbox.startsWith(sandboxDir + sep) && (await pathExistsAsync(sandbox))) return sandbox
  if (installed.startsWith(pluginDir + sep) && (await pathExistsAsync(installed))) return installed
  return latestReleaseDirAsync(versionsDir, id)
}

export async function readSharePluginWebJsAsync(
  cwd: string,
  id: string,
  opts?: SharePluginPackOptions,
): Promise<string | null> {
  if (!isSharePluginId(id)) return null
  const { pluginDir, sandboxDir, versionsDir } = resolveRoots(cwd, opts)
  if (await isVersionTakenDownAsync(versionsDir, id)) return null
  const cacheKey = `${pluginDir}\0${sandboxDir}\0${versionsDir}\0${id}`
  const now = Date.now()
  const cached = sharePluginWebJsCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.body
  const candidates: Array<{ root: string; file: string }> = [
    { root: pluginDir, file: resolve(join(pluginDir, id, 'web.js')) },
    { root: sandboxDir, file: resolve(join(sandboxDir, id, 'web.js')) },
  ]
  const relDir = await latestReleaseDirAsync(versionsDir, id)
  if (relDir) {
    candidates.push({ root: versionsDir, file: resolve(join(relDir, 'web.js')) })
  }
  for (const { root, file } of candidates) {
    if (!file.startsWith(root + sep) && file !== root) continue
    try {
      const body = await readFile(file, 'utf8')
      if (sharePluginWebJsCache.size >= SHARE_PLUGIN_CACHE_MAX) {
        const oldest = sharePluginWebJsCache.keys().next().value
        if (oldest !== undefined) sharePluginWebJsCache.delete(oldest)
      }
      sharePluginWebJsCache.set(cacheKey, { body, expiresAt: now + SHARE_PLUGIN_CACHE_TTL_MS })
      return body
    } catch {
      continue
    }
  }
  return null
}

export async function zipSharePluginSourceAsync(
  cwd: string,
  id: string,
  opts?: SharePluginPackOptions,
): Promise<Uint8Array | null> {
  if (!isSharePluginId(id)) return null
  const root = await pluginRootAsync(cwd, id, opts)
  if (!root) return null
  const includeHost = opts?.includeHost !== false
  const cacheKey = `${root}\0${includeHost ? '1' : '0'}`
  const now = Date.now()
  const cached = sharePluginZipCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.data
  const files: Array<{ name: string; data: Uint8Array }> = []
  await walkFilesAsync(root, root, files, includeHost)
  if (!files.length) return null
  const data = zipByteFiles(files.map((file) => ({ name: `${id}/${file.name}`, data: file.data })))
  if (sharePluginZipCache.size >= SHARE_PLUGIN_CACHE_MAX) {
    const oldest = sharePluginZipCache.keys().next().value
    if (oldest !== undefined) sharePluginZipCache.delete(oldest)
  }
  sharePluginZipCache.set(cacheKey, { data, expiresAt: now + SHARE_PLUGIN_CACHE_TTL_MS })
  return data
}
