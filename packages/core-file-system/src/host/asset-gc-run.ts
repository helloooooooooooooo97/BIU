import { dirname, extname } from 'node:path'
import * as gcMod from '@biu/host-storage/gc'
import { adoptCasAssets } from '@biu/host-storage/cas'
import {
  gcCasAssets,
  listGcCandidates,
  listGcCandidatesAsync,
  previewGcCasAssets,
  previewGcCasAssetsAsync,
  workspaceFromSqlite,
} from '@biu/host-storage/gc'
import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'
import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'

export type GcCasAssetsOpts = Parameters<typeof gcCasAssets>[0] & {
  blob?: BlobStorePort
  sql?: SqlDriverPort
}

export type GcCasAssetsResult = Awaited<ReturnType<typeof gcCasAssets>>

export type AssetGcModuleLike = {
  gcCasAssets: (opts: GcCasAssetsOpts) => Promise<GcCasAssetsResult>
  gcCasAssetsAsync?: (opts: GcCasAssetsOpts) => Promise<GcCasAssetsResult>
  previewGcCasAssets?: (opts: GcCasAssetsOpts) => ReturnType<typeof previewGcCasAssets>
  previewGcCasAssetsAsync?: (opts: GcCasAssetsOpts) => ReturnType<typeof previewGcCasAssetsAsync>
}

export type NoticeFileCard = {
  name: string
  href: string
  image: boolean
}

export type AssetGcNoticeSink = {
  push: (input: {
    kind: 'system' | 'session'
    title: string
    body: string
    sourceKey: string
    content?: NoticeFileCard[]
    dedupeRead?: boolean
  }) => unknown
}

export type AssetGcHooks = {
  /** Legacy sync SQLite handle (optional when `sql` is supplied). */
  db?: SqliteDbHandle
  /** Native async SqlDriverPort (desktop SqliteAsyncDriver or cloud PostgresSqlDriver). */
  sql?: SqlDriverPort
  /** Optional workspace id used to scope `sql.forWorkspace(workspaceId)`. */
  workspaceId?: string
  extraDbs?: SqliteDbHandle[]
  assetsDir: string
  sqlitePath?: string
  notices?: AssetGcNoticeSink
  blob?: BlobStorePort
}

function resolveWorkspaceSql(hooks: AssetGcHooks): SqlDriverPort | undefined {
  if (!hooks.sql) return undefined
  const ws = String(hooks.workspaceId ?? '').trim()
  return ws ? hooks.sql.forWorkspace(ws) : hooks.sql
}

function assetGcContext(hooks: AssetGcHooks): GcCasAssetsOpts {
  const sql = resolveWorkspaceSql(hooks)
  const isPostgres = sql?.dialect === 'postgres'
  return {
    ...(hooks.db ? { db: hooks.db } : {}),
    ...(sql ? { sql } : {}),
    ...(hooks.extraDbs?.length ? { extraDbs: hooks.extraDbs } : {}),
    assetsDir: hooks.assetsDir,
    ...(!isPostgres && hooks.sqlitePath ? workspaceFromSqlite(hooks.sqlitePath) : {}),
    ...(hooks.blob ? { blob: hooks.blob } : {}),
  }
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])

function assetMime(db: SqliteDbHandle, name: string) {
  try {
    const row = db.prepare('SELECT mime FROM attachments WHERE name = ?').get(name) as { mime?: string } | undefined
    return String(row?.mime ?? '')
  } catch {
    return ''
  }
}

async function assetMimeAsync(sql: SqlDriverPort, name: string): Promise<string> {
  try {
    const row = await sql.queryOne<{ mime?: string }>('SELECT mime FROM attachments WHERE name = ?', [name])
    return String(row?.mime ?? '')
  } catch {
    return ''
  }
}

/** 详情区卡片用的附件清单。摘要只放一句话，文件不进 body。 */
export function assetNoticeFiles(db: SqliteDbHandle, names: string[]): NoticeFileCard[] {
  return names.map((name) => {
    const mime = assetMime(db, name)
    return {
      name,
      href: `/api/db/file/${encodeURIComponent(name)}`,
      image: mime.startsWith('image/') || IMAGE_EXT.has(extname(name).toLowerCase()),
    }
  })
}

export async function assetNoticeFilesAsync(sql: SqlDriverPort, names: string[]): Promise<NoticeFileCard[]> {
  return Promise.all(
    names.map(async (name) => {
      const mime = await assetMimeAsync(sql, name)
      return {
        name,
        href: `/api/db/file/${encodeURIComponent(name)}`,
        image: mime.startsWith('image/') || IMAGE_EXT.has(extname(name).toLowerCase()),
      }
    }),
  )
}

const LEGACY_ASSET_GC_NOTICE_KEYS = [
  'asset-gc:candidates',
  'asset-gc:deleted',
  'asset-gc:fuse',
] as const

export function purgeLegacyAssetGcNotices(db: SqliteDbHandle): number {
  try {
    const res = db
      .prepare(
        `DELETE FROM notices WHERE source_key IN (${LEGACY_ASSET_GC_NOTICE_KEYS.map(() => '?').join(', ')})`,
      )
      .run(...LEGACY_ASSET_GC_NOTICE_KEYS)
    return Number(res.changes ?? 0)
  } catch {
    return 0
  }
}

export async function purgeLegacyAssetGcNoticesAsync(sql: SqlDriverPort): Promise<number> {
  try {
    const res = await sql.execute(
      `DELETE FROM notices WHERE source_key IN (${LEGACY_ASSET_GC_NOTICE_KEYS.map(() => '?').join(', ')})`,
      [...LEGACY_ASSET_GC_NOTICE_KEYS],
    )
    return Number(res.changes ?? 0)
  } catch {
    return 0
  }
}

function adoptIfDurable(hooks: AssetGcHooks) {
  if (hooks.sql?.dialect === 'postgres') return
  if (!hooks.sqlitePath || hooks.sqlitePath === ':memory:') return
  adoptCasAssets(dirname(hooks.sqlitePath))
}

export async function runWorkspaceAssetGc(
  hooks: AssetGcHooks,
  opts?: { now?: number; gcModule?: AssetGcModuleLike },
) {
  adoptIfDurable(hooks)
  const sql = resolveWorkspaceSql(hooks)
  if (sql) {
    await purgeLegacyAssetGcNoticesAsync(sql)
  } else if (hooks.db) {
    purgeLegacyAssetGcNotices(hooks.db)
  }
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  const mod = opts?.gcModule ?? (gcMod as unknown as AssetGcModuleLike)
  const result =
    typeof mod.gcCasAssetsAsync === 'function'
      ? await mod.gcCasAssetsAsync(gcInput)
      : await mod.gcCasAssets(gcInput)
  const candidates = sql
    ? await listGcCandidatesAsync(sql)
    : hooks.db
      ? listGcCandidates(hooks.db)
      : []
  return { ...result, candidates }
}

export async function previewWorkspaceAssetGc(
  hooks: AssetGcHooks,
  opts?: { now?: number; gcModule?: AssetGcModuleLike },
) {
  adoptIfDurable(hooks)
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  const mod = opts?.gcModule ?? (gcMod as unknown as AssetGcModuleLike)
  if (gcInput.blob && typeof mod.previewGcCasAssetsAsync === 'function') {
    return mod.previewGcCasAssetsAsync(gcInput)
  }
  if (typeof mod.previewGcCasAssetsAsync === 'function') {
    return mod.previewGcCasAssetsAsync(gcInput)
  }
  return (mod.previewGcCasAssets ?? previewGcCasAssets)(gcInput)
}

export function listWorkspaceGcCandidates(hooks: AssetGcHooks) {
  const sql = resolveWorkspaceSql(hooks)
  if (sql) return listGcCandidatesAsync(sql)
  if (!hooks.db) return []
  return listGcCandidates(hooks.db)
}

export async function listWorkspaceGcCandidatesAsync(hooks: AssetGcHooks) {
  const sql = resolveWorkspaceSql(hooks)
  if (sql) return listGcCandidatesAsync(sql)
  if (!hooks.db) return []
  return listGcCandidates(hooks.db)
}
