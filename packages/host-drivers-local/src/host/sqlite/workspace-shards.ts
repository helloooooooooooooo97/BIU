import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { openAndMigrateEvents } from './events-migrate.ts'
import { assertSqliteAllowed } from './sqlite-open.ts'
import { checkpointTruncatePooledSqlite, closeSharedSqliteConnectionsByPrefix } from './sqlite-pool.ts'
import {
  WORKSPACES_DIR_NAME,
  safeWorkspaceDirName,
} from '@biu/host-storage/workspace-name'

export { WORKSPACES_DIR_NAME, safeWorkspaceDirName }

export const DEFAULT_MAX_WORKSPACE_SHARDS_DESKTOP = 32
export const DEFAULT_MAX_WORKSPACE_SHARDS_CLOUD = 128
export const DEFAULT_WORKSPACE_SHARD_IDLE_TTL_MS = 10 * 60 * 1000

function isCloudShardMode(): boolean {
  const mode = String(process.env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()
  return process.env.BIU_ONLINE === '1' || mode === 'cloud' || mode === 'saas'
}

/**
 * Maximum number of active workspace handles kept in a bounded LRU cache.
 * Defaults to 32 on desktop and 128 in cloud mode; overridable via `BIU_SQLITE_POOL_MAX`.
 */
export function maxOpenWorkspaceShards(): number {
  const raw = Number(process.env.BIU_SQLITE_POOL_MAX)
  if (Number.isInteger(raw) && raw >= 4) return Math.min(raw, 4096)
  return isCloudShardMode() ? DEFAULT_MAX_WORKSPACE_SHARDS_CLOUD : DEFAULT_MAX_WORKSPACE_SHARDS_DESKTOP
}

/**
 * Idle TTL for open workspace shard handles before `PRAGMA wal_checkpoint(TRUNCATE)` + close.
 * Defaults to 10 minutes; set `BIU_SQLITE_SHARD_IDLE_TTL_MS=0` to disable idle TTL eviction.
 */
export function workspaceShardIdleTtlMs(): number {
  const raw = process.env.BIU_SQLITE_SHARD_IDLE_TTL_MS
  if (raw === undefined || raw === '') return DEFAULT_WORKSPACE_SHARD_IDLE_TTL_MS
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_WORKSPACE_SHARD_IDLE_TTL_MS
}

export interface WorkspaceShardLruOptions {
  idleTtlMs?: number
  sweepIntervalMs?: number
  checkpointOnEvict?: boolean
}

function tryCheckpointTruncateBeforeEvict(key: string, value: unknown): void {
  if (checkpointTruncatePooledSqlite(key)) return
  if (value && typeof value === 'object') {
    const maybeDb = value as { exec?: unknown; isTransaction?: unknown }
    if (typeof maybeDb.exec === 'function' && !maybeDb.isTransaction) {
      try {
        ;(maybeDb.exec as (sql: string) => void)('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* ignore checkpoint errors on closing/non-WAL handles */
      }
    }
  }
}

/**
 * Bounded LRU cache with idle TTL eviction for per-workspace SQLite shard handles/drivers.
 */
export class WorkspaceShardLruCache<T> {
  private map = new Map<string, { value: T; lastUsedAt: number }>()
  private idleTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly onEvict?: (value: T, key: string) => void,
    private readonly maxSizeProvider: () => number = maxOpenWorkspaceShards,
    private readonly options?: WorkspaceShardLruOptions,
  ) {}

  get size(): number {
    return this.map.size
  }

  private resolveIdleTtlMs(): number {
    return this.options?.idleTtlMs ?? workspaceShardIdleTtlMs()
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer != null || this.map.size === 0) return
    const ttlMs = this.resolveIdleTtlMs()
    if (ttlMs <= 0) return
    const sweepMs = this.options?.sweepIntervalMs ?? Math.min(60_000, Math.max(1_000, Math.floor(ttlMs / 4)))
    this.idleTimer = setInterval(() => {
      this.evictIdle()
    }, sweepMs)
    this.idleTimer.unref?.()
  }

  private stopIdleTimerIfEmpty(): void {
    if (this.map.size > 0 || this.idleTimer == null) return
    clearInterval(this.idleTimer)
    this.idleTimer = null
  }

  private runEvict(value: T, key: string): void {
    if (this.options?.checkpointOnEvict !== false) {
      tryCheckpointTruncateBeforeEvict(key, value)
    }
    try {
      this.onEvict?.(value, key)
    } catch {
      /* ignore eviction close error */
    }
  }

  get(key: string, now = Date.now()): T | undefined {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    hit.lastUsedAt = now
    this.map.delete(key)
    this.map.set(key, hit)
    return hit.value
  }

  getOrCreate(key: string, factory: () => T, now = Date.now()): T {
    const hit = this.get(key, now)
    if (hit !== undefined) return hit
    const max = Math.max(1, this.maxSizeProvider())
    while (this.map.size >= max) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)!
      this.map.delete(oldestKey)
      this.runEvict(oldest.value, oldestKey)
    }
    const created = factory()
    this.map.set(key, { value: created, lastUsedAt: now })
    this.ensureIdleTimer()
    return created
  }

  /**
   * Evicts all workspace shard entries idle for at least `idleTtlMs`, running
   * `PRAGMA wal_checkpoint(TRUNCATE)` and `onEvict` (close) on each.
   */
  evictIdle(now = Date.now()): number {
    const ttlMs = this.resolveIdleTtlMs()
    if (ttlMs <= 0 || this.map.size === 0) return 0
    let evicted = 0
    for (const [key, entry] of [...this.map.entries()]) {
      if (now - entry.lastUsedAt < ttlMs) break
      this.map.delete(key)
      this.runEvict(entry.value, key)
      evicted += 1
    }
    this.stopIdleTimerIfEmpty()
    return evicted
  }

  delete(key: string): boolean {
    const hit = this.map.get(key)
    if (hit === undefined) return false
    this.map.delete(key)
    this.runEvict(hit.value, key)
    this.stopIdleTimerIfEmpty()
    return true
  }

  clear(): void {
    for (const [key, entry] of [...this.map.entries()]) {
      this.map.delete(key)
      this.runEvict(entry.value, key)
    }
    this.stopIdleTimerIfEmpty()
  }

  dispose(): void {
    this.clear()
    if (this.idleTimer != null) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
  }
}

/**
 * 是否启用按空间拆库（云端与本地模式统一默认开启）。
 * 设置 `BIU_WORKSPACE_SHARDING=0` 可回退到单库模式（便于对照基准测试或紧急回滚）。
 */
export function isWorkspaceShardingEnabled(): boolean {
  return process.env.BIU_WORKSPACE_SHARDING !== '0'
}

/** 给定基准 SQLite 路径（如 `<dataDir>/biu.sqlite`）与 workspaceId，解析对应空间分片目录。 */
export function workspaceDirForBase(baseSqlitePath: string, workspaceId: string): string {
  return join(dirname(resolve(baseSqlitePath)), WORKSPACES_DIR_NAME, safeWorkspaceDirName(workspaceId))
}

/** 给定基准 `biu.sqlite` 路径与 workspaceId，返回空间分片路径（`:memory:` / 空 workspaceId / 关闭拆库时原样返回）。 */
export function workspaceShardPathForBase(baseSqlitePath: string, workspaceId?: string): string {
  const ws = String(workspaceId ?? '').trim()
  if (!baseSqlitePath || baseSqlitePath === ':memory:' || !ws || !isWorkspaceShardingEnabled()) {
    return baseSqlitePath
  }
  const dir = workspaceDirForBase(baseSqlitePath, ws)
  const file = basename(baseSqlitePath) || 'biu.sqlite'
  return join(dir, file)
}

/** 给定基准 `events.sqlite` 路径与 workspaceId，返回空间事件分片路径。 */
export function workspaceEventsPathForBase(baseEventsPath: string, workspaceId?: string): string {
  const ws = String(workspaceId ?? '').trim()
  if (!baseEventsPath || baseEventsPath === ':memory:' || !ws || !isWorkspaceShardingEnabled()) {
    return baseEventsPath
  }
  const dir = workspaceDirForBase(baseEventsPath, ws)
  const file = basename(baseEventsPath) || 'events.sqlite'
  return join(dir, file)
}

/** 判断某空间的分片 `biu.sqlite` 是否已就绪（仅限本地桌面 SQLite 模式）。 */
export function workspaceShardExistsForBase(baseSqlitePath: string, workspaceId?: string): boolean {
  const ws = String(workspaceId ?? '').trim()
  if (!baseSqlitePath || baseSqlitePath === ':memory:' || !ws || !isWorkspaceShardingEnabled()) return false
  const targetPath = workspaceShardPathForBase(baseSqlitePath, ws)
  return existsSync(targetPath)
}

const seededShards = new Set<string>()
const seededEventShards = new Set<string>()

export function resetWorkspaceShardSeedCache(): void {
  seededShards.clear()
  seededEventShards.clear()
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(table) as { ok?: number } | undefined
  return row?.ok === 1
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  if (!tableExists(db, table)) return []
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

function commonColumns(src: DatabaseSync, dest: DatabaseSync, table: string): string[] {
  const srcCols = tableColumns(src, table)
  if (!srcCols.length) return []
  const destSet = new Set(tableColumns(dest, table))
  return srcCols.filter((col) => destSet.has(col))
}

function copyTableRows(
  src: DatabaseSync,
  dest: DatabaseSync,
  table: string,
  whereSql: string,
  params: SQLInputValue[],
): number {
  const cols = commonColumns(src, dest, table)
  if (!cols.length) return 0
  const colList = cols.map((c) => `"${c}"`).join(', ')
  const placeholders = cols.map(() => '?').join(', ')
  const rows = src.prepare(`SELECT ${colList} FROM "${table}" ${whereSql}`).all(...params) as Array<
    Record<string, SQLInputValue>
  >
  if (!rows.length) return 0
  const insert = dest.prepare(`INSERT OR IGNORE INTO "${table}" (${colList}) VALUES (${placeholders})`)
  for (const row of rows) {
    insert.run(...cols.map((c) => (row[c] === undefined ? null : row[c])))
  }
  return rows.length
}

function copyRowsByIds(
  src: DatabaseSync,
  dest: DatabaseSync,
  table: string,
  idColumn: string,
  ids: readonly string[],
): number {
  if (!ids.length) return 0
  if (!tableColumns(src, table).includes(idColumn)) return 0
  let total = 0
  const CHUNK = 400
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK)
    const ph = slice.map(() => '?').join(', ')
    total += copyTableRows(src, dest, table, `WHERE "${idColumn}" IN (${ph})`, slice)
  }
  return total
}

function copyRowsByCollectionPairs(
  src: DatabaseSync,
  dest: DatabaseSync,
  table: string,
  collectionCol: string,
  recordCol: string,
  byCollection: Map<string, string[]>,
): number {
  const srcCols = tableColumns(src, table)
  if (!srcCols.includes(collectionCol) || !srcCols.includes(recordCol)) return 0
  let total = 0
  const CHUNK = 400
  for (const [collection, ids] of byCollection.entries()) {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(', ')
      total += copyTableRows(
        src,
        dest,
        table,
        `WHERE "${collectionCol}" = ? AND "${recordCol}" IN (${ph})`,
        [collection, ...slice],
      )
    }
  }
  return total
}

function ensureShardMetaTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_shard_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
}

function isShardSeeded(db: DatabaseSync, metaKey: string): boolean {
  ensureShardMetaTable(db)
  const row = db
    .prepare('SELECT value FROM workspace_shard_meta WHERE key = ?')
    .get(metaKey) as { value?: string } | undefined
  return row?.value === '1'
}

function markShardSeeded(db: DatabaseSync, metaKey: string, workspaceId: string): void {
  ensureShardMetaTable(db)
  db.prepare('INSERT OR REPLACE INTO workspace_shard_meta(key, value) VALUES (?, ?)').run(metaKey, '1')
  db.prepare('INSERT OR REPLACE INTO workspace_shard_meta(key, value) VALUES (?, ?)').run('workspace_id', workspaceId)
}

/**
 * 幂等、无损地将旧单库 `<dataDir>/biu.sqlite` 中归属 `workspaceId` 的历史业务行迁移到独立空间分片库。
 * 仅在该分片首次打开时执行一次，并在分片内写入 `workspace_shard_meta` 标记；旧单库行保持不删以便回滚。
 */
export function ensureWorkspaceShardSeeded(
  shardDb: DatabaseSync,
  workspaceId: string,
  shardSqlitePath: string,
  legacySqlitePath: string,
): boolean {
  const ws = workspaceId.trim()
  if (!ws || !shardSqlitePath || shardSqlitePath === ':memory:') return false
  const resolvedShard = resolve(shardSqlitePath)
  const resolvedLegacy = resolve(legacySqlitePath)
  if (resolvedShard === resolvedLegacy) return false

  const memKey = `${resolvedShard}\0${ws}`
  if (seededShards.has(memKey)) return false
  if (isShardSeeded(shardDb, 'seeded_from_legacy')) {
    seededShards.add(memKey)
    return false
  }

  const hasLegacyBase = existsSync(resolvedLegacy)
  if (!hasLegacyBase) {
    markShardSeeded(shardDb, 'seeded_from_legacy', ws)
    seededShards.add(memKey)
    return false
  }

  let legacyDb: DatabaseSync | null = null
  try {
    legacyDb = openAndMigrateBiu(resolvedLegacy, { foreignKeys: false })
    const byCollection = new Map<string, string[]>()
    if (tableExists(legacyDb, 'resource_policies')) {
      const policyRows = legacyDb
        .prepare('SELECT collection, record_id FROM resource_policies WHERE workspace_id = ?')
        .all(ws) as Array<{ collection: string; record_id: string }>
      for (const row of policyRows) {
        let list = byCollection.get(row.collection)
        if (!list) {
          list = []
          byCollection.set(row.collection, list)
        }
        list.push(row.record_id)
      }
    }

    const pageIds = byCollection.get('/pages') ?? []
    const agentIds = byCollection.get('/agents') ?? []
    const tagIdSet = new Set<string>(byCollection.get('/tags') ?? [])

    // 额外收集该空间内记录贴过的所有标签 ID，避免旧数据标签丢失
    if (tableExists(legacyDb, 'tag_stamps') && byCollection.size > 0) {
      for (const [col, ids] of byCollection.entries()) {
        const CHUNK = 400
        for (let i = 0; i < ids.length; i += CHUNK) {
          const slice = ids.slice(i, i + CHUNK)
          const ph = slice.map(() => '?').join(', ')
          const stamped = legacyDb
            .prepare(`SELECT DISTINCT tag_id FROM tag_stamps WHERE collection = ? AND record_id IN (${ph})`)
            .all(col, ...slice) as Array<{ tag_id: string }>
          for (const row of stamped) {
            if (row.tag_id) tagIdSet.add(row.tag_id)
          }
        }
      }
    }
    const tagIds = [...tagIdSet]

    const channelIds: string[] = []
    if (tableExists(legacyDb, 'channels')) {
      const chRows = legacyDb
        .prepare('SELECT id FROM channels WHERE workspace_id = ?')
        .all(ws) as Array<{ id: string }>
      for (const row of chRows) channelIds.push(row.id)
    }

    shardDb.exec('BEGIN IMMEDIATE')
    try {
      // 1. Pages & Editor & Attachments & Revisions & Banners
      copyRowsByIds(legacyDb, shardDb, 'pages', 'id', pageIds)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'editor_content', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'editor_blocks', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'content_refs', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'block_refs', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'editor_yjs_snapshots', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'editor_yjs_updates', 'collection', 'record_id', byCollection)
      if (tableColumns(legacyDb, 'page_block_index').includes('collection')) {
        copyRowsByCollectionPairs(legacyDb, shardDb, 'page_block_index', 'collection', 'page_id', byCollection)
      } else {
        copyRowsByIds(legacyDb, shardDb, 'page_block_index', 'page_id', pageIds)
      }
      if (tableColumns(legacyDb, 'page_block_cover').includes('collection')) {
        copyRowsByCollectionPairs(legacyDb, shardDb, 'page_block_cover', 'collection', 'page_id', byCollection)
      } else {
        copyRowsByIds(legacyDb, shardDb, 'page_block_cover', 'page_id', pageIds)
      }
      if (tableExists(legacyDb, 'page_revisions') && tableExists(shardDb, 'page_revisions')) {
        const legacyRevCols = new Set(tableColumns(legacyDb, 'page_revisions'))
        const shardRevCols = new Set(tableColumns(shardDb, 'page_revisions'))
        if (legacyRevCols.has('doc_json') && !shardRevCols.has('doc_json')) {
          shardDb.exec(`ALTER TABLE page_revisions ADD COLUMN doc_json TEXT NOT NULL DEFAULT ''`)
        }
        if (legacyRevCols.has('body_encoding') && !shardRevCols.has('body_encoding')) {
          shardDb.exec(`ALTER TABLE page_revisions ADD COLUMN body_encoding TEXT NOT NULL DEFAULT 'full'`)
        }
        if (legacyRevCols.has('doc_encoding') && !shardRevCols.has('doc_encoding')) {
          shardDb.exec(`ALTER TABLE page_revisions ADD COLUMN doc_encoding TEXT NOT NULL DEFAULT 'full'`)
        }
        copyRowsByIds(legacyDb, shardDb, 'page_revisions', 'record_id', pageIds)
      }
      copyRowsByCollectionPairs(legacyDb, shardDb, 'record_banners', 'collection', 'record_id', byCollection)
      if (tableExists(legacyDb, 'banner_gallery') && tableExists(shardDb, 'banner_gallery')) {
        if (tableColumns(legacyDb, 'banner_gallery').includes('workspace_id')) {
          copyTableRows(legacyDb, shardDb, 'banner_gallery', 'WHERE workspace_id = ?', [ws])
        } else {
          copyTableRows(legacyDb, shardDb, 'banner_gallery', '', [])
        }
      }
      if (tableColumns(legacyDb, 'editor_comments').includes('workspace_id')) {
        copyTableRows(legacyDb, shardDb, 'editor_comments', 'WHERE workspace_id = ?', [ws])
      }
      // 收集本空间引用的附件名并迁入 attachments
      const assetNames = new Set<string>()
      if (tableExists(shardDb, 'content_refs')) {
        for (const r of shardDb.prepare('SELECT DISTINCT name FROM content_refs').all() as Array<{ name: string }>) {
          if (r.name) assetNames.add(r.name)
        }
      }
      if (tableExists(shardDb, 'block_refs')) {
        for (const r of shardDb.prepare('SELECT DISTINCT name FROM block_refs').all() as Array<{ name: string }>) {
          if (r.name) assetNames.add(r.name)
        }
      }
      if (assetNames.size > 0) {
        copyRowsByIds(legacyDb, shardDb, 'attachments', 'name', [...assetNames])
      }

      // 2. Tags & Record Meta & Record Views
      copyRowsByIds(legacyDb, shardDb, 'tags', 'id', tagIds)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'tag_stamps', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'tag_record_values', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'tag_group_values', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'tag_attr_index', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'record_meta', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'record_views', 'collection', 'record_id', byCollection)
      copyRowsByCollectionPairs(legacyDb, shardDb, 'content_mentions', 'source_collection', 'source_id', byCollection)

      // 3. Saved Views / Notices / Content Turns (directly keyed by workspace_id)
      copyTableRows(legacyDb, shardDb, 'saved_views', 'WHERE workspace_id = ?', [ws])
      copyTableRows(legacyDb, shardDb, 'notices', 'WHERE workspace_id = ?', [ws])
      copyTableRows(legacyDb, shardDb, 'content_turns', 'WHERE workspace_id = ?', [ws])

      // 4. Channels & child tables
      copyTableRows(legacyDb, shardDb, 'channels', 'WHERE workspace_id = ?', [ws])
      copyRowsByIds(legacyDb, shardDb, 'channel_members', 'channel_id', channelIds)
      copyRowsByIds(legacyDb, shardDb, 'channel_messages', 'channel_id', channelIds)
      copyRowsByIds(legacyDb, shardDb, 'channel_agent_runs', 'channel_id', channelIds)
      copyRowsByIds(legacyDb, shardDb, 'channel_webhooks', 'channel_id', channelIds)
      copyRowsByIds(legacyDb, shardDb, 'channel_thread_follows', 'channel_id', channelIds)
      copyRowsByIds(legacyDb, shardDb, 'channel_message_reactions', 'channel_id', channelIds)
      copyRowsByIds(legacyDb, shardDb, 'channel_saved_messages', 'channel_id', channelIds)

      // 5. Agents (sessions) metadata
      copyRowsByIds(legacyDb, shardDb, 'agents', 'id', agentIds)

      markShardSeeded(shardDb, 'seeded_from_legacy', ws)
      shardDb.exec('COMMIT')
    } catch (err) {
      try {
        shardDb.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
    seededShards.add(memKey)
    return true
  } finally {
    try {
      legacyDb?.close()
    } catch {
      /* ignore */
    }
  }
}

/**
 * 幂等将旧单库 `events.sqlite` 中归属 `workspaceId` 的会话事件行复制到空间独立 `events.sqlite`。
 */
export function ensureWorkspaceEventsSeeded(
  workspaceId: string,
  shardEventsPath: string,
  legacyEventsPath: string,
  legacyBiuPath: string,
): boolean {
  const ws = workspaceId.trim()
  if (!ws || !shardEventsPath || shardEventsPath === ':memory:') return false
  const resolvedShard = resolve(shardEventsPath)
  const resolvedLegacyEvents = resolve(legacyEventsPath)
  if (resolvedShard === resolvedLegacyEvents) return false

  const memKey = `${resolvedShard}\0${ws}`
  if (seededEventShards.has(memKey)) return false

  assertSqliteAllowed()
  mkdirSync(dirname(resolvedShard), { recursive: true })
  const shardEventsDb = openAndMigrateEvents(resolvedShard)
  try {
    if (isShardSeeded(shardEventsDb, 'seeded_events_from_legacy')) {
      seededEventShards.add(memKey)
      return false
    }
    const hasLegacy = existsSync(resolvedLegacyEvents) && existsSync(resolve(legacyBiuPath))
    if (!hasLegacy) {
      markShardSeeded(shardEventsDb, 'seeded_events_from_legacy', ws)
      seededEventShards.add(memKey)
      return false
    }
    const legacyBiu = openAndMigrateBiu(resolve(legacyBiuPath), { foreignKeys: false })
    let agentIds: string[] = []
    try {
      if (tableExists(legacyBiu, 'resource_policies')) {
        agentIds = (
          legacyBiu
            .prepare("SELECT record_id FROM resource_policies WHERE workspace_id = ? AND collection = '/agents'")
            .all(ws) as Array<{ record_id: string }>
        ).map((r) => r.record_id)
      }
    } finally {
      try {
        legacyBiu.close()
      } catch {
        /* ignore */
      }
    }

    if (agentIds.length > 0) {
      const legacyEvents = openAndMigrateEvents(resolvedLegacyEvents)
      try {
        shardEventsDb.exec('BEGIN IMMEDIATE')
        try {
          copyRowsByIds(legacyEvents, shardEventsDb, 'events', 'agent_id', agentIds)
          markShardSeeded(shardEventsDb, 'seeded_events_from_legacy', ws)
          shardEventsDb.exec('COMMIT')
        } catch (err) {
          try {
            shardEventsDb.exec('ROLLBACK')
          } catch {
            /* ignore */
          }
          throw err
        }
      } finally {
        try {
          legacyEvents.close()
        } catch {
          /* ignore */
        }
      }
    } else {
      markShardSeeded(shardEventsDb, 'seeded_events_from_legacy', ws)
    }
    seededEventShards.add(memKey)
    return true
  } finally {
    try {
      shardEventsDb.close()
    } catch {
      /* ignore */
    }
  }
}

/**
 * 打开指定空间的 `biu.sqlite` 分片并自动完成建表迁移 + 旧单库无损迁移。
 * 当 `workspaceId` 为空或未开启拆库或 `baseSqlitePath === ':memory:'` 时，直接打开 `baseSqlitePath`。
 */
export function openWorkspaceBiuForBase(
  baseSqlitePath: string,
  workspaceId?: string,
  opts?: { foreignKeys?: boolean; checkpointOnOpen?: boolean },
): DatabaseSync {
  if (baseSqlitePath !== ':memory:') {
    assertSqliteAllowed()
  }
  const ws = String(workspaceId ?? '').trim()
  const targetPath = workspaceShardPathForBase(baseSqlitePath, ws)
  if (targetPath !== ':memory:') {
    mkdirSync(dirname(targetPath), { recursive: true })
  }
  const db = openAndMigrateBiu(targetPath, {
    ...opts,
    checkpointOnOpen: opts?.checkpointOnOpen === true,
  })
  if (ws && targetPath !== baseSqlitePath && targetPath !== ':memory:') {
    ensureWorkspaceShardSeeded(db, ws, targetPath, baseSqlitePath)
  }
  return db
}

/** 关闭并删除指定空间的全部 SQLite 分片文件与目录（仅限本地桌面 SQLite 模式）。 */
export function deleteWorkspaceShardForBase(baseSqlitePath: string, workspaceId: string): boolean {
  const ws = String(workspaceId ?? '').trim()
  if (!baseSqlitePath || baseSqlitePath === ':memory:' || !ws) return false
  const dir = workspaceDirForBase(baseSqlitePath, ws)
  const resolvedDir = resolve(dir)
  const dirPrefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`
  closeSharedSqliteConnectionsByPrefix(resolvedDir)
  for (const key of [...seededShards]) {
    if (key.startsWith(dirPrefix)) seededShards.delete(key)
  }
  for (const key of [...seededEventShards]) {
    if (key.startsWith(dirPrefix)) seededEventShards.delete(key)
  }
  if (!existsSync(resolvedDir)) return false
  rmSync(resolvedDir, { recursive: true, force: true })
  return true
}
