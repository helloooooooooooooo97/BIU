import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Plugin as VitePlugin } from 'vite'
import type { ConcreteHostProfile, HostProfile } from '@biu/host-runtime/runtime'

export type { HostProfile, ConcreteHostProfile }
export type WebBootTier = 'critical' | 'deferred'

/**
 * Tier 0 (critical) web runtime plugins required for immediate `#app` shell first paint.
 * Everything else (e.g. `ui-hub` and non-critical capability loaders) defaults to Tier 1 (`deferred`).
 */
export const CRITICAL_WEB_BOOT_IDS: ReadonlySet<string> = new Set([
  'slots',
  'app-modules',
  'session-view',
  'project-view',
  'snapshot',
  'react-host',
  'shell',
])

export interface CordisPluginEntry {
  id: string
  name?: string
  package?: string
  /** 前端入口 specifier，如 @biu/core-chat/web */
  web?: string
  layer?: string
  blurb?: string
  togglable?: boolean
  enabled?: boolean
  /** Web 冷启动分级：critical（首屏壳必选）或 deferred（首屏挂载后延后注册）。 */
  tier?: WebBootTier
  /** 仅在指定部署 profile 加载；缺省表示全 profile 通用。 */
  profiles?: ConcreteHostProfile[]
  config?: unknown
}

export function resolveWebBootTier(item: Pick<CordisPluginEntry, 'id' | 'tier'>): WebBootTier {
  if (item.tier === 'critical' || item.tier === 'deferred') return item.tier
  return CRITICAL_WEB_BOOT_IDS.has(item.id) ? 'critical' : 'deferred'
}

export type CordisConfig = {
  host?: CordisPluginEntry[]
  web?: CordisPluginEntry[]
  plugins?: CordisPluginEntry[]
}

const VIRTUAL_UI = 'virtual:cordis-ui-loaders'
const RESOLVED_UI = `\0${VIRTUAL_UI}`
const VIRTUAL_WEB = 'virtual:cordis-web-runtime'
const RESOLVED_WEB = `\0${VIRTUAL_WEB}`
const PACKAGED_MODULES = Symbol.for('biu.packagedHostModules')

export function pluginWebSpecifier(item: CordisPluginEntry): string | undefined {
  return item.web
}

export function findRepoRoot(start = fileURLToPath(import.meta.url)): string {
  let dir = dirname(start)
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'cordis.plugins.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.cwd()
}

export function splitPackageRef(specifier: string): { name: string; subpath: string } {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    if (parts.length <= 2) return { name: specifier, subpath: '.' }
    return { name: `${parts[0]}/${parts[1]}`, subpath: `./${parts.slice(2).join('/')}` }
  }
  const slash = specifier.indexOf('/')
  if (slash === -1) return { name: specifier, subpath: '.' }
  return { name: specifier.slice(0, slash), subpath: `.${specifier.slice(slash)}` }
}

export function entryMatchesProfile(entry: CordisPluginEntry, profile: HostProfile): boolean {
  if (profile === 'all') return true
  if (!Array.isArray(entry.profiles) || entry.profiles.length === 0) return true
  return entry.profiles.includes(profile)
}

export function filterCordisConfigByProfile(config: CordisConfig, profile: HostProfile): CordisConfig {
  if (profile === 'all') {
    return {
      host: Array.isArray(config.host) ? config.host : [],
      web: Array.isArray(config.web) ? config.web : [],
      plugins: Array.isArray(config.plugins) ? config.plugins : [],
    }
  }
  return {
    host: (Array.isArray(config.host) ? config.host : []).filter((item) => entryMatchesProfile(item, profile)),
    web: (Array.isArray(config.web) ? config.web : []).filter((item) => entryMatchesProfile(item, profile)),
    plugins: (Array.isArray(config.plugins) ? config.plugins : []).filter((item) => entryMatchesProfile(item, profile)),
  }
}

export function readCordisConfig(root: string, options?: { profile?: HostProfile }): CordisConfig {
  const path = join(root, 'cordis.plugins.json')
  if (!existsSync(path)) return {}
  const body = JSON.parse(readFileSync(path, 'utf8')) as CordisConfig
  return filterCordisConfigByProfile(body, options?.profile ?? 'all')
}

export function readCordisPlugins(root: string): CordisPluginEntry[] {
  return readCordisConfig(root).plugins ?? []
}

export function allConfiguredEntries(root: string): CordisPluginEntry[] {
  const config = readCordisConfig(root)
  return [...(config.host ?? []), ...(config.web ?? []), ...(config.plugins ?? [])]
}

const WORKSPACE_PKG_DIR_CACHE_MAX = 32
const workspacePkgDirCache = new Map<string, { mtimeMs: number; dirs: Map<string, string> }>()

function loadWorkspacePkgDirMap(root: string): Map<string, string> | null {
  const base = join(root, 'packages')
  let mtimeMs: number
  try {
    mtimeMs = statSync(base).mtimeMs
  } catch {
    workspacePkgDirCache.delete(root)
    return null
  }
  const cached = workspacePkgDirCache.get(root)
  if (cached && cached.mtimeMs === mtimeMs) return cached.dirs
  const dirs = new Map<string, string>()
  for (const dir of readdirSync(base)) {
    const pkgFile = join(base, dir, 'package.json')
    if (!existsSync(pkgFile)) continue
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { name?: string }
      if (pkg.name) dirs.set(pkg.name, join(base, dir))
    } catch {
      /* skip corrupt package.json */
    }
  }
  if (workspacePkgDirCache.size >= WORKSPACE_PKG_DIR_CACHE_MAX) {
    const oldest = workspacePkgDirCache.keys().next().value
    if (oldest !== undefined) workspacePkgDirCache.delete(oldest)
  }
  workspacePkgDirCache.set(root, { mtimeMs, dirs })
  return dirs
}

export function findWorkspacePackageDir(root: string, packageName: string): string | null {
  const { name } = splitPackageRef(packageName)
  const dirs = loadWorkspacePkgDirMap(root)
  if (!dirs) return null
  const hit = dirs.get(name)
  if (hit && existsSync(join(hit, 'package.json'))) return hit
  if (hit) {
    // Package directory was deleted without bumping parent mtime on some FS — invalidate once and re-scan.
    workspacePkgDirCache.delete(root)
    return loadWorkspacePkgDirMap(root)?.get(name) ?? null
  }
  return null
}

function exportRel(
  exp: string | { default?: string; import?: string } | undefined,
  fallback: string,
) {
  if (typeof exp === 'string') return exp
  if (exp && typeof exp === 'object') return exp.import || exp.default || fallback
  return fallback
}

export function packageEntryFile(pkgDir: string, specifier = '.'): string {
  const { subpath } = specifier.startsWith('.') || specifier === '.' ? { subpath: specifier } : splitPackageRef(specifier)
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, string | { default?: string; import?: string }>
    main?: string
  }
  const key = subpath === '.' ? '.' : subpath
  const rel = exportRel(pkg.exports?.[key], pkg.main || 'src/index.ts')
  return join(pkgDir, rel)
}

export async function importConfiguredPackage(root: string, packageName: string) {
  const packaged = (globalThis as any)[PACKAGED_MODULES] as Record<string, () => Promise<unknown>> | undefined
  if (packaged && Object.prototype.hasOwnProperty.call(packaged, packageName)) {
    return packaged[packageName]()
  }
  const dir = findWorkspacePackageDir(root, packageName)
  if (dir) {
    const entry = packageEntryFile(dir, packageName)
    return import(pathToFileURL(entry).href)
  }
  return import(packageName)
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * 判断 targetPath 最终落盘的真实目录是否位于 root 内部。
 * 当临时 git worktree 通过软链借用主仓的 node_modules 时，
 * join(root, 'node_modules') 会解析到主仓，返回 false，避免覆写主仓软链。
 */
export function isPathOwnedByRoot(root: string, targetPath: string): boolean {
  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    return false
  }
  let cur = targetPath
  while (!pathEntryExists(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
  try {
    const realCur = realpathSync(cur)
    return realCur === realRoot || realCur.startsWith(realRoot + sep)
  } catch {
    return false
  }
}

export function linkConfiguredPackages(root: string) {
  if (!isPathOwnedByRoot(root, join(root, 'node_modules'))) return
  const names = new Set<string>()
  for (const item of allConfiguredEntries(root)) {
    if (item.package) names.add(splitPackageRef(item.package).name)
    const web = pluginWebSpecifier(item)
    if (web) names.add(splitPackageRef(web).name)
  }
  for (const name of names) {
    const dir = findWorkspacePackageDir(root, name)
    if (!dir) {
      console.warn(`[cordis-plugins] package not found under packages/*: ${name}`)
      continue
    }
    const linkPath = join(root, 'node_modules', ...name.split('/'))
    if (!isPathOwnedByRoot(root, dirname(linkPath))) continue
    mkdirSync(dirname(linkPath), { recursive: true })
    try {
      const stat = lstatSync(linkPath)
      if (stat.isSymbolicLink() || stat.isDirectory()) {
        try {
          if (realpathSync(linkPath) === realpathSync(dir)) continue
        } catch {
          /* 坏链或目标不在，下面拆掉再建 */
        }
        rmSync(linkPath, { recursive: true, force: true })
      }
    } catch {
      // 路径不存在或没有权限时忽略
    }
    try {
      symlinkSync(dir, linkPath, 'dir')
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e
    }
  }
}

function posix(path: string) {
  return path.replace(/\\/g, '/')
}

type WorkspacePackageMeta = {
  dir: string
  pkgFile: string
  mtimeMs: number
  exports?: unknown
  main?: string
}

function resolveExportSubpath(exportsField: unknown, mainField: string | undefined, subpath: string): string | null {
  if (exportsField === undefined) {
    return subpath === '.' ? mainField || 'src/index.ts' : subpath
  }
  if (typeof exportsField === 'string') {
    return subpath === '.' ? exportsField : null
  }
  if (!exportsField || typeof exportsField !== 'object') return null
  const record = exportsField as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(record, subpath)) {
    const rel = exportRel(record[subpath] as string | { default?: string; import?: string } | undefined, '')
    return rel || null
  }
  for (const [pattern, target] of Object.entries(record)) {
    const star = pattern.indexOf('*')
    if (star === -1) continue
    const prefix = pattern.slice(0, star)
    const suffix = pattern.slice(star + 1)
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length)
      const rel = exportRel(target as string | { default?: string; import?: string } | undefined, '')
      if (rel) return rel.replace('*', matched)
    }
  }
  const hasSubpathKeys = Object.keys(record).some((key) => key.startsWith('.'))
  if (subpath === '.' && !hasSubpathKeys) {
    const rel = exportRel(record as { default?: string; import?: string }, '')
    return rel || null
  }
  return null
}

function readWorkspacePackageIndex(root: string): Map<string, WorkspacePackageMeta> {
  const map = new Map<string, WorkspacePackageMeta>()
  const base = join(root, 'packages')
  if (!existsSync(base)) return map
  for (const dir of readdirSync(base)) {
    const pkgDir = join(base, dir)
    const pkgFile = join(pkgDir, 'package.json')
    if (!existsSync(pkgFile)) continue
    try {
      const mtimeMs = statSync(pkgFile).mtimeMs
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as {
        name?: string
        exports?: unknown
        main?: string
      }
      if (!pkg.name) continue
      map.set(pkg.name, { dir: pkgDir, pkgFile, mtimeMs, exports: pkg.exports, main: pkg.main })
    } catch {
      /* skip */
    }
  }
  return map
}

function resolveWithIndex(
  index: Map<string, WorkspacePackageMeta>,
  specifier: string,
): string | null {
  const suffixIdx = specifier.search(/[?#]/)
  const bare = suffixIdx === -1 ? specifier : specifier.slice(0, suffixIdx)
  const suffix = suffixIdx === -1 ? '' : specifier.slice(suffixIdx)
  if (!bare || bare.startsWith('.') || bare.startsWith('/') || bare.startsWith('\0') || bare.includes(':')) {
    return null
  }
  const { name, subpath } = splitPackageRef(bare)
  let meta = index.get(name)
  if (!meta) return null
  try {
    const currentMtime = statSync(meta.pkgFile).mtimeMs
    if (currentMtime !== meta.mtimeMs) {
      const pkg = JSON.parse(readFileSync(meta.pkgFile, 'utf8')) as {
        exports?: unknown
        main?: string
      }
      meta = { ...meta, mtimeMs: currentMtime, exports: pkg.exports, main: pkg.main }
      index.set(name, meta)
    }
  } catch {
    return null
  }
  const rel = resolveExportSubpath(meta.exports, meta.main, subpath)
  if (!rel) return null
  const candidate = join(meta.dir, rel)
  try {
    if (!statSync(candidate).isFile()) return null
    return posix(realpathSync(candidate)) + suffix
  } catch {
    return null
  }
}

/**
 * 直接按当前仓库 root/packages/* 的 package.json exports 解析工作区包，
 * 不依赖 node_modules/@biu/* 软链，保证临时 worktree 借用主仓 node_modules 时仍解析到自身源码。
 */
export function resolveWorkspacePackageSpecifier(root: string, specifier: string): string | null {
  return resolveWithIndex(readWorkspacePackageIndex(root), specifier)
}

/** Vite：能力 web loaders + web 内核加载列表 + 当前仓库工作区包解析。主仓源码不出现具体包名。 */
export function cordisPluginsVite(root = process.cwd()): VitePlugin {
  let workspaceIndex = readWorkspacePackageIndex(root)
  return {
    name: 'cordis-plugins',
    enforce: 'pre',
    resolveId(id) {
      if (id === VIRTUAL_UI) return RESOLVED_UI
      if (id === VIRTUAL_WEB) return RESOLVED_WEB
      const resolved = resolveWithIndex(workspaceIndex, id)
      if (resolved) return resolved
      // 若开发期新增了 packages/* 目录，按需刷新一次索引再试
      if (id.startsWith('@biu/')) {
        workspaceIndex = readWorkspacePackageIndex(root)
        return resolveWithIndex(workspaceIndex, id)
      }
      return null
    },
    load(id) {
      if (id === RESOLVED_UI) {
        const lines: string[] = []
        for (const item of allConfiguredEntries(root)) {
          const web = pluginWebSpecifier(item)
          if (!web) continue
          const dir = findWorkspacePackageDir(root, web)
          if (!dir) {
            console.warn(`[cordis-plugins] web package missing: ${web}`)
            continue
          }
          const entry = posix(packageEntryFile(dir, web))
          lines.push(`  ${JSON.stringify(web)}: () => import(${JSON.stringify(entry)}),`)
        }
        return `export const uiPackageLoaders = {\n${lines.join('\n')}\n}\n`
      }
      if (id === RESOLVED_WEB) {
        const lines: string[] = []
        for (const item of readCordisConfig(root).web ?? []) {
          if (!item.package) continue
          const dir = findWorkspacePackageDir(root, item.package)
          if (!dir) {
            console.warn(`[cordis-plugins] web package missing: ${item.package}`)
            continue
          }
          const entry = posix(packageEntryFile(dir, item.package))
          const tier = resolveWebBootTier(item)
          lines.push(
            `  { id: ${JSON.stringify(item.id)}, tier: ${JSON.stringify(tier)}, load: () => import(${JSON.stringify(entry)}), config: ${JSON.stringify(item.config ?? null)} },`,
          )
        }
        return `export const webRuntimeLoaders = [\n${lines.join('\n')}\n]\n`
      }
      return null
    },
  }
}
