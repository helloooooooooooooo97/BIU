import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR_NAME, LEGACY_DATA_DIR_NAME } from '@biu/host-runtime/data-paths'
import {
  invalidateDataDirCache,
  isCloudNoSqliteMode,
  rememberInitializedDataDir,
} from '@biu/host-storage/data-dir-paths'
import { migrateLegacyPageDir } from '@biu/host-storage/data-dir'
import { adoptCasAssets } from './adopt-cas-assets.ts'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { adoptTwoSqlite } from './sqlite-two.ts'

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

/**
 * Desktop SQLite data-dir initializer: merges legacy `.cordis` and `.page` dirs,
 * folds legacy per-module SQLite files into `biu.sqlite` + `events.sqlite`,
 * migrates legacy assets into CAS, and runs BIU schema migrations.
 */
export function migrateDesktopDataDir(parent: string): string {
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
