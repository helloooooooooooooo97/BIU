import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { CollectionChrome, FsDetailTabProps } from '@biu/type-file-system/ui'
import type { TranslateFn } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { renderMentionSnippetNodes } from './backlinks-panel.tsx'
import { CollectionBrowser } from './browser.tsx'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import {
  isAbortError,
  loadRecordBacklinks,
  type BacklinkMentionItem,
  type BacklinkRelationItem,
  type RecordBacklinksResult,
} from './db-client.ts'
import { FSDB_CHANGE_EVENT, onFsdbEvent } from './fsdb-events.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import type { SavedView } from './saved-view.ts'
import type { StaticCollectionSource } from './static-collection.ts'

type BacklinksSnapshot = {
  mentions: BacklinkMentionItem[]
  relations: BacklinkRelationItem[]
  counts: RecordBacklinksResult['counts']
  loading: boolean
}

const EMPTY_MENTIONS: BacklinkMentionItem[] = []
const EMPTY_RELATIONS: BacklinkRelationItem[] = []
const EMPTY_COUNTS: RecordBacklinksResult['counts'] = { mentions: 0, relations: 0, total: 0 }
const EMPTY_SNAPSHOT: BacklinksSnapshot = {
  mentions: EMPTY_MENTIONS,
  relations: EMPTY_RELATIONS,
  counts: EMPTY_COUNTS,
  loading: false,
}
const LOADING_SNAPSHOT: BacklinksSnapshot = {
  mentions: EMPTY_MENTIONS,
  relations: EMPTY_RELATIONS,
  counts: EMPTY_COUNTS,
  loading: true,
}

type BacklinksEntry = {
  path: string
  snapshot: BacklinksSnapshot
  listeners: Set<() => void>
  ac: AbortController | null
  offChange: (() => void) | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  fetchedOnce: boolean
}

const backlinksEntries = new Map<string, BacklinksEntry>()

function notifyEntry(entry: BacklinksEntry) {
  for (const listener of [...entry.listeners]) {
    listener()
  }
}

function fetchEntry(entry: BacklinksEntry) {
  entry.ac?.abort()
  const ac = new AbortController()
  entry.ac = ac
  entry.fetchedOnce = true
  entry.snapshot =
    entry.snapshot === EMPTY_SNAPSHOT
      ? LOADING_SNAPSHOT
      : { ...entry.snapshot, loading: true }
  notifyEntry(entry)

  void loadRecordBacklinks(entry.path, { signal: ac.signal })
    .then((res) => {
      if (entry.ac !== ac) return
      entry.ac = null
      entry.snapshot = {
        mentions: res.mentions,
        relations: res.relations,
        counts: res.counts,
        loading: false,
      }
      notifyEntry(entry)
    })
    .catch((error) => {
      if (entry.ac !== ac) return
      entry.ac = null
      if (isAbortError(error)) return
      entry.snapshot = { ...entry.snapshot, loading: false }
      notifyEntry(entry)
    })
}

function disposeEntry(entry: BacklinksEntry) {
  entry.ac?.abort()
  entry.ac = null
  if (entry.debounceTimer !== null) {
    clearTimeout(entry.debounceTimer)
    entry.debounceTimer = null
  }
  entry.offChange?.()
  entry.offChange = null
  backlinksEntries.delete(entry.path)
}

function subscribeBacklinks(path: string | null, listener: () => void): () => void {
  if (!path) return () => undefined
  let entry = backlinksEntries.get(path)
  if (!entry) {
    entry = {
      path,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      ac: null,
      offChange: null,
      debounceTimer: null,
      fetchedOnce: false,
    }
    backlinksEntries.set(path, entry)
    const created = entry
    created.offChange = onFsdbEvent(FSDB_CHANGE_EVENT, () => {
      if (created.listeners.size === 0) return
      if (created.debounceTimer !== null) clearTimeout(created.debounceTimer)
      created.debounceTimer = setTimeout(() => {
        if (created.listeners.size === 0) return
        created.debounceTimer = null
        fetchEntry(created)
      }, 180)
    })
  }
  const current = entry
  if (!current.fetchedOnce) {
    fetchEntry(current)
  }
  current.listeners.add(listener)
  return () => {
    current.listeners.delete(listener)
    if (current.listeners.size === 0) {
      disposeEntry(current)
    }
  }
}

function getBacklinksSnapshot(path: string | null): BacklinksSnapshot {
  if (!path) return EMPTY_SNAPSHOT
  return backlinksEntries.get(path)?.snapshot ?? EMPTY_SNAPSHOT
}

function getServerBacklinksSnapshot(): BacklinksSnapshot {
  return EMPTY_SNAPSHOT
}

export function resetBacklinksStore() {
  for (const entry of [...backlinksEntries.values()]) {
    const listeners = [...entry.listeners]
    disposeEntry(entry)
    for (const listener of listeners) listener()
  }
}

registerWorkspaceCache('backlinks-tables-store', () => {
  resetBacklinksStore()
})

export function useSharedRecordBacklinks(path: string | null): BacklinksSnapshot {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeBacklinks(path, onStoreChange),
    [path],
  )
  const getSnapshot = useCallback(() => getBacklinksSnapshot(path), [path])
  return useSyncExternalStore(subscribe, getSnapshot, getServerBacklinksSnapshot)
}

function resolveBacklinksPath(record: DbRecord, collectionPath?: string): string | null {
  const recordId = String(record.id ?? '').trim()
  if (!recordId) return null
  const col = String(collectionPath ?? '').trim() || PAGES_COLLECTION_PATH
  return `${col}/${recordId}`
}

function pageBucketKey(item: BacklinkMentionItem): string {
  return `${item.sourceCollection}/${item.sourceId}`
}

function formatSourceTitle(sourceTitle: string, sourceId: string, sourceEmoji?: string): string {
  const title = sourceTitle || sourceId
  return sourceEmoji ? `${sourceEmoji} ${title}` : title
}

function formatRelationFieldLabel(item: BacklinkRelationItem): string {
  return item.tagLabel ? `${item.tagLabel} · ${item.fieldLabel}` : item.fieldLabel
}

function buildMentionsSchema(items: BacklinkMentionItem[], t: TranslateFn): CollectionSchema {
  const pageEnum: string[] = []
  const pageEnumLabels: Record<string, string> = {}
  const sourceEnum: string[] = []
  for (const item of items) {
    const key = pageBucketKey(item)
    if (!(key in pageEnumLabels)) {
      pageEnum.push(key)
      pageEnumLabels[key] = formatSourceTitle(item.sourceTitle, item.sourceId, item.sourceEmoji)
    }
    const sourceLabel = item.sourceCollectionLabel || item.sourceCollection
    if (sourceLabel && !sourceEnum.includes(sourceLabel)) {
      sourceEnum.push(sourceLabel)
    }
  }
  return {
    labelField: 'title',
    columns: ['title', 'source', 'updatedAt'],
    records: {
      create: false,
      update: false,
      delete: false,
      share: false,
      batchPermissions: false,
    },
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: {
        type: 'string',
        label: t('tag.mentions.col.snippet'),
        writable: false,
        sortable: true,
      },
      page: {
        type: 'select',
        label: t('tag.mentions.col.page'),
        writable: false,
        sortable: true,
        enum: pageEnum,
        enumLabels: pageEnumLabels,
      },
      source: {
        type: 'select',
        label: t('tag.mentions.col.source'),
        writable: false,
        sortable: true,
        enum: sourceEnum,
      },
      updatedAt: {
        type: 'datetime',
        label: t('tag.mentions.col.updatedAt'),
        writable: false,
        sortable: true,
      },
    },
  }
}

function buildDefaultMentionsViews(title: string, t: TranslateFn = fsT): SavedView[] {
  return [
    {
      id: 'by-page',
      name: title || t('backlinks.tabMentions'),
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      sorts: [{ id: 'updated-desc', field: 'updatedAt', dir: 'desc' }],
      filters: {},
      columns: ['title', 'source', 'updatedAt'],
      groupBy: 'page',
      wrap: true,
    },
  ]
}

function flattenMentionsToRecords(items: BacklinkMentionItem[]): Array<DbRecord & { path?: string }> {
  const rows: Array<DbRecord & { path?: string }> = []
  for (const item of items) {
    const key = pageBucketKey(item)
    const sourceLabel = item.sourceCollectionLabel || item.sourceCollection
    const snippets = item.snippets.length
      ? item.snippets
      : [{ blockId: '0', text: item.sourceTitle || item.sourceId }]
    for (let idx = 0; idx < snippets.length; idx += 1) {
      const snippet = snippets[idx]!
      rows.push({
        id: `${key}#${snippet.blockId || idx}-${idx}`,
        title: snippet.text,
        page: key,
        source: sourceLabel,
        updatedAt: item.updatedAt,
        sourceId: item.sourceId,
        sourceCollection: item.sourceCollection,
        sourceTitle: item.sourceTitle,
      })
    }
  }
  return rows
}

function buildRelationsSchema(items: BacklinkRelationItem[], t: TranslateFn): CollectionSchema {
  const fieldEnum: string[] = []
  const sourceEnum: string[] = []
  for (const item of items) {
    const fieldDisplay = formatRelationFieldLabel(item)
    if (fieldDisplay && !fieldEnum.includes(fieldDisplay)) {
      fieldEnum.push(fieldDisplay)
    }
    const sourceLabel = item.sourceCollectionLabel || item.sourceCollection
    if (sourceLabel && !sourceEnum.includes(sourceLabel)) {
      sourceEnum.push(sourceLabel)
    }
  }
  return {
    labelField: 'title',
    columns: ['title', 'field', 'source', 'updatedAt'],
    records: {
      create: false,
      update: false,
      delete: false,
      share: false,
      batchPermissions: false,
    },
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: {
        type: 'string',
        label: t('tag.mentions.col.page'),
        writable: false,
        sortable: true,
      },
      field: {
        type: 'select',
        label: t('backlinks.col.field'),
        writable: false,
        sortable: true,
        enum: fieldEnum,
      },
      source: {
        type: 'select',
        label: t('tag.mentions.col.source'),
        writable: false,
        sortable: true,
        enum: sourceEnum,
      },
      updatedAt: {
        type: 'datetime',
        label: t('tag.mentions.col.updatedAt'),
        writable: false,
        sortable: true,
      },
    },
  }
}

function buildDefaultRelationsViews(title: string, t: TranslateFn = fsT): SavedView[] {
  return [
    {
      id: 'all',
      name: title || t('backlinks.tabRelations'),
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      sorts: [{ id: 'updated-desc', field: 'updatedAt', dir: 'desc' }],
      filters: {},
      columns: ['title', 'field', 'source', 'updatedAt'],
      wrap: true,
    },
  ]
}

function flattenRelationsToRecords(items: BacklinkRelationItem[]): Array<DbRecord & { path?: string }> {
  return items.map((item, idx) => ({
    id: `${item.sourceCollection}/${item.sourceId}/${item.fieldKey}#${idx}`,
    title: formatSourceTitle(item.sourceTitle, item.sourceId, item.sourceEmoji),
    field: formatRelationFieldLabel(item),
    source: item.sourceCollectionLabel || item.sourceCollection,
    updatedAt: item.updatedAt,
    sourceId: item.sourceId,
    sourceCollection: item.sourceCollection,
    sourceTitle: item.sourceTitle,
  }))
}

export type RecordMentionsTableProps = {
  collectionPath?: string
  title?: string
  items: BacklinkMentionItem[]
  highlightId?: string
  openRecord?: (recordId: string, collection?: string) => void
  onOpenRecord?: (recordId: string, collection?: string) => void
  testId?: string
}

export function RecordMentionsTable({
  collectionPath,
  title = '',
  items,
  highlightId,
  openRecord,
  onOpenRecord,
  testId = 'fsdb-record-mentions-table',
}: RecordMentionsTableProps) {
  const t = useT(FS_NAMESPACE)
  const resolvedCollectionPath = collectionPath || `${PAGES_COLLECTION_PATH}/mentions`
  const handleOpen = openRecord ?? onOpenRecord

  const [viewState, setViewState] = useState<{ views: SavedView[]; activeViewId: string }>(() => {
    const defaults = buildDefaultMentionsViews(title, t)
    return { views: defaults, activeViewId: defaults[0]!.id }
  })

  useEffect(() => {
    const defaults = buildDefaultMentionsViews(title, t)
    setViewState({ views: defaults, activeViewId: defaults[0]!.id })
  }, [resolvedCollectionPath, title, t])

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const schema = buildMentionsSchema(items, t)
    return {
      stat: { schema },
      items: flattenMentionsToRecords(items),
    }
  }, [items, t])

  const schemaKey = useMemo(() => {
    const pageField = staticSource.stat.schema?.fields.page
    const sourceField = staticSource.stat.schema?.fields.source
    return `${resolvedCollectionPath}|${JSON.stringify(pageField?.enumLabels ?? {})}|${(sourceField?.enum ?? []).join(',')}`
  }, [resolvedCollectionPath, staticSource])

  const chrome = useMemo<CollectionChrome>(
    () => ({
      Title: ({ label }) => (
        <span className="fsdb-tag-mention-cell">
          {renderMentionSnippetNodes(label, highlightId)}
        </span>
      ),
      openRow: (row) => {
        const sourceId = String(row.sourceId ?? '').trim()
        const sourceCollection = String(row.sourceCollection ?? '').trim() || undefined
        if (!sourceId) return false
        return { kind: 'record' as const, recordId: sourceId, collection: sourceCollection }
      },
    }),
    [highlightId],
  )

  const externalViews = useMemo(
    () => ({
      views: viewState.views,
      activeViewId: viewState.activeViewId,
      onChange: (nextViews: SavedView[], nextActiveId: string) => {
        setViewState({ views: nextViews, activeViewId: nextActiveId })
      },
    }),
    [viewState],
  )

  return (
    <div className="fsdb-tag-fields-browser" data-testid={testId}>
      <CollectionBrowser
        key={schemaKey}
        embed
        sheet
        openOnRowClick
        collectionPath={resolvedCollectionPath}
        title={title || t('backlinks.tabMentions')}
        blurb=""
        chrome={chrome}
        staticSource={staticSource}
        externalViews={externalViews}
        onOpenRecord={(recordId, _viewId, collection) => handleOpen?.(recordId, collection)}
        onOpenRow={(row) => {
          const sourceId = String(row.sourceId ?? '').trim()
          const sourceCollection = String(row.sourceCollection ?? '').trim() || undefined
          if (sourceId) handleOpen?.(sourceId, sourceCollection)
          return true
        }}
      />
    </div>
  )
}

export type RecordRelationsTableProps = {
  collectionPath?: string
  title?: string
  items: BacklinkRelationItem[]
  openRecord?: (recordId: string, collection?: string) => void
  onOpenRecord?: (recordId: string, collection?: string) => void
  testId?: string
}

export function RecordRelationsTable({
  collectionPath,
  title = '',
  items,
  openRecord,
  onOpenRecord,
  testId = 'fsdb-record-relations-table',
}: RecordRelationsTableProps) {
  const t = useT(FS_NAMESPACE)
  const resolvedCollectionPath = collectionPath || `${PAGES_COLLECTION_PATH}/relations`
  const handleOpen = openRecord ?? onOpenRecord

  const [viewState, setViewState] = useState<{ views: SavedView[]; activeViewId: string }>(() => {
    const defaults = buildDefaultRelationsViews(title, t)
    return { views: defaults, activeViewId: defaults[0]!.id }
  })

  useEffect(() => {
    const defaults = buildDefaultRelationsViews(title, t)
    setViewState({ views: defaults, activeViewId: defaults[0]!.id })
  }, [resolvedCollectionPath, title, t])

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const schema = buildRelationsSchema(items, t)
    return {
      stat: { schema },
      items: flattenRelationsToRecords(items),
    }
  }, [items, t])

  const schemaKey = useMemo(() => {
    const fieldCol = staticSource.stat.schema?.fields.field
    const sourceCol = staticSource.stat.schema?.fields.source
    return `${resolvedCollectionPath}|${(fieldCol?.enum ?? []).join(',')}|${(sourceCol?.enum ?? []).join(',')}`
  }, [resolvedCollectionPath, staticSource])

  const chrome = useMemo<CollectionChrome>(
    () => ({
      openRow: (row) => {
        const sourceId = String(row.sourceId ?? '').trim()
        const sourceCollection = String(row.sourceCollection ?? '').trim() || undefined
        if (!sourceId) return false
        return { kind: 'record' as const, recordId: sourceId, collection: sourceCollection }
      },
    }),
    [],
  )

  const externalViews = useMemo(
    () => ({
      views: viewState.views,
      activeViewId: viewState.activeViewId,
      onChange: (nextViews: SavedView[], nextActiveId: string) => {
        setViewState({ views: nextViews, activeViewId: nextActiveId })
      },
    }),
    [viewState],
  )

  return (
    <div className="fsdb-tag-fields-browser" data-testid={testId}>
      <CollectionBrowser
        key={schemaKey}
        embed
        sheet
        openOnRowClick
        collectionPath={resolvedCollectionPath}
        title={title || t('backlinks.tabRelations')}
        blurb=""
        chrome={chrome}
        staticSource={staticSource}
        externalViews={externalViews}
        onOpenRecord={(recordId, _viewId, collection) => handleOpen?.(recordId, collection)}
        onOpenRow={(row) => {
          const sourceId = String(row.sourceId ?? '').trim()
          const sourceCollection = String(row.sourceCollection ?? '').trim() || undefined
          if (sourceId) handleOpen?.(sourceId, sourceCollection)
          return true
        }}
      />
    </div>
  )
}

export function PageMentionsCountBadge({
  record,
  collectionPath,
}: {
  record: DbRecord
  collectionPath?: string
}) {
  const path = resolveBacklinksPath(record, collectionPath)
  const backlinks = useSharedRecordBacklinks(path)
  if (!path) return null
  return (
    <span className="fsdb-tag-board-tab-count" data-testid="fsdb-page-mentions-count">
      {backlinks.counts.mentions}
    </span>
  )
}

export function PageRelationsCountBadge({
  record,
  collectionPath,
}: {
  record: DbRecord
  collectionPath?: string
}) {
  const path = resolveBacklinksPath(record, collectionPath)
  const backlinks = useSharedRecordBacklinks(path)
  if (!path) return null
  return (
    <span className="fsdb-tag-board-tab-count" data-testid="fsdb-page-relations-count">
      {backlinks.counts.relations}
    </span>
  )
}

export function PageMentionsTabPanel({
  record,
  collectionPath,
  openRecord,
  active,
}: FsDetailTabProps) {
  const t = useT(FS_NAMESPACE)
  const pageId = String(record.id ?? '').trim()
  const path = active === false ? null : resolveBacklinksPath(record, collectionPath)
  const backlinks = useSharedRecordBacklinks(path)
  if (active === false) return null
  const title = String(record.title ?? '').trim() || t('backlinks.tabMentions')
  return (
    <RecordMentionsTable
      collectionPath={path ? `${path}/mentions` : `${PAGES_COLLECTION_PATH}/mentions`}
      title={title}
      items={backlinks.mentions}
      highlightId={pageId ? `page/${pageId}` : undefined}
      openRecord={openRecord}
      testId="fsdb-page-mentions-table"
    />
  )
}

export function PageRelationsTabPanel({
  record,
  collectionPath,
  openRecord,
  active,
}: FsDetailTabProps) {
  const t = useT(FS_NAMESPACE)
  const path = active === false ? null : resolveBacklinksPath(record, collectionPath)
  const backlinks = useSharedRecordBacklinks(path)
  if (active === false) return null
  const title = String(record.title ?? '').trim() || t('backlinks.tabRelations')
  return (
    <RecordRelationsTable
      collectionPath={path ? `${path}/relations` : `${PAGES_COLLECTION_PATH}/relations`}
      title={title}
      items={backlinks.relations}
      openRecord={openRecord}
      testId="fsdb-page-relations-table"
    />
  )
}
