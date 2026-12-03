import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
export { BIU_SQLITE, EVENTS_SQLITE, adoptTwoSqlite } from './sqlite-two.ts'
export {
  contentAddressHash,
  hashedAssetName,
  hashedAssetRel,
  isHashedAssetName,
  writeContentAddressed,
  readContentAddressed,
  writeDocument,
  readDocument,
  AssetConflictError,
  parseIfMatch,
} from './asset-cas.ts'
export { adoptCasAssets, listCasAssetFiles, listDocAssetFiles, rewriteAssetText, upsertAttachmentRow, replacePageBlockRefs, ensureRefTables } from './adopt-cas-assets.ts'
export {
  openSqlite,
  configureSqlite,
  quoteSqlitePath,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_WAL_AUTOCHECKPOINT,
  SQLITE_CACHE_SIZE_KB,
  SQLITE_MMAP_SIZE_BYTES,
  getSchemaVersion,
  setSchemaVersion,
} from './sqlite-open.ts'
export { wrapPreparedStmtCache, closeSharedSqliteConnectionsByPrefix, sharedWorkspaceShardCount } from './sqlite-pool.ts'
export {
  WORKSPACES_DIR_NAME,
  isWorkspaceShardingEnabled,
  maxOpenWorkspaceShards,
  safeWorkspaceDirName,
  workspaceDirForBase,
  workspaceShardPathForBase,
  workspaceEventsPathForBase,
  workspaceShardExistsForBase,
  WorkspaceShardLruCache,
  ensureWorkspaceShardSeeded,
  ensureWorkspaceEventsSeeded,
  openWorkspaceBiuForBase,
  deleteWorkspaceShardForBase,
  resetWorkspaceShardSeedCache,
} from './workspace-shards.ts'
export {
  ensureBiuAssetSchema,
  ensureChannelsSchema,
  ensureEditorBlockStorageSchema,
  LATEST_BIU_SCHEMA,
  createLatestSchema,
  CREATE_CHANNELS_SQL,
  CREATE_EDITOR_V2_SQL,
} from './biu-schema.ts'
export { migrateBiu, openAndMigrateBiu, renameSessionsTableToAgents, sharedBiuPoolStats, closeAllSharedBiuConnections } from './biu-migrate.ts'
export { migrateEvents, openAndMigrateEvents, LATEST_EVENTS_SCHEMA } from './events-migrate.ts'
export {
  EditorContentConflictError,
  writeEditorContent,
  readEditorContent,
  readEditorContentRecord,
  readEditorDocRecord,
  listEditorBlocks,
  getEditorBlock,
  deleteEditorContent,
  patchEditorBlock,
  mutateEditorBlock,
  rebuildContentRefs,
  replaceContentRefs,
  type EditorContentRecord,
  type EditorDocRecord,
  type EditorBlockMutation,
  type WriteEditorContentResult,
} from './editor-content.ts'
export {
  liveAssetNames,
  gcCasAssets,
  gcCasAssetsAsync,
  previewGcCasAssets,
  previewGcCasAssetsAsync,
  listGcCandidates,
  ASSET_GC_GRACE_MS,
  ASSET_GC_CANDIDATE_MS,
  ASSET_GC_INTERVAL_MS,
  workspaceFromSqlite,
  type GcAssetsOptions,
} from './gc-assets.ts'
export { copyReferencedEditorAssets } from './pack-editor-assets.ts'
import { adoptTwoSqlite } from './sqlite-two.ts'
import { adoptCasAssets } from './adopt-cas-assets.ts'
import { openAndMigrateBiu } from './biu-migrate.ts'
import {
  deleteWorkspaceShardForBase,
  openWorkspaceBiuForBase,
  workspaceDirForBase,
  workspaceEventsPathForBase,
  workspaceShardExistsForBase,
  workspaceShardPathForBase,
} from './workspace-shards.ts'

export const DATA_DIR_NAME = '.biu'
export const LEGACY_DATA_DIR_NAME = '.cordis'
export const LEGACY_PAGE_ROOT = '.page'
export const PAGE_ROOT = `${DATA_DIR_NAME}/page`
export const PAGE_DB = `${DATA_DIR_NAME}/biu.sqlite`

/** Runtime mode is read lazily so tests and embedded hosts can set it before boot. */
export const isOnlineRuntime = () => process.env.BIU_ONLINE === '1'
export {
  DEFAULT_SUPER_ADMIN_EMAIL,
  DEFAULT_SUPER_ADMIN_PASSWORD,
  isSuperAdminEmail,
  loadBiuEnv,
  superAdminEmail,
  superAdminPassword,
} from './env.ts'

/** Leftover page-only folder; new files go under `.biu/assets`. */
export const PAGE_ASSETS = `${DATA_DIR_NAME}/page/assets`
export const ASSETS_ROOT = `${DATA_DIR_NAME}/assets`

function mergeDir(src: string, dest: string) {
  mkdirSync(dest, { recursive: true })
  for (const name of readdirSync(src)) {
    const from = join(src, name)
    const to = join(dest, name)
    if (!existsSync(to)) {
      renameSync(from, to)
      continue
    }
    const fromStat = statSync(from)
    const toStat = statSync(to)
    if (fromStat.isDirectory() && toStat.isDirectory()) mergeDir(from, to)
  }
}

function moveIfAbsent(from: string, to: string) {
  if (!existsSync(from)) return
  if (!existsSync(to)) {
    mkdirSync(dirname(to), { recursive: true })
    renameSync(from, to)
    return
  }
  const fromStat = statSync(from)
  const toStat = statSync(to)
  if (fromStat.isDirectory() && toStat.isDirectory()) {
    mergeDir(from, to)
    rmSync(from, { recursive: true, force: true })
  }
}

/** Move leftover workspace `.page` into `.biu` (markdown, sqlite, assets). Dest wins. */
export function migrateLegacyPageDir(fromRoot: string, toRoot = fromRoot) {
  const src = join(fromRoot, LEGACY_PAGE_ROOT)
  if (!existsSync(src) || !statSync(src).isDirectory()) return
  mkdirSync(join(toRoot, PAGE_ROOT), { recursive: true })
  for (const name of readdirSync(src)) {
    const from = join(src, name)
    if (name === 'assets' && statSync(from).isDirectory()) {
      moveIfAbsent(from, join(toRoot, PAGE_ASSETS))
      continue
    }
    if (name === 'pages.sqlite' || name.startsWith('pages.sqlite')) {
      moveIfAbsent(from, join(toRoot, DATA_DIR_NAME, name.replace(/^pages\.sqlite/, 'biu.sqlite')))
      continue
    }
    if (name.endsWith('.md')) {
      moveIfAbsent(from, join(toRoot, PAGE_ROOT, name))
    }
  }
  rmSync(src, { recursive: true, force: true })
}

// Resolving a runtime path must not rescan assets or rewrite the SQLite ledger.
type InitializedDataDirEntry = {
  identity: string
  parentSig: string
  destSig: string
  checkedAt: number
}

const DEFAULT_DATA_DIR_REVALIDATE_MS = 5_000
const initializedDataDirs = new Map<string, InitializedDataDirEntry>()
const LEGACY_SQLITE_NAMES = ['pages.sqlite', 'tasks.sqlite', 'sessions.sqlite', 'file-system.sqlite']

function dataDirRevalidateMs(): number {
  const raw = process.env.BIU_DATA_DIR_REVALIDATE_MS
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  if (process.env.VITEST) return 0
  return DEFAULT_DATA_DIR_REVALIDATE_MS
}

export function invalidateDataDirCache(parent?: string) {
  if (parent === undefined) {
    initializedDataDirs.clear()
    return
  }
  initializedDataDirs.delete(resolve(parent))
}

function dataDirSnapshot(
  parent: string,
  dir: string,
): { identity: string; parentSig: string; destSig: string } | undefined {
  try {
    const parentStat = statSync(parent, { bigint: true })
    const folder = statSync(dir, { bigint: true })
    const sqlite = statSync(join(dir, 'biu.sqlite'), { bigint: true })
    if (!parentStat.isDirectory() || !folder.isDirectory() || !sqlite.isFile()) return undefined
    return {
      identity: `${folder.dev}:${folder.ino}:${folder.birthtimeNs}:${sqlite.dev}:${sqlite.ino}:${sqlite.birthtimeNs}`,
      parentSig: `${parentStat.dev}:${parentStat.ino}:${parentStat.nlink}:${parentStat.mtimeNs}:${parentStat.ctimeNs}`,
      destSig: `${folder.dev}:${folder.ino}:${folder.nlink}:${folder.mtimeNs}:${folder.ctimeNs}`,
    }
  } catch {
    return undefined
  }
}

function rememberInitializedDataDir(parent: string, dir: string) {
  const snap = dataDirSnapshot(parent, dir)
  if (snap === undefined) return
  const key = resolve(parent)
  initializedDataDirs.delete(key)
  if (initializedDataDirs.size >= 256) initializedDataDirs.delete(initializedDataDirs.keys().next().value!)
  initializedDataDirs.set(key, {
    ...snap,
    checkedAt: Date.now(),
  })
}

function hasLegacyData(parent: string, dir: string) {
  return (
    existsSync(join(parent, LEGACY_DATA_DIR_NAME)) ||
    existsSync(join(parent, LEGACY_PAGE_ROOT)) ||
    LEGACY_SQLITE_NAMES.some((name) => existsSync(join(dir, name)))
  )
}

/** Rename leftover `.cordis` to `.biu`. If both exist, move unique files then drop the old dir. */
export function migrateDataDir(parent: string): string {
  initializedDataDirs.delete(resolve(parent))
  const dest = join(parent, DATA_DIR_NAME)
  const src = join(parent, LEGACY_DATA_DIR_NAME)
  if (existsSync(src)) {
    if (!existsSync(dest)) {
      renameSync(src, dest)
    } else {
      mergeDir(src, dest)
      rmSync(src, { recursive: true, force: true })
    }
  }
  migrateLegacyPageDir(parent)
  adoptTwoSqlite(dest)
  adoptCasAssets(dest)
  mkdirSync(dest, { recursive: true })
  let db: ReturnType<typeof openAndMigrateBiu> | undefined
  let initialized = false
  try {
    db = openAndMigrateBiu(join(dest, 'biu.sqlite'), { dataDir: dest, workspace: parent })
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    initialized = true
  } catch {
    /* dummy sqlite from tests */
  } finally {
    db?.close()
  }
  if (initialized) rememberInitializedDataDir(parent, dest)
  return dest
}

export type WorkspaceScope = { id: string; root: string }

const workspaceScope = new AsyncLocalStorage<WorkspaceScope>()

export function currentWorkspace() {
  return workspaceScope.getStore()
}

/** 当前请求或任务里的工区。调用方不用把 workspaceId 逐层传下去。 */
export function runWithWorkspace<T>(scope: WorkspaceScope, fn: () => T): T {
  return workspaceScope.run(scope, fn)
}

const accountScope = new AsyncLocalStorage<string>()
const requestWorkspaceScope = new AsyncLocalStorage<string>()
const pluginScope = new AsyncLocalStorage<string>()

export type McpTenant = {
  credentialId: string
  accountId: string
  workspaceId: string
  role: string
  allowedTools: string[]
}

export type ActorRoomContext = {
  channelId: string
  /** 群内默认禁止访问任何人的私人记录（personal），防止主人或他人通过群聊泄露私密数据。 */
  denyPersonal: boolean
  /** 群内是否存在外部协作者/访客成员。 */
  hasExternalMember?: boolean
  /** 群内所有人类成员的 accountId 列表；用于做群可见交集下界（RoomFloor）。 */
  audienceAccountIds?: string[]
}

export type DelegatedActorContext = {
  type: 'agent' | 'mcp'
  actorId: string
  delegatedBy: string
  invokerId?: string
  maxRole?: 'viewer' | 'commenter' | 'editor' | 'manager' | 'owner'
  allowedCollections?: string[] | null
  roomContext?: ActorRoomContext
  runId?: string
}

const mcpTenantScope = new AsyncLocalStorage<McpTenant>()
const actorContextScope = new AsyncLocalStorage<DelegatedActorContext>()
const sessionIdScope = new AsyncLocalStorage<string>()

export type AgentCallChain = {
  /** 代理互发调用链（有序去重前的完整路径，用于检测 A→B→A 死循环与限制最大跳数）。 */
  chain: readonly string[]
}

const agentCallChainScope = new AsyncLocalStorage<AgentCallChain>()

export function currentAgentCallChain(): AgentCallChain | null {
  return agentCallChainScope.getStore() ?? null
}

export function runWithAgentCallChain<T>(chain: AgentCallChain | null | undefined, fn: () => T): T {
  if (!chain) return fn()
  return agentCallChainScope.run(chain, fn)
}

export function currentSessionId(): string | undefined {
  return sessionIdScope.getStore()
}

export function runWithSession<T>(sessionId: string, fn: () => T): T {
  return sessionIdScope.run(sessionId, fn)
}

export function currentMcpTenant() {
  return mcpTenantScope.getStore() ?? null
}

export function runWithMcpTenant<T>(tenant: McpTenant, fn: () => T): T {
  return mcpTenantScope.run(tenant, fn)
}

export function currentActorContext(): DelegatedActorContext | null {
  return actorContextScope.getStore() ?? null
}

export function runWithActorContext<T>(actor: DelegatedActorContext | null | undefined, fn: () => T): T {
  if (!actor) return fn()
  return actorContextScope.run(actor, fn)
}

export function currentAccountId() {
  return accountScope.getStore() || ''
}

/** 这次请求绑定的空间。没有请求头时用当前账号的活动空间。 */
export function currentRequestWorkspaceId() {
  return requestWorkspaceScope.getStore() || ''
}

export interface TenantScope {
  accountId: string
  workspaceId: string
  key: string
}

/** 统一当前请求/任务的租户隔离键，供各 host 有状态服务复用。 */
export function currentTenantScope(): TenantScope {
  const accountId = currentAccountId().trim()
  const workspaceId = currentRequestWorkspaceId().trim()
  return { accountId, workspaceId, key: `${accountId}\0${workspaceId}` }
}

/** Store 插件 apply/执行期间的包 ID，供 HTTP、WS 和工具注册边界捕获。 */
export function currentPluginId() {
  return pluginScope.getStore() || ''
}

export function runWithPlugin<T>(pluginId: string, fn: () => T): T {
  if (!pluginId) return fn()
  return pluginScope.run(pluginId, fn)
}

/** 这次 HTTP 请求是哪个登录账号。没有 token 时是空字符串。 */
export function runWithAccount<T>(accountId: string, fn: () => T): T {
  if (!accountId) return fn()
  return accountScope.run(accountId, fn)
}

export function runWithRequestWorkspace<T>(workspaceId: string, fn: () => T): T {
  if (!workspaceId) return fn()
  return requestWorkspaceScope.run(workspaceId, fn)
}

/** Packaged Electron sets BIU_HOME to userData so replacing the .app does not wipe notes. */
export function dataHome(): string {
  return currentWorkspace()?.root || process.env.BIU_HOME || process.cwd()
}

export function dataDir(parent = dataHome()): string {
  const dest = join(parent, DATA_DIR_NAME)
  const key = resolve(parent)
  const entry = initializedDataDirs.get(key)
  if (entry !== undefined) {
    const now = Date.now()
    const ttl = dataDirRevalidateMs()
    if (ttl > 0 && now - entry.checkedAt < ttl) return dest
    const snap = dataDirSnapshot(parent, dest)
    if (snap !== undefined && snap.identity === entry.identity) {
      const dirsUnchanged = snap.parentSig === entry.parentSig && snap.destSig === entry.destSig
      const coarseGuard = process.platform !== 'darwin' && now - entry.checkedAt < 50
      if ((dirsUnchanged && !coarseGuard) || !hasLegacyData(parent, dest)) {
        entry.checkedAt = now
        entry.parentSig = snap.parentSig
        entry.destSig = snap.destSig
        return dest
      }
    }
  }
  return migrateDataDir(parent)
}

/**
 * `dataPath(home, 'biu.sqlite')` 仍表示某个根下的文件。
 * `dataPath('biu.sqlite')` 表示当前工区里的文件，避免把文件名当成根目录。
 */
export function dataPath(parent = dataHome(), ...parts: string[]): string {
  if (parts.length === 0 && !isAbsolute(parent) && parent !== dataHome()) {
    return join(dataDir(), parent)
  }
  return join(dataDir(parent), ...parts)
}

/** 全局控制面 SQLite（账号、会话 token、空间成员、权限策略、分享索引、公共插件商店）。 */
export function biuSqlitePath(parent = dataHome()) {
  return dataPath(parent, 'biu.sqlite')
}

export const globalBiuSqlitePath = biuSqlitePath

/** 全局事件库 SQLite。 */
export function eventsSqlitePath(parent = dataHome()) {
  return dataPath(parent, 'events.sqlite')
}

export const globalEventsSqlitePath = eventsSqlitePath

/** 指定空间的独立数据目录：`<dataDir>/workspaces/<safeWorkspaceId>`。 */
export function workspaceDataDir(workspaceId: string, parent = dataHome()): string {
  return workspaceDirForBase(biuSqlitePath(parent), workspaceId)
}

/** 指定空间的独立 `biu.sqlite` 分片路径（未开启拆库或空 workspaceId 时回退到全局库）。 */
export function workspaceBiuSqlitePath(workspaceId: string, parent = dataHome()): string {
  return workspaceShardPathForBase(biuSqlitePath(parent), workspaceId)
}

/** 指定空间的独立 `events.sqlite` 分片路径（未开启拆库或空 workspaceId 时回退到全局事件库）。 */
export function workspaceEventsSqlitePath(workspaceId: string, parent = dataHome()): string {
  return workspaceEventsPathForBase(eventsSqlitePath(parent), workspaceId)
}

/** 当前请求作用域下的 `biu.sqlite` 路径：有空间上下文且开启拆库时自动路由到空间独立库。 */
export function scopedBiuSqlitePath(workspaceId = currentRequestWorkspaceId(), parent = dataHome()): string {
  return workspaceShardPathForBase(biuSqlitePath(parent), workspaceId)
}

/** 当前请求作用域下的 `events.sqlite` 路径：有空间上下文且开启拆库时自动路由到空间独立事件库。 */
export function scopedEventsSqlitePath(workspaceId = currentRequestWorkspaceId(), parent = dataHome()): string {
  return workspaceEventsPathForBase(eventsSqlitePath(parent), workspaceId)
}

/** 判断指定空间的分片库文件是否已存在。 */
export function workspaceShardExists(workspaceId: string, parent = dataHome()): boolean {
  return workspaceShardExistsForBase(biuSqlitePath(parent), workspaceId)
}

/** 打开当前或指定空间的 `biu.sqlite` 分片（自动完成迁移与旧单库无损回填）。 */
export function openWorkspaceBiu(
  workspaceId = currentRequestWorkspaceId(),
  opts?: { parent?: string; foreignKeys?: boolean; checkpointOnOpen?: boolean },
) {
  return openWorkspaceBiuForBase(biuSqlitePath(opts?.parent ?? dataHome()), workspaceId, opts)
}

/** 关闭并物理删除指定空间的 SQLite 分片目录。 */
export function deleteWorkspaceShard(workspaceId: string, parent = dataHome()): boolean {
  return deleteWorkspaceShardForBase(biuSqlitePath(parent), workspaceId)
}

const RESERVED_HOST_PROFILES = new Set(['desktop', 'cloud-api', 'cloud-worker', 'all'])

export function profilePath(parent = dataHome()) {
  const explicit = process.env.BIU_USER_PROFILE_PATH?.trim()
  if (explicit) return explicit
  const legacy = process.env.BIU_PROFILE?.trim()
  if (legacy && !RESERVED_HOST_PROFILES.has(legacy.toLowerCase())) return legacy
  return dataPath(parent, 'profile.json')
}

export function assetsRootPath(parent = dataHome()): string {
  return dataPath(parent, 'assets')
}

/** WAL 的 -shm / -wal 会在检查点之后消失。两边同时迁移时，列目录和复制之间它可能已经没了。 */
function isSqliteRuntimeFile(name: string) {
  return name.endsWith('.sqlite-shm') || name.endsWith('.sqlite-wal')
}

function copyMerge(src: string, dest: string) {
  if (!existsSync(src)) return
  mkdirSync(dest, { recursive: true })
  let names: string[]
  try {
    names = readdirSync(src)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const name of names) {
    if (isSqliteRuntimeFile(name)) continue
    const from = join(src, name)
    const to = join(dest, name)
    try {
      if (!existsSync(to)) {
        cpSync(from, to, {
          recursive: true,
          filter: (path) => !isSqliteRuntimeFile(basename(path)),
        })
        continue
      }
      if (!existsSync(from)) continue
      const fromStat = statSync(from)
      const toStat = statSync(to)
      if (fromStat.isDirectory() && toStat.isDirectory()) copyMerge(from, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
}

/**
 * Copy leftover pack-host / cwd data into the durable home.
 * Destination already-present files win. Plugin trees are copied, never renamed out of the app bundle.
 */
function hasPackedData(parent: string) {
  return [DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, LEGACY_PAGE_ROOT].some((name) => existsSync(join(parent, name)))
}

export function adoptPackedUserData(fromRoot: string, dataRoot = dataHome(), workspace = join(dataRoot, 'workspace')) {
  const from = resolve(fromRoot)
  const dest = resolve(dataRoot)
  const same = from === dest
  // 数据根已经分开时，不要在仓库根目录凭空造一个 .biu。
  // 只有旧目录真的还在，才就地迁移再复制过去。
  if (same || hasPackedData(from)) migrateDataDir(from)
  if (!same) migrateDataDir(dest)
  if (same) {
    migrateLegacyPageDir(from, dest)
    return dest
  }
  copyMerge(join(from, DATA_DIR_NAME), join(dest, DATA_DIR_NAME))
  migrateLegacyPageDir(from, dest)
  for (const name of ['.plugin', '.plugin-dev', '.plugin-versions', '.workspace']) {
    copyMerge(join(from, name), join(workspace, name))
  }
  // 开发仓库根目录如果还有旧的 .biu，本机 BIU_HOME 只能复制，不能删掉。
  const liveCheckout = existsSync(join(from, 'package.json')) && existsSync(join(from, 'packages'))
  if (!liveCheckout) {
    for (const name of [DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, LEGACY_PAGE_ROOT]) {
      try {
        rmSync(join(from, name), { recursive: true, force: true })
      } catch {
        /* signed / read-only pack-host */
      }
    }
  }
  return dest
}
