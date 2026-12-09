import {
  listContentMentionsForTarget,
  type IndexedMentionKind,
} from '@biu/host-storage/editor-content'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import {
  listMentionRefs,
  MENTION_KIND_PATH,
  mentionRefsByCollection,
  projectMentionLabels,
} from '../mention-markup.ts'
import {
  AGENTS_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import { splitPath } from './db-query-helpers.ts'
import type { TagStore } from './tags-store.ts'

export type BacklinkMentionSnippet = {
  blockId: string
  text: string
}

export type BacklinkMentionItem = {
  sourceCollection: string
  sourceCollectionLabel: string
  sourceId: string
  sourceTitle: string
  sourceEmoji?: string
  updatedAt: number
  snippets: BacklinkMentionSnippet[]
}

export type BacklinkRelationItem = {
  sourceCollection: string
  sourceCollectionLabel: string
  sourceId: string
  sourceTitle: string
  sourceEmoji?: string
  fieldKey: string
  fieldLabel: string
  tagId?: string
  tagLabel?: string
  updatedAt: number
}

export type RecordBacklinksResult = {
  path: string
  collection: string
  recordId: string
  mentions: BacklinkMentionItem[]
  relations: BacklinkRelationItem[]
  counts: {
    mentions: number
    relations: number
    total: number
  }
}

export type BacklinksQueryHost = {
  tags: TagStore
  collection: (pathOrId: string) => CollectionSpec | undefined
  collectionsList: () => CollectionSpec[]
  visibleRecords: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
  ) => T[]
  assertLiveRecord: (spec: CollectionSpec, id: string, action: 'resource:read', row?: DbRecord) => void
}

function mentionKindForCollection(collection: string): IndexedMentionKind | null {
  switch (collection) {
    case PAGES_COLLECTION_PATH:
      return 'page'
    case TAGS_COLLECTION_PATH:
      return 'tag'
    case EDITOR_BLOCKS_COLLECTION_PATH:
      return 'block'
    case AGENTS_COLLECTION_PATH:
      return 'session'
    default:
      return null
  }
}

function collectionLabelMap(host: BacklinksQueryHost): Map<string, string> {
  const map = new Map<string, string>()
  for (const spec of host.collectionsList()) {
    const label = String(spec.view?.title ?? spec.label ?? spec.id ?? spec.path).trim()
    map.set(spec.path, label || spec.path)
  }
  return map
}

function recordDisplayTitle(row: DbRecord, fallbackId: string): string {
  const raw = row.title ?? row.name ?? row.label
  const text = String(raw ?? '').trim()
  return text || fallbackId
}

function recordUpdatedAt(row: DbRecord, fallback = 0): number {
  const n = Number(row.updatedAt ?? row.createdAt ?? 0)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function recordEmoji(host: BacklinksQueryHost, collection: string, row: DbRecord): string | undefined {
  const own = typeof row.emoji === 'string' ? row.emoji.trim() : ''
  if (own) return own
  const metaEmoji = host.tags.recordMeta(collection, String(row.id ?? ''))?.emoji?.trim()
  return metaEmoji || undefined
}

async function fetchVisibleRecordsByIds(
  host: BacklinksQueryHost,
  collection: string,
  ids: readonly string[],
): Promise<Map<string, DbRecord>> {
  const unique = [...new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))]
  const out = new Map<string, DbRecord>()
  if (!unique.length) return out
  const spec = host.collection(collection)
  if (!spec) return out

  const listed = await spec.list({ ids: unique })
  const live = listed.filter((row) => {
    const id = String(row.id ?? '').trim()
    return id && unique.includes(id) && !host.tags.isDeleted(collection, id)
  })
  const visible = host.visibleRecords(collection, live)
  for (const row of visible) {
    const id = String(row.id ?? '').trim()
    if (id) out.set(id, row)
  }
  return out
}

async function resolveVisibleMentionTitles(
  host: BacklinksQueryHost,
  snippets: readonly string[],
): Promise<Record<string, string>> {
  const combined = snippets.join('\n')
  const groups = mentionRefsByCollection(listMentionRefs(combined))
  const titles: Record<string, string> = {}
  for (const [colPath, ids] of groups) {
    const kind = (Object.entries(MENTION_KIND_PATH).find(([, p]) => p === colPath)?.[0] ?? null) as
      | keyof typeof MENTION_KIND_PATH
      | null
    if (!kind) continue
    const records = await fetchVisibleRecordsByIds(host, colPath, ids)
    for (const [id, row] of records) {
      titles[`${kind}/${id}`] = recordDisplayTitle(row, id)
    }
  }
  return titles
}

function refValueMatchesTarget(rawValue: string, targetCollection: string, targetId: string, multi: boolean): boolean {
  const targetSlug = `${targetCollection.replace(/^\//, '')}/${targetId}`
  const targetPath = `${targetCollection}/${targetId}`
  const items = multi ? rawValue.split(',').map((s) => s.trim()).filter(Boolean) : [rawValue.trim()]
  return items.some((val) => val === targetId || val === targetPath || val === targetSlug)
}

function queryNativePageRelations(
  host: BacklinksQueryHost,
  targetId: string,
): Array<{ sourceCollection: string; sourceId: string; fieldKey: string; fieldLabel: string; updatedAt: number }> {
  const db = host.tags.ensure()
  const hasPages = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pages'`).get()
  if (!hasPages) return []

  const pageSpec = host.collection(PAGES_COLLECTION_PATH)
  const parentLabel = String(pageSpec?.schema?.fields?.parentId?.label ?? '父页面')
  const dependsLabel = String(pageSpec?.schema?.fields?.dependsOn?.label ?? '依赖')

  const rows = db
    .prepare(
      `SELECT p.id, p.parent_id, p.depends_on_json, p.updated_at
       FROM pages p
       WHERE p.id != ?
         AND (p.parent_id = ? OR instr(p.depends_on_json, ?) > 0)
         AND NOT EXISTS (
           SELECT 1 FROM record_meta m
           WHERE m.collection = '/pages' AND m.record_id = p.id AND m.deleted_at > 0
         )
       ORDER BY p.updated_at DESC, p.id ASC`,
    )
    .all(targetId, targetId, targetId) as Array<{
    id: string
    parent_id: string | null
    depends_on_json: string
    updated_at: number
  }>

  const hits: Array<{ sourceCollection: string; sourceId: string; fieldKey: string; fieldLabel: string; updatedAt: number }> = []
  for (const row of rows) {
    if (String(row.parent_id ?? '').trim() === targetId) {
      hits.push({
        sourceCollection: PAGES_COLLECTION_PATH,
        sourceId: row.id,
        fieldKey: 'parentId',
        fieldLabel: parentLabel,
        updatedAt: Number(row.updated_at) || 0,
      })
    }
    if (row.depends_on_json && row.depends_on_json.includes(targetId)) {
      try {
        const parsed = JSON.parse(row.depends_on_json) as unknown
        if (Array.isArray(parsed) && parsed.some((item) => String(item ?? '').trim() === targetId)) {
          hits.push({
            sourceCollection: PAGES_COLLECTION_PATH,
            sourceId: row.id,
            fieldKey: 'dependsOn',
            fieldLabel: dependsLabel,
            updatedAt: Number(row.updated_at) || 0,
          })
        }
      } catch {
        /* ignore malformed json */
      }
    }
  }
  return hits
}

function queryTagAttrRelations(
  host: BacklinksQueryHost,
  targetCollection: string,
  targetId: string,
): Array<{
  sourceCollection: string
  sourceId: string
  fieldKey: string
  fieldLabel: string
  tagId: string
  tagLabel: string
}> {
  const db = host.tags.ensure()
  const hasAttr = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tag_attr_index'`).get()
  if (!hasAttr) return []

  const packs = host.tags.list()
  const refFields: Array<{
    packId: string
    packLabel: string
    fieldKey: string
    fieldLabel: string
    multi: boolean
  }> = []

  for (const pack of packs) {
    for (const field of pack.fields) {
      if (field.deleted) continue
      if (field.type !== 'ref' && field.type !== 'multi-ref') continue
      refFields.push({
        packId: pack.id,
        packLabel: pack.label || pack.id,
        fieldKey: field.key,
        fieldLabel: field.label || field.key,
        multi: field.type === 'multi-ref',
      })
    }
  }
  if (!refFields.length) return []

  const stmt = db.prepare(
    `SELECT a.collection, a.record_id, a.val_text
     FROM tag_attr_index a
     WHERE a.pack_id = ? AND a.field_key = ? AND instr(a.val_text, ?) > 0
       AND NOT EXISTS (
         SELECT 1 FROM record_meta m
         WHERE m.collection = a.collection AND m.record_id = a.record_id AND m.deleted_at > 0
       )`,
  )

  const hits: Array<{
    sourceCollection: string
    sourceId: string
    fieldKey: string
    fieldLabel: string
    tagId: string
    tagLabel: string
  }> = []

  for (const field of refFields) {
    const rows = stmt.all(field.packId, field.fieldKey, targetId) as Array<{
      collection: string
      record_id: string
      val_text: string
    }>
    for (const row of rows) {
      if (row.collection === targetCollection && row.record_id === targetId) continue
      if (!refValueMatchesTarget(String(row.val_text ?? ''), targetCollection, targetId, field.multi)) continue
      hits.push({
        sourceCollection: row.collection,
        sourceId: row.record_id,
        fieldKey: `tag::${field.packId}::${field.fieldKey}`,
        fieldLabel: field.fieldLabel,
        tagId: field.packId,
        tagLabel: field.packLabel,
      })
    }
  }

  return hits
}

export async function queryRecordBacklinks(
  host: BacklinksQueryHost,
  rawPath: string,
): Promise<RecordBacklinksResult> {
  const normalized = normalizeCollectionPath(rawPath)
  const parts = splitPath(normalized)
  if (parts.length !== 2) {
    throw new Error(`backlinks requires a record path like /pages/<id>: ${rawPath}`)
  }
  const collection = `/${parts[0]}`
  const recordId = parts[1]!
  const spec = host.collection(collection)
  if (!spec) throw new Error(`unknown collection: ${collection}`)

  const targetRow = await spec.get(recordId)
  if (!targetRow) throw new Error(`unknown record: ${collection}/${recordId}`)
  host.assertLiveRecord(spec, recordId, 'resource:read', targetRow)

  const labels = collectionLabelMap(host)

  // 1. Inline @ mentions from content_mentions inverted index
  const targetKind = mentionKindForCollection(collection)
  const mentionGroups = new Map<
    string,
    { sourceCollection: string; sourceId: string; updatedAt: number; snippets: BacklinkMentionSnippet[] }
  >()
  const mentionIdsByCollection = new Map<string, string[]>()

  if (targetKind) {
    const rawMentions = listContentMentionsForTarget(host.tags.ensure(), targetKind, recordId)
    for (const row of rawMentions) {
      if (row.sourceCollection === collection && row.sourceId === recordId) continue
      const key = `${row.sourceCollection}\0${row.sourceId}`
      let group = mentionGroups.get(key)
      if (!group) {
        group = {
          sourceCollection: row.sourceCollection,
          sourceId: row.sourceId,
          updatedAt: row.updatedAt,
          snippets: [],
        }
        mentionGroups.set(key, group)
        const list = mentionIdsByCollection.get(row.sourceCollection) ?? []
        list.push(row.sourceId)
        mentionIdsByCollection.set(row.sourceCollection, list)
      }
      if (row.updatedAt > group.updatedAt) group.updatedAt = row.updatedAt
      if (row.snippet) {
        group.snippets.push({ blockId: row.blockId, text: row.snippet })
      }
    }
  }

  const visibleMentionRecords = new Map<string, Map<string, DbRecord>>()
  for (const [col, ids] of mentionIdsByCollection) {
    visibleMentionRecords.set(col, await fetchVisibleRecordsByIds(host, col, ids))
  }

  const visibleMentionGroups: Array<{
    group: { sourceCollection: string; sourceId: string; updatedAt: number; snippets: BacklinkMentionSnippet[] }
    row: DbRecord
  }> = []
  const allSnippetTexts: string[] = []
  for (const group of mentionGroups.values()) {
    const row = visibleMentionRecords.get(group.sourceCollection)?.get(group.sourceId)
    if (!row) continue
    visibleMentionGroups.push({ group, row })
    for (const s of group.snippets) allSnippetTexts.push(s.text)
  }

  const projectedTitles = allSnippetTexts.length
    ? await resolveVisibleMentionTitles(host, allSnippetTexts)
    : {}

  const mentions: BacklinkMentionItem[] = visibleMentionGroups
    .map(({ group, row }) => ({
      sourceCollection: group.sourceCollection,
      sourceCollectionLabel: labels.get(group.sourceCollection) ?? group.sourceCollection,
      sourceId: group.sourceId,
      sourceTitle: recordDisplayTitle(row, group.sourceId),
      ...(recordEmoji(host, group.sourceCollection, row)
        ? { sourceEmoji: recordEmoji(host, group.sourceCollection, row) }
        : {}),
      updatedAt: recordUpdatedAt(row, group.updatedAt),
      snippets: group.snippets.map((s) => ({
        blockId: s.blockId,
        text: projectMentionLabels(s.text, projectedTitles),
      })),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sourceTitle.localeCompare(b.sourceTitle))

  // 2. Structured field relations (ref / multi-ref) — applies to non-tag records (pages, etc.)
  const rawRelations: Array<{
    sourceCollection: string
    sourceId: string
    fieldKey: string
    fieldLabel: string
    tagId?: string
    tagLabel?: string
    updatedAt?: number
  }> = []

  if (collection !== TAGS_COLLECTION_PATH) {
    if (collection === PAGES_COLLECTION_PATH) {
      rawRelations.push(...queryNativePageRelations(host, recordId))
    }
    rawRelations.push(...queryTagAttrRelations(host, collection, recordId))
  }

  const relationIdsByCollection = new Map<string, string[]>()
  for (const rel of rawRelations) {
    const list = relationIdsByCollection.get(rel.sourceCollection) ?? []
    list.push(rel.sourceId)
    relationIdsByCollection.set(rel.sourceCollection, list)
  }

  const visibleRelationRecords = new Map<string, Map<string, DbRecord>>()
  for (const [col, ids] of relationIdsByCollection) {
    visibleRelationRecords.set(col, await fetchVisibleRecordsByIds(host, col, ids))
  }

  const seenRelKeys = new Set<string>()
  const relations: BacklinkRelationItem[] = []
  for (const rel of rawRelations) {
    const dedupeKey = `${rel.sourceCollection}\0${rel.sourceId}\0${rel.fieldKey}`
    if (seenRelKeys.has(dedupeKey)) continue
    seenRelKeys.add(dedupeKey)
    const row = visibleRelationRecords.get(rel.sourceCollection)?.get(rel.sourceId)
    if (!row) continue
    const emoji = recordEmoji(host, rel.sourceCollection, row)
    relations.push({
      sourceCollection: rel.sourceCollection,
      sourceCollectionLabel: labels.get(rel.sourceCollection) ?? rel.sourceCollection,
      sourceId: rel.sourceId,
      sourceTitle: recordDisplayTitle(row, rel.sourceId),
      ...(emoji ? { sourceEmoji: emoji } : {}),
      fieldKey: rel.fieldKey,
      fieldLabel: rel.fieldLabel,
      ...(rel.tagId ? { tagId: rel.tagId } : {}),
      ...(rel.tagLabel ? { tagLabel: rel.tagLabel } : {}),
      updatedAt: recordUpdatedAt(row, rel.updatedAt ?? 0),
    })
  }
  relations.sort((a, b) => b.updatedAt - a.updatedAt || a.sourceTitle.localeCompare(b.sourceTitle))

  return {
    path: `${collection}/${recordId}`,
    collection,
    recordId,
    mentions,
    relations,
    counts: {
      mentions: mentions.length,
      relations: relations.length,
      total: mentions.length + relations.length,
    },
  }
}
