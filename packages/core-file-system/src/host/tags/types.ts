import type { AsyncLocalStorage } from 'node:async_hooks'
import type { BoundedMap } from '@biu/web-client/cache'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  normalizeSchemaPack,
  type CollectionSchemaPack,
  type SchemaFieldValue,
} from '@biu/type-file-system'
import type { PageBanner } from '../../page-banner.ts'
import type { RecordMetaSnapshot, RecordMetaStore } from '../record-meta-store.ts'

export type TagStamp = {
  collection: string
  id: string
  path: string
  title: string
}

export type TagRow = {
  id: string
  label: string
  fields_json: string
  created_at?: number
  updated_at?: number
}

export type TagEntry = {
  pack: CollectionSchemaPack
  notes: string
  createdAt: number
  updatedAt: number
}

export type StampRow = { tag_id: string; collection: string; record_id: string; title: string }

export type OverlayPrefetchFrame = {
  tags?: Map<string, SchemaFieldValue | null>
  meta?: Map<string, RecordMetaSnapshot | null>
  banners?: Map<string, PageBanner | null>
  /** When true, nested `withPrefetchedOverlaysAsync` calls populate this frame in-place so scan + decorate share one prefetch pass. */
  shared?: boolean
}

export type TagListCacheEntry = {
  version: number
  packs: CollectionSchemaPack[]
  byId: Map<string, CollectionSchemaPack>
  byLabel: Map<string, CollectionSchemaPack>
}

export interface TagStoreState {
  readonly metaStore: RecordMetaStore
  readonly asyncPrefetchAls: AsyncLocalStorage<OverlayPrefetchFrame>
  readonly ensuredGroupDrivers: WeakSet<SqlDriverPort>
  readonly ensuringGroupDrivers: WeakMap<SqlDriverPort, Promise<void>>
  readonly filledCountsCache: BoundedMap<string, { version: number; data: Record<string, Record<string, number>> }>
  readonly observedOptionsCache: BoundedMap<string, { version: number; data: Record<string, string[]> }>
  readonly driverListCache: BoundedMap<string, TagListCacheEntry>
  readonly deletedIdsCache: BoundedMap<string, { rev: number; ids: Set<string> }>
  statsVersion: number
  deletedRev: number
  onDeletedChange: ((event: { workspaceId: string; collection: string }) => void) | null
  hasSqlDriver(): boolean
  driverFor(workspaceId?: string): SqlDriverPort | null
  ensureDriver(workspaceId?: string): SqlDriverPort
  invalidateStatsCache(): void
  invalidatePrefetchKey(collection: string, recordId: string, kind: 'tags' | 'meta' | 'banner' | 'both'): void
}

export const TAG_ROW_SQL = 'id, label, fields_json, created_at, updated_at'
export const BATCH_IN_CHUNK = 500

export function slugTagId(label: string, used: Set<string>) {
  const base =
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'tag'
  let id = /^[a-z]/.test(base) ? base : `t-${base}`
  let n = 2
  while (used.has(id) || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
    id = `${base.slice(0, 20)}-${n}`
    if (!/^[a-z]/.test(id)) id = `t-${id}`
    n += 1
  }
  return id
}

export function packFromRow(row: TagRow): CollectionSchemaPack | null {
  let fields: unknown = []
  try {
    fields = JSON.parse(row.fields_json || '[]')
  } catch {
    fields = []
  }
  return normalizeSchemaPack({ id: row.id, label: row.label, fields })
}

export function buildTagListCacheEntry(version: number, rows: TagRow[]): TagListCacheEntry {
  const packs = rows.map(packFromRow).filter((pack): pack is CollectionSchemaPack => Boolean(pack))
  const byId = new Map<string, CollectionSchemaPack>()
  const byLabel = new Map<string, CollectionSchemaPack>()
  for (const pack of packs) {
    byId.set(pack.id, pack)
    if (pack.label && !byLabel.has(pack.label)) byLabel.set(pack.label, pack)
  }
  return { version, packs, byId, byLabel }
}

export function bagValueFilled(value: unknown): boolean {
  if (value == null) return false
  if (typeof value === 'string' && !value.trim()) return false
  if (Array.isArray(value) && value.length === 0) return false
  return true
}

export function buildAttrIndexRows(
  collection: string,
  recordId: string,
  value: SchemaFieldValue,
): Array<[string, string, string, string, string, number | null]> {
  if (!value.tags.length) return []
  const rows: Array<[string, string, string, string, string, number | null]> = []
  for (const packId of value.tags) {
    const bag = value.values[packId]
    if (!bag || typeof bag !== 'object') continue
    for (const [fieldKey, raw] of Object.entries(bag)) {
      if (!bagValueFilled(raw)) continue
      let valText = ''
      let valNum: number | null = null
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        valText = String(raw)
        valNum = raw
      } else if (typeof raw === 'boolean') {
        valText = raw ? 'true' : 'false'
        valNum = raw ? 1 : 0
      } else if (typeof raw === 'string') {
        valText = raw
        const trimmed = raw.trim()
        if (trimmed && /^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
          const n = Number(trimmed)
          if (Number.isFinite(n)) valNum = n
        }
      } else if (Array.isArray(raw)) {
        valText = raw.map((item) => String(item ?? '').trim()).filter(Boolean).join(', ')
        if (!valText) continue
      } else if (typeof raw === 'object') {
        try {
          valText = JSON.stringify(raw)
        } catch {
          valText = ''
        }
      }
      if (!valText.trim() && valNum === null) continue
      rows.push([collection, packId, fieldKey, recordId, valText, valNum])
    }
  }
  return rows
}

export function detectFieldKeyRenames(
  prevFields: CollectionSchemaPack['fields'],
  nextFields: CollectionSchemaPack['fields'],
): Map<string, string> {
  const prevLive = prevFields.filter((f) => !f.deleted)
  const nextLive = nextFields.filter((f) => !f.deleted)
  const prevKeys = new Set(prevLive.map((f) => f.key))
  const nextKeys = new Set(nextLive.map((f) => f.key))
  const removed = prevLive.filter((f) => !nextKeys.has(f.key))
  const added = nextLive.filter((f) => !prevKeys.has(f.key))
  const renames = new Map<string, string>()
  if (!removed.length || !added.length) return renames

  const usedNew = new Set<string>()
  // 1. 优先按相同 label 迁移（例如把旧的中文 key 迁到稳定数字 key）
  for (const oldF of removed) {
    const oldLabel = String(oldF.label ?? oldF.key).trim().toLowerCase()
    const hit = added.find(
      (newF) =>
        !usedNew.has(newF.key) &&
        newF.type === oldF.type &&
        String(newF.label ?? newF.key).trim().toLowerCase() === oldLabel,
    )
    if (hit) {
      renames.set(oldF.key, hit.key)
      usedNew.add(hit.key)
    }
  }
  // 2. 同长度、同位置、同类型的 1-to-1 改名迁移（例如通过 MCP/JSON 直接把旧 key 改成新名字）
  if (prevLive.length === nextLive.length) {
    for (let i = 0; i < prevLive.length; i += 1) {
      const oldF = prevLive[i]!
      const newF = nextLive[i]!
      if (oldF.key === newF.key) continue
      if (nextKeys.has(oldF.key) || prevKeys.has(newF.key)) continue
      if (renames.has(oldF.key) || usedNew.has(newF.key)) continue
      if (oldF.type !== newF.type) continue
      renames.set(oldF.key, newF.key)
      usedNew.add(newF.key)
    }
  }
  return renames
}
