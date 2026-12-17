import { existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { getStorageEnvConfig } from '@biu/host-runtime'
import {
  DATA_DIR_NAME,
  LEGACY_DATA_DIR_NAME,
  LEGACY_PAGE_ROOT,
  currentRequestWorkspaceId,
  dataHome,
} from '@biu/host-runtime/data-paths'
import {
  hasExplicitCloudTopologyEnv,
  isExplicitDesktopEnv,
  isPostgresUrl,
  isVitestRuntime,
  resolveDatabaseUrl,
} from '@biu/host-runtime/env'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { WORKSPACES_DIR_NAME, safeWorkspaceDirName } from './workspace-name.ts'

export function isCloudNoSqliteMode(): boolean {
  if (isPostgresUrl(resolveDatabaseUrl())) return true
  const explicitCloud = hasExplicitCloudTopologyEnv()
  if (!explicitCloud && getRuntimeCapabilities().allowLocalDiskState) return false
  if (isExplicitDesktopEnv()) return false
  return !isVitestRuntime() || explicitCloud
}

// Resolving a runtime path must not rescan assets or rewrite the SQLite ledger.
type InitializedDataDirEntry = {
  identity: string
  parentSig: string
  destSig: string
  checkedAt: number
}

const INITIALIZED_DATA_DIRS_MAX = 256
const initializedDataDirs = new Map<string, InitializedDataDirEntry>()
const LEGACY_SQLITE_NAMES = ['pages.sqlite', 'tasks.sqlite', 'sessions.sqlite', 'file-system.sqlite']

let dataDirInitializer: ((parent: string) => string) | null = null

/**
 * Register a full desktop data-dir initializer (called by `data-dir.ts` when loaded).
 * Keeping this as a pluggable hook ensures `data-dir-paths.ts` stays 100% dialect-neutral
 * with zero SQLite, migration, or workspace-shard runtime imports.
 */
export function registerDataDirInitializer(initializer: ((parent: string) => string) | null): void {
  dataDirInitializer = initializer
  initializedDataDirs.clear()
}

export function getDataDirInitializer(): ((parent: string) => string) | null {
  return dataDirInitializer
}

function dataDirRevalidateMs(): number {
  return getStorageEnvConfig().dataDirRevalidateMs
}

export function invalidateDataDirCache(parent?: string): void {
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
    if (isCloudNoSqliteMode() || dataDirInitializer === null) {
      const modeTag = isCloudNoSqliteMode() ? 'cloud' : 'pure'
      return {
        identity: `${folder.dev}:${folder.ino}:${folder.birthtimeNs}:${modeTag}`,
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

export function rememberInitializedDataDir(parent: string, dir: string): void {
  const snap = dataDirSnapshot(parent, dir)
  if (snap === undefined) return
  const key = resolve(parent)
  initializedDataDirs.delete(key)
  if (initializedDataDirs.size >= INITIALIZED_DATA_DIRS_MAX) {
    const oldest = initializedDataDirs.keys().next().value
    if (oldest !== undefined) initializedDataDirs.delete(oldest)
  }
  initializedDataDirs.set(key, {
    ...snap,
    checkedAt: Date.now(),
  })
}

function hasLegacyData(parent: string, dir: string): boolean {
  return (
    existsSync(join(parent, LEGACY_DATA_DIR_NAME)) ||
    existsSync(join(parent, LEGACY_PAGE_ROOT)) ||
    LEGACY_SQLITE_NAMES.some((name) => existsSync(join(dir, name)))
  )
}

export function dataDir(parent = dataHome()): string {
  const dest = join(parent, DATA_DIR_NAME)
  const key = resolve(parent)
  const entry = initializedDataDirs.get(key)
  if (entry !== undefined) {
    initializedDataDirs.delete(key)
    initializedDataDirs.set(key, entry)
    const now = Date.now()
    const ttl = dataDirRevalidateMs()
    if (ttl > 0 && now - entry.checkedAt < ttl) return dest
    const snap = dataDirSnapshot(parent, dest)
    if (snap !== undefined && snap.identity === entry.identity) {
      const dirsUnchanged = snap.parentSig === entry.parentSig && snap.destSig === entry.destSig
      const coarseGuard = process.platform !== 'darwin' && now - entry.checkedAt < 50
      if ((dirsUnchanged && !coarseGuard) || isCloudNoSqliteMode() || !hasLegacyData(parent, dest)) {
        entry.checkedAt = now
        entry.parentSig = snap.parentSig
        entry.destSig = snap.destSig
        return dest
      }
    }
  }
  if (!isCloudNoSqliteMode() && dataDirInitializer !== null) {
    return dataDirInitializer(parent)
  }
  mkdirSync(dest, { recursive: true })
  rememberInitializedDataDir(parent, dest)
  return dest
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
export function biuSqlitePath(parent = dataHome()): string {
  return dataPath(parent, 'biu.sqlite')
}

export const globalBiuSqlitePath = biuSqlitePath

/** 全局事件库 SQLite。 */
export function eventsSqlitePath(parent = dataHome()): string {
  return dataPath(parent, 'events.sqlite')
}

export const globalEventsSqlitePath = eventsSqlitePath

function isWorkspaceShardingEnabledPure(): boolean {
  return getStorageEnvConfig().workspaceSharding
}

function workspaceDirForBasePure(baseSqlitePath: string, workspaceId: string): string {
  return join(dirname(resolve(baseSqlitePath)), WORKSPACES_DIR_NAME, safeWorkspaceDirName(workspaceId))
}

function workspaceShardPathForBasePure(
  baseSqlitePath: string,
  workspaceId: string | undefined,
  fallbackFileName: 'biu.sqlite' | 'events.sqlite',
): string {
  const ws = String(workspaceId ?? '').trim()
  if (!baseSqlitePath || baseSqlitePath === ':memory:' || !ws || !isWorkspaceShardingEnabledPure()) {
    return baseSqlitePath
  }
  const dir = workspaceDirForBasePure(baseSqlitePath, ws)
  const file = basename(baseSqlitePath) || fallbackFileName
  return join(dir, file)
}

/** 指定空间的独立数据目录：`<dataDir>/workspaces/<safeWorkspaceId>`。 */
export function workspaceDataDir(workspaceId: string, parent = dataHome()): string {
  return workspaceDirForBasePure(biuSqlitePath(parent), workspaceId)
}

/** 指定空间的独立 `biu.sqlite` 分片路径（未开启拆库或空 workspaceId 时回退到全局库）。 */
export function workspaceBiuSqlitePath(workspaceId: string, parent = dataHome()): string {
  return workspaceShardPathForBasePure(biuSqlitePath(parent), workspaceId, 'biu.sqlite')
}

/** 指定空间的独立 `events.sqlite` 分片路径（未开启拆库或空 workspaceId 时回退到全局事件库）。 */
export function workspaceEventsSqlitePath(workspaceId: string, parent = dataHome()): string {
  return workspaceShardPathForBasePure(eventsSqlitePath(parent), workspaceId, 'events.sqlite')
}

/** 当前请求作用域下的 `biu.sqlite` 路径：有空间上下文且开启拆库时自动路由到空间独立库。 */
export function scopedBiuSqlitePath(workspaceId = currentRequestWorkspaceId(), parent = dataHome()): string {
  return workspaceShardPathForBasePure(biuSqlitePath(parent), workspaceId, 'biu.sqlite')
}

/** 当前请求作用域下的 `events.sqlite` 路径：有空间上下文且开启拆库时自动路由到空间独立事件库。 */
export function scopedEventsSqlitePath(workspaceId = currentRequestWorkspaceId(), parent = dataHome()): string {
  return workspaceShardPathForBasePure(eventsSqlitePath(parent), workspaceId, 'events.sqlite')
}

const RESERVED_HOST_PROFILES = new Set(['desktop', 'cloud-api', 'cloud-worker', 'all'])

export function profilePath(parent = dataHome()): string {
  const storageEnv = getStorageEnvConfig()
  if (storageEnv.userProfilePath) return storageEnv.userProfilePath
  if (storageEnv.profile && !RESERVED_HOST_PROFILES.has(storageEnv.profile.toLowerCase())) {
    return storageEnv.profile
  }
  return dataPath(parent, 'profile.json')
}

export function assetsRootPath(parent = dataHome()): string {
  return dataPath(parent, 'assets')
}
