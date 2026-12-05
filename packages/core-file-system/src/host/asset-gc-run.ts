import { dirname, extname } from 'node:path'
import * as gcMod from '@biu/host-plugin-loader/data-dir'
import {
  adoptCasAssets,
  gcCasAssets,
  listGcCandidates,
  previewGcCasAssets,
  workspaceFromSqlite,
} from '@biu/host-plugin-loader/data-dir'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
import { runInSqliteTx } from './db-mutation-engine.ts'
type DatabaseSync = import('node:sqlite').DatabaseSync

export type GcCasAssetsOpts = Parameters<typeof gcCasAssets>[0] & {
  blob?: BlobStorePort
}

export type GcCasAssetsResult = Awaited<ReturnType<typeof gcCasAssets>>

export type AssetGcModuleLike = {
  gcCasAssets: (opts: GcCasAssetsOpts) => Promise<GcCasAssetsResult>
  gcCasAssetsAsync?: (opts: GcCasAssetsOpts) => Promise<GcCasAssetsResult>
  previewGcCasAssets?: (opts: GcCasAssetsOpts) => ReturnType<typeof previewGcCasAssets>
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
  db: DatabaseSync
  extraDbs?: DatabaseSync[]
  assetsDir: string
  sqlitePath: string
  notices?: AssetGcNoticeSink
  blob?: BlobStorePort
}

function assetGcContext(hooks: AssetGcHooks): GcCasAssetsOpts {
  return {
    db: hooks.db,
    ...(hooks.extraDbs?.length ? { extraDbs: hooks.extraDbs } : {}),
    runInDbTx: runInSqliteTx,
    assetsDir: hooks.assetsDir,
    ...workspaceFromSqlite(hooks.sqlitePath),
    ...(hooks.blob ? { blob: hooks.blob } : {}),
  }
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])

function assetMime(db: DatabaseSync, name: string) {
  try {
    const row = db.prepare('SELECT mime FROM attachments WHERE name = ?').get(name) as { mime?: string } | undefined
    return String(row?.mime ?? '')
  } catch {
    return ''
  }
}

/** 详情区卡片用的附件清单。摘要只放一句话，文件不进 body。 */
export function assetNoticeFiles(db: DatabaseSync, names: string[]): NoticeFileCard[] {
  return names.map((name) => {
    const mime = assetMime(db, name)
    return {
      name,
      href: `/api/db/file/${encodeURIComponent(name)}`,
      image: mime.startsWith('image/') || IMAGE_EXT.has(extname(name).toLowerCase()),
    }
  })
}

const LEGACY_ASSET_GC_NOTICE_KEYS = [
  'asset-gc:candidates',
  'asset-gc:deleted',
  'asset-gc:fuse',
] as const

export function purgeLegacyAssetGcNotices(db: DatabaseSync): number {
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

function adoptIfDurable(hooks: AssetGcHooks) {
  if (!hooks.sqlitePath || hooks.sqlitePath === ':memory:') return
  adoptCasAssets(dirname(hooks.sqlitePath))
}

export async function runWorkspaceAssetGc(
  hooks: AssetGcHooks,
  opts?: { now?: number; gcModule?: AssetGcModuleLike },
) {
  adoptIfDurable(hooks)
  purgeLegacyAssetGcNotices(hooks.db)
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  const mod = (opts?.gcModule ?? (gcMod as unknown as AssetGcModuleLike))
  const result =
    typeof mod.gcCasAssetsAsync === 'function'
      ? await mod.gcCasAssetsAsync(gcInput)
      : await mod.gcCasAssets(gcInput)
  const candidates = listGcCandidates(hooks.db)
  return { ...result, candidates }
}

export function previewWorkspaceAssetGc(hooks: AssetGcHooks, opts?: { now?: number }) {
  adoptIfDurable(hooks)
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  return (previewGcCasAssets as (input: GcCasAssetsOpts) => ReturnType<typeof previewGcCasAssets>)(gcInput)
}

export function listWorkspaceGcCandidates(hooks: AssetGcHooks) {
  return listGcCandidates(hooks.db)
}
