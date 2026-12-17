import type { CollectionSchema, DbRecord } from '@biu/type-file-system'
import { DATA_COLLECTION_PATH, TRASH_COLLECTION_PATH } from '../../paths.ts'
import { BoundedMap } from '../bounded-map.ts'
import { readJson } from '../db-client.ts'
import { parentFieldKey, treeChildren } from '../fields.ts'
import { registerWorkspaceCache } from '../workspace-client-store.ts'

export const EMPTY_RECORD_TRAIL: ReadonlySet<string> = new Set()

export const DATA_SECTION_FAV = 'fsdb.section.fav'
export const DATA_SECTION_USER = 'fsdb.section.user'
export const DATA_SECTION_PUBLIC = 'fsdb.section.public'

export type CloudCreatorContext = {
  isCloud: boolean
  myAccountId: string
}

export type PreviewState = {
  items: DbRecord[]
  total: number
  schema?: CollectionSchema
  loading: boolean
  error: string
}

export type PreviewCache = {
  items: DbRecord[]
  total: number
  schema?: CollectionSchema
}

export const previewCache = new BoundedMap<string, PreviewCache>(120)
registerWorkspaceCache('data-sidebar-preview', () => {
  previewCache.clear()
})

export function invalidatePreviewCacheForPath(changedPath: string): void {
  if (!changedPath) {
    previewCache.clear()
    return
  }
  for (const key of [...previewCache.keys()]) {
    const tablePath = key.split('\0')[0] ?? ''
    if (
      !tablePath ||
      changedPath === tablePath ||
      changedPath.startsWith(`${tablePath}/`) ||
      (tablePath === DATA_COLLECTION_PATH && !changedPath.startsWith(TRASH_COLLECTION_PATH))
    ) {
      previewCache.delete(key)
    }
  }
}

export function invalidatePreviewCacheByPrefix(tablePath: string): void {
  for (const key of [...previewCache.keys()]) {
    if (key.startsWith(`${tablePath}\0`)) previewCache.delete(key)
  }
}

export function buildTreeChildrenMap(rows: DbRecord[], parentKey: string): Map<string, DbRecord[]> {
  const ids = new Set<string>()
  for (let i = 0; i < rows.length; i += 1) ids.add(rows[i]!.id)
  const map = new Map<string, DbRecord[]>()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!
    const raw = String(row[parentKey] ?? '')
    const parent = raw && raw !== row.id && ids.has(raw) ? raw : ''
    let list = map.get(parent)
    if (!list) {
      list = []
      map.set(parent, list)
    }
    list.push(row)
  }
  return map
}

export function cachedDirectKidCount(path: string, recordId: string): number {
  for (const [key, cache] of previewCache) {
    if (!key.startsWith(`${path}\0`)) continue
    const parentKey = parentFieldKey(cache.schema, cache.items) ?? 'parentId'
    return treeChildren(cache.items, parentKey, recordId).length
  }
  return 0
}

export async function readStarredRecordSafe(path: string, recordId: string): Promise<DbRecord | null> {
  try {
    const data = await readJson<{ value?: DbRecord }>(`/api/db/read?path=${encodeURIComponent(`${path}/${recordId}`)}`)
    return data.value ?? null
  } catch {
    return null
  }
}

async function resolveTableParentField(tablePath: string): Promise<string> {
  for (const [key, cache] of previewCache) {
    if (!key.startsWith(`${tablePath}\0`)) continue
    const hit = parentFieldKey(cache.schema, cache.items)
    if (hit) return hit
  }
  try {
    const stat = await readJson<{ schema?: CollectionSchema }>(`/api/db/stat?path=${encodeURIComponent(tablePath)}`)
    return parentFieldKey(stat.schema) ?? 'parentId'
  } catch {
    return 'parentId'
  }
}

export async function createChildRecordSafe(
  tablePath: string,
  parentId: string,
): Promise<{ record: DbRecord | null; error?: string }> {
  try {
    const parentField = await resolveTableParentField(tablePath)
    const data = await readJson<{ items?: Array<{ value?: DbRecord }> }>('/api/db/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: tablePath, records: [{ [parentField]: parentId }] }),
    })
    return { record: data.items?.[0]?.value ?? null }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[data-sidebar] createChildRecord failed', tablePath, parentId, err)
    return { record: null, error: message }
  }
}
