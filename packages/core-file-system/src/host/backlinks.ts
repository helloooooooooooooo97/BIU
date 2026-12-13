import type { AuthorizationService } from '@biu/host-account/authorization'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  listContentMentionsForTarget,
  listContentMentionsForTargetAsync,
  type IndexedMentionKind,
} from '@biu/host-storage/editor-content'
import { createSqlParams, queryNativeOrFallback, strposSql } from '@biu/host-storage/sql-portable'
import { recordBuiltinValues, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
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
import type { RecordMetaSnapshot } from './record-meta-store.ts'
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
  authorization?: () => AuthorizationService | undefined
  visibleRecords: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
  ) => T[]
  visibleRecordsAsync?: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
  ) => Promise<T[]>
  assertLiveRecord: (spec: CollectionSpec, id: string, action: 'resource:read', row?: DbRecord) => void
  assertLiveRecordAsync?: (spec: CollectionSpec, id: string, action: 'resource:read', row?: DbRecord) => Promise<void>
}

const knownTablesByDb = new WeakMap<object, Set<string>>()

function hasSqliteTable(db: ReturnType<TagStore['ensure']>, tableName: string): boolean {
  let set = knownTablesByDb.get(db)
  if (set?.has(tableName)) return true
  const hit = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName),
  )
  if (hit) {
    if (!set) {
      set = new Set()
      knownTablesByDb.set(db, set)
    }
    set.add(tableName)
  }
  return hit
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

function recordEmojiFromCache(
  host: BacklinksQueryHost,
  collection: string,
  row: DbRecord,
  metaCache: Map<string, Map<string, RecordMetaSnapshot | null>>,
): string | undefined {
  const own = typeof row.emoji === 'string' ? row.emoji.trim() : ''
  if (own) return own
  const id = String(row.id ?? '').trim()
  if (!id) return undefined
  const colMetas = metaCache.get(collection)
  if (colMetas && colMetas.has(id)) {
    const cachedEmoji = colMetas.get(id)?.emoji?.trim()
    return cachedEmoji || undefined
  }
  const metaEmoji = host.tags.recordMeta(collection, id)?.emoji?.trim()
  return metaEmoji || undefined
}

type ScopedBacklinkResolver = {
  ensureVisibleRecords: (collection: string, ids: readonly string[]) => Promise<Map<string, DbRecord | null>>
  metaCache: Map<string, Map<string, RecordMetaSnapshot | null>>
}

function createScopedBacklinkResolver(
  host: BacklinksQueryHost,
  seed?: { collection: string; recordId: string; row: DbRecord },
): ScopedBacklinkResolver {
  const visibleCache = new Map<string, Map<string, DbRecord | null>>()
  const metaCache = new Map<string, Map<string, RecordMetaSnapshot | null>>()

  if (seed) {
    visibleCache.set(seed.collection, new Map([[seed.recordId, seed.row]]))
  }

  const ensureVisibleRecords = async (
    collection: string,
    ids: readonly string[],
  ): Promise<Map<string, DbRecord | null>> => {
    let colMap = visibleCache.get(collection)
    if (!colMap) {
      colMap = new Map()
      visibleCache.set(collection, colMap)
    }
    const unique = [...new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))]
    const pending = unique.filter((id) => !colMap!.has(id))
    if (!pending.length) return colMap

    for (const id of pending) colMap.set(id, null)
    const spec = host.collection(collection)
    if (!spec) return colMap

    let colMetas = metaCache.get(collection)
    if (!colMetas) {
      colMetas = new Map()
      metaCache.set(collection, colMetas)
    }

    let liveIds: string[]
    if (typeof host.tags.recordMetasBatchAsync === 'function') {
      const batch = await host.tags.recordMetasBatchAsync(collection, pending)
      liveIds = []
      for (const id of pending) {
        const meta = batch.get(id) ?? null
        colMetas.set(id, meta)
        if (!(meta && Number(meta.deletedAt) > 0)) {
          liveIds.push(id)
        }
      }
    } else if (typeof host.tags.recordMetasBatch === 'function') {
      const batch = host.tags.recordMetasBatch(collection, pending)
      liveIds = []
      for (const id of pending) {
        const meta = batch.get(id) ?? null
        colMetas.set(id, meta)
        if (!(meta && Number(meta.deletedAt) > 0)) {
          liveIds.push(id)
        }
      }
    } else {
      liveIds = pending.filter((id) => !host.tags.isDeleted(collection, id))
    }

    if (!liveIds.length) return colMap

    let listed: DbRecord[]
    if (collection === TAGS_COLLECTION_PATH && spec.id === 'tags' && typeof host.tags.entriesAsync === 'function') {
      listed = (await host.tags.entriesAsync('', { ids: liveIds, includeNotes: false })).map((item) => ({
        id: item.pack.id,
        title: item.pack.label,
        ...recordBuiltinValues({ createdAt: item.createdAt, updatedAt: item.updatedAt }),
      }))
    } else if (collection === TAGS_COLLECTION_PATH && spec.id === 'tags' && typeof host.tags.entries === 'function') {
      listed = host.tags.entries('', { ids: liveIds, includeNotes: false }).map((item) => ({
        id: item.pack.id,
        title: item.pack.label,
        ...recordBuiltinValues({ createdAt: item.createdAt, updatedAt: item.updatedAt }),
      }))
    } else {
      listed = await spec.list({ ids: liveIds })
    }

    const liveSet = new Set(liveIds)
    const live = listed.filter((row) => {
      const id = String(row.id ?? '').trim()
      return Boolean(id && liveSet.has(id))
    })
    if (!live.length) return colMap

    const auth = host.authorization?.()
    const useAsync = host.tags.hasSqlDriver()
    const actor = auth
      ? useAsync && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    let visible: DbRecord[]
    if (auth && actor) {
      if (useAsync && typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(actor.workspaceId, collection, actor.accountId)
      } else {
        auth.preloadCollection(actor.workspaceId, collection, actor.accountId)
      }
      try {
        visible = host.visibleRecordsAsync
          ? await host.visibleRecordsAsync(collection, live)
          : host.visibleRecords(collection, live)
      } finally {
        auth.releaseCollection(actor.workspaceId, collection, actor.accountId)
      }
    } else {
      visible = host.visibleRecordsAsync
        ? await host.visibleRecordsAsync(collection, live)
        : host.visibleRecords(collection, live)
    }

    for (const row of visible) {
      const id = String(row.id ?? '').trim()
      if (id) colMap.set(id, row)
    }
    return colMap
  }

  return { ensureVisibleRecords, metaCache }
}

async function resolveVisibleMentionTitles(
  resolver: ScopedBacklinkResolver,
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
    const records = await resolver.ensureVisibleRecords(colPath, ids)
    for (const id of ids) {
      const row = records.get(id)
      if (row) {
        titles[`${kind}/${id}`] = recordDisplayTitle(row, id)
      }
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
  if (!hasSqliteTable(db, 'pages')) return []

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
  if (!hasSqliteTable(db, 'tag_attr_index')) return []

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

  const hits: Array<{
    sourceCollection: string
    sourceId: string
    fieldKey: string
    fieldLabel: string
    tagId: string
    tagLabel: string
  }> = []

  const ATTR_FIELD_CHUNK = 200
  for (let i = 0; i < refFields.length; i += ATTR_FIELD_CHUNK) {
    const slice = refFields.slice(i, i + ATTR_FIELD_CHUNK)
    const fieldMap = new Map<string, (typeof refFields)[number]>()
    const clauses: string[] = []
    const params: string[] = []
    for (const field of slice) {
      fieldMap.set(`${field.packId}\0${field.fieldKey}`, field)
      clauses.push('(a.pack_id = ? AND a.field_key = ?)')
      params.push(field.packId, field.fieldKey)
    }
    params.push(targetId)
    const rows = db
      .prepare(
        `SELECT a.collection, a.record_id, a.pack_id, a.field_key, a.val_text
         FROM tag_attr_index a
         WHERE (${clauses.join(' OR ')})
           AND instr(a.val_text, ?) > 0
           AND NOT EXISTS (
             SELECT 1 FROM record_meta m
             WHERE m.collection = a.collection AND m.record_id = a.record_id AND m.deleted_at > 0
           )`,
      )
      .all(...params) as Array<{
      collection: string
      record_id: string
      pack_id: string
      field_key: string
      val_text: string
    }>
    for (const row of rows) {
      if (row.collection === targetCollection && row.record_id === targetId) continue
      const field = fieldMap.get(`${row.pack_id}\0${row.field_key}`)
      if (!field) continue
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

async function queryNativePageRelationsAsync(
  driver: SqlDriverPort,
  host: BacklinksQueryHost,
  targetId: string,
): Promise<Array<{ sourceCollection: string; sourceId: string; fieldKey: string; fieldLabel: string; updatedAt: number }>> {
  const pageSpec = host.collection(PAGES_COLLECTION_PATH)
  const parentLabel = String(pageSpec?.schema?.fields?.parentId?.label ?? '父页面')
  const dependsLabel = String(pageSpec?.schema?.fields?.dependsOn?.label ?? '依赖')

  const p = createSqlParams(driver.dialect)
  const id1 = p.add(targetId)
  const id2 = p.add(targetId)
  const id3 = p.add(targetId)
  let rows: Array<{ id: string; parent_id: string | null; depends_on_json: string; updated_at: number }>
  try {
    rows = await queryNativeOrFallback<{
      id: string
      parent_id: string | null
      depends_on_json: string
      updated_at: number
    }>(
      driver,
      `SELECT p.id, p.parent_id, p.depends_on_json, p.updated_at
       FROM pages p
       WHERE p.id != ${id1}
         AND (p.parent_id = ${id2} OR ${strposSql(driver.dialect, 'p.depends_on_json', id3)} > 0)
         AND NOT EXISTS (
           SELECT 1 FROM record_meta m
           WHERE m.collection = '/pages' AND m.record_id = p.id AND m.deleted_at > 0
         )
       ORDER BY p.updated_at DESC, p.id ASC`,
      p.params,
    )
  } catch {
    return []
  }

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

async function queryTagAttrRelationsAsync(
  driver: SqlDriverPort,
  host: BacklinksQueryHost,
  targetCollection: string,
  targetId: string,
): Promise<
  Array<{
    sourceCollection: string
    sourceId: string
    fieldKey: string
    fieldLabel: string
    tagId: string
    tagLabel: string
  }>
> {
  const packs = await host.tags.listAsync()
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

  const hits: Array<{
    sourceCollection: string
    sourceId: string
    fieldKey: string
    fieldLabel: string
    tagId: string
    tagLabel: string
  }> = []

  const ATTR_FIELD_CHUNK = 200
  for (let i = 0; i < refFields.length; i += ATTR_FIELD_CHUNK) {
    const slice = refFields.slice(i, i + ATTR_FIELD_CHUNK)
    const fieldMap = new Map<string, (typeof refFields)[number]>()
    const p = createSqlParams(driver.dialect)
    const clauses: string[] = []
    for (const field of slice) {
      fieldMap.set(`${field.packId}\0${field.fieldKey}`, field)
      clauses.push(`(a.pack_id = ${p.add(field.packId)} AND a.field_key = ${p.add(field.fieldKey)})`)
    }
    const targetPh = p.add(targetId)
    let rows: Array<{
      collection: string
      record_id: string
      pack_id: string
      field_key: string
      val_text: string
    }>
    try {
      rows = await queryNativeOrFallback(
        driver,
        `SELECT a.collection, a.record_id, a.pack_id, a.field_key, a.val_text
         FROM tag_attr_index a
         WHERE (${clauses.join(' OR ')})
           AND ${strposSql(driver.dialect, 'a.val_text', targetPh)} > 0
           AND NOT EXISTS (
             SELECT 1 FROM record_meta m
             WHERE m.collection = a.collection AND m.record_id = a.record_id AND m.deleted_at > 0
           )`,
        p.params,
      )
    } catch {
      continue
    }
    for (const row of rows) {
      if (row.collection === targetCollection && row.record_id === targetId) continue
      const field = fieldMap.get(`${row.pack_id}\0${row.field_key}`)
      if (!field) continue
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
  const driver = host.tags.driverFor()
  if (driver) {
    await host.tags.deletedIdsAsync(collection)
  }
  if (host.assertLiveRecordAsync) {
    await host.assertLiveRecordAsync(spec, recordId, 'resource:read', targetRow)
  } else {
    host.assertLiveRecord(spec, recordId, 'resource:read', targetRow)
  }

  const labels = collectionLabelMap(host)
  const resolver = createScopedBacklinkResolver(host, { collection, recordId, row: targetRow })
  const sourceIdsByCollection = new Map<string, string[]>()
  const pushSourceId = (col: string, id: string) => {
    const list = sourceIdsByCollection.get(col)
    if (list) list.push(id)
    else sourceIdsByCollection.set(col, [id])
  }

  // 1. Inline @ mentions from content_mentions inverted index
  const targetKind = mentionKindForCollection(collection)
  const mentionGroups = new Map<
    string,
    { sourceCollection: string; sourceId: string; updatedAt: number; snippets: BacklinkMentionSnippet[] }
  >()

  if (targetKind) {
    const rawMentions = driver
      ? await listContentMentionsForTargetAsync(driver, targetKind, recordId)
      : listContentMentionsForTarget(host.tags.ensure(), targetKind, recordId)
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
        pushSourceId(row.sourceCollection, row.sourceId)
      }
      if (row.updatedAt > group.updatedAt) group.updatedAt = row.updatedAt
      if (row.snippet) {
        group.snippets.push({ blockId: row.blockId, text: row.snippet })
      }
    }
  }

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
      rawRelations.push(
        ...(driver ? await queryNativePageRelationsAsync(driver, host, recordId) : queryNativePageRelations(host, recordId)),
      )
    }
    rawRelations.push(
      ...(driver
        ? await queryTagAttrRelationsAsync(driver, host, collection, recordId)
        : queryTagAttrRelations(host, collection, recordId)),
    )
  }

  for (const rel of rawRelations) {
    pushSourceId(rel.sourceCollection, rel.sourceId)
  }

  // Batch-resolve all source records + record_meta once per collection across mentions and relations
  const visibleSourceRecords = new Map<string, Map<string, DbRecord | null>>()
  for (const [col, ids] of sourceIdsByCollection) {
    visibleSourceRecords.set(col, await resolver.ensureVisibleRecords(col, ids))
  }

  const visibleMentionGroups: Array<{
    group: { sourceCollection: string; sourceId: string; updatedAt: number; snippets: BacklinkMentionSnippet[] }
    row: DbRecord
  }> = []
  const allSnippetTexts: string[] = []
  for (const group of mentionGroups.values()) {
    const row = visibleSourceRecords.get(group.sourceCollection)?.get(group.sourceId)
    if (!row) continue
    visibleMentionGroups.push({ group, row })
    for (const s of group.snippets) allSnippetTexts.push(s.text)
  }

  const projectedTitles = allSnippetTexts.length
    ? await resolveVisibleMentionTitles(resolver, allSnippetTexts)
    : {}

  const mentions: BacklinkMentionItem[] = visibleMentionGroups
    .map(({ group, row }) => {
      const emoji = recordEmojiFromCache(host, group.sourceCollection, row, resolver.metaCache)
      return {
        sourceCollection: group.sourceCollection,
        sourceCollectionLabel: labels.get(group.sourceCollection) ?? group.sourceCollection,
        sourceId: group.sourceId,
        sourceTitle: recordDisplayTitle(row, group.sourceId),
        ...(emoji ? { sourceEmoji: emoji } : {}),
        updatedAt: recordUpdatedAt(row, group.updatedAt),
        snippets: group.snippets.map((s) => ({
          blockId: s.blockId,
          text: projectMentionLabels(s.text, projectedTitles),
        })),
      }
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sourceTitle.localeCompare(b.sourceTitle))

  const seenRelKeys = new Set<string>()
  const relations: BacklinkRelationItem[] = []
  for (const rel of rawRelations) {
    const dedupeKey = `${rel.sourceCollection}\0${rel.sourceId}\0${rel.fieldKey}`
    if (seenRelKeys.has(dedupeKey)) continue
    seenRelKeys.add(dedupeKey)
    const row = visibleSourceRecords.get(rel.sourceCollection)?.get(rel.sourceId)
    if (!row) continue
    const emoji = recordEmojiFromCache(host, rel.sourceCollection, row, resolver.metaCache)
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
