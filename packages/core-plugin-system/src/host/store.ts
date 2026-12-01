import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { hostPluginDevDir, hostPluginDir, hostPluginVersionsDir } from '@biu/host-plugin-loader/env'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Service, type Context, type Plugin } from 'cordis'
import type { CatalogEntry } from '@biu/host-hub'
import {
  buildStoreManifest,
  bundleAndVerifyWebEntry,
  bundleStoreEntry,
  copyPluginRuntimeDependencies,
  findEntry,
  HOST_ENTRIES,
  parseStoreManifest,
  persistStoreManifestCreatedAt,
  listingCreatedAt,
  ensureSandboxPackageJson,
  WEB_ENTRIES,
  type PluginCreateInput,
  type StoreManifestFields,
} from './plugin-create.ts'
import { PluginVersionStore, type ReleaseSnapshotEntry, type SourceSnapshotEntry, type TakedownRecord } from './version-store.ts'
import { parseZipArchiveAsync } from './zip.ts'
import type { WebContractReport } from './web-verify.ts'
import {
  fetchGitHubPluginRegistry,
  fetchGitHubPluginZip,
  isAppVersionCompatible,
  readHostAppVersion,
  type FetchLike,
  type RegistryPluginEntry,
} from './github-registry.ts'
import { parseStoreShell, requireDeclaredShell, type StoreShell } from '../shell.ts'
import { getAccountService } from '@biu/host-account'
import { registerBuiltinPluginLookup } from '@biu/host-account/store'
import { emptyActivationBundle, resolveViewerActivation } from '@biu/host-plugin-loader/activation'
import {
  assetsRootPath,
  biuSqlitePath,
  DATA_DIR_NAME,
  currentAccountId,
  currentRequestWorkspaceId,
  copyReferencedEditorAssets,
  openAndMigrateBiu,
  readEditorContent,
  runWithRequestWorkspace,
  writeEditorContent,
} from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'

const rbacEnforced = () => getRuntimePolicy().authzMode === 'rbac'
const hostPluginCodeAllowed = () => getRuntimePolicy().allowHostPluginCode
export const CLOUD_HOST_PLUGIN_ERROR =
  '云端空间禁止创建、打包或运行非内置的服务端 host.js 插件；请改为纯前端插件（webJs / web/index.tsx），后端能力请使用远程 MCP'

const MAX_SANDBOX_FILE_BYTES = 512 * 1024
const MAX_SANDBOX_BATCH_FILES = 32
const FORBIDDEN_SANDBOX_DIRS = new Set(['node_modules', '.git'])

function normalizeSandboxRelPath(raw: string): string {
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

function resolveSafeSandboxFile(
  sandboxDir: string,
  rawRel: string,
  opts: { allowHostWrite: boolean; isWrite: boolean },
): { rel: string; full: string } {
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
  if (existsSync(rootAbs)) {
    const realRoot = realpathSync(rootAbs)
    let probe = existsSync(full) ? full : dirname(full)
    while (probe && probe !== dirname(probe) && !existsSync(probe)) {
      probe = dirname(probe)
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe)
      if (realProbe !== realRoot && !realProbe.startsWith(`${realRoot}${sep}`)) {
        throw new Error(`invalid sandbox file path: ${rawRel}`)
      }
    }
  }
  return { rel, full }
}

function validateJsonIfNeeded(
  rel: string,
  content: string,
  manifestGuard?: { pluginId: string; allowBuiltinMutation: boolean },
) {
  const lower = rel.toLowerCase()
  if (lower !== 'manifest.json' && lower !== 'package.json') return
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

export type StoreListing = {
  id: string
  name: string
  blurb: string
  tags: string[]
  author: string
  authorUrl: string
  enabled: boolean
  activationScope?: string
  running: boolean
  bytes: number
  createdAt: number
  updatedAt: number
  lastRunAt: number | null
  hasHost: boolean
  hasWeb: boolean
  builtin?: boolean
  /** 已安装 host.js + web.js 的内容短哈希，与加载 URL 的 v 参数一致。 */
  codeVersion?: string
  /** 当前运行/锁定版本的展示版本号（如 v1、v2）。 */
  versionLabel?: string
  /** 当前已发布的最新版本哈希（若用户锁定在旧版本，可与 codeVersion 不同）。 */
  latestVersion?: string
  /** 当前已发布的最新版本展示号（如 v3）。 */
  latestVersionLabel?: string
  /** 当前账号锁定的版本哈希。 */
  pinnedVersion?: string
  /** 已归档不可变发布版本总数。 */
  versionCount?: number
  /** 已归档不可变源码快照总数。 */
  sourceSnapshotCount?: number
  /** 原开发源已删除或权限已收回，当前运行在用户自己的独立锁定快照上。 */
  detached?: boolean
  /** 经超级管理员审核上架的全站公共插件（保留原作者署名，非官方内置）。 */
  publicPlugin?: boolean
  /** 已审核公开的版本数量。 */
  publicVersionCount?: number
  /** 超级管理员合规强制下架标记。 */
  takedown?: boolean
  takedownReason?: string
  headless?: boolean
  shell?: StoreShell
}

export type StoreManifest = StoreManifestFields

type StoreHub = {
  adopt(entry: CatalogEntry): Promise<unknown>
  drop(id: string): Promise<unknown>
  snapshot(): { plugins: Array<{ id: string; enabled?: boolean; state?: string; web?: string }> }
}

const ALLOWED_FILES = new Set(['manifest.json', 'host.js', 'web.js'])
const README_FILE = 'README.md'
/** pack 进 .plugin 的可执行代码；版本号按这两个文件一起算。 */
const PLUGIN_CODE_FILES = ['host.js', 'web.js'] as const
const PACKED_MEDIA = /\.(mp3|wav|ogg|m4a)$/i

function packedMediaName(name: string) {
  if (!/^[A-Za-z0-9._-]+\.(mp3|wav|ogg|m4a)$/i.test(name)) return ''
  return name.replace(/\.[^.]+$/, (ext) => ext.toLowerCase())
}

async function copyPackedMedia(sandbox: string, dest: string) {
  const assetsDest = join(dest, 'assets')
  mkdirSync(assetsDest, { recursive: true })
  const fromDirs = [sandbox, join(sandbox, 'assets')]
  for (const fromDir of fromDirs) {
    if (!existsSync(fromDir)) continue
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

/** 已安装插件代码短版本：host.js 与 web.js 按文件名顺序一起 SHA-1，取前 12 位。 */
export async function hashInstalledPluginCode(dir: string): Promise<string | undefined> {
  const hash = createHash('sha1')
  let any = false
  for (const name of PLUGIN_CODE_FILES) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    hash.update(name)
    hash.update('\0')
    hash.update(await readFile(file))
    any = true
  }
  return any ? hash.digest('hex').slice(0, 12) : undefined
}

export function storeWebUrl(id: string, version?: string | number) {
  const base = `/api/plugin-store/files/${encodeURIComponent(id)}/web.js`
  // 带上整包代码短哈希（host + web），让前端的「挂载键」随每次重打包变化，
  // 从而触发真正的卸载 + 重新 import；否则前端会一直用最早加载的模块实例。
  return version === undefined ? base : `${base}?v=${encodeURIComponent(String(version))}`
}

/** URL 带合法内容哈希时允许私有短缓存并强制再验证（避免共享代理缓存租户代码，且保障合规下架及时生效）；非哈希或无版本号仍 no-store。 */
export function storeFileCacheControl(version?: string | null) {
  const clean = String(version ?? '').trim()
  return /^[0-9a-f]{6,64}$/i.test(clean) ? 'private, max-age=60, must-revalidate' : 'no-store'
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
  return process.env.BIU_PLUGIN_STATE || join(defaultPluginDir(), 'store.json')
}

function isSafeId(id: string) {
  return /^[a-z][a-z0-9-]{1,40}$/.test(id)
}

/** 用分隔符判断，避免 `.plugin` 误匹配 `.plugin-dev`。 */
export function isPathInside(root: string, dir: string) {
  const base = resolve(root)
  const target = resolve(dir)
  return target === base || target.startsWith(`${base}${sep}`)
}

function isNotFound(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT')
}

/** 目录在 readdir 之后可能被卸载删掉，ENOENT 当不存在，不要把 host 打崩。 */
async function isDirectory(path: string) {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

function importHostModule(code: string) {
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`)
}

async function importHostFile(hostFile: string) {
  try {
    return await import(`${pathToFileURL(hostFile).href}?t=${Date.now()}`)
  } catch (error) {
    // data: URL 没有文件目录，无法解析插件自带的原生 node_modules。
    // 原生插件应保留原始 file:// 错误，避免回退后错误地查找宿主依赖。
    if (existsSync(join(dirname(hostFile), 'node_modules'))) throw error
    return importHostModule(await readFile(hostFile, 'utf8'))
  }
}

export { listingCreatedAt } from './plugin-create.ts'

async function pluginDirStats(dir: string): Promise<Pick<StoreListing, 'bytes' | 'updatedAt' | 'hasHost' | 'hasWeb'>> {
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
  return {
    bytes,
    updatedAt,
    hasHost: existsSync(join(dir, 'host.js')),
    hasWeb: existsSync(join(dir, 'web.js')),
  }
}

async function readManifest(dir: string): Promise<StoreManifest> {
  try {
    return await persistStoreManifestCreatedAt(dir)
  } catch (error) {
    if (isNotFound(error)) throw error
    throw new Error(`invalid plugin manifest in ${dir}`)
  }
}

type StoreState = {
  enabled: string[]
  lastRunAt: Record<string, number>
  pinnedVersions: Record<string, string>
}

function emptyState(): StoreState {
  return { enabled: [], lastRunAt: {}, pinnedVersions: {} }
}

function parseState(raw: unknown): StoreState {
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

export class PluginStoreService extends Service {
  private state: StoreState = emptyState()
  private listCache: StoreListing[] | null = null
  private sandboxWatch: FSWatcher | null = null
  private sandboxNotifyTimer: ReturnType<typeof setTimeout> | null = null
  private pluginOpLocks = new Map<string, Promise<void>>()
  readonly versionsDir: string
  readonly versionStore: PluginVersionStore

  constructor(
    ctx: Context,
    readonly pluginDir: string,
    private readonly statePath: string,
    readonly sandboxDir: string = defaultSandboxDir(),
    versionsDir?: string,
  ) {
    super(ctx, 'pluginStore')
    this.versionsDir =
      versionsDir ??
      (process.env.BIU_PLUGIN_VERSIONS_DIR && resolve(pluginDir) === resolve(defaultPluginDir())
        ? defaultVersionsDir()
        : join(dirname(resolve(pluginDir)), '.plugin-versions'))
    this.versionStore = new PluginVersionStore(this.versionsDir)
    this.ctx.on('dispose', registerBuiltinPluginLookup((id) => this.isBuiltin(id)))
  }

  private withPluginOpLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pluginOpLocks.get(id) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.pluginOpLocks.set(id, tail)
    void tail.finally(() => {
      if (this.pluginOpLocks.get(id) === tail) this.pluginOpLocks.delete(id)
    })
    return next
  }

  /** 随仓库发布的 .plugin-dev 插件。用户后来开的沙箱没有这个标记。 */
  isBuiltin(id: string) {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return false
    for (const dir of [this.sandboxPath(id), this.pluginPath(id)]) {
      const file = join(dir, 'manifest.json')
      if (!existsSync(file)) continue
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown; builtin?: unknown }
        if (raw.builtin === true && String(raw.id ?? '') === id) return true
      } catch {
        /* 坏清单不当内置 */
      }
    }
    return false
  }

  open() {
    mkdirSync(dirname(this.statePath), { recursive: true })
    this.state = this.readState()
    this.watchSandbox()
    return this
  }

  /** .plugin-dev 里新出现清单时，让打开着的插件表立刻重拉。 */
  private watchSandbox() {
    mkdirSync(this.sandboxDir, { recursive: true })
    try {
      this.sandboxWatch = watch(this.sandboxDir, { recursive: true }, () => this.notifySandboxChanged())
      this.ctx.on('dispose', () => {
        this.sandboxWatch?.close()
        this.sandboxWatch = null
        if (this.sandboxNotifyTimer) clearTimeout(this.sandboxNotifyTimer)
        this.sandboxNotifyTimer = null
      })
    } catch {
      /* 监听失败时，打开表格仍会拉取磁盘 */
    }
  }

  private notifySandboxChanged() {
    if (this.sandboxNotifyTimer) return
    this.sandboxNotifyTimer = setTimeout(() => {
      this.sandboxNotifyTimer = null
      this.invalidateList()
      let http: { broadcast?: (type: string, payload: unknown) => void } | undefined
      try {
        http = this.ctx.get('http') as { broadcast?: (type: string, payload: unknown) => void } | undefined
      } catch {
        return
      }
      http?.broadcast?.('database', { ts: Date.now(), collection: '/plugins' })
    }, 80)
  }

  private hub(): StoreHub {
    return this.ctx.hub as unknown as StoreHub
  }

  private accountStore() {
    return getAccountService(this.ctx)?.store
  }

  private readState(): StoreState {
    if (!existsSync(this.statePath)) return emptyState()
    try {
      return parseState(JSON.parse(readFileSync(this.statePath, 'utf8')))
    } catch {
      return emptyState()
    }
  }

  private writeState() {
    this.invalidateList()
    mkdirSync(dirname(this.statePath), { recursive: true })
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`)
    renameSync(tmp, this.statePath)
  }

  private invalidateList() {
    this.listCache = null
  }

  private contentSqlitePath() {
    // Explicit/custom plugin roots represent a self-contained instance (also
    // used by tests). The default root keeps honoring BIU_HOME/Electron data.
    if (resolve(this.pluginDir) !== resolve(defaultPluginDir())) {
      return join(dirname(resolve(this.pluginDir)), DATA_DIR_NAME, 'biu.sqlite')
    }
    return biuSqlitePath()
  }

  private isEnabled(id: string) {
    return this.state.enabled.includes(id)
  }

  private setEnabled(id: string, enabled: boolean) {
    const next = new Set(this.state.enabled)
    if (enabled) next.add(id)
    else next.delete(id)
    this.state = {
      enabled: [...next].sort(),
      lastRunAt: this.state.lastRunAt,
      pinnedVersions: this.state.pinnedVersions,
    }
    this.writeState()
  }

  private setLocalPinnedVersion(id: string, codeHash: string | null) {
    const next = { ...this.state.pinnedVersions }
    if (codeHash) next[id] = codeHash
    else delete next[id]
    this.state = { ...this.state, pinnedVersions: next }
    this.writeState()
  }

  private broadcastPluginUpdate() {
    try {
      const http = this.ctx.get('http') as { broadcast?: (type: string, payload: unknown) => void } | undefined
      http?.broadcast?.('database', { ts: Date.now(), collection: '/plugins' })
      http?.broadcast?.('plugins/changed', { ts: Date.now() })
    } catch {
      /* http service may not exist in unit tests */
    }
  }

  isTakenDown(id: string): boolean {
    if (!isSafeId(id)) return false
    const account = this.accountStore()
    if (account?.isPluginTakenDown) return Boolean(account.isPluginTakenDown(id))
    return Boolean(this.versionStore.getTakedown(id)?.active)
  }

  approvedPublicHashesFor(id: string): Set<string> {
    const out = new Set<string>()
    if (!isSafeId(id) || this.isTakenDown(id)) return out
    const account = this.accountStore()
    if (account?.listPublicPluginReleases) {
      for (const row of account.listPublicPluginReleases(id)) {
        if (row.versionHash) out.add(row.versionHash.toLowerCase())
      }
      return out
    }
    for (const hash of this.versionStore.getPublicReleaseHashes(id)) {
      if (hash) out.add(hash.toLowerCase())
    }
    return out
  }

  isPublicPlugin(id: string): boolean {
    return this.approvedPublicHashesFor(id).size > 0
  }

  takedownInfo(id: string): TakedownRecord | null {
    if (!isSafeId(id)) return null
    const account = this.accountStore()
    if (account?.getPluginTakedown) {
      const fromDb = account.getPluginTakedown(id)
      if (!fromDb) return null
      return {
        active: true,
        reason: fromDb.reason,
        by: fromDb.byAccountId,
        at: fromDb.createdAt,
      }
    }
    return this.versionStore.getTakedown(id)
  }

  private assertNotTakenDown(id: string) {
    const info = this.takedownInfo(id)
    if (info?.active) {
      throw new Error(`该插件已被超级管理员合规下架${info.reason ? `：${info.reason}` : ''}`)
    }
  }

  private viewerHasOwnInstall(id: string): boolean {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (accountId && workspaceId && account?.hasUserPluginInstall?.(accountId, workspaceId, id)) {
      return true
    }
    return !rbacEnforced() && Boolean(this.state.pinnedVersions[id])
  }

  private viewerCanReadSourceRecord(id: string): boolean {
    if (!rbacEnforced() || this.viewerIsSuperAdmin() || this.isBuiltin(id)) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) return false
    if (account.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)) return false
    if (typeof account.authorization?.authorize === 'function') {
      return Boolean(
        account.authorization.authorize(
          { type: 'account', accountId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        ).allowed,
      )
    }
    if (typeof account.canReadRecord === 'function') {
      return Boolean(account.canReadRecord('/plugins', id))
    }
    // 单元测试 stub 账户未挂载授权表时，默认工作区成员可读本空间插件
    return true
  }

  viewerCanManageSource(id: string): boolean {
    if (!rbacEnforced()) return true
    if (this.isBuiltin(id)) return this.viewerIsSuperAdmin()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) return false
    if (account.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)) return false
    if (this.viewerIsSuperAdmin()) return true
    if (typeof account.authorization?.authorize === 'function') {
      return Boolean(
        account.authorization.authorize(
          { type: 'account', accountId, workspaceId },
          'resource:update',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        ).allowed,
      )
    }
    return true
  }

  /** 将旧版仅存于 .plugin/<id>/ 尚未入不可变版本仓的产物惰性补录为 v1。 */
  private async ensureLegacyReleaseCaptured(id: string): Promise<ReleaseSnapshotEntry | null> {
    const hit = await this.findPluginDir(id)
    if (!hit || !this.hasBundle(hit)) return null
    const codeVersion = await hashInstalledPluginCode(hit)
    if (!codeVersion) return null
    const existing = this.versionStore.resolveRelease(id, codeVersion)
    if (existing) return existing.entry
    const manifest = await readManifest(hit)
    const sandbox = this.sandboxPath(id)
    const sourceSnap = existsSync(join(sandbox, 'manifest.json'))
      ? await this.versionStore.captureSourceSnapshot(id, sandbox, { note: 'legacy-seed' }).catch(() => null)
      : null
    const captured = await this.versionStore.captureReleaseSnapshot(id, hit, codeVersion, {
      manifest,
      sourceHash: sourceSnap?.entry.sourceHash,
      note: 'legacy-seed',
    })
    return captured.entry
  }

  private touchLastRun(id: string) {
    this.state = { ...this.state, lastRunAt: { ...this.state.lastRunAt, [id]: Date.now() } }
    this.writeState()
  }

  pluginPath(id: string) {
    return join(this.pluginDir, id)
  }

  /** 将 .plugin/<id> 指向不可变版本仓 releases/<hash>（软链零副本，不支持软链时回退拷贝）。 */
  private linkActiveRelease(id: string, releaseDir: string) {
    const dest = this.pluginPath(id)
    mkdirSync(this.pluginDir, { recursive: true })
    const relTarget = relative(this.pluginDir, releaseDir)
    const tmpLink = join(this.pluginDir, `.link-${id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
    try {
      symlinkSync(relTarget, tmpLink, 'dir')
      rmSync(dest, { recursive: true, force: true })
      renameSync(tmpLink, dest)
    } catch {
      rmSync(tmpLink, { recursive: true, force: true })
      rmSync(dest, { recursive: true, force: true })
      cpSync(releaseDir, dest, { recursive: true })
    }
    return dest
  }

  sandboxPath(id: string) {
    return join(this.sandboxDir, id)
  }

  viewerIsSuperAdmin() {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    return Boolean(accountId && this.accountStore()?.isSuperAdmin?.(accountId))
  }

  /** 内置插件的安装、卸载、源码与介绍只有超级管理员能改。 */
  private requireBuiltinManager(id: string) {
    if (!rbacEnforced()) return
    if (!this.isBuiltin(id)) {
      this.requireWorkspaceMember()
      return
    }
    if (!this.viewerIsSuperAdmin()) throw new Error('只有超级管理员可以更改内置插件')
  }

  /** 云端多工作区下禁止修改或覆写已被其他空间占用的非内置插件 ID。 */
  private assertNotTakenByOtherWorkspace(id: string) {
    if (!rbacEnforced() || this.isBuiltin(id)) return
    const workspaceId = currentRequestWorkspaceId().trim()
    if (!workspaceId) return
    if (this.accountStore()?.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)) {
      throw new Error(`该插件 ID 已被其他空间占用：${id}`)
    }
  }

  /** 在 .plugin-dev/<id>/ 开沙箱，不写入已安装目录。线上任何空间成员都能开。 */
  async initSandbox(input: PluginCreateInput) {
    const id = String(input.id ?? '').trim()
    if (rbacEnforced()) {
      if (input.builtin === true || this.isBuiltin(id)) {
        if (!this.viewerIsSuperAdmin()) throw new Error('只有超级管理员可以更改内置插件')
      } else {
        this.requireWorkspaceMember()
        this.assertNotTakenByOtherWorkspace(id)
      }
    }
    const name = String(input.name ?? '').trim()
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (!name) throw new Error('plugin name required')
    const dest = this.sandboxPath(id)
    const hostJs = String(input.hostJs ?? '').trim()
    const isBuiltinTarget = input.builtin === true || this.isBuiltin(id)
    if (hostJs && !hostPluginCodeAllowed() && !isBuiltinTarget) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }
    const webSrc = input.webJs != null ? String(input.webJs).trim() : ''
    const extraFiles = input.files ? Object.entries(input.files) : []
    if (extraFiles.length > MAX_SANDBOX_BATCH_FILES) {
      throw new Error(`单次最多写入 ${MAX_SANDBOX_BATCH_FILES} 个沙箱文件`)
    }
    const resolvedExtras = extraFiles.map(([relPath, content]) => {
      const text = String(content ?? '')
      if (Buffer.byteLength(text, 'utf8') > MAX_SANDBOX_FILE_BYTES) {
        throw new Error(`沙箱文件过大（上限 ${MAX_SANDBOX_FILE_BYTES} 字节）：${relPath}`)
      }
      const safe = resolveSafeSandboxFile(dest, relPath, {
        allowHostWrite: hostPluginCodeAllowed() || isBuiltinTarget,
        isWrite: true,
      })
      if (safe.rel.toLowerCase() === 'manifest.json') {
        throw new Error('请通过 sandbox 参数配置插件元数据，禁止在 files 中直接覆盖 manifest.json')
      }
      validateJsonIfNeeded(safe.rel, text)
      return { ...safe, text }
    })
    mkdirSync(dest, { recursive: true })
    const hasWeb =
      Boolean(webSrc) ||
      resolvedExtras.some((f) => WEB_ENTRIES.includes(f.rel)) ||
      Boolean(findEntry(dest, WEB_ENTRIES))
    const existing = existsSync(join(dest, 'manifest.json')) ? await readManifest(dest).catch(() => undefined) : undefined
    requireDeclaredShell(input.shell, hasWeb, 'sandbox', Boolean(input.headless) || Boolean(existing?.headless))
    const manifest = buildStoreManifest(input, existing)
    await writeFile(join(dest, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    if (hostJs) {
      mkdirSync(join(dest, 'host'), { recursive: true })
      await writeFile(join(dest, 'host/index.ts'), hostJs.endsWith('\n') ? hostJs : `${hostJs}\n`)
    }
    if (webSrc) {
      mkdirSync(join(dest, 'web'), { recursive: true })
      await writeFile(join(dest, 'web/index.tsx'), webSrc.endsWith('\n') ? webSrc : `${webSrc}\n`)
    }
    for (const item of resolvedExtras) {
      mkdirSync(dirname(item.full), { recursive: true })
      await writeFile(item.full, item.text)
    }
    await ensureSandboxPackageJson(dest, id)
    await this.ensureReadme(dest, manifest.name, manifest.blurb)
    const sourceSnap = await this.versionStore
      .captureSourceSnapshot(id, dest, { actorId: currentAccountId() || undefined, note: 'sandbox' })
      .catch(() => null)
    this.invalidateList()
    return {
      id,
      sandboxPath: dest,
      ...(sourceSnap ? { sourceHash: sourceSnap.entry.sourceHash, sourceLabel: sourceSnap.entry.label } : {}),
    }
  }

  /** 列出插件沙箱 .plugin-dev/<id>/ 内的所有源码文件（跳过 node_modules / .git）。 */
  async listSandboxFiles(id: string): Promise<{ id: string; sandboxPath: string; files: Array<{ path: string; bytes: number }> }> {
    const cleanId = String(id ?? '').trim()
    if (!isSafeId(cleanId)) throw new Error(`invalid plugin id: ${cleanId}`)
    if (rbacEnforced()) {
      this.requireWorkspaceMember()
      this.assertNotTakenByOtherWorkspace(cleanId)
    }
    const sandbox = this.sandboxPath(cleanId)
    if (!existsSync(sandbox)) throw new Error(`sandbox not found: ${sandbox}`)
    const files: Array<{ path: string; bytes: number }> = []
    const walk = async (dir: string, prefix: string) => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (FORBIDDEN_SANDBOX_DIRS.has(entry.name)) continue
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full, rel)
        } else if (entry.isFile()) {
          const info = await stat(full)
          files.push({ path: rel, bytes: info.size })
        }
      }
    }
    await walk(sandbox, '')
    return { id: cleanId, sandboxPath: sandbox, files }
  }

  /** 读取插件沙箱 .plugin-dev/<id>/ 内指定相对路径文件。 */
  async readSandboxFile(id: string, file: string): Promise<{ id: string; file: string; content: string; bytes: number }> {
    const cleanId = String(id ?? '').trim()
    if (!isSafeId(cleanId)) throw new Error(`invalid plugin id: ${cleanId}`)
    if (rbacEnforced()) {
      this.requireWorkspaceMember()
      this.assertNotTakenByOtherWorkspace(cleanId)
    }
    const sandbox = this.sandboxPath(cleanId)
    if (!existsSync(sandbox)) throw new Error(`sandbox not found: ${sandbox}`)
    const { rel, full } = resolveSafeSandboxFile(sandbox, file, { allowHostWrite: true, isWrite: false })
    if (!existsSync(full)) throw new Error(`sandbox file not found: ${rel}`)
    const info = await stat(full)
    if (!info.isFile()) throw new Error(`not a file: ${rel}`)
    if (info.size > MAX_SANDBOX_FILE_BYTES) {
      throw new Error(`沙箱文件过大（上限 ${MAX_SANDBOX_FILE_BYTES} 字节）：${rel}`)
    }
    const content = await readFile(full, 'utf8')
    return { id: cleanId, file: rel, content, bytes: info.size }
  }

  /** 在插件沙箱 .plugin-dev/<id>/ 内写入、覆盖或删除指定相对路径文件（云端禁止写入 host/）。 */
  async writeSandboxFile(
    id: string,
    file: string,
    opts: { content?: string; delete?: boolean },
  ): Promise<{ id: string; file: string; bytes: number; deleted?: boolean; sourceHash?: string; sourceLabel?: string }> {
    const cleanId = String(id ?? '').trim()
    if (!isSafeId(cleanId)) throw new Error(`invalid plugin id: ${cleanId}`)
    if (rbacEnforced()) {
      this.requireBuiltinManager(cleanId)
      this.assertNotTakenByOtherWorkspace(cleanId)
    }
    const sandbox = this.sandboxPath(cleanId)
    if (!existsSync(sandbox)) throw new Error(`sandbox not found: ${sandbox}`)
    const existing = existsSync(join(sandbox, 'manifest.json')) ? await readManifest(sandbox).catch(() => undefined) : undefined
    const isBuiltinTarget = existing?.builtin === true || this.isBuiltin(cleanId)
    const { rel, full } = resolveSafeSandboxFile(sandbox, file, {
      allowHostWrite: hostPluginCodeAllowed() || isBuiltinTarget,
      isWrite: true,
    })
    if (opts.delete === true) {
      if (rel.toLowerCase() === 'manifest.json') throw new Error('不能删除 manifest.json')
      await rm(full, { force: true })
      await this.versionStore
        .captureSourceSnapshot(cleanId, sandbox, { actorId: currentAccountId() || undefined, note: `delete:${rel}` })
        .catch(() => null)
      this.invalidateList()
      return { id: cleanId, file: rel, bytes: 0, deleted: true }
    }
    if (typeof opts.content !== 'string') {
      throw new Error('写入沙箱文件需要传字符串 content（或传 delete: true 删除）')
    }
    const bytes = Buffer.byteLength(opts.content, 'utf8')
    if (bytes > MAX_SANDBOX_FILE_BYTES) {
      throw new Error(`沙箱文件过大（上限 ${MAX_SANDBOX_FILE_BYTES} 字节）：${rel}`)
    }
    validateJsonIfNeeded(rel, opts.content, {
      pluginId: cleanId,
      allowBuiltinMutation: !rbacEnforced() || this.viewerIsSuperAdmin(),
    })
    mkdirSync(dirname(full), { recursive: true })
    await writeFile(full, opts.content)
    const sourceSnap = await this.versionStore
      .captureSourceSnapshot(cleanId, sandbox, { actorId: currentAccountId() || undefined, note: `edit:${rel}` })
      .catch(() => null)
    this.invalidateList()
    return {
      id: cleanId,
      file: rel,
      bytes,
      ...(sourceSnap ? { sourceHash: sourceSnap.entry.sourceHash, sourceLabel: sourceSnap.entry.label } : {}),
    }
  }

  /** 线上：空间成员即可打包。改沙箱源码仍要写权限。 */
  private requireWorkspaceMember() {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) throw new Error('需要登录')
  }

  /** 把沙箱 bundle 进 .plugin/<id>/。 */
  async pack(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    return this.withPluginOpLock(id, () => this.packLocked(id))
  }

  private async packLocked(id: string) {
    if (rbacEnforced()) {
      this.requireBuiltinManager(id)
      this.assertNotTakenByOtherWorkspace(id)
    }
    this.assertNotTakenDown(id)
    const sandbox = this.sandboxPath(id)
    if (!existsSync(join(sandbox, 'manifest.json'))) throw new Error(`sandbox not found: ${sandbox}`)
    const sourceSnap = await this.versionStore
      .captureSourceSnapshot(id, sandbox, { actorId: currentAccountId() || undefined, note: 'pack' })
      .catch(() => null)
    const manifest = await persistStoreManifestCreatedAt(sandbox)
    const raw = JSON.parse(await readFile(join(sandbox, 'manifest.json'), 'utf8')) as unknown
    const hostEntry = findEntry(sandbox, HOST_ENTRIES)
    const webEntry = findEntry(sandbox, WEB_ENTRIES)
    const isBuiltinTarget = manifest.builtin === true || this.isBuiltin(id)
    if (!hostPluginCodeAllowed() && !isBuiltinTarget) {
      if (hostEntry) throw new Error(CLOUD_HOST_PLUGIN_ERROR)
      if (!webEntry) throw new Error('云端空间插件必须提供纯前端 web/index.tsx 入口')
    }
    if (!hostEntry && !webEntry) throw new Error('sandbox needs host/index.ts or web/index.tsx')
    requireDeclaredShell(
      raw && typeof raw === 'object' ? (raw as { shell?: unknown }).shell : undefined,
      Boolean(webEntry),
      'pack',
      Boolean(manifest.headless),
    )
    this.invalidateList()
    const dest = this.pluginPath(manifest.id)
    const staging = join(this.pluginDir, `.packing-${manifest.id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
    await rm(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    let webReport: WebContractReport | undefined
    let packedManifest = manifest
    try {
      if (hostEntry) await writeFile(join(staging, 'host.js'), await bundleStoreEntry(hostEntry, 'host'))
      if (webEntry) {
        const bundled = await bundleAndVerifyWebEntry(webEntry, { id: manifest.id, headless: manifest.headless })
        webReport = bundled.report
        if (webReport.blocks.length > 0 && !packedManifest.tags.some((t) => t.toLowerCase() === 'page')) {
          packedManifest = { ...packedManifest, tags: [...packedManifest.tags, 'page'] }
        }
        if (!packedManifest.contributes && (webReport.blocks.length > 0 || !packedManifest.headless)) {
          packedManifest = {
            ...packedManifest,
            contributes: {
              ...(webReport.blocks.length > 0 ? { blocks: webReport.blocks } : {}),
              ...(!packedManifest.headless ? { window: true } : {}),
            },
          }
        }
        await writeFile(join(staging, 'web.js'), bundled.code)
      }
      await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(packedManifest, null, 2)}\n`)
      if (hostEntry) copyPluginRuntimeDependencies(sandbox, staging)
      let readme = await this.readReadme(id)
      if (!readme.trim()) readme = `# ${packedManifest.name}\n\n${packedManifest.blurb.trim()}\n`
      const packed = copyReferencedEditorAssets({
        body: readme,
        assetsDir: assetsRootPath(),
        destDir: staging,
      })
      await writeFile(join(staging, README_FILE), packed)
      await copyPackedMedia(sandbox, staging)
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    const codeVersion = (await hashInstalledPluginCode(staging)) ?? 'empty'
    let releaseSnap: { created: boolean; entry: ReleaseSnapshotEntry; dir: string }
    try {
      releaseSnap = await this.versionStore.captureReleaseSnapshot(packedManifest.id, staging, codeVersion, {
        manifest: packedManifest,
        sourceHash: sourceSnap?.entry.sourceHash,
        actorId: currentAccountId() || undefined,
        moveSource: true,
      })
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    this.linkActiveRelease(packedManifest.id, releaseSnap.dir)
    // 若当前打包人自己已安装该插件，热更新其个人锁定版本到新产物；其他用户仍保持各自锁定版本不变。
    const actorAccountId = currentAccountId()
    const actorWorkspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (
      actorAccountId &&
      actorWorkspaceId &&
      account?.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, manifest.id)
    ) {
      const prev = account.getUserPluginInstall?.(actorAccountId, actorWorkspaceId, manifest.id)
      account.setUserPluginInstall?.(actorAccountId, actorWorkspaceId, manifest.id, {
        versionHash: codeVersion,
        versionLabel: releaseSnap.entry.label,
        manifest: packedManifest,
        enabled: prev?.enabled !== false,
      })
    } else if (!rbacEnforced() && this.state.pinnedVersions[manifest.id]) {
      this.setLocalPinnedVersion(manifest.id, codeVersion)
    }
    // 运行中才重新挂载（兼顾本地 store.json 与 SQLite 激活态 / hub 当前挂载态）；挂载失败不能留在运行中。
    const active =
      this.isEnabled(manifest.id) ||
      Boolean(this.hub()?.snapshot?.()?.plugins?.some((row) => row.id === manifest.id)) ||
      (rbacEnforced() && Boolean(this.accountStore()?.loadedPluginIds?.().includes(manifest.id)))
    if (active) {
      try {
        await this.mountFromDisk(packedManifest, releaseSnap.dir)
      } catch (error) {
        await this.hub().drop(manifest.id).catch(() => undefined)
        this.invalidateList()
        throw error
      }
    }
    return {
      id: manifest.id,
      sandboxPath: sandbox,
      pluginPath: dest,
      codeVersion,
      versionLabel: releaseSnap.entry.label,
      versionCreated: releaseSnap.created,
      ...(sourceSnap ? { sourceHash: sourceSnap.entry.sourceHash, sourceLabel: sourceSnap.entry.label } : {}),
      ...(webReport ? { verified: webReport } : {}),
    }
  }

  /** 空间成员看得到 .plugin-dev；实例草稿权限仍单独放行。 */
  private canSeeSandboxes() {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    return Boolean(accountId && workspaceId && this.accountStore()?.isMember?.(accountId, workspaceId))
  }

  async listSandboxes() {
    const canReadDrafts = this.canSeeSandboxes()
    const names = existsSync(this.sandboxDir) ? await readdir(this.sandboxDir) : []
    const items: Array<{
      id: string
      name: string
      blurb: string
      tags: string[]
      author: string
      authorUrl: string
      builtin?: boolean
      hasHost: boolean
      hasWeb: boolean
      headless?: boolean
      createdAt: number
      updatedAt: number
    }> = []
    for (const name of names.sort()) {
      const dir = join(this.sandboxDir, name)
      try {
        if (!(await isDirectory(dir))) continue
        if (!existsSync(join(dir, 'manifest.json'))) continue
        const manifest = await readManifest(dir)
        if (!manifest.builtin && !canReadDrafts) continue
        const stats = await pluginDirStats(dir)
        items.push({
          id: manifest.id,
          name: manifest.name,
          blurb: manifest.blurb,
          tags: manifest.tags,
          author: manifest.author,
          authorUrl: manifest.authorUrl,
          ...(manifest.builtin ? { builtin: true } : {}),
          hasHost: Boolean(findEntry(dir, HOST_ENTRIES)),
          hasWeb: Boolean(findEntry(dir, WEB_ENTRIES)),
          ...(manifest.headless ? { headless: true } : {}),
          createdAt: listingCreatedAt(manifest.createdAt),
          updatedAt: stats.updatedAt,
        })
      } catch (error) {
        if (isNotFound(error)) continue
        throw error
      }
    }
    return items
  }

  async list(): Promise<StoreListing[]> {
    if (this.listCache) return this.withViewerLoads(this.listCache)
    const names = existsSync(this.pluginDir) ? await readdir(this.pluginDir) : []
    const running = new Set(
      this.hub()
        .snapshot()
        .plugins.filter((row) => row.enabled || row.state === 'active')
        .map((row) => row.id),
    )
    const items: StoreListing[] = []
    for (const name of names.sort()) {
      const dir = join(this.pluginDir, name)
      try {
        if (!(await isDirectory(dir))) continue
        if (!existsSync(join(dir, 'manifest.json'))) continue
        const manifest = await readManifest(dir)
        const enabled = this.isEnabled(manifest.id)
        const stats = await pluginDirStats(dir)
        const codeVersion = await hashInstalledPluginCode(dir)
        const vIndex = this.versionStore.readIndex(manifest.id)
        const latestRel = vIndex.releases[vIndex.releases.length - 1]
        const matchedRel = codeVersion ? vIndex.releases.find((r) => r.codeHash === codeVersion) : undefined
        const td = this.takedownInfo(manifest.id)
        const isBuiltin = Boolean(manifest.builtin || this.isBuiltin(manifest.id))
        const publicHashes = this.approvedPublicHashesFor(manifest.id)
        items.push({
          ...manifest,
          ...(isBuiltin ? { builtin: true } : {}),
          ...(!isBuiltin && publicHashes.size > 0 ? { publicPlugin: true, publicVersionCount: publicHashes.size } : {}),
          enabled: td?.active ? false : enabled,
          running: td?.active ? false : running.has(manifest.id),
          bytes: stats.bytes,
          createdAt: listingCreatedAt(manifest.createdAt),
          updatedAt: stats.updatedAt,
          lastRunAt: this.state.lastRunAt[manifest.id] ?? null,
          hasHost: stats.hasHost,
          hasWeb: stats.hasWeb,
          ...(codeVersion ? { codeVersion } : {}),
          ...(matchedRel ? { versionLabel: matchedRel.label } : latestRel ? { versionLabel: latestRel.label } : {}),
          ...(latestRel ? { latestVersion: latestRel.codeHash, latestVersionLabel: latestRel.label } : codeVersion ? { latestVersion: codeVersion } : {}),
          ...(vIndex.releases.length > 0 ? { versionCount: vIndex.releases.length } : {}),
          ...(vIndex.sources.length > 0 ? { sourceSnapshotCount: vIndex.sources.length } : {}),
          ...(td?.active ? { takedown: true, takedownReason: td.reason } : {}),
          ...(manifest.headless ? { headless: true } : { shell: parseStoreShell(manifest.shell) }),
        })
      } catch (error) {
        if (isNotFound(error)) continue
        throw error
      }
    }
    this.listCache = items
    return this.withViewerLoads(items)
  }

  private buildDetachedListing(
    pluginId: string,
    versionHash: string,
    versionLabel: string,
    fallbackManifest: Record<string, unknown>,
    enabled: boolean,
    updatedAt: number,
  ): StoreListing | null {
    const resolved = this.versionStore.resolveRelease(pluginId, versionHash)
    const td = this.takedownInfo(pluginId)
    if (td?.active && !this.viewerIsSuperAdmin()) return null
    const manifestObj = resolved?.entry.manifest ?? (fallbackManifest as Partial<StoreManifest>)
    const name = String(manifestObj?.name ?? pluginId).trim() || pluginId
    const blurb = String(manifestObj?.blurb ?? '').trim() || name
    const headless = Boolean(manifestObj?.headless)
    const shell = !headless && manifestObj?.shell ? parseStoreShell(manifestObj.shell) : undefined
    return {
      id: pluginId,
      name,
      blurb,
      tags: Array.isArray(manifestObj?.tags) ? manifestObj.tags.map(String) : [],
      author: String(manifestObj?.author ?? ''),
      authorUrl: String(manifestObj?.authorUrl ?? ''),
      enabled: td?.active ? false : enabled,
      running: td?.active ? false : enabled,
      bytes: resolved?.entry.bytes ?? 0,
      createdAt: listingCreatedAt(manifestObj?.createdAt) || updatedAt,
      updatedAt,
      lastRunAt: this.state.lastRunAt[pluginId] ?? null,
      hasHost: Boolean(resolved?.entry.hasHost),
      hasWeb: resolved ? resolved.entry.hasWeb : true,
      codeVersion: versionHash,
      versionLabel: resolved?.entry.label || versionLabel || 'v1',
      latestVersion: versionHash,
      latestVersionLabel: resolved?.entry.label || versionLabel || 'v1',
      pinnedVersion: versionHash,
      versionCount: 1,
      detached: true,
      ...(td?.active ? { takedown: true, takedownReason: td.reason } : {}),
      ...(headless ? { headless: true } : shell ? { shell } : {}),
    }
  }

  /** 每个账号、空间一份加载与锁定版本记录。进程里的 host 仍只挂一份，没人加载时才卸下。 */
  private withViewerLoads(items: StoreListing[]) {
    const account = this.accountStore()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId() || String(account?.activeWorkspaceId?.() ?? '').trim()
    const isSuperAdmin = this.viewerIsSuperAdmin()

    if (!accountId || !workspaceId) {
      const activations = account?.activations
      const bundles = activations?.bundlesForKind({
        workspaceId: workspaceId || 'default',
        resourceKind: 'plugin',
        accountId: accountId || 'local',
      })
      const existingIds = new Set<string>()
      const mapped = items
        .filter((item) => !item.takedown || isSuperAdmin)
        .map((item) => {
          existingIds.add(item.id)
          const pinned = this.state.pinnedVersions[item.id]
          const vIndex = this.versionStore.readIndex(item.id)
          const pinnedRel = pinned ? vIndex.releases.find((r) => r.codeHash === pinned) : undefined
          const base = pinned
            ? {
                ...item,
                codeVersion: pinned,
                pinnedVersion: pinned,
                ...(pinnedRel ? { versionLabel: pinnedRel.label } : {}),
              }
            : item
          if (!bundles) return base
          const bundle = bundles.get(item.id) ?? emptyActivationBundle()
          const view = resolveViewerActivation('plugin', bundle, base.enabled)
          return { ...base, enabled: view.enabled, running: view.enabled, activationScope: view.summary }
        })
      for (const [id, pinnedHash] of Object.entries(this.state.pinnedVersions)) {
        if (existingIds.has(id)) continue
        const detached = this.buildDetachedListing(id, pinnedHash, '', {}, this.isEnabled(id), Date.now())
        if (detached) mapped.push(detached)
      }
      return mapped
    }

    const loaded = new Set(account?.pluginLoadsFor?.(accountId, workspaceId) ?? [])
    const userInstalls = new Map(
      (account?.listUserPluginInstalls?.(accountId, workspaceId) ?? []).map((row) => [row.pluginId, row]),
    )
    const bundles = account?.activations?.bundlesForKind({
      workspaceId,
      resourceKind: 'plugin',
      accountId,
    })
    const seen = new Set<string>()
    const result: StoreListing[] = []
    for (const item of items) {
      if (item.takedown && !isSuperAdmin) continue
      seen.add(item.id)
      const install = userInstalls.get(item.id)
      const isLoaded = !item.takedown && loaded.has(item.id)
      const bundle = bundles?.get(item.id) ?? emptyActivationBundle()
      const view = resolveViewerActivation('plugin', bundle, isLoaded)
      const vIndex = this.versionStore.readIndex(item.id)
      const pinnedRel = install ? vIndex.releases.find((r) => r.codeHash === install.versionHash) : undefined
      const canReadSource = this.viewerCanReadSourceRecord(item.id)
      const publicHashes = this.approvedPublicHashesFor(item.id)
      const isPublicOnly = !item.builtin && publicHashes.size > 0 && rbacEnforced() && !canReadSource
      const approvedRels = isPublicOnly ? vIndex.releases.filter((r) => publicHashes.has(r.codeHash)) : []
      const latestPublicRel = approvedRels[approvedRels.length - 1]
      const detached = Boolean(install && rbacEnforced() && !canReadSource && !isPublicOnly)
      result.push({
        ...item,
        enabled: isLoaded,
        running: isLoaded,
        activationScope: view.summary,
        ...(!item.builtin && publicHashes.size > 0
          ? { publicPlugin: true, publicVersionCount: publicHashes.size }
          : {}),
        ...(install
          ? {
              codeVersion: install.versionHash,
              pinnedVersion: install.versionHash,
              versionLabel: pinnedRel?.label || install.versionLabel || item.versionLabel,
            }
          : isPublicOnly && latestPublicRel
            ? {
                codeVersion: latestPublicRel.codeHash,
                versionLabel: latestPublicRel.label,
              }
            : {}),
        ...(isPublicOnly && latestPublicRel
          ? {
              latestVersion: latestPublicRel.codeHash,
              latestVersionLabel: latestPublicRel.label,
              versionCount: approvedRels.length,
            }
          : {}),
        ...(detached
          ? {
              detached: true,
              latestVersion: install!.versionHash,
              latestVersionLabel: pinnedRel?.label || install!.versionLabel || item.versionLabel,
              versionCount: 1,
            }
          : {}),
      })
    }
    // 开发者已卸载/删除发布槽位，但用户仍保留自己的锁定安装版本：继续展示为独立快照
    for (const install of userInstalls.values()) {
      if (seen.has(install.pluginId)) continue
      seen.add(install.pluginId)
      const isLoaded = loaded.has(install.pluginId)
      const detached = this.buildDetachedListing(
        install.pluginId,
        install.versionHash,
        install.versionLabel,
        install.manifest,
        isLoaded,
        install.updatedAt || install.installedAt,
      )
      if (!detached) continue
      const bundle = bundles?.get(install.pluginId) ?? emptyActivationBundle()
      const view = resolveViewerActivation('plugin', bundle, isLoaded)
      result.push({ ...detached, activationScope: view.summary })
    }
    // 已审核通过但原 .plugin/<id>/ 已被作者清理的公共插件：仍按已审核版本对全站展示
    for (const pub of account?.listPublicPluginReleases?.() ?? []) {
      if (seen.has(pub.pluginId)) continue
      seen.add(pub.pluginId)
      const resolved = this.versionStore.resolveRelease(pub.pluginId, pub.versionHash)
      if (!resolved) continue
      const isLoaded = loaded.has(pub.pluginId)
      const bundle = bundles?.get(pub.pluginId) ?? emptyActivationBundle()
      const view = resolveViewerActivation('plugin', bundle, isLoaded)
      const publicHashes = this.approvedPublicHashesFor(pub.pluginId)
      const manifest = resolved.entry.manifest
      result.push({
        ...manifest,
        author: manifest.author || pub.authorName,
        publicPlugin: true,
        publicVersionCount: publicHashes.size,
        enabled: isLoaded,
        running: isLoaded,
        activationScope: view.summary,
        bytes: resolved.entry.bytes,
        createdAt: listingCreatedAt(manifest.createdAt) || pub.approvedAt,
        updatedAt: pub.approvedAt,
        lastRunAt: this.state.lastRunAt[pub.pluginId] ?? null,
        hasHost: resolved.entry.hasHost,
        hasWeb: resolved.entry.hasWeb,
        codeVersion: resolved.entry.codeHash,
        versionLabel: resolved.entry.label,
        latestVersion: resolved.entry.codeHash,
        latestVersionLabel: resolved.entry.label,
        versionCount: publicHashes.size,
        ...(manifest.headless ? { headless: true } : manifest.shell ? { shell: parseStoreShell(manifest.shell) } : {}),
      })
    }
    return result
  }

  /** 根据最新启用范围规则（空间默认 / 个人覆盖）同步 hub 挂载状态。 */
  async syncActivationMount(id: string) {
    if (!isSafeId(id)) return
    if (this.isTakenDown(id)) {
      await this.hub().drop(id).catch(() => undefined)
      this.invalidateList()
      return
    }
    const account = this.accountStore()
    const shouldMount =
      this.isEnabled(id) || Boolean(account?.loadedPluginIds?.().includes(id))
    if (shouldMount) {
      const hit = await this.ensurePacked(id)
      if (hit) {
        await this.mountInstalled(id).catch(() => undefined)
      } else {
        const activeVer = account?.anyActiveUserPluginVersion?.(id)
        const resolved = activeVer ? this.versionStore.resolveRelease(id, activeVer) : null
        if (resolved) await this.mountFromDisk(resolved.entry.manifest, resolved.dir).catch(() => undefined)
      }
    } else {
      await this.hub().drop(id).catch(() => undefined)
    }
    this.invalidateList()
  }

  private hasBundle(dir: string | null) {
    if (!dir) return false
    const host = join(dir, 'host.js')
    if (existsSync(host) && readFileSync(host, 'utf8').trim()) return true
    return existsSync(join(dir, 'web.js'))
  }

  /** 安装目录没有 host.js/web.js 时，用沙箱再打一次。半成品目录不能直接挂。 */
  private async ensurePacked(id: string) {
    const hit = await this.findPluginDir(id)
    if (this.hasBundle(hit)) return hit
    const sandbox = this.sandboxPath(id)
    const hostEntry = findEntry(sandbox, HOST_ENTRIES)
    const webEntry = findEntry(sandbox, WEB_ENTRIES)
    const isBuiltinTarget = this.isBuiltin(id)
    const canPack =
      existsSync(join(sandbox, 'manifest.json')) &&
      (hostPluginCodeAllowed() || isBuiltinTarget ? Boolean(hostEntry || webEntry) : Boolean(webEntry) && !hostEntry)
    if (!canPack) return hit
    if (rbacEnforced() && this.isBuiltin(id) && !this.viewerIsSuperAdmin()) return hit
    await this.pack(id)
    return this.findPluginDir(id)
  }

  private async mountInstalled(id: string, releaseDir?: string) {
    const hit = releaseDir && existsSync(join(releaseDir, 'manifest.json')) ? releaseDir : await this.findPluginDir(id)
    if (!hit) throw new Error(`unknown store plugin: ${id}`)
    const manifest = await readManifest(hit)
    const hostFile = join(hit, 'host.js')
    const hasHostCode = existsSync(hostFile) && Boolean((await readFile(hostFile, 'utf8')).trim())
    const isBuiltinTarget = manifest.builtin === true || this.isBuiltin(manifest.id)
    if (hasHostCode && !hostPluginCodeAllowed() && !isBuiltinTarget) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }
    const existing = this.hub()?.snapshot?.()?.plugins?.find((row) => row.id === manifest.id)
    const hasWeb = existsSync(join(hit, 'web.js'))
    const expectedWeb = hasWeb ? storeWebUrl(manifest.id, await hashInstalledPluginCode(hit)) : undefined
    if (!existing || existing.web !== expectedWeb) await this.mountFromDisk(manifest, hit)
    return manifest
  }

  /** 安装并锁定到指定版本（支持版本号如 "v1"、内容哈希或 "latest"），不影响其他用户。 */
  async installVersion(id: string, versionOrHash?: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    this.assertNotTakenDown(id)
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    const hasAccountMember = Boolean(accountId && workspaceId && account?.isMember?.(accountId, workspaceId))
    const existingInstall = hasAccountMember
      ? account?.getUserPluginInstall?.(accountId, workspaceId, id) ?? null
      : null

    await this.ensureLegacyReleaseCaptured(id)
    const publicHashes = this.approvedPublicHashesFor(id)
    const canReadSource = this.viewerCanReadSourceRecord(id)
    const isPublicOnly = rbacEnforced() && !canReadSource && publicHashes.size > 0

    let targetRef = versionOrHash
    if (isPublicOnly && (!targetRef || targetRef.trim() === '' || targetRef.trim() === 'latest')) {
      const idx = this.versionStore.readIndex(id)
      const approvedRels = idx.releases.filter((r) => publicHashes.has(r.codeHash))
      const latestApproved = approvedRels[approvedRels.length - 1]
      if (latestApproved) targetRef = latestApproved.codeHash
    }

    let resolved = this.versionStore.resolveRelease(id, targetRef)
    if (!resolved) {
      const hit = await this.ensurePacked(id)
      if (hit) {
        await this.ensureLegacyReleaseCaptured(id)
        resolved = this.versionStore.resolveRelease(id, targetRef)
      }
    }
    if (!resolved) throw new Error(`未找到插件版本：${id}@${targetRef || 'latest'}`)

    if (rbacEnforced()) {
      this.requireWorkspaceMember()
      const reinstallingOwnPin = Boolean(existingInstall && existingInstall.versionHash === resolved.entry.codeHash)
      const isApprovedPublicRelease = publicHashes.has(resolved.entry.codeHash)
      if (!reinstallingOwnPin && !isApprovedPublicRelease) {
        if (!canReadSource && publicHashes.size > 0) {
          throw new Error('该版本尚未通过公共插件审核，仅可安装已审核公开的版本')
        }
        this.assertNotTakenByOtherWorkspace(id)
        if (!canReadSource) {
          throw new Error('无权安装该插件的新版本，仅可继续运行已安装的锁定版本')
        }
      }
    }

    const isBuiltinTarget = resolved.entry.manifest.builtin === true || this.isBuiltin(id)
    if (resolved.entry.hasHost && !hostPluginCodeAllowed() && !isBuiltinTarget) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }

    if (hasAccountMember) {
      // 若宿主 hub 尚未挂载，则从 .plugin/<id>/ 或当前不可变快照挂载；已挂载且为纯前端插件则保持 hub 在线，各浏览器按各自 ?v=pinnedVersion 拉取
      const currentHub = this.hub()?.snapshot?.()?.plugins?.find((row) => row.id === id)
      const mountDir = (await this.findPluginDir(id)) ?? resolved.dir
      try {
        if (!currentHub || resolved.entry.hasHost) {
          await this.mountFromDisk(resolved.entry.manifest, resolved.entry.hasHost ? resolved.dir : mountDir)
        }
      } catch (error) {
        account?.setPluginLoad?.(accountId, workspaceId, id, false)
        this.invalidateList()
        throw error
      }
      account?.setUserPluginInstall?.(accountId, workspaceId, id, {
        versionHash: resolved.entry.codeHash,
        versionLabel: resolved.entry.label,
        manifest: resolved.entry.manifest,
        enabled: true,
      })
      account?.setPluginLoad?.(accountId, workspaceId, id, true)
      this.invalidateList()
      this.broadcastPluginUpdate()
      return {
        id,
        codeVersion: resolved.entry.codeHash,
        versionLabel: resolved.entry.label,
        listing: (await this.list()).find((item) => item.id === id),
      }
    }

    try {
      await this.mountFromDisk(resolved.entry.manifest, resolved.dir)
    } catch (error) {
      this.setEnabled(id, false)
      await this.hub().drop(id).catch(() => undefined)
      this.invalidateList()
      throw error
    }
    this.setLocalPinnedVersion(id, resolved.entry.codeHash)
    this.setEnabled(id, true)
    this.touchLastRun(id)
    this.invalidateList()
    this.broadcastPluginUpdate()
    return {
      id,
      codeVersion: resolved.entry.codeHash,
      versionLabel: resolved.entry.label,
      listing: (await this.list()).find((item) => item.id === id),
    }
  }

  async openPlugin(id: string, opts?: { version?: string }) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    this.assertNotTakenDown(id)
    if (opts?.version && opts.version.trim()) {
      const installed = await this.installVersion(id, opts.version)
      return installed.listing
    }
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    const hasAccountMember = Boolean(accountId && workspaceId && account?.isMember?.(accountId, workspaceId))
    const existingInstall = hasAccountMember
      ? account?.getUserPluginInstall?.(accountId, workspaceId, id) ?? null
      : null

    if (!existingInstall && !this.isPublicPlugin(id)) {
      this.assertNotTakenByOtherWorkspace(id)
    }

    if (hasAccountMember) {
      // 用户已锁定版本且不可变快照仍在：直接启动其锁定版本（开发者改版/卸载/收回权限均不受影响）
      if (existingInstall) {
        const pinnedRel = this.versionStore.resolveRelease(id, existingInstall.versionHash)
        if (pinnedRel) {
          const installed = await this.installVersion(id, existingInstall.versionHash)
          return installed.listing
        }
      }
      // 跨空间访问已审核公共插件：直接安装最新已审核通过的公共版本（不越权安装未审核版本）
      if (rbacEnforced() && !this.viewerCanReadSourceRecord(id) && this.isPublicPlugin(id)) {
        const installed = await this.installVersion(id)
        return installed.listing
      }
      await this.ensurePacked(id)
      const captured = await this.ensureLegacyReleaseCaptured(id)
      try {
        await this.mountInstalled(id)
      } catch (error) {
        account?.setPluginLoad?.(accountId, workspaceId, id, false)
        await this.hub().drop(id).catch(() => undefined)
        this.invalidateList()
        throw error
      }
      if (captured) {
        account?.setUserPluginInstall?.(accountId, workspaceId, id, {
          versionHash: captured.codeHash,
          versionLabel: captured.label,
          manifest: captured.manifest,
          enabled: true,
        })
      }
      account?.setPluginLoad?.(accountId, workspaceId, id, true)
      this.invalidateList()
      this.broadcastPluginUpdate()
      return (await this.list()).find((item) => item.id === id)
    }

    const localPin = this.state.pinnedVersions[id]
    if (localPin) {
      const pinnedRel = this.versionStore.resolveRelease(id, localPin)
      if (pinnedRel) {
        const installed = await this.installVersion(id, localPin)
        return installed.listing
      }
    }

    const hit = await this.ensurePacked(id)
    if (!hit) throw new Error(`unknown store plugin: ${id}`)
    const captured = await this.ensureLegacyReleaseCaptured(id)
    const manifest = await readManifest(hit)
    try {
      await this.mountFromDisk(manifest, hit)
    } catch (error) {
      this.setEnabled(manifest.id, false)
      await this.hub().drop(manifest.id).catch(() => undefined)
      this.invalidateList()
      throw error
    }
    if (captured) this.setLocalPinnedVersion(manifest.id, captured.codeHash)
    this.setEnabled(manifest.id, true)
    this.touchLastRun(manifest.id)
    this.invalidateList()
    return (await this.list()).find((item) => item.id === manifest.id)
  }

  /** 移除当前用户自己锁定的插件副本，不影响开发者发布或同空间其他成员。 */
  async uninstallMyInstall(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (accountId && workspaceId && account?.isMember?.(accountId, workspaceId)) {
      account.removeUserPluginInstall?.(accountId, workspaceId, id)
      const still = account.loadedPluginIds?.().includes(id)
      if (!still) {
        await this.hub().drop(id)
        this.setEnabled(id, false)
      }
      this.invalidateList()
      this.broadcastPluginUpdate()
      return { id, removed: true }
    }
    this.setLocalPinnedVersion(id, null)
    await this.hub().drop(id)
    this.setEnabled(id, false)
    this.invalidateList()
    this.broadcastPluginUpdate()
    return { id, removed: true }
  }

  /** 列出插件的可安装版本（releases）与源码快照（sources，仅作者/超管可见）。 */
  async listVersions(id: string): Promise<{
    pluginId: string
    latestVersion: string | null
    latestLabel: string | null
    installedVersion: string | null
    installedLabel: string | null
    detached: boolean
    publicPlugin: boolean
    canManageSource: boolean
    isSuperAdmin: boolean
    takedown: TakedownRecord | null
    releases: Array<{
      seq: number
      label: string
      codeHash: string
      sourceHash?: string
      createdAt: number
      actorId?: string
      hasWeb: boolean
      hasHost: boolean
      bytes: number
      name: string
      blurb: string
      isPublic: boolean
      submissionStatus?: 'pending' | 'approved' | 'rejected' | 'revoked'
      reviewNote?: string
    }>
    sources: SourceSnapshotEntry[]
  }> {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    const isSuperAdmin = this.viewerIsSuperAdmin()
    const td = this.takedownInfo(id)
    if (td?.active && !isSuperAdmin) {
      throw new Error(`该插件已被超级管理员合规下架${td.reason ? `：${td.reason}` : ''}`)
    }
    const sandbox = this.sandboxPath(id)
    if (existsSync(join(sandbox, 'manifest.json'))) {
      await this.versionStore.captureSourceSnapshot(id, sandbox, { note: 'sync' }).catch(() => null)
    }
    await this.ensureLegacyReleaseCaptured(id)

    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    const hasAccountMember = Boolean(accountId && workspaceId && account?.isMember?.(accountId, workspaceId))
    const userInstall = hasAccountMember
      ? account?.getUserPluginInstall?.(accountId, workspaceId, id) ?? null
      : null
    const localPin = !hasAccountMember ? this.state.pinnedVersions[id] ?? null : null
    const installedHash = userInstall?.versionHash || localPin || null

    const hasPublishedDir = Boolean(await this.findPluginDir(id))
    const canReadSource = this.viewerCanReadSourceRecord(id)
    const publicHashes = this.approvedPublicHashesFor(id)
    const isPublic = !this.isBuiltin(id) && publicHashes.size > 0
    if (rbacEnforced() && !canReadSource && !userInstall && publicHashes.size === 0) {
      throw new Error(`unknown plugin: ${id}`)
    }
    const isPublicOnly = rbacEnforced() && !canReadSource && publicHashes.size > 0
    const detached = Boolean(installedHash && !isPublicOnly && (!hasPublishedDir || (rbacEnforced() && !canReadSource)))
    const canManageSource = !detached && !isPublicOnly && this.viewerCanManageSource(id)

    const submissionsByHash = new Map<string, { status: 'pending' | 'approved' | 'rejected' | 'revoked'; reviewNote: string }>()
    for (const sub of account?.listPublicPluginSubmissions?.({ pluginId: id }) ?? []) {
      if (!submissionsByHash.has(sub.versionHash)) {
        submissionsByHash.set(sub.versionHash, { status: sub.status, reviewNote: sub.reviewNote })
      }
    }

    const idx = this.versionStore.readIndex(id)
    const mapRelease = (r: ReleaseSnapshotEntry) => {
      const sub = submissionsByHash.get(r.codeHash)
      return {
        seq: r.seq,
        label: r.label,
        codeHash: r.codeHash,
        ...(r.sourceHash ? { sourceHash: r.sourceHash } : {}),
        createdAt: r.createdAt,
        ...(r.actorId ? { actorId: r.actorId } : {}),
        hasWeb: r.hasWeb,
        hasHost: r.hasHost,
        bytes: r.bytes,
        name: r.manifest.name,
        blurb: r.manifest.blurb,
        isPublic: publicHashes.has(r.codeHash),
        ...(sub ? { submissionStatus: sub.status, ...(sub.reviewNote ? { reviewNote: sub.reviewNote } : {}) } : {}),
      }
    }

    let visibleReleases: ReturnType<typeof mapRelease>[]
    if (isPublicOnly) {
      visibleReleases = [...idx.releases]
        .reverse()
        .filter((r) => publicHashes.has(r.codeHash) || (installedHash != null && r.codeHash === installedHash))
        .map(mapRelease)
    } else if (detached) {
      visibleReleases = idx.releases.filter((r) => r.codeHash === installedHash).map(mapRelease)
    } else {
      visibleReleases = [...idx.releases].reverse().map(mapRelease)
    }
    const latest = isPublicOnly
      ? visibleReleases.find((r) => r.isPublic) ?? visibleReleases[0] ?? null
      : detached
        ? visibleReleases[0] ?? null
        : idx.releases[idx.releases.length - 1]
          ? mapRelease(idx.releases[idx.releases.length - 1]!)
          : null
    const installedEntry = installedHash ? idx.releases.find((r) => r.codeHash === installedHash) : undefined

    return {
      pluginId: id,
      latestVersion: latest?.codeHash ?? null,
      latestLabel: latest?.label ?? null,
      installedVersion: installedHash,
      installedLabel: installedEntry?.label || userInstall?.versionLabel || null,
      detached,
      publicPlugin: isPublic,
      canManageSource,
      isSuperAdmin,
      takedown: td,
      releases: visibleReleases,
      sources: canManageSource ? [...idx.sources].reverse() : [],
    }
  }

  /** 将沙箱源码回溯到指定源码快照（s1 / sourceHash）或发布版本（v1 / codeHash），可选顺便 repack。 */
  async rollbackSource(id: string, ref: string, opts?: { repack?: boolean }) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (rbacEnforced()) {
      this.requireBuiltinManager(id)
      this.assertNotTakenByOtherWorkspace(id)
    }
    this.assertNotTakenDown(id)
    const sandbox = this.sandboxPath(id)
    if (existsSync(join(sandbox, 'manifest.json'))) {
      await this.versionStore
        .captureSourceSnapshot(id, sandbox, { actorId: currentAccountId() || undefined, note: 'before-rollback' })
        .catch(() => null)
    }
    const restored = await this.versionStore.restoreSourceToSandbox(id, ref, sandbox)
    this.invalidateList()
    if (opts?.repack) {
      const packed = await this.pack(id)
      return { id, restored, packed }
    }
    return { id, restored }
  }

  /** 下载指定不可变发布版本为标准 .zip 包；已安装用户即使在开发者删除/收回权限后仍可下载自己的锁定版本。 */
  async downloadReleaseZip(id: string, versionOrHash?: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    const isSuperAdmin = this.viewerIsSuperAdmin()
    const td = this.takedownInfo(id)
    if (td?.active && !isSuperAdmin) {
      throw new Error(`该插件已被超级管理员合规下架${td.reason ? `：${td.reason}` : ''}`)
    }
    await this.ensureLegacyReleaseCaptured(id)

    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    const userInstall =
      accountId && workspaceId && account?.isMember?.(accountId, workspaceId)
        ? account.getUserPluginInstall?.(accountId, workspaceId, id) ?? null
        : null
    const canReadSource = this.viewerCanReadSourceRecord(id)
    const publicHashes = this.approvedPublicHashesFor(id)

    let targetVersion = String(versionOrHash ?? '').trim()
    if (rbacEnforced() && !canReadSource) {
      if (!userInstall && publicHashes.size === 0) throw new Error(`unknown plugin: ${id}`)
      if (!targetVersion || targetVersion === 'latest') {
        if (publicHashes.size > 0) {
          const idx = this.versionStore.readIndex(id)
          const approvedRels = idx.releases.filter((r) => publicHashes.has(r.codeHash))
          targetVersion = approvedRels[approvedRels.length - 1]?.codeHash || userInstall?.versionHash || ''
        } else {
          targetVersion = userInstall!.versionHash
        }
      } else {
        const resolved = this.versionStore.resolveRelease(id, targetVersion)
        const allowed = Boolean(
          resolved &&
            (publicHashes.has(resolved.entry.codeHash) ||
              (userInstall && resolved.entry.codeHash === userInstall.versionHash)),
        )
        if (!allowed) {
          throw new Error('无权下载该插件的其他版本，仅可下载已审核公开或你已安装的锁定版本')
        }
      }
    }

    const canIncludeSource = this.viewerCanManageSource(id)
    const includeHost = hostPluginCodeAllowed() || this.isBuiltin(id)
    return this.versionStore.buildReleaseZip(id, targetVersion || undefined, {
      includeSource: canIncludeSource,
      includeHost,
    })
  }

  /** 超级管理员合规强制下架：立即停用并拦截所有用户（含已锁定副本）的运行与下载。 */
  async takedownPlugin(id: string, reason = '') {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (rbacEnforced() && !this.viewerIsSuperAdmin()) {
      throw new Error('只有超级管理员可以执行合规下架')
    }
    const by = currentAccountId() || 'superadmin'
    const now = Date.now()
    const account = this.accountStore()
    let record: TakedownRecord
    if (account?.setPluginTakedown) {
      account.setPluginTakedown(id, true, { reason, byAccountId: by, now })
      record = { active: true, reason: reason.trim(), by, at: now }
    } else {
      record = this.versionStore.setTakedown(id, true, { reason, by, now })
    }
    await this.hub().drop(id).catch(() => undefined)
    if (this.isEnabled(id)) this.setEnabled(id, false)
    if (this.state.pinnedVersions[id]) this.setLocalPinnedVersion(id, null)
    this.invalidateList()
    this.broadcastPluginUpdate()
    return { id, takedown: record }
  }

  /** 超级管理员解除合规下架。 */
  async liftTakedown(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (rbacEnforced() && !this.viewerIsSuperAdmin()) {
      throw new Error('只有超级管理员可以解除合规下架')
    }
    const by = currentAccountId() || 'superadmin'
    const now = Date.now()
    const account = this.accountStore()
    let record: TakedownRecord
    if (account?.setPluginTakedown) {
      account.setPluginTakedown(id, false, { reason: '', byAccountId: by, now })
      record = { active: false, reason: '', by, at: now }
    } else {
      record = this.versionStore.setTakedown(id, false, { reason: '', by, now })
    }
    this.invalidateList()
    this.broadcastPluginUpdate()
    return { id, takedown: record }
  }

  /**
   * 上传离线 .zip 插件包（支持预打包产物包或源码包）：
   * - 校验 manifest.json、权限、云端禁非内置 host.js 限制；
   * - 导入到当前空间并归档不可变版本；
   * - 可选同时投稿申请升级为全站公共插件（进入超级管理员审核队列）。
   */
  async importPluginZip(
    zipBuffer: Buffer,
    opts?: { pluginId?: string; submitPublic?: boolean; note?: string; stripUntrustedBuiltin?: boolean },
  ) {
    if (rbacEnforced()) this.requireWorkspaceMember()
    const rawEntries = await parseZipArchiveAsync(zipBuffer)
    if (rawEntries.length === 0) throw new Error('ZIP 压缩包为空')

    // 若所有文件都在同一个顶层目录下（例如 download 导出的 <id>-v1-<hash>/），自动剥离这一层
    const firstSegs = new Set(rawEntries.map((e) => e.path.split('/')[0] ?? ''))
    let entries = rawEntries
    if (firstSegs.size === 1) {
      const prefix = `${[...firstSegs][0]}/`
      if (rawEntries.every((e) => e.path.startsWith(prefix))) {
        entries = rawEntries.map((e) => ({ path: e.path.slice(prefix.length), data: e.data })).filter((e) => e.path)
      }
    }

    const manifestEntry = entries.find((e) => e.path.toLowerCase() === 'manifest.json')
    if (!manifestEntry) throw new Error('ZIP 压缩包缺少 manifest.json')
    let rawManifest: Record<string, unknown>
    try {
      const parsed = JSON.parse(manifestEntry.data.toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('manifest.json 必须是 JSON 对象')
      }
      rawManifest = parsed as Record<string, unknown>
    } catch (err) {
      throw new Error(`manifest.json 解析失败：${err instanceof Error ? err.message : String(err)}`)
    }

    const id = String(opts?.pluginId ?? rawManifest.id ?? '').trim()
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    rawManifest.id = id
    const isSuperAdmin = this.viewerIsSuperAdmin()
    if (opts?.stripUntrustedBuiltin && rawManifest.builtin === true && (!isSuperAdmin || !this.isBuiltin(id))) {
      delete rawManifest.builtin
    }
    const manifest = parseStoreManifest(rawManifest)
    const hostVersion = readHostAppVersion()
    if (manifest.minAppVersion && !isAppVersionCompatible(hostVersion, manifest.minAppVersion)) {
      throw new Error(`该插件需要 BIU >= ${manifest.minAppVersion}（当前版本 ${hostVersion}）`)
    }
    if (rbacEnforced() && (manifest.builtin === true || this.isBuiltin(id)) && !isSuperAdmin) {
      throw new Error('只有超级管理员可以更改内置插件')
    }
    if (rbacEnforced() && !isSuperAdmin) {
      this.assertNotTakenByOtherWorkspace(id)
    }
    this.assertNotTakenDown(id)

    const hasPrebuiltWeb = entries.some((e) => e.path === 'web.js')
    const hasPrebuiltHost = entries.some((e) => e.path === 'host.js')
    const hasSourceHost = entries.some((e) => {
      const lower = e.path.toLowerCase()
      return lower === 'host' || lower.startsWith('host/') || lower.startsWith('source/host/')
    })
    const isBuiltinTarget = manifest.builtin === true || this.isBuiltin(id)
    if (!hostPluginCodeAllowed() && !isBuiltinTarget && (hasPrebuiltHost || hasSourceHost)) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }

    const account = this.accountStore()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    let codeVersion = ''
    let versionLabel = ''
    let versionCreated = false

    if (hasPrebuiltWeb || hasPrebuiltHost) {
      requireDeclaredShell(
        rawManifest.shell,
        hasPrebuiltWeb,
        'upload-zip',
        Boolean(manifest.headless),
      )
      // 预打包产物包：直接移入不可变版本仓并通过软链挂载 .plugin/<id>
      const staging = join(this.pluginDir, `.importing-${id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
      await rm(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true })
      const sourceFiles: Array<{ rel: string; data: Buffer }> = []
      try {
        await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        for (const item of entries) {
          const lower = item.path.toLowerCase()
          if (lower === 'manifest.json') continue
          if (lower.startsWith('source/')) {
            const srcRel = item.path.slice('source/'.length)
            if (srcRel && srcRel.toLowerCase() !== 'manifest.json') {
              sourceFiles.push({ rel: srcRel, data: item.data })
            }
            continue
          }
          if (lower === 'web.js') {
            await writeFile(join(staging, 'web.js'), item.data)
          } else if (lower === 'host.js') {
            await writeFile(join(staging, 'host.js'), item.data)
          } else if (lower === 'readme.md') {
            await writeFile(join(staging, README_FILE), item.data)
          } else if (lower.startsWith('assets/')) {
            const target = join(staging, item.path)
            mkdirSync(dirname(target), { recursive: true })
            await writeFile(target, item.data)
          }
        }
        codeVersion = (await hashInstalledPluginCode(staging)) ?? ''
        if (!codeVersion) throw new Error('ZIP 中缺少可执行的 web.js 或 host.js')
      } catch (error) {
        await rm(staging, { recursive: true, force: true })
        throw error
      }

      // 若包含源码目录，同步写入沙箱并归档源码快照
      let sourceHash: string | undefined
      if (sourceFiles.length > 0) {
        const sandbox = this.sandboxPath(id)
        mkdirSync(sandbox, { recursive: true })
        await writeFile(join(sandbox, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        for (const sf of sourceFiles) {
          const safe = resolveSafeSandboxFile(sandbox, sf.rel, {
            allowHostWrite: hostPluginCodeAllowed() || isBuiltinTarget,
            isWrite: true,
          })
          mkdirSync(dirname(safe.full), { recursive: true })
          await writeFile(safe.full, sf.data)
        }
        await ensureSandboxPackageJson(sandbox, id)
        const snap = await this.versionStore
          .captureSourceSnapshot(id, sandbox, { actorId: accountId || undefined, note: 'zip-import' })
          .catch(() => null)
        sourceHash = snap?.entry.sourceHash
      }

      let rel: { created: boolean; entry: ReleaseSnapshotEntry; dir: string }
      try {
        rel = await this.versionStore.captureReleaseSnapshot(id, staging, codeVersion, {
          manifest,
          sourceHash,
          actorId: accountId || undefined,
          note: 'zip-import',
          moveSource: true,
        })
      } catch (error) {
        await rm(staging, { recursive: true, force: true })
        throw error
      }
      this.linkActiveRelease(id, rel.dir)
      versionLabel = rel.entry.label
      versionCreated = rel.created
      if (accountId && workspaceId && account?.hasUserPluginInstall?.(accountId, workspaceId, id)) {
        const prev = account.getUserPluginInstall?.(accountId, workspaceId, id)
        account.setUserPluginInstall?.(accountId, workspaceId, id, {
          versionHash: codeVersion,
          versionLabel: rel.entry.label,
          manifest,
          enabled: prev?.enabled !== false,
        })
      } else if (!rbacEnforced() && this.state.pinnedVersions[id]) {
        this.setLocalPinnedVersion(id, codeVersion)
      }
      const active =
        this.isEnabled(id) ||
        Boolean(this.hub()?.snapshot?.()?.plugins?.some((row) => row.id === id)) ||
        (rbacEnforced() && Boolean(account?.loadedPluginIds?.().includes(id)))
      if (active) {
        await this.mountFromDisk(manifest, rel.dir)
      }
    } else {
      // 源码包：写入沙箱并调用 pack 校验 + 打包
      const files: Record<string, string> = {}
      for (const item of entries) {
        const lower = item.path.toLowerCase()
        if (lower === 'manifest.json') continue
        files[item.path] = item.data.toString('utf8')
      }
      await this.initSandbox({
        id,
        name: manifest.name,
        blurb: manifest.blurb,
        version: manifest.version,
        minAppVersion: manifest.minAppVersion,
        repository: manifest.repository,
        license: manifest.license,
        contributes: manifest.contributes,
        tags: manifest.tags,
        author: manifest.author,
        authorUrl: manifest.authorUrl,
        builtin: manifest.builtin,
        headless: manifest.headless,
        shell: manifest.shell,
        files,
      })
      const packed = await this.pack(id)
      codeVersion = packed.codeVersion
      versionLabel = packed.versionLabel
      versionCreated = packed.versionCreated
    }

    // 为当前上传者所在工作区绑定记录归属（非内置且尚无归属时）
    if (accountId && workspaceId && !isBuiltinTarget) {
      const owners = account?.collectionRecordOwners?.(workspaceId, '/plugins')
      if (!owners?.has(id)) {
        account?.attach?.(workspaceId, '/plugins', id, Date.now(), {
          accessMode: 'private',
        })
      }
    }

    this.invalidateList()
    this.broadcastPluginUpdate()

    let submission: ReturnType<NonNullable<ReturnType<PluginStoreService['accountStore']>>['submitPublicPlugin']> | undefined
    if (opts?.submitPublic) {
      submission = await this.submitPublicPlugin(id, codeVersion, opts.note)
    }
    return {
      id,
      codeVersion,
      versionLabel,
      versionCreated,
      ...(submission ? { submission } : {}),
    }
  }

  /**
   * 汇总公共插件商店目录：
   * 1) 本 BIU 实例已审核通过的全站公共插件；
   * 2) GitHub 公共插件索引（plugins-registry.json，支持 BIU_PLUGIN_REGISTRY_URL 覆盖）。
   */
  async listPublicMarketplace(opts?: {
    refresh?: boolean
    registryUrl?: string
    fetcher?: FetchLike
  }): Promise<{
    registryUrl: string
    registrySource: 'remote' | 'local-fallback' | 'unavailable'
    registryError?: string
    hostVersion: string
    allowHostPluginCode: boolean
    items: Array<{
      id: string
      name: string
      blurb: string
      version: string
      minAppVersion?: string
      author: string
      authorUrl: string
      repository?: string
      license?: string
      tags: string[]
      hasWeb: boolean
      hasHost: boolean
      headless?: boolean
      source: 'instance' | 'github'
      downloadKind: 'instance-release' | 'github-release-zip' | 'github-repo'
      sha256?: string
      installed: boolean
      running: boolean
      builtin: boolean
      installedVersion?: string
      compatible: boolean
      incompatibleReason?: string
    }>
  }> {
    const hostVersion = readHostAppVersion()
    const allowHost = hostPluginCodeAllowed()
    const localRows = await this.list()
    const localById = new Map(localRows.map((row) => [row.id, row]))
    const account = this.accountStore()

    const byId = new Map<
      string,
      {
        id: string
        name: string
        blurb: string
        version: string
        minAppVersion?: string
        author: string
        authorUrl: string
        repository?: string
        license?: string
        tags: string[]
        hasWeb: boolean
        hasHost: boolean
        headless?: boolean
        source: 'instance' | 'github'
        downloadKind: 'instance-release' | 'github-release-zip' | 'github-repo'
        sha256?: string
        installed: boolean
        running: boolean
        builtin: boolean
        installedVersion?: string
        compatible: boolean
        incompatibleReason?: string
      }
    >()

    // 1. 本实例已审核全站公共插件优先（已在当前服务器 versionStore 落盘）
    for (const rel of account?.listPublicPluginReleases?.() ?? []) {
      if (byId.has(rel.pluginId) || this.isTakenDown(rel.pluginId)) continue
      const resolved = this.versionStore.resolveRelease(rel.pluginId, rel.versionHash)
      if (!resolved) continue
      const manifest = resolved.entry.manifest
      const local = localById.get(rel.pluginId)
      const isBuiltin = Boolean(local?.builtin || this.isBuiltin(rel.pluginId))
      const versionOk = isAppVersionCompatible(hostVersion, manifest.minAppVersion)
      const hostOk = !resolved.entry.hasHost || allowHost || isBuiltin
      const compatible = versionOk && hostOk
      const incompatibleReason = !hostOk
        ? '仅支持桌面端（包含服务端 host.js）'
        : !versionOk
          ? `需要 BIU >= ${manifest.minAppVersion}（当前 ${hostVersion}）`
          : undefined
      byId.set(rel.pluginId, {
        id: rel.pluginId,
        name: manifest.name || rel.pluginId,
        blurb: manifest.blurb || '',
        version: manifest.version || resolved.entry.label,
        ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
        author: manifest.author || rel.authorName || '',
        authorUrl: manifest.authorUrl || '',
        ...(manifest.repository ? { repository: manifest.repository } : {}),
        ...(manifest.license ? { license: manifest.license } : {}),
        tags: manifest.tags ?? [],
        hasWeb: resolved.entry.hasWeb,
        hasHost: resolved.entry.hasHost,
        ...(manifest.headless ? { headless: true } : {}),
        source: 'instance',
        downloadKind: 'instance-release',
        installed: Boolean(local),
        running: Boolean(local?.running),
        builtin: isBuiltin,
        ...(local?.codeVersion ? { installedVersion: local.codeVersion } : {}),
        compatible,
        ...(incompatibleReason ? { incompatibleReason } : {}),
      })
    }

    // 2. GitHub 公共插件索引
    let registryUrl = opts?.registryUrl ?? ''
    let registrySource: 'remote' | 'local-fallback' | 'unavailable' = 'unavailable'
    let registryError: string | undefined
    try {
      const doc = await fetchGitHubPluginRegistry({
        url: opts?.registryUrl,
        refresh: opts?.refresh,
        fetcher: opts?.fetcher,
      })
      registryUrl = doc.registryUrl
      registrySource = doc.source
      for (const entry of doc.plugins) {
        if (byId.has(entry.id) || this.isTakenDown(entry.id)) continue
        const local = localById.get(entry.id)
        const isBuiltin = Boolean(local?.builtin || this.isBuiltin(entry.id))
        const versionOk = isAppVersionCompatible(hostVersion, entry.minAppVersion)
        const hostOk = !entry.hasHost || allowHost || isBuiltin
        const compatible = versionOk && hostOk
        const incompatibleReason = !hostOk
          ? '仅支持桌面端（包含服务端 host.js）'
          : !versionOk
            ? `需要 BIU >= ${entry.minAppVersion}（当前 ${hostVersion}）`
            : undefined
        byId.set(entry.id, {
          id: entry.id,
          name: entry.name,
          blurb: entry.blurb,
          version: entry.version,
          ...(entry.minAppVersion ? { minAppVersion: entry.minAppVersion } : {}),
          author: entry.author,
          authorUrl: entry.authorUrl,
          ...(entry.repository ? { repository: entry.repository } : {}),
          ...(entry.license ? { license: entry.license } : {}),
          tags: entry.tags,
          hasWeb: entry.hasWeb,
          hasHost: entry.hasHost,
          ...(entry.headless ? { headless: true } : {}),
          source: 'github',
          downloadKind: entry.downloadUrl ? 'github-release-zip' : 'github-repo',
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          installed: Boolean(local),
          running: Boolean(local?.running),
          builtin: isBuiltin,
          ...(local?.codeVersion ? { installedVersion: local.codeVersion } : {}),
          compatible,
          ...(incompatibleReason ? { incompatibleReason } : {}),
        })
      }
    } catch (err) {
      registryError = err instanceof Error ? err.message : String(err)
    }

    return {
      registryUrl,
      registrySource,
      ...(registryError ? { registryError } : {}),
      hostVersion,
      allowHostPluginCode: allowHost,
      items: [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    }
  }

  /** 从公共插件商店一键安装（支持实例已审核公共插件与 GitHub 索引插件，成品包强制 SHA-256 校验）。 */
  async installFromRegistry(
    pluginId: string,
    opts?: { autoStart?: boolean; registryUrl?: string; fetcher?: FetchLike },
  ) {
    const id = String(pluginId ?? '').trim()
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    this.assertNotTakenDown(id)

    // 若本实例已有已审核公共版本，直接按版本锁定安装
    if (this.isPublicPlugin(id)) {
      const installed = await this.installVersion(id)
      return { ...installed, source: 'instance' as const }
    }

    // 若已是本地内置插件且已在磁盘就绪，直接安装/启动当前版本
    if (this.isBuiltin(id) && (await this.findPluginDir(id))) {
      const installed = await this.installVersion(id)
      return { ...installed, source: 'instance' as const }
    }

    const doc = await fetchGitHubPluginRegistry({
      url: opts?.registryUrl,
      fetcher: opts?.fetcher,
    })
    const entry: RegistryPluginEntry | undefined = doc.plugins.find((item) => item.id === id)
    if (!entry) throw new Error(`公共商店中未找到插件：${id}`)

    const hostVersion = readHostAppVersion()
    if (entry.minAppVersion && !isAppVersionCompatible(hostVersion, entry.minAppVersion)) {
      throw new Error(`该插件需要 BIU >= ${entry.minAppVersion}（当前版本 ${hostVersion}）`)
    }
    if (entry.hasHost && !hostPluginCodeAllowed() && !this.isBuiltin(id)) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }

    const downloaded = await fetchGitHubPluginZip(entry, {
      expectedSha256: entry.sha256,
      requireSha256: Boolean(entry.downloadUrl),
      fetcher: opts?.fetcher,
    })
    const imported = await this.importPluginZip(downloaded.zipBuffer, {
      pluginId: entry.id,
      stripUntrustedBuiltin: true,
    })
    if (opts?.autoStart !== false) {
      await this.installVersion(imported.id, imported.codeVersion)
    }
    return {
      ...imported,
      sha256: downloaded.sha256,
      resolvedUrl: downloaded.resolvedUrl,
      source: 'github' as const,
    }
  }

  /** 从任意 GitHub 仓库、子目录（/tree/<ref>/<subdir>）或 Release .zip 拉取并导入插件。 */
  async importFromGitHub(input: {
    url: string
    pluginId?: string
    sha256?: string
    submitPublic?: boolean
    note?: string
    autoStart?: boolean
    fetcher?: FetchLike
  }) {
    if (rbacEnforced()) this.requireWorkspaceMember()
    const downloaded = await fetchGitHubPluginZip(input.url, {
      expectedSha256: input.sha256,
      requireSha256: false,
      fetcher: input.fetcher,
    })
    const imported = await this.importPluginZip(downloaded.zipBuffer, {
      pluginId: input.pluginId,
      submitPublic: input.submitPublic,
      note: input.note || `从 GitHub 导入：${input.url}`,
      stripUntrustedBuiltin: true,
    })
    if (input.autoStart !== false && !input.submitPublic) {
      await this.installVersion(imported.id, imported.codeVersion)
    }
    return {
      ...imported,
      sha256: downloaded.sha256,
      resolvedUrl: downloaded.resolvedUrl,
      fromPrebuiltRelease: downloaded.fromPrebuiltRelease,
    }
  }

  /** 投稿指定不可变版本申请升级为全站公共插件（进入超级管理员审核队列）。 */
  async submitPublicPlugin(id: string, versionOrHash?: string, note = '') {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    this.assertNotTakenDown(id)
    const account = this.accountStore()
    if (!account?.submitPublicPlugin) {
      throw new Error('当前运行环境未启用账号服务，无法提交公共插件审核')
    }
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId() || String(account.activeWorkspaceId?.() ?? '').trim()
    if (rbacEnforced()) {
      this.requireWorkspaceMember()
      this.assertNotTakenByOtherWorkspace(id)
      if (!this.viewerCanManageSource(id)) {
        throw new Error('只有插件作者、编辑者或超级管理员可以提交公共插件审核')
      }
    }
    await this.ensureLegacyReleaseCaptured(id)
    const resolved = this.versionStore.resolveRelease(id, versionOrHash)
    if (!resolved) throw new Error(`请先打包生成可用版本后再投稿：${id}`)
    if (resolved.entry.hasHost && !this.viewerIsSuperAdmin()) {
      throw new Error('公共插件必须为纯前端插件（不能包含服务端 host.js 代码）')
    }
    const sub = account.submitPublicPlugin({
      pluginId: id,
      versionHash: resolved.entry.codeHash,
      versionLabel: resolved.entry.label,
      workspaceId,
      submittedBy: accountId || 'local',
      note,
      manifest: resolved.entry.manifest,
    })
    this.invalidateList()
    this.broadcastPluginUpdate()
    return sub
  }

  /** 超级管理员在「设置 → 公共插件」查看待审核投稿与全站已上架公共插件。 */
  async listPublicPluginAdminData() {
    if (rbacEnforced() && !this.viewerIsSuperAdmin()) {
      throw new Error('只有超级管理员可以查看公共插件管理面板')
    }
    const account = this.accountStore()
    const submissions = account?.listPublicPluginSubmissions?.() ?? []
    const releases = account?.listPublicPluginReleases?.() ?? []
    const grouped = new Map<
      string,
      {
        pluginId: string
        name: string
        blurb: string
        authorName: string
        builtin: boolean
        takedown: TakedownRecord | null
        versions: Array<{
          versionHash: string
          versionLabel: string
          approvedBy: string
          approvedAt: number
        }>
      }
    >()
    for (const rel of releases) {
      const existing = grouped.get(rel.pluginId)
      const manifestName = String(rel.manifest?.name ?? rel.pluginId)
      const manifestBlurb = String(rel.manifest?.blurb ?? '')
      if (!existing) {
        grouped.set(rel.pluginId, {
          pluginId: rel.pluginId,
          name: manifestName,
          blurb: manifestBlurb,
          authorName: String(rel.manifest?.author || rel.authorName || ''),
          builtin: this.isBuiltin(rel.pluginId),
          takedown: this.takedownInfo(rel.pluginId),
          versions: [
            {
              versionHash: rel.versionHash,
              versionLabel: rel.versionLabel,
              approvedBy: rel.approvedBy,
              approvedAt: rel.approvedAt,
            },
          ],
        })
      } else {
        existing.versions.push({
          versionHash: rel.versionHash,
          versionLabel: rel.versionLabel,
          approvedBy: rel.approvedBy,
          approvedAt: rel.approvedAt,
        })
      }
    }
    return {
      submissions,
      publicPlugins: [...grouped.values()],
    }
  }

  /** 超级管理员审批公共插件投稿（批准为公共插件 / 批准并升级为官方内置 / 驳回）。 */
  async reviewPublicPluginSubmission(
    submissionId: string,
    opts: { approve: boolean; promoteBuiltin?: boolean; reviewNote?: string },
  ) {
    if (rbacEnforced() && !this.viewerIsSuperAdmin()) {
      throw new Error('只有超级管理员可以审批公共插件投稿')
    }
    const account = this.accountStore()
    if (!account?.reviewPublicPluginSubmission) {
      throw new Error('当前运行环境未启用账号服务')
    }
    const reviewerId = currentAccountId() || 'superadmin'
    const reviewed = account.reviewPublicPluginSubmission(submissionId, {
      approve: opts.approve,
      promoteBuiltin: opts.promoteBuiltin,
      reviewNote: opts.reviewNote,
      reviewerId,
    })
    if (opts.approve && opts.promoteBuiltin) {
      this.versionStore.markReleaseBuiltin(reviewed.pluginId, reviewed.versionHash)
      const sandboxManifest = join(this.sandboxPath(reviewed.pluginId), 'manifest.json')
      if (existsSync(sandboxManifest)) {
        try {
          const raw = JSON.parse(readFileSync(sandboxManifest, 'utf8')) as Record<string, unknown>
          raw.builtin = true
          writeFileSync(sandboxManifest, `${JSON.stringify(raw, null, 2)}\n`)
        } catch {
          /* ignore */
        }
      }
    }
    this.invalidateList()
    this.broadcastPluginUpdate()
    return reviewed
  }

  /** 超级管理员撤销公共插件上架状态（不影响已安装用户的独立锁定快照）。 */
  async revokePublicPlugin(id: string, versionOrHash?: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (rbacEnforced() && !this.viewerIsSuperAdmin()) {
      throw new Error('只有超级管理员可以撤销公共插件上架')
    }
    const clean = String(versionOrHash ?? '').trim()
    const targetHash = clean ? this.versionStore.resolveRelease(id, clean)?.entry.codeHash || clean : ''
    const account = this.accountStore()
    if (account?.revokePublicPlugin) {
      account.revokePublicPlugin(id, targetHash || undefined, currentAccountId() || 'superadmin')
    } else {
      this.versionStore.setPublicRelease(id, targetHash, false)
    }
    this.invalidateList()
    this.broadcastPluginUpdate()
    return { id, revokedVersion: targetHash || '*' }
  }

  /** 关闭：停运行，保留用户的锁定版本记录（不断开独立快照）。线上只停当前这个人。 */
  async close(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (!this.viewerHasOwnInstall(id)) this.assertNotTakenByOtherWorkspace(id)
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (accountId && workspaceId && account?.isMember?.(accountId, workspaceId)) {
      account.setPluginLoad?.(accountId, workspaceId, id, false)
      const still = account.loadedPluginIds?.().includes(id)
      if (!still) {
        await this.hub().drop(id)
        this.setEnabled(id, false)
      }
      this.invalidateList()
      this.broadcastPluginUpdate()
      return
    }
    await this.hub().drop(id)
    this.setEnabled(id, false)
    this.invalidateList()
    this.broadcastPluginUpdate()
  }

  /**
   * 卸载发布槽位：删掉 .plugin/<id>/，不动 .plugin-dev。
   * 已在 plugin_user_installs 锁定独立版本的其他用户不受影响，其不可变快照与运行态继续保留。
   */
  async uninstall(id: string) {
    if (rbacEnforced()) {
      this.requireBuiltinManager(id)
      this.assertNotTakenByOtherWorkspace(id)
    }
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    const account = this.accountStore()
    const actorAccountId = currentAccountId()
    const actorWorkspaceId = currentRequestWorkspaceId()
    // 开发者卸载自己维护的发布槽位时，若未影响其他已锁定用户，仅清理未锁定加载态与自身发布槽位
    await this.ensureLegacyReleaseCaptured(id)
    account?.forgetPluginLoads?.(id)
    const dest = this.pluginPath(id)
    if (isPathInside(this.pluginDir, dest) && !isPathInside(this.sandboxDir, dest)) {
      let hasDest = false
      try {
        lstatSync(dest)
        hasDest = true
      } catch {
        hasDest = false
      }
      if (hasDest) await rm(dest, { recursive: true, force: true })
    }
    // 若当前没有其他活跃的锁定用户，则卸载 hub；否则保持从不可变版本仓挂载，不中断已安装用户
    const activeUserVer = account?.anyActiveUserPluginVersion?.(id)
    const stillActive = Boolean(activeUserVer && this.versionStore.resolveRelease(id, activeUserVer))
    if (stillActive) {
      const resolved = this.versionStore.resolveRelease(id, activeUserVer!)!
      const currentHub = this.hub()?.snapshot?.()?.plugins?.find((row) => row.id === id)
      if (!currentHub) {
        await this.mountFromDisk(resolved.entry.manifest, resolved.dir).catch(() => undefined)
      }
    } else {
      await this.hub().drop(id)
      this.setEnabled(id, false)
    }
    if (!actorAccountId || !actorWorkspaceId) {
      this.setLocalPinnedVersion(id, null)
    }
    this.invalidateList()
    const lastRunAt = { ...this.state.lastRunAt }
    delete lastRunAt[id]
    this.state = { ...this.state, lastRunAt }
    this.writeState()
    if (!account?.hasAnyUserPluginInstall?.(id, false)) {
      account?.removePluginPackage?.(currentAccountId(), id)
    }
  }

  /** 彻底删除：删掉发布产物与沙箱源码；若有用户已锁定独立版本，不可变发布快照仍保留在 .plugin-versions/。 */
  async destroy(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    if (this.isBuiltin(id)) throw new Error(`cannot delete built-in plugin: ${id}`)
    await this.uninstall(id)
    const sandbox = this.sandboxPath(id)
    if (isPathInside(this.sandboxDir, sandbox) && existsSync(sandbox)) {
      await rm(sandbox, { recursive: true, force: true })
    }
    this.invalidateList()
  }

  private readmeDir(id: string) {
    const sandbox = this.sandboxPath(id)
    if (existsSync(join(sandbox, 'manifest.json'))) return sandbox
    const installed = this.pluginPath(id)
    if (existsSync(join(installed, 'manifest.json'))) return installed
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const pinned =
      (accountId && workspaceId && this.accountStore()?.pinnedPluginVersion?.(accountId, workspaceId, id)) ||
      this.state.pinnedVersions[id]
    if (pinned) {
      const rel = this.versionStore.resolveRelease(id, pinned)
      if (rel) return rel.dir
    }
    return null
  }

  private async ensureReadme(dir: string, name: string, blurb: string) {
    const path = join(dir, README_FILE)
    if (existsSync(path)) return
    const body = `# ${name}\n\n${blurb.trim()}\n`
    await writeFile(path, body)
  }

  private warnReadme(error: unknown) {
    this.ctx.logger('core-plugin-system').warn(error)
  }

  private async readDiskReadme(id: string) {
    const dir = this.readmeDir(id)
    if (!dir) return ''
    const path = join(dir, README_FILE)
    if (!existsSync(path)) return ''
    return readFile(path, 'utf8')
  }

  async readReadme(id: string) {
    const sqlitePath = this.contentSqlitePath()
    if (existsSync(sqlitePath)) {
      try {
        const db = openAndMigrateBiu(sqlitePath)
        try {
          const body = readEditorContent(db, '/plugins', id)
          if (body) return body
          const text = await this.readDiskReadme(id)
          if (!text) return ''
          try {
            writeEditorContent(db, '/plugins', id, text)
          } catch (error) {
            this.warnReadme(error)
          }
          return text
        } finally {
          db.close()
        }
      } catch (error) {
        this.warnReadme(error)
      }
    }
    return this.readDiskReadme(id)
  }

  async writeReadme(id: string, markdown: string, options?: CollectionUpdateOptions) {
    if (rbacEnforced()) this.requireBuiltinManager(id)
    const text = String(markdown ?? '')
    if (options?.persistContent !== false) {
      const sqlitePath = this.contentSqlitePath()
      mkdirSync(dirname(sqlitePath), { recursive: true })
      const db = openAndMigrateBiu(sqlitePath)
      try {
        writeEditorContent(db, '/plugins', id, text)
      } finally {
        db.close()
      }
    }
    const sandbox = this.sandboxPath(id)
    if (existsSync(join(sandbox, 'manifest.json'))) {
      try {
        await writeFile(join(sandbox, README_FILE), text)
      } catch (error) {
        this.warnReadme(error)
      }
      await this.versionStore
        .captureSourceSnapshot(id, sandbox, { actorId: currentAccountId() || undefined, note: 'readme' })
        .catch(() => null)
    }
    this.invalidateList()
  }

  async restore() {
    const ids = [...new Set([...(this.accountStore()?.loadedPluginIds?.() ?? []), ...this.state.enabled])]
    for (const id of ids) {
      if (this.isTakenDown(id)) continue
      let hit = await this.findPluginDir(id)
      if (!hit) {
        const activeVer =
          this.accountStore()?.anyActiveUserPluginVersion?.(id) || this.state.pinnedVersions[id] || null
        const resolved = activeVer ? this.versionStore.resolveRelease(id, activeVer) : null
        if (resolved) hit = resolved.dir
      }
      if (!hit) continue
      try {
        const manifest = await readManifest(hit)
        const codeVersion = (await hashInstalledPluginCode(hit)) ?? 'empty'
        if (codeVersion !== 'empty') {
          await this.versionStore
            .captureReleaseSnapshot(manifest.id, hit, codeVersion, { manifest, note: 'restore' })
            .catch(() => null)
        }
        await this.mountFromDisk(manifest, hit)
      } catch (error) {
        this.ctx.logger('core-plugin-system').error(error)
      }
    }
  }

  /**
   * 线上只给当前账号在当前空间加载过或锁定安装过的插件。
   * 本机打开插件写的是 plugin_loads，不一定写 store.json；
   * 页面用动态 import 拉 web.js，不走带 Authorization 的 fetch。
   */
  private canReadInstalled(id: string) {
    if (this.isTakenDown(id)) return false
    const account = this.accountStore()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    if (rbacEnforced()) {
      return Boolean(accountId && workspaceId && account?.canAccessPlugin?.(accountId, workspaceId, id))
    }
    if (this.isEnabled(id) || Boolean(this.state.pinnedVersions[id])) return true
    if (accountId && workspaceId && account?.canAccessPlugin?.(accountId, workspaceId, id)) return true
    return Boolean(account?.loadedPluginIds?.().includes(id))
  }

  async readInstalledFile(id: string, file: string, requestedVersion?: string | null) {
    if (!isSafeId(id) || !ALLOWED_FILES.has(file)) throw new Error('not found')
    if (this.isTakenDown(id)) throw new Error('not found')
    if (file === 'host.js' && !hostPluginCodeAllowed() && !this.isBuiltin(id)) throw new Error('not found')
    if (!this.canReadInstalled(id)) throw new Error('not found')

    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const pinnedVersion =
      (accountId && workspaceId && this.accountStore()?.pinnedPluginVersion?.(accountId, workspaceId, id)) ||
      (!rbacEnforced() ? this.state.pinnedVersions[id] : null) ||
      null

    const cleanRequested = String(requestedVersion ?? '').trim().toLowerCase()
    const requestedHash = /^[0-9a-f]{6,64}$/.test(cleanRequested) ? cleanRequested : null
    const canReadSource = !rbacEnforced() || this.viewerCanReadSourceRecord(id)
    const publicHashes = canReadSource ? null : this.approvedPublicHashesFor(id)
    if (requestedHash && !canReadSource) {
      const allowedRequested =
        (pinnedVersion && requestedHash === pinnedVersion.toLowerCase()) ||
        Boolean(publicHashes?.has(requestedHash))
      if (!allowedRequested) throw new Error('not found')
    }
    const targetHash = requestedHash || pinnedVersion
    if (targetHash) {
      const fromRelease = await this.versionStore.readReleaseFile(id, targetHash, file)
      if (fromRelease != null) return fromRelease
    }
    if (pinnedVersion && pinnedVersion !== targetHash) {
      const fromPin = await this.versionStore.readReleaseFile(id, pinnedVersion, file)
      if (fromPin != null) return fromPin
    }
    if (!canReadSource) throw new Error('not found')
    const hit = await this.findPluginDir(id)
    if (!hit) throw new Error('not found')
    const path = join(hit, file)
    if (!existsSync(path)) throw new Error('not found')
    return readFile(path, 'utf8')
  }

  private async findPluginDir(id: string) {
    if (!existsSync(this.pluginDir)) return null
    const guess = this.pluginPath(id)
    if (existsSync(join(guess, 'manifest.json'))) return guess
    for (const name of await readdir(this.pluginDir)) {
      const dir = join(this.pluginDir, name)
      if (!(await isDirectory(dir))) continue
      if (!existsSync(join(dir, 'manifest.json'))) continue
      const manifest = await readManifest(dir)
      if (manifest.id === id) return dir
    }
    return null
  }

  private async mountFromDisk(manifest: StoreManifest, dir: string) {
    const hostFile = join(dir, 'host.js')
    const webFile = join(dir, 'web.js')
    const hostCode = existsSync(hostFile) ? (await readFile(hostFile, 'utf8')).trim() : ''
    const hasWeb = existsSync(webFile)
    const codeVersion = await hashInstalledPluginCode(dir)
    if (!hostCode && !hasWeb) throw new Error(`plugin ${manifest.id} is not packed`)
    const isBuiltinTarget = manifest.builtin === true || this.isBuiltin(manifest.id)
    if (hostCode && !hostPluginCodeAllowed() && !isBuiltinTarget) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }
    const mod = (hostCode
      ? await importHostFile(hostFile)
      : { name: manifest.id, apply() {} }) as Plugin & { inject?: string[]; setInstallDir?: (dir: string) => void }
    mod.setInstallDir?.(dir)
    const entry: CatalogEntry = {
      id: manifest.id,
      name: manifest.name,
      layer: 'capability',
      blurb: manifest.blurb,
      plugin: mod,
      inject: mod.inject,
      togglable: true,
      enabled: true,
      web: hasWeb ? storeWebUrl(manifest.id, codeVersion) : undefined,
      packageName: `store:${manifest.id}`,
    }
    await this.hub().adopt(entry)
  }
}

export async function openStore(ctx: Context) {
  const store = new PluginStoreService(ctx, defaultPluginDir(), defaultStatePath(), defaultSandboxDir()).open()
  try {
    await store.restore()
  } catch (error) {
    ctx.logger('core-plugin-system').error(error)
  }

  ctx.http.route('GET', '/api/plugin-store/files/:id/:file', async (route) => {
    try {
      const requestedWorkspace = String(route.query.get('workspaceId') ?? currentRequestWorkspaceId()).trim()
      if (rbacEnforced() && !currentAccountId()) {
        route.send(401, { error: '需要登录' })
        return
      }
      if (rbacEnforced() && !requestedWorkspace) {
        route.send(400, { error: '需要空间' })
        return
      }
      const requestedVersion = route.query.get('v')
      const body = await runWithRequestWorkspace(requestedWorkspace, () =>
        store.readInstalledFile(route.params.id, route.params.file, requestedVersion),
      )
      const mime = route.params.file.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : 'application/json; charset=utf-8'
      route.res.writeHead(200, {
        'content-type': mime,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': storeFileCacheControl(requestedVersion),
      })
      route.res.end(body)
    } catch {
      route.send(404, { error: 'not found' })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/:id/versions', async (route) => {
    try {
      route.send(200, await store.listVersions(route.params.id))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/install-version', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { version?: string }
      route.send(200, await store.installVersion(route.params.id, body.version))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/uninstall-mine', async (route) => {
    try {
      route.send(200, await store.uninstallMyInstall(route.params.id))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/rollback-source', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { ref?: string; sourceHash?: string; version?: string; repack?: boolean }
      const ref = String(body.ref ?? body.sourceHash ?? body.version ?? '').trim()
      if (!ref) {
        route.send(400, { error: '缺少要回溯的快照 ref（如 s1 / v1 / 哈希）' })
        return
      }
      route.send(200, await store.rollbackSource(route.params.id, ref, { repack: body.repack === true }))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/takedown', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { active?: boolean; reason?: string }
      if (body.active === false) {
        route.send(200, await store.liftTakedown(route.params.id))
      } else {
        route.send(200, await store.takedownPlugin(route.params.id, String(body.reason ?? '')))
      }
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/:id/download', async (route) => {
    try {
      const requestedWorkspace = String(route.query.get('workspaceId') ?? currentRequestWorkspaceId()).trim()
      const requestedVersion = route.query.get('v') ?? undefined
      const pack = await (requestedWorkspace
        ? runWithRequestWorkspace(requestedWorkspace, () => store.downloadReleaseZip(route.params.id, requestedVersion))
        : store.downloadReleaseZip(route.params.id, requestedVersion))
      route.res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${pack.filename}"`,
        'content-length': String(pack.buffer.length),
        'cache-control': 'no-store',
      })
      route.res.end(pack.buffer)
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/upload-zip', async (route) => {
    try {
      const body = (await route.json()) as {
        base64?: string
        pluginId?: string
        submitPublic?: boolean
        note?: string
      }
      const b64 = String(body?.base64 ?? '').trim()
      if (!b64) {
        route.send(400, { error: '缺少 ZIP 文件内容（base64）' })
        return
      }
      const buf = Buffer.from(b64, 'base64')
      route.send(
        200,
        await store.importPluginZip(buf, {
          pluginId: body.pluginId ? String(body.pluginId) : undefined,
          submitPublic: body.submitPublic === true,
          note: body.note ? String(body.note) : undefined,
        }),
      )
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/marketplace', async (route) => {
    try {
      const refresh = route.query.get('refresh') === '1' || route.query.get('refresh') === 'true'
      route.send(200, await store.listPublicMarketplace({ refresh }))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/install-registry', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { id?: string; autoStart?: boolean }
      const id = String(body.id ?? '').trim()
      if (!id) {
        route.send(400, { error: '缺少插件 id' })
        return
      }
      route.send(200, await store.installFromRegistry(id, { autoStart: body.autoStart !== false }))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/import-github', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as {
        url?: string
        pluginId?: string
        sha256?: string
        submitPublic?: boolean
        note?: string
        autoStart?: boolean
      }
      const url = String(body.url ?? '').trim()
      if (!url) {
        route.send(400, { error: '缺少 GitHub 插件链接（url）' })
        return
      }
      route.send(
        200,
        await store.importFromGitHub({
          url,
          pluginId: body.pluginId ? String(body.pluginId) : undefined,
          sha256: body.sha256 ? String(body.sha256) : undefined,
          submitPublic: body.submitPublic === true,
          note: body.note ? String(body.note) : undefined,
          autoStart: body.autoStart !== false,
        }),
      )
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/submit-public', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { version?: string; note?: string }
      route.send(
        200,
        await store.submitPublicPlugin(
          route.params.id,
          body.version ? String(body.version) : undefined,
          String(body.note ?? ''),
        ),
      )
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/admin/public-plugins', async (route) => {
    try {
      route.send(200, await store.listPublicPluginAdminData())
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/admin/public-submissions/:submissionId/review', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as {
        approve?: boolean
        promoteBuiltin?: boolean
        reviewNote?: string
      }
      route.send(
        200,
        await store.reviewPublicPluginSubmission(route.params.submissionId, {
          approve: body.approve === true,
          promoteBuiltin: body.promoteBuiltin === true,
          reviewNote: String(body.reviewNote ?? ''),
        }),
      )
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/admin/public-plugins/:id/revoke', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { version?: string }
      route.send(
        200,
        await store.revokePublicPlugin(route.params.id, body.version ? String(body.version) : undefined),
      )
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugins/catalog', async (route) => {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = getAccountService(ctx)?.store
    const canManagePackages =
      !rbacEnforced() || Boolean(accountId && workspaceId && account?.isMember?.(accountId, workspaceId))
    const plugins = (await store.list())
      .filter((item) => !item.builtin && !store.isBuiltin(item.id))
      .map((item) => ({
      id: item.id,
      name: item.name,
      blurb: item.blurb,
      version: item.codeVersion ?? '',
      versionLabel: item.versionLabel ?? '',
      latestVersion: item.latestVersion ?? item.codeVersion ?? '',
      latestVersionLabel: item.latestVersionLabel ?? item.versionLabel ?? '',
      detached: Boolean(item.detached),
      hasWeb: item.hasWeb,
      hasHost: item.hasHost,
      available: item.enabled,
      assigned: Boolean(account?.canAccessPlugin?.(accountId, workspaceId, item.id)),
      ...(canManagePackages ? { running: item.running, bytes: item.bytes, updatedAt: item.updatedAt } : {}),
    }))
    route.send(200, { plugins, canManagePackages })
  })
  return store
}

declare module 'cordis' {
  interface Context {
    pluginStore: PluginStoreService
  }
}
