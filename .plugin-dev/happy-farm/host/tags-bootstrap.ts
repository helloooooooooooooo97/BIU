/** 空间共享超标签初始化与记录贴标合并工具。 */
import {
  BUILTIN_TAG_TEMPLATES,
  type BuiltinTagTemplate,
  type FarmConfig,
  type TagFieldSpec,
} from '../shared/types.ts'
import type { DatabaseLike, DbRecordLike } from './db-types.ts'

export type ExistingTagRow = {
  id: string
  title: string
  stampCount: number
  fields: TagFieldSpec[]
  notes: string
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

function matchExistingTag(tags: ExistingTagRow[], configuredId: string, tpl: BuiltinTagTemplate): ExistingTagRow | undefined {
  const byConfigured = configuredId ? tags.find((t) => t.id === configuredId) : undefined
  if (byConfigured) return byConfigured
  const byPreferred = tags.find((t) => t.id === tpl.preferredId)
  if (byPreferred) return byPreferred
  const lowerTitle = tpl.defaultTitle.toLowerCase()
  return tags.find((t) => t.title.trim().toLowerCase() === lowerTitle)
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

function extractCreatedId(res: { items?: Array<{ value?: DbRecordLike; id?: string }>; created?: Array<{ value?: DbRecordLike; id?: string }> }): string {
  const first = (Array.isArray(res.items) && res.items[0]) || (Array.isArray(res.created) && res.created[0]) || undefined
  const id = first?.value?.id ?? first?.id
  return id ? String(id) : ''
}

export async function ensureBuiltinFarmTags(
  db: DatabaseLike,
  config: FarmConfig,
): Promise<{ bugTagId: string; issueTagId: string; perfTagId: string; created: string[]; updated: string[] }> {
  const existing = await listWorkspaceTags(db)
  const resolved: Record<'bug' | 'issue' | 'perf', string> = {
    bug: config.tags.bugTagId,
    issue: config.tags.issueTagId,
    perf: config.tags.perfTagId,
  }
  const created: string[] = []
  const updated: string[] = []

  for (const tpl of BUILTIN_TAG_TEMPLATES) {
    const configuredId =
      tpl.slot === 'bug'
        ? config.tags.bugTagId
        : tpl.slot === 'issue'
          ? config.tags.issueTagId
          : config.tags.perfTagId
    const found = matchExistingTag(existing, configuredId, tpl)
    if (!found) {
      const res = await db.create(
        '/tags',
        [
          {
            title: tpl.defaultTitle,
            fields: tpl.fields,
            notes: tpl.description,
          },
        ],
        { scope: 'workspace' },
      )
      const id = extractCreatedId(res) || tpl.preferredId
      await db.update(`/tags/${id}`, { fields: tpl.fields })
      db.rememberScope?.('/tags', id, 'workspace')
      resolved[tpl.slot] = id
      created.push(id)
      existing.push({ id, title: tpl.defaultTitle, stampCount: 0, fields: tpl.fields, notes: tpl.description })
    } else {
      resolved[tpl.slot] = found.id
      const merged = mergeTagFields(found.fields, tpl.fields)
      if (merged.changed) {
        await db.update(`/tags/${found.id}`, { fields: merged.fields })
        updated.push(found.id)
      }
      db.rememberScope?.('/tags', found.id, 'workspace')
    }
  }

  return {
    bugTagId: resolved.bug,
    issueTagId: resolved.issue,
    perfTagId: resolved.perf,
    created,
    updated,
  }
}

export type RecordTagPayload = {
  tags: string[]
  values: Record<string, Record<string, unknown>>
}

export function normalizeRecordTag(raw: unknown): RecordTagPayload {
  if (!raw || typeof raw !== 'object') return { tags: [], values: {} }
  const rec = raw as { tags?: unknown; values?: unknown }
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
    /* 若刚创建尚未缓存，直接以空标签起手 */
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
