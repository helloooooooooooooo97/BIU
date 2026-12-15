import { dirname, extname } from 'node:path'
import * as gcMod from '@biu/host-storage/gc'
import { adoptCasAssets } from '@biu/host-storage/cas'
import {
  gcCasAssets,
  listGcCandidatesAsync,
  previewGcCasAssetsAsync,
  workspaceFromSqlite,
} from '@biu/host-storage/gc'
import { createSqlParams, executeNativeOrFallback, queryOneNativeOrFallback } from '@biu/host-storage/sql-portable'
import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'

export type GcCasAssetsOpts = Omit<Parameters<typeof gcCasAssets>[0], 'db' | 'extraDbs'> & {
  blob?: BlobStorePort
  sql?: SqlDriverPort
}

export type GcCasAssetsResult = Awaited<ReturnType<typeof gcCasAssets>>

export type AssetGcModuleLike = {
  gcCasAssets?: (opts: GcCasAssetsOpts) => Promise<GcCasAssetsResult>
  gcCasAssetsAsync?: (opts: GcCasAssetsOpts) => Promise<GcCasAssetsResult>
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
  /** Native async SqlDriverPort (desktop SqliteAsyncDriver or cloud PostgresSqlDriver). */
  sql: SqlDriverPort
  /** Optional workspace id used to scope `sql.forWorkspace(workspaceId)`. */
  workspaceId?: string
  assetsDir: string
  sqlitePath?: string
  notices?: AssetGcNoticeSink
  blob?: BlobStorePort
}

function resolveWorkspaceSql(hooks: AssetGcHooks): SqlDriverPort {
  const ws = String(hooks.workspaceId ?? '').trim()
  return ws && typeof hooks.sql.forWorkspace === 'function' ? hooks.sql.forWorkspace(ws) : hooks.sql
}

function assetGcContext(hooks: AssetGcHooks): GcCasAssetsOpts {
  const sql = resolveWorkspaceSql(hooks)
  const isPostgres = sql.dialect === 'postgres'
  return {
    sql,
    assetsDir: hooks.assetsDir,
    ...(!isPostgres && hooks.sqlitePath ? workspaceFromSqlite(hooks.sqlitePath) : {}),
    ...(hooks.blob ? { blob: hooks.blob } : {}),
  }
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])

async function assetMimeAsync(sql: SqlDriverPort, name: string): Promise<string> {
  try {
    const p = createSqlParams(sql.dialect)
    const row = await queryOneNativeOrFallback<{ mime?: string }>(
      sql,
      `SELECT mime FROM attachments WHERE name = ${p.add(name)}`,
      p.params,
    )
    return String(row?.mime ?? '')
  } catch {
    return ''
  }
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

export async function purgeLegacyAssetGcNoticesAsync(sql: SqlDriverPort): Promise<number> {
  try {
    const p = createSqlParams(sql.dialect)
    const inClause = p.inList([...LEGACY_ASSET_GC_NOTICE_KEYS])
    const res = await executeNativeOrFallback(
      sql,
      `DELETE FROM notices WHERE source_key ${inClause}`,
      p.params,
    )
    return Number(res.changes ?? 0)
  } catch {
    return 0
  }
}

function adoptIfDurable(hooks: AssetGcHooks) {
  if (hooks.sql.dialect === 'postgres') return
  if (!hooks.sqlitePath || hooks.sqlitePath === ':memory:') return
  adoptCasAssets(dirname(hooks.sqlitePath))
}

export async function runWorkspaceAssetGc(
  hooks: AssetGcHooks,
  opts?: { now?: number; gcModule?: AssetGcModuleLike },
) {
  adoptIfDurable(hooks)
  const sql = resolveWorkspaceSql(hooks)
  await purgeLegacyAssetGcNoticesAsync(sql)
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  const mod = opts?.gcModule ?? (gcMod as unknown as AssetGcModuleLike)
  const result =
    typeof mod.gcCasAssetsAsync === 'function'
      ? await mod.gcCasAssetsAsync(gcInput)
      : await (mod.gcCasAssets ?? (gcCasAssets as unknown as (o: GcCasAssetsOpts) => Promise<GcCasAssetsResult>))(gcInput)
  const candidates = await listGcCandidatesAsync(sql)
  return { ...result, candidates }
}

export async function previewWorkspaceAssetGc(
  hooks: AssetGcHooks,
  opts?: { now?: number; gcModule?: AssetGcModuleLike },
) {
  adoptIfDurable(hooks)
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  const mod = opts?.gcModule ?? (gcMod as unknown as AssetGcModuleLike)
  return (mod.previewGcCasAssetsAsync ?? (previewGcCasAssetsAsync as unknown as (o: GcCasAssetsOpts) => ReturnType<typeof previewGcCasAssetsAsync>))(gcInput)
}

export async function listWorkspaceGcCandidatesAsync(hooks: AssetGcHooks) {
  const sql = resolveWorkspaceSql(hooks)
  return listGcCandidatesAsync(sql)
}

export function listWorkspaceGcCandidates(hooks: AssetGcHooks) {
  return listWorkspaceGcCandidatesAsync(hooks)
}
