import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  DATA_DIR_NAME,
  LEGACY_DATA_DIR_NAME,
  LEGACY_PAGE_ROOT,
  PAGE_ASSETS,
  PAGE_ROOT,
  currentRequestWorkspaceId,
  dataHome,
} from '@biu/host-runtime/data-paths'
import { hasExplicitCloudTopologyEnv, isCloudDeploymentEnv } from '@biu/host-runtime/env'
import { adoptTwoSqlite } from './sqlite-two.ts'
import { adoptCasAssets } from './adopt-cas-assets.ts'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { resolvePostgresDatabaseUrl } from './pg-schema.ts'
import { assertSqliteAllowed } from './sqlite-open.ts'
import {
  deleteWorkspaceShardForBase,
  openWorkspaceBiuForBase,
  workspaceDirForBase,
  workspaceEventsPathForBase,
  workspaceShardExistsForBase,
  workspaceShardPathForBase,
} from './workspace-shards.ts'

function isCloudNoSqliteMode(): boolean {
  if (resolvePostgresDatabaseUrl()) return true
  if (!isCloudDeploymentEnv()) return false
  return !process.env.VITEST || hasExplicitCloudTopologyEnv()
}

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
    if (!parentStat.isDirectory() || !folder.isDirectory()) return undefined
    if (isCloudNoSqliteMode()) {
      return {
        identity: `${folder.dev}:${folder.ino}:${folder.birthtimeNs}:cloud`,
        parentSig: `${parentStat.dev}:${parentStat.ino}:${parentStat.nlink}:${parentStat.mtimeNs}:${parentStat.ctimeNs}`,
        destSig: `${folder.dev}:${folder.ino}:${folder.nlink}:${folder.mtimeNs}:${folder.ctimeNs}`,
      }
    }
    const sqlite = statSync(join(dir, 'biu.sqlite'), { bigint: true })
    if (!sqlite.isFile()) return undefined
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
  if (isCloudNoSqliteMode()) {
    mkdirSync(dest, { recursive: true })
    rememberInitializedDataDir(parent, dest)
    return dest
  }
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

/** 打开当前或指定空间的 `biu.sqlite` 分片（仅限本地桌面模式；云端必须使用 SqlDriverPort）。 */
export function openWorkspaceBiu(
  workspaceId = currentRequestWorkspaceId(),
  opts?: { parent?: string; foreignKeys?: boolean; checkpointOnOpen?: boolean },
) {
  assertSqliteAllowed()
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
