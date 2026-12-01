import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { isSharePluginId } from '../share-resources.ts'
import { zipByteFiles } from '../shared/zip.ts'

export { zipByteFiles }

const SKIP = new Set(['node_modules', '.git', '.DS_Store'])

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
