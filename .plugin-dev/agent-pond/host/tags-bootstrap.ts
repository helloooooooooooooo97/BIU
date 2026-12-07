/** 空间共享超标签（#小岛 / #鱼获）初始化与记录贴标工具。 */
import { FISH_TAG_TEMPLATE, ISLAND_TAG_TEMPLATE, type TagFieldSpec } from '../shared/types.ts'
import type { DatabaseLike, DbRecordLike } from './db-types.ts'

export type ExistingTagRow = {
  id: string
  title: string
  stampCount: number
  fields: TagFieldSpec[]
  notes: string
}

type ManagedTagTemplate = {
  preferredId: string
  defaultTitle: string
  description: string
  fields: TagFieldSpec[]
}

function parseFieldsJson(raw: unknown): TagFieldSpec[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is TagFieldSpec => Boolean(item && typeof item === 'object' && 'key' in item))
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is TagFieldSpec => Boolean(item && typeof item === 'object' && 'key' in item))
      }
    } catch {
      return []
    }
  }
  return []
}

export async function listWorkspaceTags(db: DatabaseLike): Promise<ExistingTagRow[]> {
  try {
    const res = await db.list('/tags', undefined, { limit: 200, offset: 0 })
    const items = Array.isArray(res.items) ? res.items : []
    return items
      .filter((row) => !row.sourceId && !row.tablePath)
      .map((row) => ({
        id: String(row.id ?? ''),
        title: String(row.title ?? row.id ?? ''),
        stampCount: Number(row.stampCount ?? 0) || 0,
        fields: parseFieldsJson(row.fields),
        notes: typeof row.notes === 'string' ? row.notes : '',
      }))
      .filter((row) => row.id)
  } catch {
    return []
  }
}

export function findManagedTag(
  tags: readonly ExistingTagRow[],
  template: ManagedTagTemplate,
  configuredTagId?: string,
): ExistingTagRow | undefined {
  return (
    (configuredTagId ? tags.find((t) => t.id === configuredTagId) : undefined) ??
    tags.find((t) => t.id === template.preferredId) ??
    tags.find((t) => t.title.trim() === template.defaultTitle)
  )
}

function mergeTagFields(existing: TagFieldSpec[], required: TagFieldSpec[]): { fields: TagFieldSpec[]; changed: boolean } {
  const byKey = new Map<string, TagFieldSpec>()
  for (const field of existing) {
    const key = String(field.key ?? '').trim()
    if (key) byKey.set(key, field)
  }
  let changed = false
  const next = [...existing]
  for (const req of required) {
    if (!byKey.has(req.key)) {
      next.push(req)
      byKey.set(req.key, req)
      changed = true
    }
  }
  return { fields: next, changed }
}

function extractCreatedId(res: {
  items?: Array<{ value?: DbRecordLike; id?: string }>
  created?: Array<{ value?: DbRecordLike; id?: string }>
}): string {
  const first = (Array.isArray(res.items) && res.items[0]) || (Array.isArray(res.created) && res.created[0]) || undefined
  const id = first?.value?.id ?? first?.id
  return id ? String(id) : ''
}

async function ensureManagedTag(
  db: DatabaseLike,
  template: ManagedTagTemplate,
  configuredTagId?: string,
): Promise<{ tagId: string; created: boolean; updated: boolean }> {
  const existing = await listWorkspaceTags(db)
  const found = findManagedTag(existing, template, configuredTagId)

  if (!found) {
    const res = await db.create(
      '/tags',
      [
        {
          id: template.preferredId,
          title: template.defaultTitle,
          fields: template.fields,
          notes: template.description,
        },
      ],
      { scope: 'workspace' },
    )
    const id = extractCreatedId(res) || template.preferredId
    await db.update(`/tags/${id}`, { fields: template.fields })
    db.rememberScope?.('/tags', id, 'workspace')
    return { tagId: id, created: true, updated: false }
  }

  const merged = mergeTagFields(found.fields, template.fields)
  if (merged.changed) {
    await db.update(`/tags/${found.id}`, { fields: merged.fields })
  }
  db.rememberScope?.('/tags', found.id, 'workspace')
  return { tagId: found.id, created: false, updated: merged.changed }
}

export async function ensureIslandTag(
  db: DatabaseLike,
  configuredTagId?: string,
): Promise<{ islandTagId: string; created: boolean; updated: boolean }> {
  const res = await ensureManagedTag(db, ISLAND_TAG_TEMPLATE, configuredTagId)
  return { islandTagId: res.tagId, created: res.created, updated: res.updated }
}

export async function ensureFishTag(
  db: DatabaseLike,
  configuredTagId?: string,
): Promise<{ fishTagId: string; created: boolean; updated: boolean }> {
  const res = await ensureManagedTag(db, FISH_TAG_TEMPLATE, configuredTagId)
  return { fishTagId: res.tagId, created: res.created, updated: res.updated }
}

export type RecordTagPayload = {
  tags: string[]
  values: Record<string, Record<string, unknown>>
}

export function normalizeRecordTag(raw: unknown): RecordTagPayload {
  if (!raw) return { tags: [], values: {} }
  let parsed: unknown = raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { tags: [], values: {} }
    }
  }
  if (!parsed || typeof parsed !== 'object') return { tags: [], values: {} }
  const rec = parsed as { tags?: unknown; values?: unknown }
  const tags = Array.isArray(rec.tags)
    ? [...new Set(rec.tags.map((item) => String(item ?? '').trim()).filter(Boolean))]
    : []
  const values: Record<string, Record<string, unknown>> = {}
  if (rec.values && typeof rec.values === 'object') {
    for (const [tagId, map] of Object.entries(rec.values as Record<string, unknown>)) {
      if (map && typeof map === 'object') {
        values[tagId] = { ...(map as Record<string, unknown>) }
      }
    }
  }
  return { tags, values }
}

/** 往任意记录上合并贴标与属性，保留该记录已有的其它标签与字段值。 */
export async function mergeRecordTag(
  db: DatabaseLike,
  recordPath: string,
  tagId: string,
  fieldPatch: Record<string, unknown>,
): Promise<DbRecordLike | undefined> {
  const cleanPath = recordPath.startsWith('/') ? recordPath : `/${recordPath}`
  let current: RecordTagPayload = { tags: [], values: {} }
  try {
    const read = await db.read(cleanPath)
    current = normalizeRecordTag(read.value?.tag)
  } catch {
    /* 新创建记录若尚未缓存则以空标签起手 */
  }
  const tags = current.tags.includes(tagId) ? current.tags : [...current.tags, tagId]
  const nextTagValues: Record<string, unknown> = { ...(current.values[tagId] ?? {}) }
  for (const [key, val] of Object.entries(fieldPatch)) {
    if (val !== undefined) nextTagValues[key] = val
  }
  const nextPayload: RecordTagPayload = {
    tags,
    values: {
      ...current.values,
      [tagId]: nextTagValues,
    },
  }
  const updated = await db.update(cleanPath, { tag: nextPayload })
  return updated.value
}

/** 从记录上移除指定标签及其属性值，保留其它标签。 */
export async function removeRecordTag(
  db: DatabaseLike,
  recordPath: string,
  tagId: string,
): Promise<DbRecordLike | undefined> {
  const cleanPath = recordPath.startsWith('/') ? recordPath : `/${recordPath}`
  let current: RecordTagPayload = { tags: [], values: {} }
  try {
    const read = await db.read(cleanPath)
    current = normalizeRecordTag(read.value?.tag)
  } catch {
    return undefined
  }
  const tags = current.tags.filter((t) => t !== tagId)
  const values: Record<string, Record<string, unknown>> = {}
  for (const [k, v] of Object.entries(current.values)) {
    if (k !== tagId) values[k] = v
  }
  const updated = await db.update(cleanPath, { tag: { tags, values } })
  return updated.value
}
