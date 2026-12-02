/** 数据库广播和前端 fsdb:change 共用一份 scope，避免空包被当成整库刷新。 */

export const DATABASE_CHANNEL = 'database' as const
export const FSDB_CHANGE_EVENT = 'fsdb:change' as const
export const BIU_ASSET_CHANGED_EVENT = 'biu:asset-changed' as const

export type DatabaseChannelScope = 'records' | 'views' | 'tags' | 'content' | 'asset' | 'notices'

export type DatabaseChannelAsset = { name?: string; etag?: string; path?: string }

export type FsdbRecordDelta =
  | { op: 'update'; collection: string; recordId: string; patch: Record<string, unknown>; rev?: number }
  | { op: 'delete'; collection: string; recordId: string; rev?: number }

const MAX_DELTA_KEYS = 24
const MAX_DELTA_FIELD_BYTES = 4096
const MAX_DELTA_TOTAL_BYTES = 12_288
const SKIP_DELTA_KEYS = new Set(['content', 'body', 'markdown', 'doc', 'snapshot'])

/** 过滤大字段与非法结构，确保 SSE 增量补丁轻量安全；超限时返回 undefined 自动回退全量刷新。 */
export function compactRecordDelta(raw: unknown): FsdbRecordDelta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const op = rec.op
  const collection = String(rec.collection ?? '').trim()
  const recordId = String(rec.recordId ?? '').trim()
  if (!collection.startsWith('/') || !recordId) return undefined
  const rev = typeof rec.rev === 'number' && Number.isFinite(rec.rev) ? rec.rev : undefined
  if (op === 'delete') {
    return { op: 'delete', collection, recordId, ...(rev !== undefined ? { rev } : {}) }
  }
  if (op !== 'update') return undefined
  const rawPatch = rec.patch
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return undefined
  const entries = Object.entries(rawPatch as Record<string, unknown>)
  if (entries.length === 0 || entries.length > MAX_DELTA_KEYS) return undefined
  const patch: Record<string, unknown> = {}
  let totalBytes = 0
  for (const [key, value] of entries) {
    if (!key || SKIP_DELTA_KEYS.has(key)) return undefined
    if (typeof value === 'string') {
      if (value.length > MAX_DELTA_FIELD_BYTES) return undefined
      totalBytes += value.length
    } else if (value !== null && value !== undefined && typeof value !== 'number' && typeof value !== 'boolean') {
      let serialized = ''
      try {
        serialized = JSON.stringify(value) ?? ''
      } catch {
        return undefined
      }
      if (serialized.length > MAX_DELTA_FIELD_BYTES) return undefined
      totalBytes += serialized.length
    } else {
      totalBytes += 16
    }
    if (totalBytes > MAX_DELTA_TOTAL_BYTES) return undefined
    patch[key] = value
  }
  return Object.keys(patch).length > 0
    ? { op: 'update', collection, recordId, patch, ...(rev !== undefined ? { rev } : {}) }
    : undefined
}

export type DatabaseChannelPayload = {
  ts: number
  scope: DatabaseChannelScope
  path?: string
  asset?: DatabaseChannelAsset
  delta?: FsdbRecordDelta
  private?: boolean
  tags?: boolean
  views?: boolean
  notices?: boolean
  content?: boolean
  savedView?: unknown
  reveal?: unknown
  sessionId?: string
  phase?: string
  contentJump?: unknown
}

export type ParsedDatabaseChannel = {
  scope: DatabaseChannelScope
  path?: string
  asset?: { name: string; etag?: string; path?: string }
  delta?: FsdbRecordDelta
}

export type FsdbChangeDetail =
  | { scope: 'records'; path?: string; delta?: FsdbRecordDelta }
  | { scope: 'views'; path?: string }
  | { scope: 'tags' }
  | { scope: 'content'; path?: string }

const SCOPES = new Set<DatabaseChannelScope>(['records', 'views', 'tags', 'content', 'asset', 'notices'])

export function databaseChannelPayload(
  scope: DatabaseChannelScope,
  extra: Omit<DatabaseChannelPayload, 'ts' | 'scope'> = {},
): DatabaseChannelPayload {
  const ts = Date.now()
  if (scope === 'tags') return { ts, scope, tags: true, ...extra }
  if (scope === 'views') return { ts, scope, views: true, ...extra }
  if (scope === 'notices') return { ts, scope, notices: true, ...extra }
  if (scope === 'content') return { ts, scope, content: true, ...extra }
  return { ts, scope, ...extra }
}

export function parseDatabaseChannel(payload: unknown): ParsedDatabaseChannel | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const rec = payload as Record<string, unknown>
  const assetRaw = rec.asset
  const assetObj =
    assetRaw && typeof assetRaw === 'object' && !Array.isArray(assetRaw)
      ? (assetRaw as { name?: unknown; etag?: unknown; path?: unknown })
      : null
  const assetName = String(assetObj?.name ?? '').trim()
  const asset = assetName
    ? { name: assetName, etag: String(assetObj?.etag ?? ''), path: String(assetObj?.path ?? '') }
    : undefined
  const reveal =
    rec.reveal && typeof rec.reveal === 'object' && !Array.isArray(rec.reveal)
      ? (rec.reveal as { collection?: unknown; viewId?: unknown })
      : null
  const viewsFromReveal = Boolean(reveal?.viewId) || String(reveal?.collection ?? '') === '/views'
  const named = rec.scope
  const scope: DatabaseChannelScope = SCOPES.has(named as DatabaseChannelScope)
    ? (named as DatabaseChannelScope)
    : rec.notices
      ? 'notices'
      : rec.content
        ? 'content'
        : rec.tags
          ? 'tags'
          : rec.views || rec.savedView || viewsFromReveal
            ? 'views'
            : asset
              ? 'asset'
              : 'records'
  const path = String(rec.path ?? '').trim()
  const delta = scope === 'records' ? compactRecordDelta(rec.delta) : undefined
  return { scope, ...(path ? { path } : {}), ...(asset ? { asset } : {}), ...(delta ? { delta } : {}) }
}

export function fsdbChangeDetail(parsed: ParsedDatabaseChannel): FsdbChangeDetail | null {
  if (parsed.scope === 'asset' || parsed.scope === 'notices') return null
  if (parsed.scope === 'content') return { scope: 'content', path: parsed.path }
  if (parsed.scope === 'views') return { scope: 'views', ...(parsed.path ? { path: parsed.path } : {}) }
  if (parsed.scope === 'tags') return { scope: 'tags' }
  return { scope: 'records', ...(parsed.path ? { path: parsed.path } : {}), ...(parsed.delta ? { delta: parsed.delta } : {}) }
}

/** 带 path 的记录/正文变更只属于这一张表。没有 path 的旧广播仍然叫醒所有表。 */
export function fsdbChangeHitsCollection(change: FsdbChangeDetail, collectionPath: string) {
  const path = 'path' in change ? change.path : undefined
  if (!path || !collectionPath) return true
  if (change.scope !== 'records' && change.scope !== 'content') return true
  return path === collectionPath || path.startsWith(`${collectionPath}/`)
}

/** 整表重载只接受「这张表」或没有 path 的广播。某条记录的 path 不重载同表的其他页。 */
export function fsdbRecordChangeReloadsList(change: FsdbChangeDetail, dataPath: string) {
  if (change.scope !== 'records') return true
  const path = change.path ?? ''
  if (!path || !dataPath) return true
  return path === dataPath
}

/** 表级广播更新这张表的每个已打开页；记录级广播只更新正在看这条记录的页。 */
export function fsdbChangeHitsPane(change: FsdbChangeDetail, collectionPath: string, recordId = '') {
  if (change.scope !== 'records' && change.scope !== 'content') return true
  const path = 'path' in change ? (change.path ?? '') : ''
  if (!path || !collectionPath) return true
  if (path === collectionPath) return true
  return Boolean(recordId) && (path === `${collectionPath}/${recordId}` || path.endsWith(`/${recordId}`))
}

export function channelNeedsCollectionSync(parsed: ParsedDatabaseChannel) {
  return parsed.scope === 'records'
}

export function emitFsdbChange(detail: FsdbChangeDetail = { scope: 'records' }) {
  if (typeof window === 'undefined') return
  const payload =
    detail.scope === 'content'
      ? { scope: 'content' as const, content: true, path: detail.path }
      : detail.scope === 'views'
        ? { scope: 'views' as const, views: true, ...(detail.path ? { path: detail.path } : {}) }
        : detail.scope === 'tags'
          ? { scope: 'tags' as const, tags: true }
          : {
              scope: 'records' as const,
              ...(detail.path ? { path: detail.path } : {}),
              ...(detail.delta ? { delta: detail.delta } : {}),
            }
  window.dispatchEvent(new CustomEvent(FSDB_CHANGE_EVENT, { detail: payload }))
}

export function parseFsdbChange(event: Event): FsdbChangeDetail {
  const d = (event as CustomEvent<Record<string, unknown> | undefined>).detail
  if (!d || typeof d !== 'object') return { scope: 'records' }
  if (d.scope === 'views' || d.views) {
    const path = String(d.path ?? '').trim()
    return { scope: 'views', ...(path ? { path } : {}) }
  }
  if (d.scope === 'tags' || d.tags) return { scope: 'tags' }
  if (d.scope === 'content' || d.content) return { scope: 'content', path: String(d.path ?? '').trim() || undefined }
  const path = String(d.path ?? '').trim()
  const delta = compactRecordDelta(d.delta)
  return { scope: 'records', ...(path ? { path } : {}), ...(delta ? { delta } : {}) }
}

export function emitAssetChanged(asset: { name?: string; etag?: string; path?: string }) {
  if (typeof window === 'undefined' || !asset.name) return
  window.dispatchEvent(new CustomEvent(BIU_ASSET_CHANGED_EVENT, { detail: asset }))
}
