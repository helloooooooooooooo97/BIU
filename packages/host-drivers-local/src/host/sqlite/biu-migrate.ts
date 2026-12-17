import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { openPooledSqlite, sharedSqlitePoolStats, closeAllSharedSqliteConnections } from './sqlite-pool.ts'
import { getSchemaVersion, isEmptyDatabase, quoteSqlitePath, setSchemaVersion } from './sqlite-open.ts'
import {
  LATEST_BIU_SCHEMA,
  createLatestSchema,
  hasRequiredAssetTables,
  markBiuAssetSchemaReady,
  tableColumnNames,
} from './biu-schema.ts'
import { renameSessionsTableToAgents, type MigrateCtx, type Migration } from './migrations/helpers.ts'
import { MIGRATIONS_V01_V30 } from './migrations/v01-v30.ts'
import { MIGRATIONS_V31_V55 } from './migrations/v31-v55.ts'
import { MIGRATIONS_V56_V60 } from './migrations/v56-v60.ts'
import { MIGRATIONS_V61_LATEST } from './migrations/v61-latest.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export { renameSessionsTableToAgents, type MigrateCtx, type Migration }

export const BIU_MIGRATIONS: Migration[] = [
  ...MIGRATIONS_V01_V30,
  ...MIGRATIONS_V31_V55,
  ...MIGRATIONS_V56_V60,
  ...MIGRATIONS_V61_LATEST,
]

export function assertBiuMigrationLog(rows: Array<{ version: number }> = BIU_MIGRATIONS) {
  let prev = 0
  const seen = new Set<number>()
  for (const row of rows) {
    if (!Number.isInteger(row.version) || row.version <= 0) {
      throw new Error(`BIU_MIGRATIONS version 非法: ${row.version}`)
    }
    if (seen.has(row.version)) {
      throw new Error(`BIU_MIGRATIONS 重复 version ${row.version}`)
    }
    if (row.version <= prev) {
      throw new Error(`BIU_MIGRATIONS 必须单调递增，在 v${row.version} 处乱序`)
    }
    seen.add(row.version)
    prev = row.version
  }
}

assertBiuMigrationLog()

function skipMigrationSnapshot(path: string | undefined) {
  if (!path || path === ':memory:') return true
  if (path.includes('mode=memory')) return true
  try {
    return !existsSync(path) || statSync(path).size === 0
  } catch {
    return true
  }
}

const MAX_MIGRATION_BACKUPS = 5

function pruneMigrationSnapshots(dir: string, keep = MAX_MIGRATION_BACKUPS) {
  try {
    const entries = readdirSync(dir)
      .filter((name) => /^pre-v\d+-\d+\.sqlite$/.test(name))
      .map((name) => {
        const ts = Number(/-(\d+)\.sqlite$/.exec(name)?.[1] ?? 0)
        return { name, ts }
      })
      .sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name))
    for (let i = keep; i < entries.length; i += 1) {
      try {
        unlinkSync(join(dir, entries[i]!.name))
      } catch {
        /* ignore best-effort backup pruning failure */
      }
    }
  } catch {
    /* ignore best-effort backup listing failure */
  }
}

function snapshotBefore(db: DatabaseSync, ctx: MigrateCtx, nextVersion: number) {
  const path = ctx.sqlitePath
  if (skipMigrationSnapshot(path)) return
  const dir = join(ctx.dataDir ?? dirname(path!), 'backup')
  const dest = join(dir, `pre-v${nextVersion}-${Date.now()}.sqlite`)
  try {
    mkdirSync(dir, { recursive: true })
    db.exec(`VACUUM INTO ${quoteSqlitePath(dest)}`)
  } catch (error) {
    throw new Error(`migration 前快照失败（v${nextVersion}）: ${error}`)
  }
  pruneMigrationSnapshots(dir)
}

export function migrateBiu(db: DatabaseSync, ctx: MigrateCtx = {}, target = LATEST_BIU_SCHEMA) {
  const from = getSchemaVersion(db)
  if (from > target) {
    throw new Error(`库 schema v${from} 比代码 v${target} 新，请升级程序`)
  }
  if (from === target) {
    if (target >= LATEST_BIU_SCHEMA && hasRequiredAssetTables(db) && tableColumnNames(db, 'attachments').includes('storage')) {
      markBiuAssetSchemaReady(db)
    }
    return
  }
  if (isEmptyDatabase(db) && from === 0) {
    createLatestSchema(db)
    setSchemaVersion(db, target)
    vacuumIfNeeded(db, ctx, from, target)
    return
  }
  const firstPending = BIU_MIGRATIONS.find((m) => m.version > from && m.version <= target)
  if (firstPending) {
    snapshotBefore(db, ctx, firstPending.version)
  }
  for (const migration of BIU_MIGRATIONS) {
    if (migration.version <= from || migration.version > target) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      migration.up(db, ctx)
      setSchemaVersion(db, migration.version)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw new Error(`migration v${migration.version} (${migration.module}/${migration.name}) 失败: ${error}`)
    }
  }
  if (target >= LATEST_BIU_SCHEMA && hasRequiredAssetTables(db) && tableColumnNames(db, 'attachments').includes('storage')) {
    markBiuAssetSchemaReady(db)
  }
  vacuumIfNeeded(db, ctx, from, target)
}

function vacuumIfNeeded(db: DatabaseSync, ctx: MigrateCtx, from: number, target: number) {
  if (from >= target) return
  const path = ctx.sqlitePath
  if (!path || path === ':memory:') return
  try {
    db.exec('VACUUM')
  } catch {
    /* other connections may hold the file */
  }
}

export {
  sharedSqlitePoolStats as sharedBiuPoolStats,
  closeAllSharedSqliteConnections as closeAllSharedBiuConnections,
}

export function openAndMigrateBiu(path: string, opts?: { foreignKeys?: boolean; checkpointOnOpen?: boolean } & MigrateCtx) {
  return openPooledSqlite(path, opts, (db) => {
    const dataDir = opts?.dataDir ?? (basename(path) === 'biu.sqlite' ? dirname(path) : undefined)
    const workspace = opts?.workspace ?? (dataDir ? dirname(dataDir) : undefined)
    migrateBiu(db, { sqlitePath: path, dataDir, workspace })
  })
}
