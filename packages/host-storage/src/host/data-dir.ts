import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  DATA_DIR_NAME,
  LEGACY_DATA_DIR_NAME,
  LEGACY_PAGE_ROOT,
  PAGE_ASSETS,
  PAGE_ROOT,
  currentRequestWorkspaceId,
  dataHome,
} from '@biu/host-runtime/data-paths'
import { adoptTwoSqlite } from './sqlite-two.ts'
import { adoptCasAssets } from './adopt-cas-assets.ts'
import { openAndMigrateBiu } from './biu-migrate.ts'
import {
  assetsRootPath,
  biuSqlitePath,
  dataDir,
  dataPath,
  eventsSqlitePath,
  globalBiuSqlitePath,
  globalEventsSqlitePath,
  invalidateDataDirCache,
  isCloudNoSqliteMode,
  profilePath,
  registerDataDirInitializer,
  rememberInitializedDataDir,
  scopedBiuSqlitePath,
  scopedEventsSqlitePath,
  workspaceBiuSqlitePath,
  workspaceDataDir,
  workspaceEventsSqlitePath,
} from './data-dir-paths.ts'
import { assertSqliteAllowed } from './sqlite-open.ts'
import {
  deleteWorkspaceShardForBase,
  openWorkspaceBiuForBase,
  workspaceShardExistsForBase,
} from './workspace-shards.ts'

export {
  assetsRootPath,
  biuSqlitePath,
  dataDir,
  dataPath,
  eventsSqlitePath,
  globalBiuSqlitePath,
  globalEventsSqlitePath,
  invalidateDataDirCache,
  profilePath,
  scopedBiuSqlitePath,
  scopedEventsSqlitePath,
  workspaceBiuSqlitePath,
  workspaceDataDir,
  workspaceEventsSqlitePath,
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

/** Rename leftover `.cordis` to `.biu`. If both exist, move unique files then drop the old dir. */
export function migrateDataDir(parent: string): string {
  invalidateDataDirCache(parent)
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

registerDataDirInitializer(migrateDataDir)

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
