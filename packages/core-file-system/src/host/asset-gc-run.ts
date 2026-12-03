import { dirname, extname } from 'node:path'
import * as gcMod from '@biu/host-plugin-loader/data-dir'
import {
  adoptCasAssets,
  ASSET_GC_CANDIDATE_MS,
  gcCasAssets,
  listGcCandidates,
  previewGcCasAssets,
  workspaceFromSqlite,
} from '@biu/host-plugin-loader/data-dir'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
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
  assetsDir: string
  sqlitePath: string
  notices?: AssetGcNoticeSink
  blob?: BlobStorePort
}

function assetGcContext(hooks: AssetGcHooks): GcCasAssetsOpts {
  return {
    db: hooks.db,
    assetsDir: hooks.assetsDir,
    ...workspaceFromSqlite(hooks.sqlitePath),
    ...(hooks.blob ? { blob: hooks.blob } : {}),
  }
}

function notify(
  hooks: AssetGcHooks,
  title: string,
  body: string,
  sourceKey: string,
  content?: NoticeFileCard[],
  dedupeRead = false,
) {
  hooks.notices?.push({
    kind: 'system',
    title,
    body,
    sourceKey,
    ...(content?.length ? { content } : {}),
    ...(dedupeRead ? { dedupeRead: true } : {}),
  })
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

const CANDIDATE_DAYS = Math.round(ASSET_GC_CANDIDATE_MS / (24 * 60 * 60 * 1000))

function adoptIfDurable(hooks: AssetGcHooks) {
  if (!hooks.sqlitePath || hooks.sqlitePath === ':memory:') return
  adoptCasAssets(dirname(hooks.sqlitePath))
}

export async function runWorkspaceAssetGc(
  hooks: AssetGcHooks,
  opts?: { now?: number; gcModule?: AssetGcModuleLike },
) {
  adoptIfDurable(hooks)
  const gcInput: GcCasAssetsOpts = { ...assetGcContext(hooks), now: opts?.now }
  const mod = (opts?.gcModule ?? (gcMod as unknown as AssetGcModuleLike))
  const result =
    typeof mod.gcCasAssetsAsync === 'function'
      ? await mod.gcCasAssetsAsync(gcInput)
      : await mod.gcCasAssets(gcInput)
  const candidates = listGcCandidates(hooks.db)
  if (result.fused) {
    notify(
      hooks,
      '这次没有删附件',
      '要删的文件比剩下的还多，先停下来，避免误删。',
      'asset-gc:fuse',
    )
  }
  if (result.deleted.length) {
    notify(
      hooks,
      `删了 ${result.deleted.length} 个没人用的附件`,
      `这些文件已经 ${CANDIDATE_DAYS} 天没有被页面用到。`,
      'asset-gc:deleted',
      assetNoticeFiles(hooks.db, result.deleted),
    )
  }
  if (candidates.length) {
    notify(
      hooks,
      `有 ${candidates.length} 个附件没人用了`,
      `页面和记录都不再用到下面这些文件。还会再留 ${CANDIDATE_DAYS} 天，到时才删。`,
      'asset-gc:candidates',
      assetNoticeFiles(hooks.db, candidates.map((row) => row.name)),
      true,
    )
  }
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
